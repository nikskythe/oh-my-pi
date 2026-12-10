import { describe, expect, test } from "bun:test";
import { handleRpcSchedule } from "../src/modes/rpc/rpc-schedule";
import { type PromptSchedulerHost, PromptScheduler, RESET_GRACE_MS } from "../src/session/scheduled-prompts";

function fixture() {
	const delivered = Promise.withResolvers<string>();
	let now = 0;
	let fire: (() => void) | undefined;
	const host: PromptSchedulerHost = {
		entries: () => [],
		persist() {},
		deliver: async prompt => {
			delivered.resolve(prompt.text);
			return "done";
		},
		clock: {
			now: () => now,
			setTimer(callback) {
				fire = callback;
				return () => {
					fire = undefined;
				};
			},
		},
	};
	const scheduler = new PromptScheduler(host);
	return {
		scheduler,
		delivered: delivered.promise,
		get pendingTimer() {
			return fire;
		},
		advanceTo(time: number) {
			now = time;
			fire?.();
		},
	};
}

const unexpectedReset = async (): Promise<never> => {
	throw new Error("unexpected rate lookup");
};
const current = () => true;

describe("RPC schedule", () => {
	test("lists TUI jobs without starting them and cancels one or all", async () => {
		const state = fixture();
		const one = state.scheduler.add("from TUI", Date.now() + 10_000);
		const two = state.scheduler.add("second", one.dueAt + 1);
		expect(await handleRpcSchedule(state.scheduler, { op: "list" }, unexpectedReset, current)).toEqual({
			prompts: [one, two],
		});
		expect(state.pendingTimer).toBeUndefined();
		expect(
			await handleRpcSchedule(state.scheduler, { op: "cancel", promptId: one.id }, unexpectedReset, current),
		).toEqual({
			prompts: [two],
			cancelled: 1,
		});
		await handleRpcSchedule(state.scheduler, { op: "start" }, unexpectedReset, current);
		expect(state.pendingTimer).toBeDefined();
		await handleRpcSchedule(state.scheduler, { op: "stop" }, unexpectedReset, current);
		expect(state.pendingTimer).toBeUndefined();
		expect(await handleRpcSchedule(state.scheduler, { op: "cancel", all: true }, unexpectedReset, current)).toEqual({
			prompts: [],
			cancelled: 1,
		});
	});

	test("adds an absolute time and resolves provider resets with the native grace period", async () => {
		const state = fixture();
		const dueAt = Date.now() + 60_000;
		const first = await handleRpcSchedule(
			state.scheduler,
			{ op: "add", text: " hello ", dueAt },
			unexpectedReset,
			current,
		);
		expect(first.added).toMatchObject({ text: "hello", dueAt });
		expect(state.pendingTimer).toBeDefined();
		const reset = await handleRpcSchedule(
			state.scheduler,
			{ op: "add", text: "retry", when: "reset" },
			async () => dueAt,
			current,
		);
		expect(reset.added?.dueAt).toBe(dueAt + RESET_GRACE_MS);
		expect(state.scheduler.prompts.map(prompt => prompt.text)).toEqual(["hello", "retry"]);
	});

	test("starting delivers an overdue prompt from the shared scheduler", async () => {
		const state = fixture();
		state.scheduler.add("already due", 1_000);
		state.advanceTo(2_000);
		expect(state.pendingTimer).toBeUndefined();
		await handleRpcSchedule(state.scheduler, { op: "start" }, unexpectedReset, current);
		state.advanceTo(2_000);
		expect(await state.delivered).toBe("already due");
	});

	test("refuses an ambiguous or past time and a reset resolved for a session that changed", async () => {
		const { scheduler } = fixture();
		const dueAt = Date.now() + 60_000;
		await expect(
			handleRpcSchedule(scheduler, { op: "add", text: "x", dueAt, when: "1h" }, unexpectedReset, current),
		).rejects.toThrow("exactly one");
		await expect(
			handleRpcSchedule(scheduler, { op: "add", text: "x", dueAt: 0 }, unexpectedReset, current),
		).rejects.toThrow("future");
		let active = true;
		await expect(
			handleRpcSchedule(
				scheduler,
				{ op: "add", text: "x", when: "reset" },
				async () => {
					active = false;
					return dueAt;
				},
				() => active,
			),
		).rejects.toThrow("session is changing");
		expect(scheduler.prompts).toEqual([]);
	});
});
