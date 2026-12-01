import type { ListenEvent, ListenSession } from "@dimension/sdk/provider";
import { classifyQwenFailure, QWEN_VENDOR, QwenError } from "./failure";
import { EventChannel } from "./kit/channel";
import { type EndpointerEvent, StreamEndpointer } from "./kit/endpointer";
import { isRecord } from "./kit/guards";
import { requestVoiceJson } from "./kit/http";
import { pcm16ToFloat, SampleAligner } from "./kit/pcm";
import { floatToPcm16, pcm16Wav } from "./kit/wav";
import { originOf, type QwenCall, requestHeaders } from "./socket";

const ASR_PATH = "/api/v1/services/aigc/multimodal-generation/generation";

const MIC_RATE = 16_000;
const MIC_BYTES_PER_MS = (MIC_RATE * 2) / 1000;
const ENDPOINT_TICK_MS = 150;
const DROPPED_UTTERANCE_GRACE_MS = 400;

export interface TranscriptionInput {
	readonly model: string;
	readonly wav: Uint8Array;
	readonly language?: string;
}

function transcriptionRequest(input: TranscriptionInput): unknown {
	const wav = Buffer.from(input.wav.buffer, input.wav.byteOffset, input.wav.byteLength).toString("base64");
	return {
		model: input.model,
		input: {
			messages: [
				{
					role: "user",
					content: [
						{
							type: "input_audio",
							input_audio: { data: `data:audio/wav;base64,${wav}` },
						},
					],
				},
			],
		},
		parameters: {
			format: "wav",
			sample_rate: String(MIC_RATE),
			...(input.language ? { language_hints: [input.language] } : {}),
		},
	};
}

function transcriptOf(body: unknown): string | undefined {
	const output = isRecord(body) && isRecord(body.output) ? body.output : undefined;
	if (output === undefined) return undefined;
	if (typeof output.text === "string") return output.text.trim();
	const sentence = isRecord(output.sentence) ? output.sentence : undefined;
	return typeof sentence?.text === "string" ? sentence.text.trim() : undefined;
}

export async function transcribeQwen(call: QwenCall, input: TranscriptionInput): Promise<string> {
	const { account, env, signal, transport } = call;
	const body = await requestVoiceJson({
		vendor: QWEN_VENDOR,
		url: `${originOf(transport, account, "https")}${ASR_PATH}`,
		method: "POST",
		headers: requestHeaders(account, env),
		body: transcriptionRequest(input),
		secret: account.key,
		timeoutMs: transport.requestTimeoutMs,
		signal,
		env,
		classify: classifyQwenFailure,
		...(call.fetch ? { fetch: call.fetch } : {}),
	});
	const text = transcriptOf(body);
	if (text === undefined) throw new QwenError("protocol", { detail: "The answer carried no transcript." });
	return text;
}

export interface QwenListenOptions {
	readonly model: string;
	readonly language?: string;
	readonly endSilenceMs: number;
	readonly transcribe: (input: TranscriptionInput, signal: AbortSignal) => Promise<string>;
	readonly signal: AbortSignal;
}

export class QwenListenSession implements ListenSession {
	readonly events = new EventChannel<ListenEvent>();
	readonly #options: QwenListenOptions;
	readonly #endpointer: StreamEndpointer;
	readonly #lifetime = new AbortController();
	readonly #segments: (Float32Array | null)[] = [];
	readonly #onAbort = (): void => this.close();
	#aligner = new SampleAligner();
	#inUtterance = false;
	#muted = false;
	#pumping = false;
	#failed = false;
	#fedMs = 0;
	#activityMs = 0;

	constructor(options: QwenListenOptions) {
		this.#options = options;
		this.#endpointer = new StreamEndpointer({
			sampleRate: MIC_RATE,
			endSilenceMs: options.endSilenceMs,
			partialIntervalMs: ENDPOINT_TICK_MS,
			minSpeechMs: ENDPOINT_TICK_MS,
		});
		options.signal.addEventListener("abort", this.#onAbort, { once: true });
		this.events.emit({ t: "status", state: "ready" });
	}

	push(pcm16k: Uint8Array): void {
		if (this.#muted || this.#failed || this.#lifetime.signal.aborted) return;
		const whole = this.#aligner.push(pcm16k);
		if (whole.byteLength === 0) return;
		this.#fedMs += whole.byteLength / MIC_BYTES_PER_MS;
		this.#handle(this.#endpointer.push(pcm16ToFloat(whole)));
		if (
			this.#inUtterance &&
			this.#fedMs - this.#activityMs > this.#options.endSilenceMs + DROPPED_UTTERANCE_GRACE_MS
		) {
			this.#endUtterance(null);
		}
	}

	mute(muted: boolean): void {
		if (this.#muted === muted || this.#lifetime.signal.aborted) return;
		this.#muted = muted;
		if (!muted) return;
		this.#handle(this.#endpointer.flush());
		if (this.#inUtterance) this.#endUtterance(null);
		this.#aligner = new SampleAligner();
	}

	close(): void {
		if (this.#lifetime.signal.aborted) return;
		this.#options.signal.removeEventListener("abort", this.#onAbort);
		this.#lifetime.abort();
		this.#segments.length = 0;
		this.events.close();
	}

	#handle(events: EndpointerEvent[]): void {
		for (const event of events) {
			this.#activityMs = this.#fedMs;
			if (!this.#inUtterance) {
				this.#inUtterance = true;
				this.events.emit({ t: "speech-start" });
			}
			if (event.kind === "segment") this.#endUtterance(event.audio);
		}
	}

	#endUtterance(audio: Float32Array | null): void {
		this.#inUtterance = false;
		this.events.emit({ t: "speech-end" });
		this.#segments.push(audio);
		void this.#pump();
	}

	async #pump(): Promise<void> {
		if (this.#pumping) return;
		this.#pumping = true;
		try {
			while (!this.#lifetime.signal.aborted) {
				const segment = this.#segments.shift();
				if (segment === undefined) break;
				this.events.emit({
					t: "final",
					text: segment === null || this.#failed ? "" : await this.#transcribe(segment),
				});
			}
			if (this.#failed) this.close();
		} finally {
			this.#pumping = false;
		}
	}

	async #transcribe(segment: Float32Array): Promise<string> {
		const wav = pcm16Wav({ sampleRate: MIC_RATE, pcm: floatToPcm16(segment) });
		const { model, language } = this.#options;
		try {
			return await this.#options.transcribe(
				{ model, wav, ...(language ? { language } : {}) },
				this.#lifetime.signal,
			);
		} catch (error) {
			if (this.#lifetime.signal.aborted) return "";
			this.#failed = true;
			this.events.emit({
				t: "status",
				state: "error",
				message: error instanceof Error ? error.message : String(error),
			});
			if (this.#inUtterance) this.#endUtterance(null);
			return "";
		}
	}
}
