import type { ConverseEvent, ConverseMedia, ConversePhase, ConverseSession } from "@dimension/sdk/provider";
import type { QwenAccount } from "../account";
import { frameFailure, QwenError } from "../failure";
import { EventChannel } from "../kit/channel";
import { scrubSecret } from "../kit/failure";
import { SampleAligner } from "../kit/pcm";
import { chunkByBytes } from "../kit/text";
import { TurnTracker } from "../kit/turns";
import { connectQwen, type QwenTransport } from "../socket";
import {
	appendContext,
	CLOSE_SESSION,
	type ContextKind,
	type Delegation,
	inputAudio,
	LIVE_INPUT_RATE,
	LIVE_OUTPUT_RATE,
	LIVE_PATH,
	type LiveCloseReason,
	type LiveFrame,
	muteInput,
	parseLiveFrame,
	sessionUpdate,
	type TranscriptRole,
} from "./protocol";

export interface LiveTuning {
	readonly startTimeoutMs: number;
	readonly closeGraceMs: number;
	readonly turnGapMs: number;
	readonly turnIdleMs: number;
	readonly appendChunkBytes: number;
	readonly taskCapChars: number;
}

export const DEFAULT_LIVE_TUNING: LiveTuning = {
	startTimeoutMs: 10_000,
	closeGraceMs: 2_000,
	turnGapMs: 1_500,
	turnIdleMs: 1_800,
	appendChunkBytes: 1_000,
	taskCapChars: 2_000,
};

export interface LiveSessionConfig {
	readonly account: QwenAccount;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly transport: QwenTransport;
	readonly tuning: LiveTuning;
	readonly model: string;
	readonly voice: string;
	readonly instructions: string;
	readonly signal: AbortSignal;
}

const OUTPUT_MS_PER_BYTE = 1000 / (LIVE_OUTPUT_RATE * 2);
const ROLES: readonly TranscriptRole[] = ["user", "assistant"];
const PROGRESS_PREFIX = "Progress: ";
const ANSWERED_TOGETHER_NOTE = "This request was answered together with the latest one.";
const CONNECTION_DROPPED = new QwenError("unreachable", { detail: "The call's connection dropped." }).message;
const ROLE_LABEL: Record<TranscriptRole, string> = { user: "User: ", assistant: "Voice assistant: " };
const TASK_LABEL = "Task: ";

type EndReason = Extract<ConverseEvent, { t: "end" }>["reason"];

const END_REASON: Record<LiveCloseReason, EndReason> = {
	expired: "expired",
	close_requested: "client",
	connection_lost: "error",
	content: "content",
	remote_hangup: "provider",
};

export function delegationTask(delegation: Delegation, followUp: boolean, capChars: number): string {
	const supplements = delegation.supplements.join(" ");
	const lastUserLine = delegation.context.findLast(line => line.role === "user")?.content ?? "";
	const request = (followUp ? supplements || delegation.summary : delegation.summary || supplements) || lastUserLine;
	if (request === "") return "";
	const bounded = request.length > capChars ? request.slice(-capChars) : request;
	if (followUp) return bounded;
	const context: string[] = [];
	let size = TASK_LABEL.length + bounded.length;
	for (const line of delegation.context.toReversed()) {
		const entry = `${ROLE_LABEL[line.role]}${line.content.replaceAll(/\s+/g, " ")}`;
		size += entry.length + 1;
		if (size > capChars) break;
		context.unshift(entry);
	}
	return context.length === 0 ? bounded : [...context, `${TASK_LABEL}${bounded}`].join("\n");
}

export class LiveSession implements ConverseSession {
	readonly media: ConverseMedia = { kind: "relay", inputRate: LIVE_INPUT_RATE, outputRate: LIVE_OUTPUT_RATE };
	readonly events: AsyncIterable<ConverseEvent>;

	readonly #config: LiveSessionConfig;
	readonly #channel = new EventChannel<ConverseEvent>();
	readonly #abort = new AbortController();
	readonly #started = Promise.withResolvers<void>();
	readonly #inputAligner = new SampleAligner();
	readonly #outputAligner = new SampleAligner();
	readonly #turns: Record<TranscriptRole, TurnTracker>;
	readonly #turnTimers: Partial<Record<TranscriptRole, Timer>> = {};
	readonly #seenEvents = new Set<string>();
	readonly #issued = new Set<string>();
	readonly #open = new Set<string>();
	readonly #onSessionAbort = (): void => this.close();
	#socket: WebSocket | undefined;
	#linger: Timer | undefined;
	#speechEndsAt = 0;
	#speechTimer: Timer | undefined;
	#phase: ConversePhase = "connecting";
	#muted = false;
	#live = false;
	#ended = false;
	#commands = 0;

	constructor(config: LiveSessionConfig) {
		this.#config = config;
		this.events = this.#channel;
		this.#turns = {
			user: new TurnTracker(config.tuning.turnGapMs),
			assistant: new TurnTracker(config.tuning.turnGapMs),
		};
		this.#started.promise.catch(() => {});
		this.#channel.emit({ t: "phase", phase: "connecting" });
		config.signal.addEventListener("abort", this.#onSessionAbort, { once: true });
	}

	async start(): Promise<void> {
		const { account, env, transport, tuning, model, voice, instructions, signal } = this.#config;
		if (signal.aborted) throw new QwenError("cancelled");
		const timeout = setTimeout(() => this.#started.reject(new QwenError("timeout")), tuning.startTimeoutMs);
		const cancelled = (): void => this.#started.reject(new QwenError("cancelled"));
		this.#abort.signal.addEventListener("abort", cancelled, { once: true });
		try {
			this.#socket = await connectQwen({
				transport,
				account,
				env,
				path: LIVE_PATH,
				subject: "Qwen live",
				signal: this.#abort.signal,
				onFrame: frame => this.#onFrame(frame),
				onClose: () => this.#onSocketClose(),
			});
			this.#socket.send(sessionUpdate({ model, instructions, voice }));
			await this.#started.promise;
		} finally {
			clearTimeout(timeout);
			this.#abort.signal.removeEventListener("abort", cancelled);
		}
	}

	dispose(): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#started.reject(new QwenError("cancelled"));
		this.#clearTimers();
		this.#config.signal.removeEventListener("abort", this.#onSessionAbort);
		this.#abort.abort();
		this.#socket?.close(1000, "done");
		this.#channel.close();
	}

	#onFrame(raw: string): void {
		const frame = parseLiveFrame(raw);
		if (frame === null) return;
		if (this.#ended) {
			if (frame.t === "closed") this.#closeSocket();
			return;
		}
		if (this.#live) {
			this.#handle(frame);
			return;
		}
		if (frame.t === "started") {
			this.#live = true;
			this.#started.resolve();
			this.#syncPhase();
		} else if (frame.t === "error") {
			this.#started.reject(frameFailure(frame.kind, scrubSecret(frame.detail, this.#config.account.key)));
		} else if (frame.t === "closed") {
			this.#started.reject(
				new QwenError("unreachable", { detail: `The session closed before it started (${frame.reason}).` }),
			);
		}
	}

	#handle(frame: LiveFrame): void {
		switch (frame.t) {
			case "audio":
				this.#onAudio(frame.pcm);
				break;
			case "transcript":
				this.#onTranscript(frame.role, frame.delta, frame.startMs, frame.endMs);
				break;
			case "delegation":
				this.#onDelegation(frame);
				break;
			case "error":
				this.#channel.emit({ t: "error", message: new QwenError(frame.kind).message });
				break;
			case "closed":
				this.#finish(END_REASON[frame.reason]);
				this.#closeSocket();
				break;
			case "started":
				break;
		}
	}

	#onAudio(pcm: Uint8Array): void {
		const whole = this.#outputAligner.push(pcm);
		if (whole.byteLength === 0) return;
		this.#channel.emit({ t: "audio", pcm: whole, rate: LIVE_OUTPUT_RATE });
		const now = performance.now();
		this.#speechEndsAt = Math.max(now, this.#speechEndsAt) + whole.byteLength * OUTPUT_MS_PER_BYTE;
		clearTimeout(this.#speechTimer);
		this.#speechTimer = setTimeout(() => {
			this.#speechTimer = undefined;
			this.#speechEndsAt = 0;
			this.#syncPhase();
		}, this.#speechEndsAt - now);
		this.#syncPhase();
	}

	#onTranscript(role: TranscriptRole, delta: string, startMs: number, endMs: number): void {
		const update = this.#turns[role].add(delta, startMs, endMs);
		if (update.closed !== undefined) this.#emitTurn(role, update.closed.text, update.closed.turn, true);
		if (update.open.text !== "") this.#emitTurn(role, update.open.text, update.open.turn, false);
		clearTimeout(this.#turnTimers[role]);
		this.#turnTimers[role] = setTimeout(() => this.#closeTurn(role), this.#config.tuning.turnIdleMs);
	}

	#closeTurn(role: TranscriptRole): void {
		this.#turnTimers[role] = undefined;
		const closed = this.#turns[role].close();
		if (closed === undefined || this.#ended) return;
		this.#emitTurn(role, closed.text, closed.turn, true);
	}

	#emitTurn(role: TranscriptRole, text: string, turn: number, final: boolean): void {
		this.#channel.emit({ t: "transcript", role, text, turn, final });
	}

	#onDelegation(delegation: Delegation): void {
		if (delegation.eventId !== "") {
			if (this.#seenEvents.has(delegation.eventId)) return;
			this.#seenEvents.add(delegation.eventId);
		}
		const followUp = this.#issued.has(delegation.id);
		this.#issued.add(delegation.id);
		this.#open.add(delegation.id);
		this.#channel.emit({
			t: "delegate",
			id: delegation.id,
			task: delegationTask(delegation, followUp, this.#config.tuning.taskCapChars),
		});
		this.#syncPhase();
	}

	#onSocketClose(): void {
		if (!this.#live) {
			this.#started.reject(
				new QwenError("unreachable", { detail: "The connection closed before the session started." }),
			);
			return;
		}
		if (this.#ended) {
			clearTimeout(this.#linger);
			return;
		}
		this.#channel.emit({ t: "error", message: CONNECTION_DROPPED, unreachable: true });
		this.#finish("error");
	}

	#syncPhase(): void {
		if (this.#ended) return;
		const phase: ConversePhase = this.#muted
			? "muted"
			: !this.#live
				? "connecting"
				: performance.now() < this.#speechEndsAt
					? "speaking"
					: this.#open.size > 0
						? "working"
						: "listening";
		if (phase === this.#phase) return;
		this.#phase = phase;
		this.#channel.emit({ t: "phase", phase });
	}

	#send(frame: string): void {
		const socket = this.#socket;
		if (socket === undefined || socket.readyState !== WebSocket.OPEN) return;
		try {
			socket.send(frame);
		} catch {
			this.#channel.emit({ t: "error", message: CONNECTION_DROPPED, unreachable: true });
			this.#finish("error");
		}
	}

	#append(kind: ContextKind, delegationId: string | undefined, text: string): void {
		for (const chunk of chunkByBytes(text, this.#config.tuning.appendChunkBytes)) {
			this.#commands += 1;
			this.#send(appendContext(kind, delegationId, chunk, `evt_${this.#commands}`));
		}
	}

	pushAudio(pcm: Uint8Array): void {
		if (this.#ended || this.#muted || !this.#live) return;
		const whole = this.#inputAligner.push(pcm);
		if (whole.byteLength > 0) this.#send(inputAudio(whole));
	}

	mute(muted: boolean): void {
		if (this.#ended || this.#muted === muted) return;
		this.#muted = muted;
		this.#commands += 1;
		this.#send(muteInput(muted, `evt_${this.#commands}`));
		this.#syncPhase();
	}

	progress(delegationId: string, text: string): void {
		if (this.#ended || !this.#issued.has(delegationId)) return;
		this.#append("thinking", delegationId, `${PROGRESS_PREFIX}${text}`);
	}

	final(delegationId: string, text: string): void {
		if (this.#ended) return;
		const answered = this.#issued.has(delegationId) ? delegationId : undefined;
		for (const id of this.#open) if (id !== answered) this.#append("thinking", id, ANSWERED_TOGETHER_NOTE);
		this.#append("commentary", answered, text);
		this.#open.clear();
		this.#syncPhase();
	}

	close(): void {
		if (this.#ended) return;
		this.#send(CLOSE_SESSION);
		this.#finish("client");
		if (this.#socket === undefined) {
			this.#abort.abort();
			return;
		}
		this.#linger = setTimeout(() => this.#closeSocket(), this.#config.tuning.closeGraceMs);
	}

	#finish(reason: EndReason): void {
		if (this.#ended) return;
		this.#ended = true;
		if (!this.#live) this.#started.reject(new QwenError("cancelled"));
		this.#clearTimers();
		this.#config.signal.removeEventListener("abort", this.#onSessionAbort);
		for (const role of ROLES) {
			const closed = this.#turns[role].close();
			if (closed !== undefined) this.#emitTurn(role, closed.text, closed.turn, true);
		}
		this.#channel.emit({ t: "end", reason });
		this.#channel.close();
		if (reason !== "client") this.#closeSocket();
	}

	#clearTimers(): void {
		clearTimeout(this.#speechTimer);
		for (const role of ROLES) clearTimeout(this.#turnTimers[role]);
	}

	#closeSocket(): void {
		clearTimeout(this.#linger);
		this.#linger = undefined;
		this.#abort.abort();
		const socket = this.#socket;
		if (socket !== undefined && socket.readyState === WebSocket.OPEN) socket.close(1000, "done");
	}
}
