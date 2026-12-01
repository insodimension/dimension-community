export type SocketFailure =
	| { readonly kind: "cancelled" }
	| { readonly kind: "timeout" }
	| { readonly kind: "unreachable" }
	| { readonly kind: "rejected" }
	| { readonly kind: "closed"; readonly code: number };

export interface SocketOptions {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly proxy: string | undefined;
	readonly attempts: number;
	readonly connectTimeoutMs: number;
	backoffMs(attempt: number): number;
	readonly signal: AbortSignal;
	readonly subject: string;
	fail(message: string, failure: SocketFailure): Error;
	onFrame(frame: string): void;
	onClose(code: number, reason: string): void;
}

const HANDSHAKE_REJECTED = 1002;
const UNREACHABLE = 1006;

function openOnce(options: SocketOptions): Promise<WebSocket> {
	const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
	const socket = new WebSocket(options.url, {
		headers: options.headers,
		...(options.proxy ? { proxy: options.proxy } : {}),
	});
	let opened = false;
	let settled = false;
	const settle = (outcome: () => void): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		options.signal.removeEventListener("abort", onAbort);
		outcome();
	};
	const onAbort = (): void => {
		socket.close(1000, "aborted");
		settle(() => reject(options.fail(`${options.subject} connection was cancelled`, { kind: "cancelled" })));
	};
	const timer = setTimeout(() => {
		socket.close(1000, "connect timeout");
		settle(() => reject(options.fail(`${options.subject} connection timed out`, { kind: "timeout" })));
	}, options.connectTimeoutMs);
	options.signal.addEventListener("abort", onAbort, { once: true });
	socket.onopen = () => {
		if (settled) {
			socket.close(1000, "stale");
			return;
		}
		opened = true;
		settle(() => resolve(socket));
	};
	socket.onmessage = event => {
		if (typeof event.data === "string") options.onFrame(event.data);
	};
	let errorDetail: string | undefined;
	socket.onerror = event => {
		if (opened) return;
		errorDetail = event instanceof ErrorEvent && event.message ? `: ${event.message}` : "";
	};
	socket.onclose = event => {
		if (opened) {
			options.onClose(event.code, event.reason);
			return;
		}
		const failure: SocketFailure =
			event.code === HANDSHAKE_REJECTED
				? { kind: "rejected" }
				: event.code === UNREACHABLE
					? { kind: "unreachable" }
					: { kind: "closed", code: event.code };
		const message =
			errorDetail === undefined
				? `${options.subject} closed before connecting (${event.code})`
				: `${options.subject} connection failed${errorDetail}`;
		settle(() => reject(options.fail(message, failure)));
	};
	return promise;
}

export function pause(ms: number, signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const done = (): void => {
		clearTimeout(timer);
		signal.removeEventListener("abort", done);
		resolve();
	};
	const timer = setTimeout(done, ms);
	signal.addEventListener("abort", done, { once: true });
	return promise;
}

export async function connectSocket(options: SocketOptions): Promise<WebSocket> {
	let failure: Error | undefined;
	for (let attempt = 0; attempt < options.attempts && !options.signal.aborted; attempt++) {
		try {
			return await openOnce(options);
		} catch (error) {
			failure = error instanceof Error ? error : options.fail(String(error), { kind: "unreachable" });
			if (options.signal.aborted) break;
			if (attempt + 1 < options.attempts) await pause(options.backoffMs(attempt), options.signal);
		}
	}
	if (failure !== undefined) throw failure;
	throw options.signal.aborted
		? options.fail(`${options.subject} connection was cancelled`, { kind: "cancelled" })
		: options.fail(`${options.subject} connection failed`, { kind: "unreachable" });
}
