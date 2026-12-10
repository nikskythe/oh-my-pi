/**
 * Vibe mode for RPC hosts, with the lifecycle of the interactive `/vibe` toggle:
 * entering reduces the toolset to `read`, optional `todo` and the vibe tools and
 * journals the pre-vibe toolset; exiting kills every worker session, persists the
 * exit and restores that toolset before queued input drains.
 *
 * Unlike the TUI, RPC refuses session changes while vibe is on instead of
 * suspending and reattaching workers across them.
 */
import { logger, toError } from "@oh-my-pi/pi-utils";
import { formatModelStringWithRouting } from "../../config/model-resolver";
import type { AgentSession } from "../../session/agent-session";
import { type VibeOwnerScope, type VibeParentSession, VibeSessionRegistry } from "../../vibe/runtime";

export type RpcVibeOp = "get" | "enter" | "exit";

export interface RpcVibeResult {
	enabled: boolean;
	/** Worker sessions killed by `exit`. */
	killed?: number;
}

export type RpcVibeSession = Pick<
	AgentSession,
	| "sessionManager"
	| "settings"
	| "model"
	| "asyncJobManager"
	| "getAgentId"
	| "getVibeModeState"
	| "setVibeModeState"
	| "getPlanModeState"
	| "getGoalModeState"
	| "restrictToolNames"
	| "hasBuiltInTool"
	| "getEnabledToolNames"
	| "activateVibeTools"
	| "deactivateVibeTools"
	| "sendVibeModeContext"
	| "withQueueDrainPaused"
	| "isStreaming"
	| "abort"
>;

function persistedToolNames(value: unknown): string[] | undefined {
	return Array.isArray(value) && value.every(name => typeof name === "string") ? value : undefined;
}

export class RpcVibeController {
	readonly #session: RpcVibeSession;
	#previousTools: string[] | undefined;
	#scope: VibeOwnerScope | undefined;
	/** Enter/exit run one at a time. */
	#task: Promise<unknown> = Promise.resolve();

	constructor(session: RpcVibeSession) {
		this.#session = session;
	}

	get enabled(): boolean {
		return this.#session.getVibeModeState()?.enabled === true;
	}

	handle(op: RpcVibeOp): Promise<RpcVibeResult> {
		const run = this.#task.then(async (): Promise<RpcVibeResult> => {
			switch (op) {
				case "get":
					return { enabled: this.enabled };
				case "enter":
					await this.#enter({ persist: true });
					return { enabled: true };
				case "exit":
					return { enabled: false, killed: await this.#exit() };
				default: {
					const never: never = op;
					throw new Error(`Unknown vibe op: ${String(never)}`);
				}
			}
		});
		this.#task = run.catch(() => undefined);
		return run;
	}

	/**
	 * Re-enter vibe for a transcript whose last mode is `vibe` (startup, switch), reattaching
	 * its workers. Never throws: the session change that led here has already succeeded.
	 */
	async restore(): Promise<void> {
		const run = this.#task.then(async () => {
			const context = this.#session.sessionManager.buildSessionContext();
			if (context.mode !== "vibe" || this.enabled || this.#session.restrictToolNames) return;
			await VibeSessionRegistry.global().rehydrate(this.#parent());
			await this.#enter({ persist: false, previousTools: persistedToolNames(context.modeData?.previousTools) });
		});
		this.#task = run.catch(() => undefined);
		await run.catch(cause => logger.warn("RPC vibe restore failed", { error: toError(cause).message }));
	}

	#parent(): VibeParentSession {
		const session = this.#session;
		return {
			getAgentId: () => session.getAgentId() ?? null,
			getSessionId: () => session.sessionManager.getSessionId(),
			getSessionFile: () => session.sessionManager.getSessionFile() ?? null,
			sessionManager: session.sessionManager,
			asyncJobManager: session.asyncJobManager,
			settings: session.settings,
			getActiveModelString: () => (session.model ? formatModelStringWithRouting(session.model) : undefined),
		};
	}

	async #enter(options: { persist: boolean; previousTools?: string[] }): Promise<void> {
		if (this.enabled) return;
		const session = this.#session;
		if (session.getPlanModeState()?.enabled) throw new Error("Exit plan mode first.");
		if (session.getGoalModeState()) throw new Error("Exit goal mode first.");
		if (session.restrictToolNames) throw new Error("Vibe mode is unavailable in a --no-tools session.");
		const registry = VibeSessionRegistry.global();
		const scope = registry.ownerScope(this.#parent());
		registry.activateScope(scope);
		const previousTools = options.previousTools ?? session.getEnabledToolNames();
		const baseTools = session.hasBuiltInTool("todo") ? ["read", "todo"] : ["read"];
		await session.activateVibeTools(baseTools);
		this.#previousTools = previousTools;
		this.#scope = scope;
		session.setVibeModeState({ enabled: true });
		if (session.isStreaming) await session.sendVibeModeContext({ deliverAs: "steer" });
		if (options.persist) session.sessionManager.appendModeChange("vibe", { previousTools });
	}

	async #exit(): Promise<number> {
		if (!this.enabled) return 0;
		const session = this.#session;
		let killed = 0;
		// Drain paused: a queued message must not restart on the still-live vibe tools.
		await session.withQueueDrainPaused(async () => {
			if (session.isStreaming) await session.abort();
			killed = await VibeSessionRegistry.global().killAll(this.#parent(), this.#scope);
			await session.deactivateVibeTools(this.#previousTools ?? []);
			session.setVibeModeState(undefined);
		});
		this.#previousTools = undefined;
		this.#scope = undefined;
		return killed;
	}
}
