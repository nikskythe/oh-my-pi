import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { readRpcInputFrames } from "../src/modes/rpc/rpc-input";

test("malformed RPC JSON does not expose its text and does not interrupt subsequent commands", async () => {
	const frames: unknown[] = [];
	const errors: string[] = [];
	const input = new Response(
		'{"type":"session_secrets","op":"add","value":"synthetic-value",broken}\n{"type":"get_state"}\n',
	);
	await readRpcInputFrames(
		input.body!,
		frame => frames.push(frame),
		error => errors.push(error),
	);
	expect(errors).toEqual(["Failed to parse command: invalid JSON"]);
	expect(frames).toEqual([{ type: "get_state" }]);
});

test("RPC returns only session secret references and clears them when switching sessions", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-session-secret-"));
	const rpc = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts")],
		cwd: dir,
		env: { PI_CODING_AGENT_DIR: dir, GOAL_RPC_PERSIST: "1", GOAL_RPC_SCRIPT: "idle" },
	});
	const first = "synthetic-session-example-one";
	const second = "synthetic-session-example-two";
	try {
		await rpc.start();
		const added = await rpc.sessionSecrets({ op: "add", value: first });
		const next = await rpc.sessionSecrets({ op: "add", value: second });
		expect(added.added).toEqual({ id: expect.any(String), n: 1 });
		expect(next.added).toEqual({ id: expect.any(String), n: 2 });
		expect(next.added?.id).not.toBe(added.added?.id);
		expect(await rpc.sessionSecrets({ op: "list" })).toEqual({ secrets: [added.added!, next.added!] });
		expect(await rpc.sessionSecrets({ op: "remove", secretId: added.added!.id })).toEqual({
			removed: true,
			secrets: [next.added!],
		});
		await rpc.promptAndWait(`Use @s:${next.added!.id} in this session.`);
		const transcript = JSON.stringify(await rpc.getMessages());
		expect(transcript).toContain(next.added!.id);
		expect(transcript).not.toContain(second);
		const sessionFile = (await rpc.getState()).sessionFile;
		if (!sessionFile) throw new Error("Missing persistent session file");
		await rpc.newSession();
		const stored = await fs.readFile(sessionFile, "utf8");
		expect(stored).not.toContain(first);
		expect(stored).not.toContain(second);
		expect(await rpc.sessionSecrets({ op: "list" })).toEqual({ secrets: [] });
	} finally {
		await rpc.stop();
		await removeWithRetries(dir);
	}
}, 10_000);
