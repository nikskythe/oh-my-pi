import { generateEphemeralSecretId } from "../../secrets/id";
import type { AgentSession } from "../../session/agent-session";

export interface RpcSessionSecretsParams {
	op: "list" | "add" | "remove";
	value?: string;
	secretId?: string;
}

export interface RpcSessionSecretRef {
	id: string;
	n: number;
}

export interface RpcSessionSecretsResult {
	secrets: RpcSessionSecretRef[];
	added?: RpcSessionSecretRef;
	removed?: boolean;
}

/** Only opaque references and display numbers leave the session. */
export async function handleRpcSessionSecrets(
	session: Pick<AgentSession, "obfuscator" | "registerNamedSecret" | "sessionManager" | "isSessionTransitioning">,
	params: RpcSessionSecretsParams,
): Promise<RpcSessionSecretsResult> {
	if (session.isSessionTransitioning) throw new Error("The active session is changing.");
	let added: RpcSessionSecretRef | undefined;
	let removed: boolean | undefined;
	switch (params.op) {
		case "list":
			break;
		case "add": {
			if (typeof params.value !== "string" || !params.value.length)
				throw new Error("A secret value cannot be empty.");
			const sessionId = session.sessionManager.getSessionId();
			let id: string;
			do {
				id = generateEphemeralSecretId();
			} while (session.obfuscator?.hasNamedSecret(id));
			try {
				const { n } = await session.registerNamedSecret(id, params.value, { ephemeral: true });
				if (n === undefined) throw new Error();
				added = { id, n };
			} catch {
				throw new Error("Could not register a session-only secret. Check that secret protection is enabled.");
			}
			if (session.isSessionTransitioning || session.sessionManager.getSessionId() !== sessionId) {
				throw new Error("The active session changed.");
			}
			break;
		}
		case "remove": {
			if (typeof params.secretId !== "string" || !params.secretId) throw new Error("A secret ID is required.");
			const obfuscator = session.obfuscator;
			removed =
				obfuscator?.describeNamedSecret(params.secretId)?.ephemeral === true &&
				obfuscator.removeNamedSecret(params.secretId);
			break;
		}
		default:
			throw new Error("Unknown session secret operation.");
	}
	const secrets: RpcSessionSecretRef[] = [];
	for (const info of session.obfuscator?.namedSecretInfo() ?? []) {
		if (info.ephemeral && info.id && info.n !== undefined) secrets.push({ id: info.id, n: info.n });
	}
	return { secrets, added, removed };
}
