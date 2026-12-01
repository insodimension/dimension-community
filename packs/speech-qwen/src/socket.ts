import { type QwenAccount, workspaceHost } from "./account";
import { QwenError } from "./failure";
import { scrubSecret, type VoiceFailureKind } from "./kit/failure";
import { proxyFor } from "./kit/proxy";
import { connectSocket, pause, type SocketFailure } from "./kit/socket";

type Env = Readonly<Record<string, string | undefined>>;

export interface QwenTransport {
	readonly connectTimeoutMs: number;
	readonly connectAttempts: number;
	readonly probeTimeoutMs: number;
	readonly requestTimeoutMs: number;
	backoffMs(attempt: number): number;
	readonly origin?: (account: QwenAccount, scheme: "https" | "wss") => string;
}

export const DEFAULT_TRANSPORT: QwenTransport = {
	connectTimeoutMs: 15_000,
	connectAttempts: 2,
	probeTimeoutMs: 5_000,
	requestTimeoutMs: 60_000,
	backoffMs: attempt => 250 * 2 ** attempt,
};

export function originOf(transport: QwenTransport, account: QwenAccount, scheme: "https" | "wss"): string {
	return transport.origin?.(account, scheme) ?? `${scheme}://${workspaceHost(account)}`;
}

export function requestHeaders(account: QwenAccount, env: Env): Record<string, string> {
	const version = env.INSO_PRODUCT_VERSION?.trim();
	return {
		Authorization: `Bearer ${account.key}`,
		"User-Agent": version ? `Dimension/${version}` : "Dimension",
	};
}

export interface QwenCall {
	readonly account: QwenAccount;
	readonly transport: QwenTransport;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly signal: AbortSignal;
	readonly fetch?: typeof fetch;
}

export interface QwenSocketOptions {
	readonly transport: QwenTransport;
	readonly account: QwenAccount;
	readonly env: Env;
	readonly path: string;
	readonly subject: string;
	readonly signal: AbortSignal;
	onFrame(frame: string): void;
	onClose(code: number, reason: string): void;
}

class SocketFailureError extends Error {
	constructor(
		message: string,
		readonly failure: SocketFailure,
	) {
		super(message);
	}
}

async function probeStatus(options: QwenSocketOptions, headers: Record<string, string>): Promise<number | undefined> {
	const url = `${originOf(options.transport, options.account, "https")}${options.path}`;
	const proxy = proxyFor(url, options.env);
	try {
		const response = await fetch(url, {
			method: "GET",
			headers,
			redirect: "manual",
			signal: AbortSignal.any([options.signal, AbortSignal.timeout(options.transport.probeTimeoutMs)]),
			...(proxy ? { proxy } : {}),
		});
		await response.body?.cancel();
		const { status } = response;
		return status === 401 || status === 403 || status === 404 || status === 429 || status >= 500 ? status : undefined;
	} catch {
		return undefined;
	}
}

async function describe(
	failure: SocketFailure,
	options: QwenSocketOptions,
	headers: Record<string, string>,
): Promise<QwenError> {
	switch (failure.kind) {
		case "cancelled":
			return new QwenError("cancelled");
		case "timeout":
			return new QwenError("timeout");
		case "unreachable":
			return new QwenError("unreachable");
		case "closed":
			return new QwenError("refused", { detail: `The connection closed before it opened (${failure.code}).` });
		case "rejected": {
			const status = await probeStatus(options, headers);
			if (status === 401 || status === 403) return new QwenError("key", { status });
			if (status === 404)
				return new QwenError("not-offered", { status, detail: "Check the workspace ID and its region." });
			if (status === 429) return new QwenError("busy", { status });
			if (status !== undefined) return new QwenError("provider", { status });
			return new QwenError("refused", { detail: "Check the key, the workspace ID and their region." });
		}
	}
}

const FINAL_REFUSALS: Partial<Record<VoiceFailureKind, true>> = { cancelled: true, key: true, "not-offered": true };

export async function connectQwen(options: QwenSocketOptions): Promise<WebSocket> {
	const { account, env, signal, transport } = options;
	const url = `${originOf(transport, account, "wss")}${options.path}`;
	const headers = requestHeaders(account, env);
	let last = new QwenError("unreachable");
	for (let attempt = 0; attempt < transport.connectAttempts && !signal.aborted; attempt++) {
		try {
			return await connectSocket({
				url,
				headers,
				proxy: proxyFor(url, env),
				attempts: 1,
				connectTimeoutMs: transport.connectTimeoutMs,
				backoffMs: transport.backoffMs,
				signal,
				subject: options.subject,
				fail: (message, failure) => new SocketFailureError(scrubSecret(message, account.key), failure),
				onFrame: options.onFrame,
				onClose: options.onClose,
			});
		} catch (error) {
			last =
				error instanceof SocketFailureError
					? await describe(error.failure, options, headers)
					: new QwenError("unreachable");
			if (signal.aborted || FINAL_REFUSALS[last.kind]) break;
			if (attempt + 1 < transport.connectAttempts) await pause(transport.backoffMs(attempt), signal);
		}
	}
	throw signal.aborted ? new QwenError("cancelled") : last;
}
