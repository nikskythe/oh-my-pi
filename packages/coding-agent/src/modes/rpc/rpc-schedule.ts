import { type PromptScheduler, resolveScheduleWhen, type ScheduledPrompt } from "../../session/scheduled-prompts";

export type RpcScheduleOp = "list" | "add" | "cancel" | "start" | "stop";

export interface RpcScheduleParams {
	op: RpcScheduleOp;
	text?: string;
	when?: string;
	dueAt?: number;
	promptId?: number;
	all?: boolean;
}

export interface RpcScheduleResult {
	prompts: readonly ScheduledPrompt[];
	added?: ScheduledPrompt;
	cancelled?: number;
}

export async function handleRpcSchedule(
	scheduler: PromptScheduler,
	params: RpcScheduleParams,
	resolveReset: (signal: AbortSignal) => Promise<number | undefined>,
	isCurrent: () => boolean,
): Promise<RpcScheduleResult> {
	if (!isCurrent()) throw new Error("The active session is changing or the RPC client disconnected.");
	switch (params.op) {
		case "list":
			return { prompts: scheduler.prompts };
		case "start":
			scheduler.start();
			return { prompts: scheduler.prompts };
		case "stop":
			scheduler.stop();
			return { prompts: scheduler.prompts };
		case "cancel": {
			const target = params.promptId;
			if (params.all === true && target === undefined) {
				const cancelled = scheduler.cancelAll();
				return { prompts: scheduler.prompts, cancelled };
			}
			if (params.all === true || typeof target !== "number" || !Number.isSafeInteger(target) || target <= 0) {
				throw new Error("Cancel requires exactly one of a positive promptId or all: true.");
			}
			const cancelled = Number(scheduler.cancel(target));
			return { prompts: scheduler.prompts, cancelled };
		}
		case "add": {
			const text = typeof params.text === "string" && params.text.trim();
			if (!text) throw new Error("Add requires non-empty prompt text.");
			if ((params.when === undefined) === (params.dueAt === undefined)) {
				throw new Error("Add requires exactly one of when or dueAt.");
			}
			let dueAt = params.dueAt;
			if (typeof params.when === "string") {
				const result = await resolveScheduleWhen(params.when, Date.now(), () =>
					resolveReset(AbortSignal.timeout(10_000)),
				);
				if ("message" in result) throw new Error(result.message);
				dueAt = result.dueAt;
			}
			if (typeof dueAt !== "number" || !Number.isSafeInteger(dueAt) || dueAt <= Date.now()) {
				throw new Error("Scheduled time must be in the future.");
			}
			if (!isCurrent()) throw new Error("The active session is changing or the RPC client disconnected.");
			const added = scheduler.add(text, dueAt);
			scheduler.start();
			return { prompts: scheduler.prompts, added };
		}
		default:
			throw new Error("Unknown schedule operation.");
	}
}
