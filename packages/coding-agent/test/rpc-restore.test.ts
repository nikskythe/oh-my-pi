import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

let client: RpcClient | undefined;
let root: string | undefined;

afterEach(async () => {
	await client?.stop();
	client = undefined;
	if (root) await removeWithRetries(root);
	root = undefined;
});

async function start() {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-restore-"));
	root = cwd;
	const sessionDir = path.join(cwd, "sessions");
	const previous = SessionManager.create(cwd, sessionDir);
	recordSessionActivation(previous);
	previous.appendMessage({ role: "user", content: "An interrupted request", timestamp: Date.now() });
	const sessionId = previous.getSessionId();
	await previous.ensureOnDisk();
	await previous.close();
	const rpc = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts")],
		cwd,
		env: { PI_CODING_AGENT_DIR: cwd, GOAL_RPC_PERSIST: "1", GOAL_RPC_SCRIPT: "idle" },
	});
	client = rpc;
	await rpc.start();
	return { rpc, sessionId, sessionDir };
}

async function refusal(request: Promise<unknown>) {
	return await request.then(() => "", (error: Error) => error.message);
}

test("recovers an interrupted turn only once after an explicit prepared open", async () => {
	const { rpc, sessionId, sessionDir } = await start();
	expect(await refusal(rpc.restoreSession())).toContain("prepared for restoration");
	expect(await refusal(rpc.openSession({ sessionId: crypto.randomUUID(), sessionDir, prepareRestore: true }))).toContain(
		"existing session by id",
	);
	const opened = await rpc.openSession({ sessionId, sessionDir, prepareRestore: true });
	expect(opened).toMatchObject({ resumed: true, sessionId });
	const settled = Promise.withResolvers<void>();
	const unsubscribe = rpc.onSessionSettled(() => settled.resolve());
	try {
		expect(await rpc.restoreSession()).toEqual({ turn: true, subagents: [] });
		await withTimeout(settled.promise, 15_000, "restored turn did not settle");
		const messages = await rpc.getMessages();
		expect(messages.filter(message => message.role === "assistant" && message.stopReason === "stop")).toHaveLength(1);
		expect(await refusal(rpc.restoreSession())).toContain("prepared for restoration");
	} finally {
		unsubscribe();
	}
});

test("normal open and a user interrupt leave recovery disabled", async () => {
	const { rpc, sessionId, sessionDir } = await start();
	expect(await rpc.openSession({ sessionId, sessionDir })).toMatchObject({ resumed: true, sessionId });
	expect(await refusal(rpc.restoreSession())).toContain("prepared for restoration");
	expect(await refusal(rpc.openSession({ sessionId, sessionDir, prepareRestore: true }))).toContain("different existing session");
	await rpc.newSession();
	await rpc.openSession({ sessionId, sessionDir, prepareRestore: true });
	await rpc.abort();
	expect(await refusal(rpc.restoreSession())).toContain("prepared for restoration");
});
