import { afterEach, describe, expect, test } from "bun:test";
import type { ConverseEntry, ConverseEvent, ConverseSession } from "@dimension/sdk/provider";
import { createQwenProvider } from "../src/index";
import type { VoiceFailureKind } from "../src/kit/failure";
import type { LiveTuning } from "../src/live/session";
import type { QwenTransport } from "../src/socket";
import { type FakeLive, startFakeLive } from "./fake-live";
import {
	accountWithoutKey,
	accountWithoutWorkspace,
	connectedAccount,
	context,
	PROVIDER_TEXT,
	qwenRejection,
	TEST_KEY,
	TUNING,
	transportFor,
	Watch,
} from "./support";

class EventLog {
	readonly events: ConverseEvent[] = [];
	readonly #watch = new Watch();

	constructor(source: AsyncIterable<ConverseEvent>) {
		void (async () => {
			for await (const event of source) {
				this.events.push(event);
				this.#watch.notify();
			}
		})();
	}

	until(predicate: (events: readonly ConverseEvent[]) => boolean, what: string): Promise<void> {
		return this.#watch.until(() => predicate(this.events), what);
	}
}

const fakes: FakeLive[] = [];
const sessions: ConverseSession[] = [];

afterEach(() => {
	for (const session of sessions.splice(0)) session.close();
	for (const fake of fakes.splice(0)) fake.stop();
});

function fake(): FakeLive {
	const started = startFakeLive();
	fakes.push(started);
	return started;
}

interface OpenOverrides {
	readonly entry?: ConverseEntry;
	readonly signal?: AbortSignal;
	readonly tuning?: Partial<LiveTuning>;
	readonly instructions?: string;
	readonly account?: typeof connectedAccount;
	readonly transport?: Partial<QwenTransport>;
}

function open(service: FakeLive, overrides: OpenOverrides = {}): Promise<ConverseSession> {
	const provider = createQwenProvider({
		account: overrides.account ?? connectedAccount,
		transport: transportFor(service.origin, overrides.transport),
		live: { ...TUNING, ...overrides.tuning },
	});
	return provider.openConverse!(context(), overrides.entry ?? { model: "qwen-audio-3.1-live", voice: "wanfeng" }, {
		signal: overrides.signal ?? new AbortController().signal,
		instructions: overrides.instructions ?? "INSTRUCTIONS",
		agentName: "Dimension",
		sessionId: "session-1",
	});
}

async function connected(
	service: FakeLive,
	overrides: OpenOverrides = {},
): Promise<{ session: ConverseSession; log: EventLog }> {
	const session = await open(service, overrides);
	sessions.push(session);
	return { session, log: new EventLog(session.events) };
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
const ramp = (length: number): Uint8Array => Uint8Array.from({ length }, (_, i) => i % 251);

const transcriptFrame = (role: "user" | "assistant", delta: string, startMs: number, endMs: number): object => ({
	type: `session.${role === "user" ? "input" : "output"}_transcript.delta`,
	event_id: "evt_t",
	delta,
	start_ms: startMs,
	end_ms: endMs,
});
const audioDelta = (bytes: Uint8Array): object => ({
	type: "session.output_audio.delta",
	event_id: "evt_a",
	delta: b64(bytes),
});
const closedFrame = (reason: string): object => ({
	type: "session.closed",
	event_id: "evt_closed",
	reason,
	session: { id: "sess_test" },
});

interface DelegationFrame {
	readonly eventId: string;
	readonly id: string;
	readonly summary?: string;
	readonly messages?: readonly { readonly role: string; readonly content: string }[];
	readonly supplements?: readonly string[];
}

function delegationFrame(frame: DelegationFrame): object {
	return {
		type: "session.delegation.created",
		event_id: frame.eventId,
		offset_ms: 1_000,
		delegation_id: frame.id,
		task_id: frame.id,
		summary: frame.summary ?? "",
		context: { summary: "", messages: frame.messages ?? [], incomplete: false, truncated: false },
		supplements: (frame.supplements ?? []).map(summary => ({ summary, context: { summary: "", messages: [] } })),
	};
}

const ofType = <T extends ConverseEvent["t"]>(
	events: readonly ConverseEvent[],
	type: T,
): Extract<ConverseEvent, { t: T }>[] =>
	events.filter((event): event is Extract<ConverseEvent, { t: T }> => event.t === type);
const phases = (events: readonly ConverseEvent[]): string[] => ofType(events, "phase").map(event => event.phase);
const hasEnded = (events: readonly ConverseEvent[]): boolean => events.some(event => event.t === "end");
const closedTurns = (events: readonly ConverseEvent[]): number =>
	ofType(events, "transcript").filter(event => event.final).length;

function wireAudio(service: FakeLive): Uint8Array {
	const parts = service
		.framesOfType("session.input_audio.append")
		.map(frame => new Uint8Array(Buffer.from(String(frame.audio), "base64")));
	const all = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		all.set(part, offset);
		offset += part.length;
	}
	return all;
}

describe("opening a call", () => {
	test.each<[string, string, Record<string, unknown>]>([
		[
			"the live model is a full-duplex call on the realtime preview voice",
			"qwen-audio-3.1-live",
			{ model: "qwen-audio-4.0-realtime-preview", turn_detection: { type: "duplex" } },
		],
		[
			"the flash model is turn-taking, with no turn detection configured",
			"qwen-audio-3.1-realtime-flash",
			{ model: "qwen-audio-3.1-realtime-flash" },
		],
	])("%s", async (_name, model, expected) => {
		const service = fake();

		await connected(service, { entry: { model, voice: "wanfeng" }, instructions: "BE BRIEF" });

		expect(service.received[0]).toEqual({
			type: "session.update",
			event_id: expect.any(String),
			session: {
				modalities: ["text", "audio"],
				instructions: "BE BRIEF",
				voice: "wanfeng",
				delegation: { type: "client" },
				...expected,
			},
		});
	});

	test("dials the live endpoint signed in with the connected key, whichever voice model the call uses", async () => {
		const service = fake();

		await connected(service, { entry: { model: "qwen-audio-3.1-realtime-flash" } });

		expect(service.upgrades).toHaveLength(1);
		expect(service.upgrades[0]?.path).toBe("/api-ws/v1/live");
		expect(service.upgrades[0]?.search).toBe("?model=qwen-audio-3.1-live");
		expect(service.upgrades[0]?.headers.get("authorization")).toBe(`Bearer ${TEST_KEY}`);
	});

	test("the call starts on session.updated alone: everything the service says before it is ignored", async () => {
		const service = fake();
		service.answerUpdate(null);
		const opening = open(service);
		await service.until(() => service.framesOfType("session.update").length === 1, "the session update");

		service.send({ type: "session.created", event_id: "evt_created", session: { id: "sess_test" } });
		service.send(transcriptFrame("user", "too early", 0, 100));
		service.send(audioDelta(ramp(40)));
		service.send(delegationFrame({ eventId: "evt_d", id: "task_early", summary: "too early" }));
		service.send({ type: "session.input_audio.muted", event_id: "evt_m" });
		service.send({
			type: "error",
			event_id: "evt_e",
			error: { type: "server_error", code: "internal_error", message: "later" },
		});

		const error = await qwenRejection(opening);
		expect(error.kind).toBe("provider");
	});

	test("session.updated starts the call, which then shows it is listening", async () => {
		const service = fake();
		service.answerUpdate(null);
		const opening = open(service);
		await service.until(() => service.framesOfType("session.update").length === 1, "the session update");

		service.send({ type: "session.updated", event_id: "evt_updated", session: { id: "sess_test" } });
		const session = await opening;
		sessions.push(session);
		const log = new EventLog(session.events);
		await log.until(events => phases(events).includes("listening"), "the call to start listening");

		expect(phases(log.events)).toEqual(["connecting", "listening"]);
	});

	test.each<[number, VoiceFailureKind]>([
		[401, "key"],
		[403, "key"],
		[404, "not-offered"],
		[429, "busy"],
		[503, "provider"],
	])(
		"a refused connection (%i) rejects as `%s` with the status kept for the engine to read, and shows none of the provider's text",
		async (status, kind) => {
			const service = fake();
			service.refuse(status);

			const error = await qwenRejection(open(service));

			expect(error.kind).toBe(kind);
			expect(error.status).toBe(status);
			expect(error.unreachable).toBe(false);
			expect(error.message).not.toContain(PROVIDER_TEXT);
			expect(error.message).not.toContain(TEST_KEY);
		},
	);

	test("a refusal with a status nobody classifies still rejects as refused, pointing at the key and workspace", async () => {
		const service = fake();
		service.refuse(400);

		const error = await qwenRejection(open(service));

		expect(error.kind).toBe("refused");
		expect(error.status).toBeUndefined();
		expect(error.message).toMatch(/workspace/i);
		expect(error.message).not.toContain(PROVIDER_TEXT);
	});

	test("a service that cannot be reached is `unreachable`, with no status", async () => {
		const service = fake();
		service.stop();

		const error = await qwenRejection(open(service));

		expect(error.kind).toBe("unreachable");
		expect(error.unreachable).toBe(true);
		expect(error.status).toBeUndefined();
	});

	test.each<[string, VoiceFailureKind, number | undefined, string, string]>([
		["a rejected key", "key", 401, "invalid_request_error", "InvalidApiKey"],
		["a rate limit", "busy", 429, "invalid_request_error", "Throttling.RateQuota"],
		["an unknown model", "not-offered", 404, "invalid_request_error", "ModelNotFound"],
		["a server fault", "provider", 500, "server_error", "internal_error"],
		["a bad configuration", "refused", undefined, "invalid_request_error", "invalid_session_configuration"],
	])(
		"%s reported instead of session.updated rejects as `%s`, carries status %p for the engine to read, and hangs up",
		async (_name, kind, status, type, code) => {
			const service = fake();
			service.answerUpdate({
				type: "error",
				event_id: "evt_e",
				error: { type, code, message: "Invalid session configuration" },
			});

			const error = await qwenRejection(open(service));

			expect(error.kind).toBe(kind);
			expect(error.detail).toContain(code);
			expect(error.status).toBe(status);
			expect(error.unreachable).toBe(false);
			await service.until(() => service.closes.length === 1, "the socket to close");
		},
	);

	test("the service hanging up before the session starts rejects as unreachable and says so", async () => {
		const service = fake();
		service.hangUpOnUpdate(1011, "bye");

		const error = await qwenRejection(open(service));

		expect(error.kind).toBe("unreachable");
		expect(error.unreachable).toBe(true);
		expect(error.message).toMatch(/before the session started/);
	});

	test("session.closed before the session starts rejects as unreachable and names why", async () => {
		const service = fake();
		service.answerUpdate(closedFrame("content"));

		const error = await qwenRejection(open(service));

		expect(error.kind).toBe("unreachable");
		expect(error.unreachable).toBe(true);
		expect(error.message).toContain("content");
		await service.until(() => service.closes.length === 1, "the socket to close");
	});

	test("an error reported before the session starts never carries the key, even when the service echoes it", async () => {
		const service = fake();
		service.answerUpdate({
			type: "error",
			event_id: "evt_e",
			error: { type: "invalid_request_error", code: "InvalidApiKey", message: `Incorrect key ${TEST_KEY}.` },
		});

		const error = await qwenRejection(open(service));

		expect(error.kind).toBe("key");
		expect(error.detail).toContain("<key>");
		expect(error.message).not.toContain(TEST_KEY);
	});

	test("a call that never starts times out as unreachable and hangs up", async () => {
		const service = fake();
		service.answerUpdate(null);

		const error = await qwenRejection(open(service, { tuning: { startTimeoutMs: 80 } }));

		expect(error.kind).toBe("timeout");
		expect(error.unreachable).toBe(true);
		await service.until(() => service.closes.length === 1, "the socket to close");
	});

	test("aborting while the call opens rejects as cancelled and leaves no socket behind", async () => {
		const service = fake();
		service.answerUpdate(null);
		const abort = new AbortController();
		const opening = qwenRejection(open(service, { signal: abort.signal }));
		await service.until(() => service.framesOfType("session.update").length === 1, "the session update");

		abort.abort();

		expect((await opening).kind).toBe("cancelled");
		await service.until(() => service.closes.length === 1, "the socket to close");
	});

	test("aborting while it waits to retry a failed dial rejects as cancelled at once, not after the wait", async () => {
		const service = fake();
		service.stop();
		const abort = new AbortController();
		const waiting = Promise.withResolvers<void>();
		const opening = qwenRejection(
			open(service, {
				signal: abort.signal,
				transport: {
					backoffMs: () => {
						waiting.resolve();
						return 60_000;
					},
				},
			}),
		);
		await waiting.promise;

		abort.abort();

		expect((await opening).kind).toBe("cancelled");
	});

	test("a signal that is already aborted rejects as cancelled before anything is dialled", async () => {
		const service = fake();
		const abort = new AbortController();
		abort.abort();

		const error = await qwenRejection(open(service, { signal: abort.signal }));

		expect(error.kind).toBe("cancelled");
		expect(service.upgrades).toEqual([]);
	});

	test("without a key the call rejects before anything is dialled, with the no-key code the engine reads as a missing sign-in", async () => {
		const service = fake();

		const error = await qwenRejection(open(service, { account: accountWithoutKey }));

		expect(error.code).toBe("no-key");
		expect(error.message).toMatch(/key/i);
		expect(service.upgrades).toEqual([]);
	});

	test("without a workspace ID the call is refused before anything is dialled, and says which ID is wrong", async () => {
		const service = fake();

		const error = await qwenRejection(open(service, { account: accountWithoutWorkspace }));

		expect(error.kind).toBe("refused");
		expect(error.message).toMatch(/workspace ID/);
		expect(service.upgrades).toEqual([]);
	});
});

describe("the microphone", () => {
	test("microphone chunks go up as whole 16-bit samples in order, however they were split", async () => {
		const service = fake();
		const { session } = await connected(service);
		const audio = ramp(400);

		for (const [from, to] of [
			[0, 3],
			[3, 4],
			[4, 101],
			[101, 102],
			[102, 333],
			[333, 400],
		] as const) {
			session.pushAudio?.(audio.subarray(from, to));
		}
		await service.until(() => wireAudio(service).length === 400, "all the audio on the wire");

		expect(wireAudio(service)).toEqual(audio);
		for (const frame of service.framesOfType("session.input_audio.append")) {
			expect(Buffer.from(String(frame.audio), "base64").length % 2).toBe(0);
		}
	});

	test("muting is told to the service once, holds back the microphone until unmuted, and shows as a phase", async () => {
		const service = fake();
		const { session, log } = await connected(service);
		const before = ramp(40);
		const during = Uint8Array.from({ length: 40 }, () => 7);
		const after = Uint8Array.from({ length: 40 }, () => 9);

		session.pushAudio?.(before);
		session.mute(true);
		session.mute(true);
		session.pushAudio?.(during);
		session.mute(false);
		session.mute(false);
		session.pushAudio?.(after);
		await service.until(() => wireAudio(service).length === 80, "the audio around the mute");

		expect(service.received.map(frame => frame.type)).toEqual([
			"session.update",
			"session.input_audio.append",
			"session.input_audio.mute",
			"session.input_audio.unmute",
			"session.input_audio.append",
		]);
		expect([...wireAudio(service)]).toEqual([...before, ...after]);
		expect(phases(log.events)).toEqual(["connecting", "listening", "muted", "listening"]);
		const ids = service.received.flatMap(frame => (typeof frame.event_id === "string" ? [frame.event_id] : []));
		expect(new Set(ids).size).toBe(ids.length);
	});
});

describe("what the voice says", () => {
	test("the voice reaches the listener as whole samples at 24 kHz, and the call shows it speaking, then listening again", async () => {
		const service = fake();
		const { log } = await connected(service);
		const voice = ramp(4_800);

		for (const [from, to] of [
			[0, 51],
			[51, 2_000],
			[2_000, 4_799],
			[4_799, 4_800],
		] as const) {
			service.send(audioDelta(voice.subarray(from, to)));
		}
		await log.until(
			events => ofType(events, "audio").reduce((total, event) => total + event.pcm.length, 0) === 4_800,
			"the whole voice",
		);
		await log.until(
			events => phases(events).includes("speaking") && phases(events).at(-1) === "listening",
			"the voice to finish",
		);

		const chunks = ofType(log.events, "audio");
		expect(chunks.every(chunk => chunk.rate === 24_000 && chunk.pcm.length % 2 === 0)).toBe(true);
		expect(Buffer.concat(chunks.map(chunk => chunk.pcm))).toEqual(Buffer.from(voice));
		expect(phases(log.events)).toEqual(["connecting", "listening", "speaking", "listening"]);
	});

	test("frames it does not understand, or that are malformed, are ignored and the call carries on", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.send("this is not json");
		service.send({ type: "session.updated", event_id: "evt_again" });
		service.send({ type: "session.input_audio.muted", event_id: "evt_m" });
		service.send({ type: "usage", seconds: 5 });
		service.send({ type: "session.input_transcript.delta", delta: "no times" });
		service.send({ type: "session.input_transcript.delta", delta: 42, start_ms: 0, end_ms: 1 });
		service.send({ type: "session.output_audio.delta", event_id: "evt_a" });
		service.send({ type: "session.delegation.created", event_id: "evt_d", summary: "no id at all" });
		service.send(transcriptFrame("user", "still here", 0, 400));
		await log.until(events => ofType(events, "transcript").length === 1, "the valid transcript");

		expect(ofType(log.events, "transcript")[0]?.text).toBe("still here");
		expect(ofType(log.events, "audio")).toEqual([]);
		expect(ofType(log.events, "delegate")).toEqual([]);
		expect(ofType(log.events, "error")).toEqual([]);
		expect(hasEnded(log.events)).toBe(false);
	});

	test("an error frame mid-call is told to the listener as a plain sentence, without the provider's text, and the call carries on", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.send({
			type: "error",
			event_id: "evt_e",
			error: { type: "server_error", code: "internal_error", message: PROVIDER_TEXT },
		});
		service.send(transcriptFrame("user", "after the error", 0, 400));
		await log.until(events => ofType(events, "transcript").length === 1, "a transcript after the error");

		const [failure] = ofType(log.events, "error");
		expect(failure?.message).toBe("Qwen had a problem on its side.");
		expect(failure?.message).not.toContain(PROVIDER_TEXT);
		expect(hasEnded(log.events)).toBe(false);
	});
});

describe("the phase of the call", () => {
	const WORK = delegationFrame({ eventId: "evt_work", id: "task_work", summary: "Look into it" });

	test("speaking outranks working, working outranks listening, and the answer brings it back to listening", async () => {
		const service = fake();
		const { log, session } = await connected(service);

		service.send(WORK);
		await log.until(events => phases(events).length === 3, "the call to start working");
		service.send(audioDelta(ramp(4_800)));
		await log.until(events => phases(events).length === 5, "the voice to finish while the work goes on");
		session.final("task_work", "Agent Final Message:\n\nDone.");
		await log.until(events => phases(events).length === 6, "the call to stop working");

		expect(phases(log.events)).toEqual(["connecting", "listening", "working", "speaking", "working", "listening"]);
	});

	test("muted outranks working, and unmuting returns to the work still going on", async () => {
		const service = fake();
		const { log, session } = await connected(service);

		service.send(WORK);
		await log.until(events => phases(events).length === 3, "the call to start working");
		session.mute(true);
		session.mute(false);
		await log.until(events => phases(events).length === 5, "the call to return to work");

		expect(phases(log.events)).toEqual(["connecting", "listening", "working", "muted", "working"]);
	});
});

describe("transcripts", () => {
	test("each delta replaces the turn so far, and the turn closes after a pause", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.send(transcriptFrame("user", " hel", 0, 200));
		service.send(transcriptFrame("user", "lo ", 200, 400));
		service.send(transcriptFrame("user", "world", 400, 600));
		await log.until(events => closedTurns(events) === 1, "the turn to close");

		expect(ofType(log.events, "transcript")).toEqual([
			{ t: "transcript", role: "user", text: "hel", turn: 1, final: false },
			{ t: "transcript", role: "user", text: "hello", turn: 1, final: false },
			{ t: "transcript", role: "user", text: "hello world", turn: 1, final: false },
			{ t: "transcript", role: "user", text: "hello world", turn: 1, final: true },
		]);
	});

	test("a long gap on the audio clock starts a new turn, closing the old one first", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.send(transcriptFrame("user", "one", 0, 500));
		service.send(transcriptFrame("user", "two", 3_000, 3_500));
		await log.until(events => closedTurns(events) === 2, "both turns to close");

		expect(ofType(log.events, "transcript")).toEqual([
			{ t: "transcript", role: "user", text: "one", turn: 1, final: false },
			{ t: "transcript", role: "user", text: "one", turn: 1, final: true },
			{ t: "transcript", role: "user", text: "two", turn: 2, final: false },
			{ t: "transcript", role: "user", text: "two", turn: 2, final: true },
		]);
	});

	test("the user and the voice are counted separately", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.send(transcriptFrame("user", "question", 0, 500));
		service.send(transcriptFrame("assistant", "answer", 600, 1_100));
		await log.until(events => closedTurns(events) === 2, "both turns to close");

		const finals = ofType(log.events, "transcript").filter(event => event.final);
		expect(finals.find(event => event.role === "user")).toMatchObject({ text: "question", turn: 1 });
		expect(finals.find(event => event.role === "assistant")).toMatchObject({ text: "answer", turn: 1 });
	});
});

describe("delegating to the agent", () => {
	const REQUEST = delegationFrame({
		eventId: "evt_d1",
		id: "task_stock",
		summary: "Check the umbrella stock",
		messages: [
			{ role: "user", content: "do you have umbrellas" },
			{ role: "assistant", content: "let me check" },
		],
	});

	test("a request for repo work becomes a delegate event with the summary after the conversation so far, and the call shows it working", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.send(REQUEST);
		await log.until(
			events => ofType(events, "delegate").length === 1 && phases(events).at(-1) === "working",
			"the delegation and the working phase",
		);

		expect(ofType(log.events, "delegate")).toEqual([
			{
				t: "delegate",
				id: "task_stock",
				task: "User: do you have umbrellas\nVoice assistant: let me check\nTask: Check the umbrella stock",
			},
		]);
		expect(phases(log.events)).toEqual(["connecting", "listening", "working"]);
	});

	test("the same event delivered again delegates once", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.send(REQUEST);
		service.send(REQUEST);
		service.send(REQUEST);
		service.send(delegationFrame({ eventId: "evt_d_other", id: "task_other", summary: "A different job" }));
		await log.until(events => ofType(events, "delegate").length >= 2, "the second delegation");

		expect(ofType(log.events, "delegate").map(event => event.id)).toEqual(["task_stock", "task_other"]);
	});

	test("a second event for the same delegation is a follow-up carrying only the added request", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.send(REQUEST);
		service.send(
			delegationFrame({
				eventId: "evt_d2",
				id: "task_stock",
				summary: "Check the umbrella stock",
				messages: [{ role: "user", content: "do you have umbrellas" }],
				supplements: ["Also check the red ones"],
			}),
		);
		await log.until(events => ofType(events, "delegate").length === 2, "the follow-up");

		expect(ofType(log.events, "delegate")[1]).toEqual({
			t: "delegate",
			id: "task_stock",
			task: "Also check the red ones",
		});
	});

	test("a delegation that only carries task_id is still delegated under that id", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.send({
			type: "session.delegation.created",
			event_id: "evt_legacy",
			task_id: "legacy_1",
			summary: "Do the thing",
		});
		await log.until(events => ofType(events, "delegate").length === 1, "the delegation");

		expect(ofType(log.events, "delegate")[0]).toEqual({ t: "delegate", id: "legacy_1", task: "Do the thing" });
	});

	test("progress goes up as thinking for the delegation, and is dropped for an id the service never issued", async () => {
		const service = fake();
		const { log, session } = await connected(service);
		service.send(REQUEST);
		await log.until(events => ofType(events, "delegate").length === 1, "the delegation");

		session.progress("task_never_issued", "should not be sent");
		session.progress("task_stock", "reading the inventory");
		await service.until(
			() => service.framesOfType("session.thinking.append").some(frame => frame.delegation_id === "task_stock"),
			"the progress frame",
		);

		const thinking = service.framesOfType("session.thinking.append");
		expect(thinking.map(frame => frame.delegation_id)).toEqual(["task_stock"]);
		expect(String(thinking[0]?.content)).toContain("reading the inventory");
	});

	test("the agent's answer goes up as commentary under its delegation, word for word, and the call stops working", async () => {
		const service = fake();
		const { log, session } = await connected(service);
		service.send(REQUEST);
		await log.until(events => phases(events).at(-1) === "working", "the call to start working");

		session.final("task_stock", "Agent Final Message:\n\n12 umbrellas.");
		await service.until(() => service.framesOfType("session.commentary.append").length === 1, "the commentary frame");
		await log.until(
			events => phases(events).at(-1) === "listening" && phases(events).includes("working"),
			"the call to stop working",
		);

		expect(service.framesOfType("session.commentary.append")[0]).toMatchObject({
			delegation_id: "task_stock",
			content: "Agent Final Message:\n\n12 umbrellas.",
		});
		expect(phases(log.events)).toEqual(["connecting", "listening", "working", "listening"]);
	});

	test("answering one of several open delegations first tells the others they were answered together with it, once", async () => {
		const service = fake();
		const { log, session } = await connected(service);
		service.send(REQUEST);
		service.send(delegationFrame({ eventId: "evt_d_other", id: "task_other", summary: "A different job" }));
		await log.until(events => ofType(events, "delegate").length === 2, "both delegations");

		session.final("task_stock", "12 umbrellas.");
		await service.until(() => service.framesOfType("session.commentary.append").length === 1, "the commentary frame");
		session.final("task_other", "Done.");
		await service.until(() => service.framesOfType("session.commentary.append").length === 2, "the second answer");

		const appended = service.received.filter(frame => String(frame.type).endsWith(".append"));
		const notes = appended.filter(frame => frame.type === "session.thinking.append");
		expect(notes.every(frame => frame.delegation_id === "task_other")).toBe(true);
		expect(notes.map(frame => String(frame.content)).join("")).toBe(
			"This request was answered together with the latest one.",
		);
		const firstAnswer = appended.findIndex(frame => frame.delegation_id === "task_stock");
		expect(appended.slice(0, firstAnswer)).toEqual(notes);
		expect(appended.slice(firstAnswer).map(frame => [frame.type, frame.delegation_id])).toEqual([
			["session.commentary.append", "task_stock"],
			["session.commentary.append", "task_other"],
		]);
	});

	test("an answer for an id the service never issued is sent as commentary with no delegation id", async () => {
		const service = fake();
		const { session } = await connected(service);

		session.final("task_unknown", "Agent Final Message:\n\nHello.");
		await service.until(() => service.framesOfType("session.commentary.append").length === 1, "the commentary frame");

		const frame = service.framesOfType("session.commentary.append")[0];
		expect(frame?.content).toBe("Agent Final Message:\n\nHello.");
		expect(Object.hasOwn(frame ?? {}, "delegation_id")).toBe(false);
	});

	test("a long answer is cut into pieces that never split a character and read back as the whole answer", async () => {
		const service = fake();
		const { log, session } = await connected(service);
		service.send(REQUEST);
		await log.until(events => ofType(events, "delegate").length === 1, "the delegation");
		const answer = "Héllo wörld — 日本語のテキスト 🎉 ".repeat(8);
		const heard = (): string =>
			service
				.framesOfType("session.commentary.append")
				.map(frame => String(frame.content))
				.join("");

		session.final("task_stock", answer);
		await service.until(() => heard().length >= answer.length, "every piece of the answer");

		const pieces = service.framesOfType("session.commentary.append");
		expect(pieces.length).toBeGreaterThan(1);
		expect(heard()).toBe(answer);
		expect(pieces.every(frame => Buffer.byteLength(String(frame.content)) <= 40)).toBe(true);
		expect(pieces.every(frame => frame.delegation_id === "task_stock")).toBe(true);
		const ids = pieces.map(frame => frame.event_id);
		expect(new Set(ids).size).toBe(ids.length);
	});
});

describe("the end of a call", () => {
	test.each<[string, "client" | "expired" | "content" | "provider" | "error"]>([
		["close_requested", "client"],
		["expired", "expired"],
		["content", "content"],
		["remote_hangup", "provider"],
		["connection_lost", "error"],
		["something the docs never listed", "error"],
	])("session.closed (%s) ends the call as `%s`, exactly once, and the socket is closed", async (reason, ending) => {
		const service = fake();
		const { log } = await connected(service);

		service.send(closedFrame(reason));
		await log.until(hasEnded, "the call to end");
		await service.until(() => service.closes.length === 1, "the socket to close");

		expect(ofType(log.events, "end")).toEqual([{ t: "end", reason: ending }]);
		expect(log.events.at(-1)).toEqual({ t: "end", reason: ending });
	});

	test("a turn still open when the call ends is closed before `end`", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.send(transcriptFrame("user", "half a sentence", 0, 400));
		await log.until(events => ofType(events, "transcript").length === 1, "the open turn");
		service.send(closedFrame("remote_hangup"));
		await log.until(hasEnded, "the call to end");

		expect(log.events.slice(-2)).toEqual([
			{ t: "transcript", role: "user", text: "half a sentence", turn: 1, final: true },
			{ t: "end", reason: "provider" },
		]);
	});

	test("the connection dropping mid-call is told as an unreachable error, then the call ends as `error`", async () => {
		const service = fake();
		const { log } = await connected(service);

		service.hangUp(1011, "gone");
		await log.until(hasEnded, "the call to end");

		expect(ofType(log.events, "error")).toHaveLength(1);
		expect(ofType(log.events, "error")[0]?.message).toMatch(/connection dropped/);
		expect(ofType(log.events, "error")[0]?.unreachable).toBe(true);
		expect(log.events.at(-1)).toEqual({ t: "end", reason: "error" });
	});

	test.each<[string, boolean]>([
		["the service confirms with session.closed", true],
		["the service says nothing", false],
	])(
		"hanging up sends session.close, ends as `client` once, and releases the socket when %s",
		async (_name, confirms) => {
			const service = fake();
			if (confirms) service.answerClose(closedFrame("close_requested"));
			const { session, log } = await connected(service);

			session.close();
			session.close();
			await service.until(() => service.closes.length === 1, "the socket to close");

			expect(service.framesOfType("session.close")).toHaveLength(1);
			expect(ofType(log.events, "end")).toEqual([{ t: "end", reason: "client" }]);
			expect(log.events.at(-1)).toEqual({ t: "end", reason: "client" });
		},
	);

	test("the call's own signal aborting hangs up the same way", async () => {
		const service = fake();
		const abort = new AbortController();
		const { log } = await connected(service, { signal: abort.signal });

		abort.abort();
		await log.until(hasEnded, "the call to end");
		await service.until(() => service.closes.length === 1, "the socket to close");

		expect(service.framesOfType("session.close")).toHaveLength(1);
		expect(log.events.at(-1)).toEqual({ t: "end", reason: "client" });
	});

	test("nothing more goes up once the call has been hung up", async () => {
		const service = fake();
		const { log, session } = await connected(service);
		service.send(delegationFrame({ eventId: "evt_d1", id: "task_stock", summary: "Check stock" }));
		await log.until(events => ofType(events, "delegate").length === 1, "the delegation");

		session.close();
		session.pushAudio?.(ramp(40));
		session.mute(true);
		session.progress("task_stock", "late");
		session.final("task_stock", "late answer");
		await service.until(() => service.closes.length === 1, "the socket to close");

		expect(service.received.map(frame => frame.type)).toEqual(["session.update", "session.close"]);
	});
});
