import { kindForHttpStatus, VoiceFailure, type VoiceFailureKind } from "./kit/failure";
import { isRecord } from "./kit/guards";
import type { FailureClassifier } from "./kit/http";

export const QWEN_VENDOR = "Qwen";

export class QwenError extends VoiceFailure {
	readonly code: "no-key" | undefined;
	readonly unreachable: boolean;

	constructor(kind: VoiceFailureKind, init: { readonly status?: number; readonly detail?: string } = {}) {
		super(QWEN_VENDOR, kind, init);
		this.code = kind === "no-key" ? "no-key" : undefined;
		this.unreachable = kind === "unreachable" || kind === "timeout";
	}
}

const FRAME_STATUS: Partial<Record<VoiceFailureKind, number>> = {
	key: 401,
	"not-offered": 404,
	busy: 429,
	provider: 500,
};

export function frameFailure(kind: VoiceFailureKind, detail: string): QwenError {
	const status = FRAME_STATUS[kind];
	return new QwenError(kind, status === undefined ? { detail } : { status, detail });
}

const KEY_CODES = /invalidapikey|invalid_api_key|unauthorized|accessdenied|access_denied/i;
const BUSY_CODES = /throttl|ratelimit|rate_limit|quota|arrearage/i;
const MISSING_CODES = /modelnotfound|model_not_found|notfound|not_found/i;

export function kindForCode(code: string, fallback: VoiceFailureKind): VoiceFailureKind {
	if (KEY_CODES.test(code)) return "key";
	if (BUSY_CODES.test(code)) return "busy";
	if (MISSING_CODES.test(code)) return "not-offered";
	return fallback;
}

export const classifyQwenFailure: FailureClassifier = (status, body) => {
	const code = isRecord(body) && typeof body.code === "string" ? body.code : "";
	const message = isRecord(body) && typeof body.message === "string" ? body.message : "";
	const detail = [code, message].filter(Boolean).join(": ");
	return { kind: kindForCode(code, kindForHttpStatus(status)), ...(detail ? { detail } : {}) };
};
