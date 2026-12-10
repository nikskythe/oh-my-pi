import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

test("RPC pause keeps an admitted prompt alive; resume lets the same turn complete", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-pause-"));
	const rpc = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts")],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, GOAL_RPC_CONTINUATION: "0", GOAL_RPC_SCRIPT: "idle" },
	});
	try {
		await rpc.start();
		expect(await rpc.getPauseState()).toEqual({ paused: false });
		const state = await rpc.pauseAll();
		expect(state).toEqual({ paused: true, pausedAt: expect.any(Number) });
		expect(await rpc.pauseAll()).toEqual(state);
		const settled = Promise.withResolvers<void>();
		const unsubscribe = rpc.onSessionSettled(() => settled.resolve());
		try {
			await rpc.prompt("park this turn");
			expect((await rpc.getState()).isStreaming).toBe(true);
			expect((await rpc.getMessages()).some(message => message.role === "assistant")).toBe(false);
			expect(await rpc.resumeAll()).toEqual({ paused: false });
			await withTimeout(settled.promise, 4_000, "resumed turn never settled");
			const messages = await rpc.getMessages();
			expect(messages.filter(message => message.role === "user")).toHaveLength(1);
			expect(messages.some(message => message.role === "assistant")).toBe(true);
			expect(await rpc.resumeAll()).toEqual({ paused: false });
		} finally {
			unsubscribe();
		}

		await rpc.pauseAll();
		const abortedId = await rpc.prompt("abort while parked");
		const stopped = Promise.withResolvers<string>();
		const unsubscribeStopped = rpc.onPromptResult(result => {
			if (result.id === abortedId) stopped.resolve(result.status);
		});
		try {
			await rpc.abort();
			expect((await rpc.getPauseState()).paused).toBe(true);
			expect(await withTimeout(stopped.promise, 4_000, "parked turn did not abort")).toBe("aborted");
			await rpc.resumeAll();
		} finally {
			unsubscribeStopped();
		}
	} finally {
		await rpc.stop();
		await removeWithRetries(directory);
	}
}, 10_000);
