import type { SpeechProviderContext } from "@dimension/sdk/provider";
import type { AccountRead, QwenAccount } from "../src/account";
import { QwenError } from "../src/failure";
import { VoiceFailure } from "../src/kit/failure";
import type { LiveTuning } from "../src/live/session";
import type { QwenTransport } from "../src/socket";

export const TEST_KEY = "sk-qwen-test-key-0123456789";
export const PROVIDER_TEXT = "SECRET-PROVIDER-TEXT";

export const ACCOUNT: QwenAccount = { key: TEST_KEY, workspaceId: "ws-test", region: "ap-southeast-1" };

export const connectedAccount = async (): Promise<AccountRead> => ({ ok: true, account: ACCOUNT });
export const accountWithoutKey = async (): Promise<AccountRead> => ({ ok: false, missing: "key" });
export const accountWithoutWorkspace = async (): Promise<AccountRead> => ({ ok: false, missing: "workspace" });

export async function rejection(work: Promise<unknown>): Promise<VoiceFailure> {
	try {
		await work;
	} catch (error) {
		if (error instanceof VoiceFailure) return error;
		throw error;
	}
	throw new Error("expected the call to reject");
}

export async function qwenRejection(work: Promise<unknown>): Promise<QwenError> {
	const failure = await rejection(work);
	if (failure instanceof QwenError) return failure;
	throw failure;
}

export function context(env: Record<string, string | undefined> = {}): SpeechProviderContext {
	return {
		home: "/engine-home",
		cwd: "/work",
		env,
		settings: { get: () => undefined },
		credentials: {
			async withAccess() {
				throw new Error("no login");
			},
			async apiKey() {
				throw new Error("no key door");
			},
		},
	};
}

export function transportFor(origin: string, overrides: Partial<QwenTransport> = {}): QwenTransport {
	const url = new URL(origin);
	return {
		connectTimeoutMs: 2_000,
		connectAttempts: 2,
		probeTimeoutMs: 1_000,
		requestTimeoutMs: 2_000,
		backoffMs: () => 5,
		origin: (_account, scheme) => `${scheme === "wss" ? "ws" : "http"}://${url.host}`,
		...overrides,
	};
}

export const TUNING: LiveTuning = {
	startTimeoutMs: 1_000,
	closeGraceMs: 60,
	turnGapMs: 1_500,
	turnIdleMs: 60,
	appendChunkBytes: 40,
	taskCapChars: 2_000,
};

export class Watch {
	readonly #waiters = new Set<() => void>();

	notify(): void {
		for (const wake of [...this.#waiters]) wake();
	}

	async until(predicate: () => boolean, what: string): Promise<void> {
		const failure = AbortSignal.timeout(4_000);
		while (!predicate()) {
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const onFailure = (): void => reject(new Error(`timed out waiting for ${what}`));
			failure.addEventListener("abort", onFailure, { once: true });
			this.#waiters.add(resolve);
			try {
				await promise;
			} finally {
				this.#waiters.delete(resolve);
				failure.removeEventListener("abort", onFailure);
			}
		}
	}
}

export function settle(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}
