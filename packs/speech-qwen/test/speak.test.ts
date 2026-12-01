import { afterEach, describe, expect, test } from "bun:test";
import type { SpeakEntry, SpeakEvent, SpeakSession } from "@dimension/sdk/provider";
import { createQwenProvider } from "../src/index";
import type { VoiceFailureKind } from "../src/kit/failure";
import { synthesizeQwen } from "../src/speak";
import { audioEvent, type FakeApi, inputOf, jsonResponse, type RecordedRequest, sse, startFakeApi } from "./fake-api";
import { ACCOUNT, connectedAccount, context, PROVIDER_TEXT, rejection, TEST_KEY, transportFor } from "./support";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function serve(handler: (request: RecordedRequest, index: number) => Response | Promise<Response>): FakeApi {
	const api = startFakeApi(handler);
	cleanups.push(api.stop);
	return api;
}

const INPUT = { model: "qwen-audio-3.1-tts-flash", voice: "longanhuan_v3.1", text: "Hello there." };

function callTo(api: FakeApi, overrides: { signal?: AbortSignal; requestTimeoutMs?: number } = {}) {
	return {
		account: ACCOUNT,
		transport: transportFor(
			api.origin,
			overrides.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: overrides.requestTimeoutMs },
		),
		env: {},
		signal: overrides.signal ?? new AbortController().signal,
	};
}

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);

describe("the audio of a streamed answer", () => {
	test("chunks are joined in order, and events with no audio, comments and junk lines are skipped", async () => {
		const api = serve(() =>
			sse(
				[
					{ output: {}, request_id: "req-1" },
					audioEvent([1, 2, 3, 4]),
					{ output: { audio: { data: "" } }, request_id: "req-1" },
					{ code: "", message: "", output: {} },
					"this is not json",
					audioEvent([5, 6]),
					{ output: { finish_reason: "stop", audio: { data: "" } }, usage: { characters: 12 } },
				],
				"\r\n",
			),
		);

		expect(await synthesizeQwen(callTo(api), INPUT)).toEqual(bytes(1, 2, 3, 4, 5, 6));
	});

	test.each<[string, number[][], number[]]>([
		[
			"a sample split across two chunks is rejoined",
			[
				[1, 2, 3],
				[4, 5, 6],
			],
			[1, 2, 3, 4, 5, 6],
		],
		[
			"an odd total drops only the final stray byte",
			[
				[1, 2, 3],
				[4, 5],
			],
			[1, 2, 3, 4],
		],
		["an odd total after whole chunks drops the last byte", [[1, 2], [3, 4], [5]], [1, 2, 3, 4]],
		[
			"an even total is untouched",
			[
				[1, 2],
				[3, 4],
			],
			[1, 2, 3, 4],
		],
	])("%s", async (_name, chunks, expected) => {
		const api = serve(() => sse(chunks.map(audioEvent)));

		expect(await synthesizeQwen(callTo(api), INPUT)).toEqual(Uint8Array.from(expected));
	});

	test.each<[string, () => Response]>([
		["a stream with no audio events", () => sse([{ output: {}, request_id: "r" }])],
		["a stream whose audio is empty", () => sse([{ output: { audio: { data: "" } } }])],
		["a stream whose only audio is a single byte", () => sse([audioEvent([9])])],
		["an answer that is not an event stream", () => new Response("{}", { status: 200 })],
		["an empty answer", () => new Response("", { status: 200 })],
	])("%s is a protocol error, never silent success", async (_name, reply) => {
		const api = serve(reply);

		const error = await rejection(synthesizeQwen(callTo(api), INPUT));

		expect(error.kind).toBe("protocol");
		expect(error.status).toBeUndefined();
	});
});

describe("the request", () => {
	test("asks for a PCM event stream at 24 kHz, signed with the key", async () => {
		const api = serve(() => sse([audioEvent([1, 2])]));

		await synthesizeQwen(callTo(api), INPUT);

		const [request] = api.requests;
		expect(request?.method).toBe("POST");
		expect(request?.path).toBe("/api/v1/services/audio/tts/SpeechSynthesizer");
		expect(request?.headers.get("authorization")).toBe(`Bearer ${TEST_KEY}`);
		expect(request?.headers.get("x-dashscope-sse")).toBe("enable");
		expect(request?.headers.get("content-type")).toContain("application/json");
		expect(request?.body).toEqual({
			model: "qwen-audio-3.1-tts-flash",
			input: { text: "Hello there.", voice: "longanhuan_v3.1", format: "pcm", sample_rate: 24000 },
		});
	});

	test("a style instruction and a language hint ride along, and are left out when not given", async () => {
		const api = serve(() => sse([audioEvent([1, 2])]));

		await synthesizeQwen(callTo(api), { ...INPUT, instruction: "calm and slow", language: "en" });
		await synthesizeQwen(callTo(api), { ...INPUT, instruction: "", language: "" });

		const [styled, plain] = api.requests.map(inputOf);
		expect(styled?.instruction).toBe("calm and slow");
		expect(styled?.language_hints).toEqual(["en"]);
		expect(Object.keys(plain ?? {}).sort()).toEqual(["format", "sample_rate", "text", "voice"]);
	});
});

describe("failures", () => {
	test.each<[string, number, unknown, VoiceFailureKind, RegExp | undefined]>([
		["a rejected key", 401, { code: "InvalidApiKey", message: "Invalid API-key provided." }, "key", /InvalidApiKey/],
		["a denied account", 403, { code: "AccessDenied", message: "no access" }, "key", /AccessDenied/],
		["an unknown model", 404, { code: "ModelNotFound", message: "no such model" }, "not-offered", /ModelNotFound/],
		["a rate limit", 429, { code: "Throttling.RateQuota", message: "slow down" }, "busy", /Throttling/],
		[
			"an overdue account, whose code outranks a plain 400",
			400,
			{ code: "Arrearage", message: "overdue" },
			"busy",
			/Arrearage/,
		],
		["a bad parameter", 400, { code: "InvalidParameter", message: "unknown voice" }, "refused", /unknown voice/],
		["a server fault", 500, { code: "InternalError", message: "oops" }, "provider", /InternalError/],
		["an HTML error page", 503, "<html>Service Unavailable</html>", "provider", undefined],
		["an unexplained client error", 418, "teapot", "refused", undefined],
	])("%s fails with the matching kind and the status kept", async (_name, status, body, kind, detail) => {
		const api = serve(() => jsonResponse(status, body));

		const error = await rejection(synthesizeQwen(callTo(api), INPUT));

		expect(error.kind).toBe(kind);
		expect(error.status).toBe(status);
		if (detail === undefined) expect(error.detail).toBeUndefined();
		else expect(error.detail).toMatch(detail);
		expect(error.message).not.toContain("<html>");
	});

	test("the key is scrubbed from the detail, wherever the provider echoed it", async () => {
		const api = serve(() =>
			jsonResponse(401, { code: "InvalidApiKey", message: `Incorrect key ${TEST_KEY}; again ${TEST_KEY}.` }),
		);

		const error = await rejection(synthesizeQwen(callTo(api), INPUT));

		expect(error.detail).toContain("<key>");
		expect(error.detail).not.toContain(TEST_KEY);
		expect(error.message).not.toContain(TEST_KEY);
	});

	test.each<[string, string, VoiceFailureKind]>([
		["a rate limit", "Throttling.RateQuota", "busy"],
		["a rejected key", "InvalidApiKey", "key"],
		["an unknown model", "ModelNotFound", "not-offered"],
		["any other error code", "InvalidParameter", "refused"],
	])(
		"%s reported inside the stream fails the request as `%s`, discarding the audio before it",
		async (_name, code, kind) => {
			const api = serve(() => sse([audioEvent([1, 2, 3, 4]), { code, message: "reported in the stream" }]));

			const error = await rejection(synthesizeQwen(callTo(api), INPUT));

			expect(error.kind).toBe(kind);
			expect(error.detail).toContain(code);
		},
	);

	test("a service that cannot be reached is unreachable, with no status", async () => {
		const api = startFakeApi(() => sse([]));
		const call = callTo(api);
		api.stop();

		const error = await rejection(synthesizeQwen(call, INPUT));

		expect(error.kind).toBe("unreachable");
		expect(error.status).toBeUndefined();
	});

	test("a service that never answers times out", async () => {
		const api = serve(() => new Promise<Response>(() => {}));

		const error = await rejection(synthesizeQwen(callTo(api, { requestTimeoutMs: 60 }), INPUT));

		expect(error.kind).toBe("timeout");
	});

	test("aborting the request is `cancelled`, not a timeout or an outage", async () => {
		const abort = new AbortController();
		const api = serve(() => new Promise<Response>(() => {}));
		const pending = rejection(synthesizeQwen(callTo(api, { signal: abort.signal }), INPUT));

		abort.abort();

		expect((await pending).kind).toBe("cancelled");
	});
});

describe("speaking through the provider", () => {
	const ENTRY: SpeakEntry = { model: "qwen-audio-3.1-tts-flash", voice: "longanhuan_v3.1" };

	async function open(api: FakeApi, entry: SpeakEntry = ENTRY): Promise<SpeakSession> {
		const provider = createQwenProvider({ account: connectedAccount, transport: transportFor(api.origin) });
		const session = await provider.openSpeak!(context(), entry, {
			signal: new AbortController().signal,
			audioTags: false,
		});
		cleanups.push(() => session.close());
		return session;
	}

	async function until(session: SpeakSession, done: (event: SpeakEvent) => boolean): Promise<SpeakEvent[]> {
		const events: SpeakEvent[] = [];
		for await (const event of session.events) {
			events.push(event);
			if (done(event)) break;
		}
		return events;
	}

	const finished = (event: SpeakEvent): boolean => event.t === "end" || event.t === "error";
	const audioOf = (events: readonly SpeakEvent[]): number[] =>
		events.flatMap(event => (event.t === "audio" ? [...event.pcm] : []));

	test("a reply is voiced as the audio the service streamed, then ends", async () => {
		const api = serve(() => sse([audioEvent([1, 0, 2, 0]), audioEvent([3, 0])]));
		const session = await open(api);

		session.push("Hello there.");
		session.flush();
		const events = await until(session, finished);

		expect(audioOf(events)).toEqual([1, 0, 2, 0, 3, 0]);
		expect(events.at(-1)).toEqual({ t: "end" });
		expect(session.sampleRate).toBe(24_000);
	});

	test("a reply longer than the service accepts is cut at sentence ends, in order, losing no words", async () => {
		const sentences = Array.from({ length: 220 }, (_, i) => `Sentence number ${i} is right here.`);
		const original = sentences.join(" ");
		const api = serve(request => {
			const length = String(inputOf(request).text).length;
			return sse([audioEvent([length & 0xff, length >> 8])]);
		});
		const session = await open(api);

		session.push(original);
		session.flush();
		const events = await until(session, finished);

		const texts = api.requests
			.map(request => String(inputOf(request).text))
			.sort((a, b) => original.indexOf(a) - original.indexOf(b));
		expect(texts.length).toBeGreaterThan(2);
		expect(Math.max(...texts.map(text => text.length))).toBeLessThanOrEqual(2_000);
		expect(texts.join(" ")).toBe(original);
		expect(audioOf(events)).toEqual(texts.flatMap(text => [text.length & 0xff, text.length >> 8]));
	});

	test.each<[string, Record<string, unknown>, string | undefined]>([
		["instruction", { instruction: "whisper" }, "whisper"],
		["style, when there is no instruction", { style: "cheerful" }, "cheerful"],
		["instruction over style", { instruction: "whisper", style: "cheerful" }, "whisper"],
		["style, when the instruction is blank", { instruction: "   ", style: "cheerful" }, "cheerful"],
		["nothing, when both are blank", { instruction: " ", style: "" }, undefined],
	])("the spoken style comes from %s", async (_name, options, expected) => {
		const api = serve(() => sse([audioEvent([1, 0])]));
		const session = await open(api, { ...ENTRY, options });

		session.push("Hello there.");
		session.flush();
		await until(session, finished);

		const input = inputOf(api.requests[0]!);
		expect(input.instruction).toBe(expected);
		if (expected === undefined) expect(Object.hasOwn(input, "instruction")).toBe(false);
	});

	test("a language option is sent as a hint, trimmed", async () => {
		const api = serve(() => sse([audioEvent([1, 0])]));
		const session = await open(api, { ...ENTRY, options: { language: " fr " } });

		session.push("Bonjour.");
		session.flush();
		await until(session, finished);

		expect(inputOf(api.requests[0]!).language_hints).toEqual(["fr"]);
	});

	test("a rejected key reaches the listener as one plain sentence with no key and no raw provider text", async () => {
		const api = serve(() => jsonResponse(401, { code: "InvalidApiKey", message: `${PROVIDER_TEXT} ${TEST_KEY}` }));
		const session = await open(api);

		session.push("Hello there.");
		session.flush();
		const events = await until(session, finished);

		const failure = events.find(event => event.t === "error");
		if (failure?.t !== "error") throw new Error("expected an error event");
		expect(failure.message).toContain("did not accept the connected API key");
		expect(failure.message).not.toContain(TEST_KEY);
		expect(events.some(event => event.t === "audio")).toBe(false);
	});
});
