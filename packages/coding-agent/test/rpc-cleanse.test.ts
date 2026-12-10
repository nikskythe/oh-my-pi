import { afterEach, expect, test } from "bun:test";
import { watch } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";

let client: RpcClient | undefined;
let root: string | undefined;

afterEach(async () => {
	await client?.stop();
	client = undefined;
	if (root) await removeWithRetries(root);
	root = undefined;
});

async function start(script: string) {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-cleanse-"));
	root = cwd;
	await Bun.write(path.join(cwd, "package.json"), JSON.stringify({
		packageManager: "bun@1.4.0",
		scripts: { test: "bun run check.ts" },
	}));
	await Bun.write(path.join(cwd, "check.ts"), script);
	const rpc = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "goal-rpc-agent.ts")],
		cwd,
		env: { PI_CODING_AGENT_DIR: cwd, GOAL_RPC_SCRIPT: "idle", PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}` },
	});
	client = rpc;
	await rpc.start();
	return { rpc, cwd };
}

function updates(rpc: RpcClient) {
	const lines: string[] = [];
	const terminal = Promise.withResolvers<string>();
	const unsubscribe = rpc.onCleanseUpdate(update => {
		if (update.line) lines.push(update.line);
		if (update.status !== "running") terminal.resolve(update.status);
	});
	return { lines, terminal: () => withTimeout(terminal.promise, 6_000, "Cleanse verdict missing"), [Symbol.dispose]: unsubscribe };
}

test("lists test checkers only by opt-in and runs a selected real checker", async () => {
	const { rpc, cwd } = await start('await Bun.write("checker-ran", "ok");');
	expect(await rpc.getCleanseCheckers()).toEqual([]);
	const [checker] = await rpc.getCleanseCheckers(true);
	if (!checker) throw new Error("Project test checker was not discovered");
	using run = updates(rpc);
	await rpc.startCleanse({ includeTests: true, checker: checker.id });
	expect(await run.terminal()).toBe("clean");
	expect(run.lines.join("\n")).toContain("bun test");
	expect(await Bun.file(path.join(cwd, "checker-ran")).text()).toBe("ok");
}, 12_000);

test("cancels a running checker and refuses concurrent work", async () => {
	const { rpc, cwd } = await start(`
		const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
			if (new URL(request.url).pathname === "/stop") void server.stop();
			return new Response("running");
		} });
		await Bun.write("checker-port.tmp", String(server.port));
		await (await import("node:fs/promises")).rename("checker-port.tmp", "checker-started");
	`);
	const started = Promise.withResolvers<void>();
	const watcher = watch(cwd, (_event, file) => { if (file === "checker-started") started.resolve(); });
	let url: string | undefined;
	using run = updates(rpc);
	try {
		await rpc.startCleanse({ includeTests: true });
		await withTimeout(started.promise, 5_000, "Project checker did not start");
		url = `http://127.0.0.1:${await Bun.file(path.join(cwd, "checker-started")).text()}`;
		expect(await (await fetch(url)).text()).toBe("running");
		const failure = await rpc.startCleanse({ includeTests: true }).then(() => "", (error: Error) => error.message);
		expect(failure).toContain("idle session");
		expect(await rpc.cancelCleanse()).toBe(true);
		expect(await run.terminal()).toBe("cancelled");
		expect(await fetch(url).then(() => "still running", () => "stopped")).toBe("stopped");
		expect(await rpc.cancelCleanse()).toBe(false);
	} finally {
		watcher.close();
		if (url) await fetch(url + "/stop").catch(() => undefined);
	}
}, 12_000);
