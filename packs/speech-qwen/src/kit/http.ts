import { scrubSecret, VoiceFailure, type VoiceFailureKind } from "./failure";
import { proxyFor } from "./proxy";

type Env = Readonly<Record<string, string | undefined>>;

export type FailureClassifier = (
	status: number,
	body: unknown,
) => { readonly kind: VoiceFailureKind; readonly detail?: string };

export interface VoiceRequest {
	readonly vendor: string;
	readonly url: string;
	readonly method: "GET" | "POST";
	readonly headers: Readonly<Record<string, string>>;
	readonly body?: unknown;
	readonly secret: string;
	readonly timeoutMs: number;
	readonly signal: AbortSignal;
	readonly env: Env;
	readonly classify: FailureClassifier;
	readonly fetch?: typeof fetch;
}

const ERROR_BODY_BYTES = 4_096;

function parseJsonText(text: string): unknown {
	try {
		return text === "" ? undefined : JSON.parse(text);
	} catch {
		return text;
	}
}

async function readErrorBody(response: Response): Promise<unknown> {
	try {
		const bytes = new Uint8Array(await response.arrayBuffer());
		return parseJsonText(new TextDecoder().decode(bytes.subarray(0, ERROR_BODY_BYTES)));
	} catch {
		return undefined;
	}
}

function abortFailure(vendor: string, signal: AbortSignal, timeout: AbortSignal): VoiceFailure | undefined {
	if (signal.aborted) return new VoiceFailure(vendor, "cancelled");
	if (timeout.aborted) return new VoiceFailure(vendor, "timeout");
	return undefined;
}

function requestInit(request: VoiceRequest, signal: AbortSignal): RequestInit & { proxy?: string } {
	const proxy = proxyFor(request.url, request.env);
	const init: RequestInit & { proxy?: string } = {
		method: request.method,
		headers: request.headers,
		signal,
		redirect: "manual",
	};
	if (request.body !== undefined) {
		init.headers = { ...request.headers, "Content-Type": "application/json" };
		init.body = JSON.stringify(request.body);
	}
	if (proxy) init.proxy = proxy;
	return init;
}

export async function requestVoice<T>(request: VoiceRequest, readBody: (response: Response) => Promise<T>): Promise<T> {
	const { vendor, signal, secret } = request;
	const timeout = AbortSignal.timeout(request.timeoutMs);
	let response: Response;
	try {
		response = await (request.fetch ?? fetch)(request.url, requestInit(request, AbortSignal.any([signal, timeout])));
	} catch (error) {
		const detail = scrubSecret(error instanceof Error ? error.message : String(error), secret);
		throw abortFailure(vendor, signal, timeout) ?? new VoiceFailure(vendor, "unreachable", { detail });
	}
	if (response.status >= 300 && response.status < 400) {
		throw new VoiceFailure(vendor, "protocol", {
			status: response.status,
			detail: "It answered with a redirect, which is refused so the key is never sent elsewhere.",
		});
	}
	if (!response.ok) {
		const verdict = request.classify(response.status, await readErrorBody(response));
		const detail = verdict.detail === undefined ? undefined : scrubSecret(verdict.detail, secret);
		throw new VoiceFailure(vendor, verdict.kind, { status: response.status, ...(detail ? { detail } : {}) });
	}
	try {
		return await readBody(response);
	} catch (error) {
		if (error instanceof VoiceFailure) throw error;
		throw abortFailure(vendor, signal, timeout) ?? new VoiceFailure(vendor, "protocol");
	}
}

export function requestVoiceJson(request: VoiceRequest): Promise<unknown> {
	return requestVoice(request, response => response.json());
}
