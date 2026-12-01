import type { SpeakEvent, SpeakSession } from "@dimension/sdk/provider";
import { EventChannel } from "./channel";
import { splitAtSentences } from "./text";
import { estimateWords, stripAudioTags } from "./words";

export type ClipSynthesizer = (text: string, signal: AbortSignal) => Promise<Uint8Array>;

export interface ClipSpeakOptions {
	readonly sampleRate: number;
	readonly maxInputCharacters: number;
	readonly synthesize: ClipSynthesizer;
	readonly describeFailure: (error: unknown) => string;
	readonly signal: AbortSignal;
	readonly requestsInFlight?: number;
	readonly onClose?: () => void;
}

interface TextItem {
	readonly kind: "text";
	readonly text: string;
	readonly abort: AbortController;
	result: Promise<Uint8Array> | undefined;
}

type Item = TextItem | { readonly kind: "flush" };

const DEFAULT_REQUESTS_IN_FLIGHT = 2;
const BYTES_PER_SAMPLE = 2;

export class ClipSpeakSession implements SpeakSession {
	readonly sampleRate: number;
	readonly events = new EventChannel<SpeakEvent>();
	readonly #options: ClipSpeakOptions;
	readonly #inFlight: number;
	readonly #onAbort = (): void => this.close();
	#items: Item[] = [];
	#pumping = false;
	#closed = false;
	#discardingReply = false;
	#replySeconds = 0;
	#epoch = 0;

	constructor(options: ClipSpeakOptions) {
		this.sampleRate = options.sampleRate;
		this.#options = options;
		this.#inFlight = Math.max(1, options.requestsInFlight ?? DEFAULT_REQUESTS_IN_FLIGHT);
		if (options.signal.aborted) this.close();
		else options.signal.addEventListener("abort", this.#onAbort, { once: true });
	}

	push(text: string): void {
		if (this.#closed) return;
		if (this.#discardingReply && !this.#items.some(item => item.kind === "flush")) return;
		const clean = stripAudioTags(text);
		if (clean === "") return;
		for (const input of splitAtSentences(clean, this.#options.maxInputCharacters)) {
			this.#items.push({ kind: "text", text: input, abort: new AbortController(), result: undefined });
		}
		this.#startRequests();
		void this.#pump();
	}

	flush(): void {
		if (this.#closed) return;
		this.#items.push({ kind: "flush" });
		void this.#pump();
	}

	cancel(): void {
		if (this.#closed) return;
		this.#dropQueued();
		this.events.emit({ t: "end" });
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#options.signal.removeEventListener("abort", this.#onAbort);
		this.#dropQueued();
		this.events.close();
		this.#options.onClose?.();
	}

	#dropQueued(): void {
		this.#epoch++;
		for (const item of this.#items.splice(0)) if (item.kind === "text") item.abort.abort();
		this.#discardingReply = false;
		this.#replySeconds = 0;
	}

	#startRequests(): void {
		let started = 0;
		for (const item of this.#items) {
			if (started >= this.#inFlight) return;
			if (item.kind !== "text" || item.abort.signal.aborted) continue;
			if (item.result === undefined) {
				const signal = AbortSignal.any([item.abort.signal, this.#options.signal]);
				item.result = this.#options.synthesize(item.text, signal);
				item.result.catch(() => {});
			}
			started++;
		}
	}

	async #pump(): Promise<void> {
		if (this.#pumping) return;
		this.#pumping = true;
		try {
			while (!this.#closed && this.#items.length > 0) await this.#deliverNext();
		} finally {
			this.#pumping = false;
		}
	}

	async #deliverNext(): Promise<void> {
		const item = this.#items[0];
		if (item === undefined) return;
		if (item.kind === "flush") {
			this.#items.shift();
			if (!this.#discardingReply) this.events.emit({ t: "end" });
			this.#discardingReply = false;
			this.#replySeconds = 0;
			this.#startRequests();
			return;
		}
		if (this.#discardingReply) {
			this.#items.shift();
			item.abort.abort();
			return;
		}
		this.#startRequests();
		const epoch = this.#epoch;
		let pcm: Uint8Array;
		try {
			pcm = await (item.result as Promise<Uint8Array>);
		} catch (error) {
			if (epoch !== this.#epoch || this.#closed) return;
			this.#items.shift();
			this.#failReply(error);
			return;
		}
		if (epoch !== this.#epoch || this.#closed) return;
		this.#items.shift();
		this.#emitClip(item.text, pcm);
		this.#startRequests();
	}

	#emitClip(text: string, pcm: Uint8Array): void {
		if (pcm.byteLength === 0) return;
		this.events.emit({ t: "audio", pcm });
		const seconds = pcm.byteLength / BYTES_PER_SAMPLE / this.sampleRate;
		const words = estimateWords(text, this.#replySeconds, seconds);
		if (words.length > 0) this.events.emit({ t: "words", words });
		this.#replySeconds += seconds;
	}

	#failReply(error: unknown): void {
		this.#discardingReply = true;
		for (const item of this.#items) {
			if (item.kind === "flush") break;
			item.abort.abort();
		}
		this.events.emit({ t: "error", message: this.#options.describeFailure(error) });
	}
}
