import { LIVE_MODEL, REALTIME_FLASH_MODEL } from "../catalog";
import { kindForCode } from "../failure";
import type { VoiceFailureKind } from "../kit/failure";
import { isRecord } from "../kit/guards";

export const LIVE_PATH = `/api-ws/v1/live?model=${LIVE_MODEL}`;
export const LIVE_INPUT_RATE = 16_000;
export const LIVE_OUTPUT_RATE = 24_000;

const DUPLEX_FOREGROUND_MODEL = "qwen-audio-4.0-realtime-preview";

export type TranscriptRole = "user" | "assistant";
export type LiveCloseReason = "close_requested" | "expired" | "content" | "remote_hangup" | "connection_lost";

export interface ContextLine {
	readonly role: TranscriptRole;
	readonly content: string;
}

export interface Delegation {
	readonly t: "delegation";
	readonly eventId: string;
	readonly id: string;
	readonly summary: string;
	readonly context: readonly ContextLine[];
	readonly supplements: readonly string[];
}

export type LiveFrame =
	| { readonly t: "started" }
	| { readonly t: "audio"; readonly pcm: Uint8Array }
	| {
			readonly t: "transcript";
			readonly role: TranscriptRole;
			readonly delta: string;
			readonly startMs: number;
			readonly endMs: number;
	  }
	| Delegation
	| { readonly t: "error"; readonly kind: VoiceFailureKind; readonly detail: string }
	| { readonly t: "closed"; readonly reason: LiveCloseReason };

const CLOSE_REASONS: Record<string, LiveCloseReason> = {
	close_requested: "close_requested",
	expired: "expired",
	content: "content",
	remote_hangup: "remote_hangup",
	connection_lost: "connection_lost",
};

function text(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function transcriptFrame(role: TranscriptRole, frame: Record<string, unknown>): LiveFrame | null {
	const delta = text(frame.delta);
	const startMs = count(frame.start_ms);
	const endMs = count(frame.end_ms);
	if (delta === undefined || startMs === undefined || endMs === undefined) return null;
	return { t: "transcript", role, delta, startMs, endMs };
}

function contextLines(context: unknown): ContextLine[] {
	if (!isRecord(context) || !Array.isArray(context.messages)) return [];
	const lines: ContextLine[] = [];
	for (const message of context.messages) {
		if (!isRecord(message)) continue;
		const content = text(message.content)?.trim();
		if (!content) continue;
		if (message.role === "user" || message.role === "assistant") lines.push({ role: message.role, content });
	}
	return lines;
}

function delegationFrame(frame: Record<string, unknown>): Delegation | null {
	const id = text(frame.delegation_id) ?? text(frame.task_id);
	if (id === undefined || id === "") return null;
	const supplements = Array.isArray(frame.supplements)
		? frame.supplements.flatMap(supplement => {
				const summary = isRecord(supplement) ? text(supplement.summary)?.trim() : undefined;
				return summary ? [summary] : [];
			})
		: [];
	return {
		t: "delegation",
		eventId: text(frame.event_id) ?? "",
		id,
		summary: text(frame.summary)?.trim() ?? "",
		context: contextLines(frame.context),
		supplements,
	};
}

function errorFrame(frame: Record<string, unknown>): LiveFrame {
	const error = isRecord(frame.error) ? frame.error : {};
	const type = text(error.type);
	const code = text(error.code) ?? "";
	const fallback: VoiceFailureKind = type === "server_error" ? "provider" : "refused";
	return {
		t: "error",
		kind: kindForCode(code, fallback),
		detail: [type, code, text(error.message)].filter(Boolean).join(" "),
	};
}

function decodePcm(base64: string): Uint8Array {
	const bytes = Buffer.from(base64, "base64");
	return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function parseLiveFrame(raw: string): LiveFrame | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isRecord(parsed)) return null;
	switch (parsed.type) {
		case "session.updated":
			return { t: "started" };
		case "session.output_audio.delta": {
			const delta = text(parsed.delta);
			return delta === undefined ? null : { t: "audio", pcm: decodePcm(delta) };
		}
		case "session.input_transcript.delta":
			return transcriptFrame("user", parsed);
		case "session.output_transcript.delta":
			return transcriptFrame("assistant", parsed);
		case "session.delegation.created":
			return delegationFrame(parsed);
		case "error":
			return errorFrame(parsed);
		case "session.closed":
			return { t: "closed", reason: CLOSE_REASONS[text(parsed.reason) ?? ""] ?? "connection_lost" };
		default:
			return null;
	}
}

export interface SessionUpdate {
	readonly model: string;
	readonly instructions: string;
	readonly voice: string;
}

export function sessionUpdate(update: SessionUpdate): string {
	const duplex = update.model !== REALTIME_FLASH_MODEL;
	return JSON.stringify({
		type: "session.update",
		event_id: "evt_session",
		session: {
			model: duplex ? DUPLEX_FOREGROUND_MODEL : REALTIME_FLASH_MODEL,
			modalities: ["text", "audio"],
			instructions: update.instructions,
			voice: update.voice,
			...(duplex ? { turn_detection: { type: "duplex" } } : {}),
			delegation: { type: "client" },
		},
	});
}

export function inputAudio(pcm: Uint8Array): string {
	return JSON.stringify({
		type: "session.input_audio.append",
		audio: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64"),
	});
}

export const CLOSE_SESSION = JSON.stringify({ type: "session.close", event_id: "evt_close" });

export function muteInput(muted: boolean, eventId: string): string {
	return JSON.stringify({
		type: muted ? "session.input_audio.mute" : "session.input_audio.unmute",
		event_id: eventId,
	});
}

export type ContextKind = "thinking" | "commentary";

export function appendContext(
	kind: ContextKind,
	delegationId: string | undefined,
	content: string,
	eventId: string,
): string {
	return JSON.stringify({
		type: `session.${kind}.append`,
		event_id: eventId,
		...(delegationId === undefined ? {} : { delegation_id: delegationId }),
		content,
	});
}
