import { afterEach, describe, expect, test } from "bun:test";
import type { ListenEvent, ListenSession } from "@dimension/sdk/provider";
import { createQwenProvider } from "../src/index";
import { VoiceFailure, type VoiceFailureKind } from "../src/kit/failure";
import { pcm16Wav } from "../src/kit/wav";
import { QwenListenSession, type TranscriptionInput, transcribeQwen } from "../src/listen";
import { bodyOf, type FakeApi, jsonResponse, startFakeApi } from "./fake-api";
import {
	ACCOUNT,
	connectedAccount,
	context,
	PROVIDER_TEXT,
	rejection,
	settle,
	TEST_KEY,
	transportFor,
} from "./support";
import { parseWavPcm16Mono } from "./wav";

const RATE = 16_000;
const CHUNK_BYTES = (20 * RATE * 2) / 1000;
const END_SILENCE_MS = 400;

function pcmOf(samples: Float32Array): Uint8Array {
	const bytes = new Uint8Array(samples.length * 2);
	const view = new DataView(bytes.buffer);
	for (let i = 0; i < samples.length; i += 1) view.setInt16(i * 2, Math.round((samples[i] ?? 0) * 32767), true);
	return bytes;
}

function tone(ms: number, amplitude = 0.4, hz = 220): Uint8Array {
	const samples = new Float32Array(Math.round((ms * RATE) / 1000));
	for (let i = 0; i < samples.length; i += 1) samples[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / RATE);
	return pcmOf(samples);
}

function quiet(ms: number): Uint8Array {
	return new Uint8Array(Math.round((ms * RATE) / 1000) * 2);
}

function join(...parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

const utterance = (burstMs = 600): Uint8Array => join(quiet(300), tone(burstMs), quiet(1_000));

function feed(session: ListenSession, audio: Uint8Array, chunkBytes = CHUNK_BYTES): void {
	for (let at = 0; at < audio.length; at += chunkBytes) session.push(audio.subarray(at, at + chunkBytes));
}

function peak(wav: Uint8Array): number {
	const { pcm } = parseWavPcm16Mono(wav);
	const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
	let max = 0;
	for (let at = 0; at + 1 < pcm.byteLength; at += 2) max = Math.max(max, Math.abs(view.getInt16(at, true)));
	return max;
}

const names = (events: readonly ListenEvent[]): string[] =>
	events.map(event => (event.t === "status" ? `status:${event.state}` : event.t));
const finals = (events: readonly ListenEvent[]): string[] =>
	events.flatMap(event => (event.t === "final" ? [event.text] : []));

interface Rig {
	readonly session: QwenListenSession;
	readonly events: ListenEvent[];
	readonly inputs: TranscriptionInput[];
	readonly signals: AbortSignal[];
	readonly abort: AbortController;
	finished(count: number): Promise<void>;
	ended(): boolean;
}

const sessions: QwenListenSession[] = [];

afterEach(() => {
	for (const session of sessions.splice(0)) session.close();
});

function startRig(
	transcribe: (input: TranscriptionInput, signal: AbortSignal) => Promise<string>,
	language?: string,
): Rig {
	const inputs: TranscriptionInput[] = [];
	const signals: AbortSignal[] = [];
	const abort = new AbortController();
	const session = new QwenListenSession({
		model: "qwen-audio-3.1-asr-flash",
		...(language === undefined ? {} : { language }),
		endSilenceMs: END_SILENCE_MS,
		transcribe: (input, signal) => {
			inputs.push(input);
			signals.push(signal);
			return transcribe(input, signal);
		},
		signal: abort.signal,
	});
	sessions.push(session);
	const events: ListenEvent[] = [];
	let ended = false;
	void (async () => {
		for await (const event of session.events) events.push(event);
		ended = true;
	})();
	const finished = async (count: number): Promise<void> => {
		await settle();
		expect(events.filter(event => event.t === "final")).toHaveLength(count);
	};
	return { session, events, inputs, signals, abort, finished, ended: () => ended };
}

describe("one utterance", () => {
	test("is speech-start, speech-end, then exactly one final carrying the transcript", async () => {
		const rig = startRig(async () => "hello world");

		feed(rig.session, utterance());
		await rig.finished(1);

		expect(names(rig.events)).toEqual(["status:ready", "speech-start", "speech-end", "final"]);
		expect(finals(rig.events)).toEqual(["hello world"]);
	});

	test("the audio sent for transcription is the utterance as 16 kHz mono 16-bit WAV, with the model and no language unless one is set", async () => {
		const rig = startRig(async () => "hi");

		feed(rig.session, utterance(600));
		await rig.finished(1);

		expect(rig.inputs).toHaveLength(1);
		const [input] = rig.inputs;
		expect(input?.model).toBe("qwen-audio-3.1-asr-flash");
		expect(Object.hasOwn(input ?? {}, "language")).toBe(false);
		const clip = parseWavPcm16Mono(input?.wav ?? new Uint8Array());
		expect(clip.sampleRate).toBe(16_000);
		const ms = (clip.pcm.length / 2 / RATE) * 1000;
		expect(ms).toBeGreaterThanOrEqual(600);
		expect(ms).toBeLessThanOrEqual(240 + 600 + END_SILENCE_MS + 60);
		expect(peak(input?.wav ?? new Uint8Array())).toBeGreaterThan(0.3 * 32768);
	});

	test("the language, when one is chosen, is passed along", async () => {
		const rig = startRig(async () => "bonjour", "fr");

		feed(rig.session, utterance());
		await rig.finished(1);

		expect(rig.inputs[0]?.language).toBe("fr");
	});

	test("odd-sized microphone chunks give the same transcription audio", async () => {
		const even = startRig(async () => "x");
		const odd = startRig(async () => "x");
		const audio = utterance(600);

		feed(even.session, audio);
		feed(odd.session, audio, 641);
		await even.finished(1);
		await odd.finished(1);

		expect(odd.inputs[0]?.wav).toEqual(even.inputs[0]?.wav);
	});

	test("microphone chunks that start at an odd byte of their buffer give the same transcription audio", async () => {
		const aligned = startRig(async () => "x");
		const shifted = startRig(async () => "x");
		const audio = utterance(600);
		const backing = new Uint8Array(audio.length + 1);
		backing.set(audio, 1);
		const unaligned = backing.subarray(1);
		expect(unaligned.byteOffset % 2).toBe(1);

		feed(aligned.session, audio);
		feed(shifted.session, unaligned);
		await aligned.finished(1);
		await shifted.finished(1);

		expect(shifted.inputs[0]?.wav).toEqual(aligned.inputs[0]?.wav);
	});

	test("a blip of sound the endpointer drops is still closed: speech-end, then an empty final, and nothing is transcribed", async () => {
		const rig = startRig(async () => "should never be asked");

		feed(rig.session, join(tone(30), quiet(2_000)));
		await rig.finished(1);

		expect(names(rig.events)).toEqual(["status:ready", "speech-start", "speech-end", "final"]);
		expect(finals(rig.events)).toEqual([""]);
		expect(rig.inputs).toEqual([]);
	});

	test("silence alone produces no events at all", async () => {
		const rig = startRig(async () => "never");

		feed(rig.session, quiet(3_000));
		await settle();

		expect(names(rig.events)).toEqual(["status:ready"]);
		expect(rig.inputs).toEqual([]);
	});
});

describe("several utterances", () => {
	test("each gets its own start, end and final, finals arrive in the order spoken, and the next is not transcribed until the last is answered", async () => {
		const answers = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
		let asked = 0;
		const rig = startRig(() => {
			const answer = answers[asked++];
			if (answer === undefined)
				throw new Error("the session asked for more transcriptions than there were utterances");
			return answer.promise;
		});

		feed(rig.session, utterance());
		feed(rig.session, utterance());
		await settle();

		expect(rig.inputs).toHaveLength(1);
		expect(names(rig.events)).toEqual(["status:ready", "speech-start", "speech-end", "speech-start", "speech-end"]);

		answers[0]?.resolve("first");
		await settle();
		expect(rig.inputs).toHaveLength(2);
		answers[1]?.resolve("second");
		await rig.finished(2);

		expect(finals(rig.events)).toEqual(["first", "second"]);
		expect(names(rig.events).filter(name => name === "final")).toHaveLength(2);
	});
});

describe("a transcription that fails", () => {
	const failure = new VoiceFailure("Qwen", "key", { status: 401 });

	test("is reported once as an error status with the failure's own sentence, and the utterance still gets its (empty) final", async () => {
		const rig = startRig(async () => {
			throw failure;
		});

		feed(rig.session, utterance());
		await rig.finished(1);

		expect(names(rig.events)).toEqual(["status:ready", "speech-start", "speech-end", "status:error", "final"]);
		expect(rig.events.find(event => event.t === "status" && event.state === "error")).toEqual({
			t: "status",
			state: "error",
			message: failure.message,
		});
		expect(finals(rig.events)).toEqual([""]);
	});

	test("utterances already waiting behind it get empty finals without being sent, so nobody waits on them", async () => {
		const first = Promise.withResolvers<string>();
		const rig = startRig(() => first.promise);

		feed(rig.session, utterance());
		feed(rig.session, utterance());
		feed(rig.session, utterance());
		first.reject(failure);
		await rig.finished(3);

		expect(finals(rig.events)).toEqual(["", "", ""]);
		expect(rig.inputs).toHaveLength(1);
		expect(names(rig.events).filter(name => name === "status:error")).toHaveLength(1);
		expect(rig.ended()).toBe(true);
	});

	test("an utterance still being spoken when it fails is ended too, with an empty final, before the events end", async () => {
		const first = Promise.withResolvers<string>();
		const rig = startRig(() => first.promise);

		feed(rig.session, utterance());
		feed(rig.session, join(quiet(300), tone(800)));
		await settle();
		expect(names(rig.events)).toEqual(["status:ready", "speech-start", "speech-end", "speech-start"]);

		first.reject(failure);
		await rig.finished(2);

		expect(names(rig.events)).toEqual([
			"status:ready",
			"speech-start",
			"speech-end",
			"speech-start",
			"status:error",
			"speech-end",
			"final",
			"final",
		]);
		expect(finals(rig.events)).toEqual(["", ""]);
		expect(rig.inputs).toHaveLength(1);
		expect(rig.ended()).toBe(true);
	});

	test("ends the dictation: the events end, later speech raises no events and is never sent", async () => {
		const rig = startRig(async () => {
			throw failure;
		});
		feed(rig.session, utterance());
		await rig.finished(1);
		const before = names(rig.events);
		expect(rig.ended()).toBe(true);

		feed(rig.session, utterance());
		await settle();

		expect(names(rig.events)).toEqual(before);
		expect(rig.inputs).toHaveLength(1);
	});

	test("a failure that is not one of ours is still reported with a message", async () => {
		const rig = startRig(async () => {
			throw new Error("socket exploded");
		});

		feed(rig.session, utterance());
		await rig.finished(1);

		expect(rig.events.find(event => event.t === "status" && event.state === "error")).toMatchObject({
			message: "socket exploded",
		});
	});
});

describe("muting and closing", () => {
	test("muting commits the utterance being spoken, and the microphone is ignored until unmuted", async () => {
		const rig = startRig(async () => "cut short");

		feed(rig.session, join(quiet(300), tone(500)));
		rig.session.mute(true);
		feed(rig.session, utterance());
		await rig.finished(1);

		expect(names(rig.events)).toEqual(["status:ready", "speech-start", "speech-end", "final"]);
		expect(finals(rig.events)).toEqual(["cut short"]);
		expect(rig.inputs).toHaveLength(1);

		rig.session.mute(false);
		feed(rig.session, utterance());
		await rig.finished(2);

		expect(rig.inputs).toHaveLength(2);
	});

	test("muting between utterances changes nothing already said, and muting twice is harmless", async () => {
		const rig = startRig(async () => "done");
		feed(rig.session, utterance());
		await rig.finished(1);
		const before = names(rig.events);

		rig.session.mute(true);
		rig.session.mute(true);
		await settle();

		expect(names(rig.events)).toEqual(before);
	});

	test("closing ends the events, aborts the transcription in flight, and never delivers a late final", async () => {
		const pending = Promise.withResolvers<string>();
		const rig = startRig(() => pending.promise);
		feed(rig.session, utterance());
		await settle();
		const signal = rig.signals[0];

		rig.session.close();
		pending.resolve("too late");
		await settle();

		expect(signal?.aborted).toBe(true);
		expect(finals(rig.events)).toEqual([]);
		expect(names(rig.events)).toEqual(["status:ready", "speech-start", "speech-end"]);
	});

	test("the owner's signal aborting closes it the same way", async () => {
		const pending = Promise.withResolvers<string>();
		const rig = startRig(() => pending.promise);
		feed(rig.session, utterance());
		await settle();

		rig.abort.abort();
		pending.resolve("too late");
		feed(rig.session, utterance());
		await settle();

		expect(rig.signals[0]?.aborted).toBe(true);
		expect(finals(rig.events)).toEqual([]);
		expect(rig.inputs).toHaveLength(1);
	});
});

describe("transcribing over HTTP", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	function serve(handler: Parameters<typeof startFakeApi>[0]): FakeApi {
		const api = startFakeApi(handler);
		cleanups.push(api.stop);
		return api;
	}

	const callTo = (api: FakeApi) => ({
		account: ACCOUNT,
		transport: transportFor(api.origin),
		env: {},
		signal: new AbortController().signal,
	});
	const WAV_INPUT = { model: "qwen-audio-3.1-asr-flash", wav: Uint8Array.from([82, 73, 70, 70]) };

	test("the utterance travels as the WAV it was cut to, signed with the key, with the model and a language hint only when given", async () => {
		const api = serve(() => jsonResponse(200, { output: { text: "ok" } }));
		const audio = utterance(400);
		const wav = pcm16Wav({ sampleRate: RATE, pcm: audio });

		await transcribeQwen(callTo(api), { model: "qwen-audio-3.1-asr-flash", wav, language: "en" });
		await transcribeQwen(callTo(api), { model: "qwen-audio-3.1-asr-flash", wav });

		const [withLanguage, without] = api.requests.map(request => JSON.stringify(bodyOf(request)));
		expect(api.requests[0]?.method).toBe("POST");
		expect(api.requests[0]?.headers.get("authorization")).toBe(`Bearer ${TEST_KEY}`);
		expect(withLanguage).toContain('"model":"qwen-audio-3.1-asr-flash"');
		const encoded = /data:audio\/wav;base64,([A-Za-z0-9+/=]+)/.exec(withLanguage ?? "")?.[1] ?? "";
		expect(Buffer.from(encoded, "base64")).toEqual(Buffer.from(wav));
		expect(withLanguage).toContain('"language_hints":["en"]');
		expect(without).not.toContain("language_hints");
	});

	test.each<[string, unknown, string]>([
		["the text of the output", { output: { text: "  hello there \n" } }, "hello there"],
		[
			"the text of a sentence in the output",
			{ output: { sentence: { text: " from a sentence " } } },
			"from a sentence",
		],
		["an empty transcript, which is a silent utterance rather than a failure", { output: { text: "" } }, ""],
		["the output text over a sentence", { output: { text: "wins", sentence: { text: "loses" } } }, "wins"],
	])("reads %s", async (_name, body, expected) => {
		const api = serve(() => jsonResponse(200, body));

		expect(await transcribeQwen(callTo(api), WAV_INPUT)).toBe(expected);
	});

	test.each<[string, unknown]>([
		["an answer with no output", { request_id: "r" }],
		["an output with no text", { output: { finish_reason: "stop" } }],
		["a text that is not text", { output: { text: 7 } }],
		["an answer that is not JSON", "<html>hi</html>"],
	])("%s is a protocol error, never an empty transcript", async (_name, body) => {
		const api = serve(() => jsonResponse(200, body));

		const error = await rejection(transcribeQwen(callTo(api), WAV_INPUT));

		expect(error.kind).toBe("protocol");
	});

	test.each<[number, unknown, VoiceFailureKind]>([
		[401, { code: "InvalidApiKey", message: `bad key ${TEST_KEY}` }, "key"],
		[404, { code: "ModelNotFound", message: "no model" }, "not-offered"],
		[429, { code: "Throttling.RateQuota", message: "slow" }, "busy"],
		[400, { code: "InvalidParameter", message: "bad audio" }, "refused"],
		[500, PROVIDER_TEXT, "provider"],
	])("a %i answer fails with its own class, the status kept and the key scrubbed", async (status, body, kind) => {
		const api = serve(() => jsonResponse(status, body));

		const error = await rejection(transcribeQwen(callTo(api), WAV_INPUT));

		expect(error.kind).toBe(kind);
		expect(error.status).toBe(status);
		expect(error.message).not.toContain(TEST_KEY);
		expect(error.detail ?? "").not.toContain(TEST_KEY);
	});

	test("a service that cannot be reached is unreachable", async () => {
		const api = startFakeApi(() => jsonResponse(200, { output: { text: "x" } }));
		const call = callTo(api);
		api.stop();

		const error = await rejection(transcribeQwen(call, WAV_INPUT));

		expect(error.kind).toBe("unreachable");
	});
});

describe("dictating through the provider", () => {
	test("an utterance is transcribed over HTTP and arrives as the final", async () => {
		const api = startFakeApi(() => jsonResponse(200, { output: { text: " dictated words " } }));
		try {
			const provider = createQwenProvider({ account: connectedAccount, transport: transportFor(api.origin) });
			const session = await provider.openListen!(
				context(),
				{ model: "qwen-audio-3.1-asr-flash", language: " de " },
				{ signal: new AbortController().signal, endSilenceMs: END_SILENCE_MS },
			);
			const events: ListenEvent[] = [];
			const done = (async () => {
				for await (const event of session.events) {
					events.push(event);
					if (event.t === "final") break;
				}
			})();

			feed(session, utterance());
			await done;

			expect(finals(events)).toEqual(["dictated words"]);
			expect(JSON.stringify(api.requests[0]?.body)).toContain('"language_hints":["de"]');
			session.close();
		} finally {
			api.stop();
		}
	});
});
