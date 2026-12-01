import { isRecord } from "../src/kit/guards";

export interface RecordedRequest {
	readonly method: string;
	readonly path: string;
	readonly headers: Headers;
	readonly body: unknown;
}

export interface FakeApi {
	readonly origin: string;
	readonly requests: RecordedRequest[];
	stop(): void;
}

export function startFakeApi(
	handler: (request: RecordedRequest, index: number) => Response | Promise<Response>,
): FakeApi {
	const requests: RecordedRequest[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const text = await request.text();
			let body: unknown;
			try {
				body = JSON.parse(text);
			} catch {
				body = text;
			}
			const recorded: RecordedRequest = {
				method: request.method,
				path: new URL(request.url).pathname,
				headers: request.headers,
				body,
			};
			requests.push(recorded);
			return handler(recorded, requests.length - 1);
		},
	});
	return { origin: `http://127.0.0.1:${server.port}`, requests, stop: () => void server.stop(true) };
}

export function sse(events: readonly (object | string)[], eol: "\n" | "\r\n" = "\n"): Response {
	const blocks = events.map((event, index) => {
		const data = typeof event === "string" ? event : JSON.stringify(event);
		return [`id:${index + 1}`, "event:result", ":HTTP_STATUS/200", `data:${data}`].join(eol);
	});
	return new Response(`${blocks.join(`${eol}${eol}`)}${eol}${eol}`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

export function audioEvent(bytes: readonly number[]): object {
	return { output: { audio: { data: Buffer.from(bytes).toString("base64") } }, request_id: "req-1" };
}

export function jsonResponse(status: number, body: unknown): Response {
	return new Response(typeof body === "string" ? body : JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

export function bodyOf(request: RecordedRequest): Record<string, unknown> {
	if (!isRecord(request.body)) throw new Error("the request body was not a JSON object");
	return request.body;
}

export function inputOf(request: RecordedRequest): Record<string, unknown> {
	const input = bodyOf(request).input;
	if (!isRecord(input)) throw new Error("the request body had no input object");
	return input;
}
