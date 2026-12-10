import { runCleanse } from "../../cleanse";
import { createCleanseStatusBoard } from "../../cleanse/cli-board";
import type { CleanseRunStatus } from "../../cleanse/types";

export interface RpcCleanseOptions {
	request?: string;
	checker?: string;
	includeTests?: boolean;
	maxAgents?: number;
	model?: string;
}

/** An explicitly selected checker, custom request, or (neither) all detected checkers. */
export async function runRpcCleanse(
	{ checker, ...options }: RpcCleanseOptions,
	append: (line: string) => void,
	signal: AbortSignal,
): Promise<CleanseRunStatus> {
	signal.throwIfAborted();
	const write = (text: string) => {
		const line = text.trimEnd();
		if (line) append(line.slice(0, 2048));
		return true;
	};
	const board = createCleanseStatusBoard({ write }, { write });
	board.checkerStarted = ({ label }) => append(`Checking ${label}…`);
	const result = await runCleanse(
		{ ...options, all: checker === undefined },
		{
			board,
			print: write,
			printError: write,
			pickTarget: checker === undefined ? undefined : async checkers => {
				if (!checkers.some(item => item.id === checker)) throw new Error("This checker is no longer available.");
				return { kind: "checker", id: checker };
			},
		},
		signal,
	);
	return result.status;
}
