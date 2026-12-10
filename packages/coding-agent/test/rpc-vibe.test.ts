import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { RpcSessionState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

let client: RpcClient | undefined;
let directory: string | undefined;

afterEach(async () => {
	await client?.stop();
	client = undefined;
	if (directory) await removeWithRetries(directory);
	directory = undefined;
});

async function start(): Promise<RpcClient> {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-vibe-"));
	client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts")],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", GOAL_RPC_SCRIPT: "idle", GOAL_RPC_PERSIST: "1" },
	});
	await client.start();
	return client;
}

const toolsOf = (state: RpcSessionState) => (state.dumpTools?.map(tool => tool.name) ?? []).sort();

async function failure(request: Promise<unknown>): Promise<string> {
	return request.then(() => "", (error: Error) => error.message);
}

test("enter reduces the toolset and blocks goals and session changes; exit restores the toolset exactly", async () => {
	const rpc = await start();
	const before = toolsOf(await rpc.getState());
	expect(before).toContain("bash");
	expect(await rpc.vibe("enter")).toEqual({ enabled: true });
	const state = await rpc.getState();
	expect(state.vibe).toBe(true);
	expect(toolsOf(state)).toContain("vibe_spawn");
	expect(toolsOf(state)).not.toContain("bash");
	expect(await failure(rpc.goal("create", { objective: "x" }))).toContain("vibe");
	expect(await failure(rpc.newSession())).toContain("Exit vibe mode first");

	expect(await rpc.vibe("exit")).toEqual({ enabled: false, killed: 0 });
	const after = await rpc.getState();
	expect(after.vibe).toBe(false);
	expect(toolsOf(after)).toEqual(before);
	expect((await rpc.newSession()).cancelled).toBe(false);
}, 30_000);

test("switching back to a session journaled in vibe mode re-enters it with its pre-vibe toolset", async () => {
	const rpc = await start();
	const before = toolsOf(await rpc.getState());
	await rpc.prompt("seed");
	await rpc.waitForIdle();
	await rpc.vibe("enter");
	const vibeFile = (await rpc.getState()).sessionFile;
	if (!vibeFile) throw new Error("Expected a persisted session");
	await rpc.vibe("exit");
	await rpc.vibe("enter");
	// Stop the process while vibe is on: the journal still ends in mode "vibe".
	client = undefined;
	await rpc.stop();

	const reopened = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts")],
		cwd: directory!,
		env: { PI_CODING_AGENT_DIR: directory!, PI_NO_TITLE: "1", GOAL_RPC_SCRIPT: "idle", GOAL_RPC_PERSIST: "1" },
	});
	client = reopened;
	await reopened.start();
	expect((await reopened.getState()).vibe).toBe(false);
	expect((await reopened.switchSession({ sessionPath: vibeFile })).cancelled).toBe(false);
	const restored = await reopened.getState();
	expect(restored.vibe).toBe(true);
	expect(toolsOf(restored)).toContain("vibe_spawn");
	await reopened.vibe("exit");
	expect(toolsOf(await reopened.getState())).toEqual(before);
}, 30_000);
