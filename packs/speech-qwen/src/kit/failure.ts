import { truncate } from "./text";

export type VoiceFailureKind =
	| "no-key"
	| "key"
	| "not-offered"
	| "busy"
	| "refused"
	| "provider"
	| "unreachable"
	| "timeout"
	| "cancelled"
	| "protocol";

const SENTENCES: Readonly<Record<VoiceFailureKind, (vendor: string) => string>> = {
	"no-key": vendor => `No ${vendor} API key is connected.`,
	key: vendor => `${vendor} did not accept the connected API key.`,
	"not-offered": vendor => `${vendor} does not offer this model or voice to the connected account.`,
	busy: vendor => `${vendor} is limiting requests from the connected account, or its quota is used up.`,
	refused: vendor => `${vendor} refused the request.`,
	provider: vendor => `${vendor} had a problem on its side.`,
	unreachable: vendor => `Could not reach ${vendor}.`,
	timeout: vendor => `${vendor} did not answer in time.`,
	cancelled: vendor => `The request to ${vendor} was cancelled.`,
	protocol: vendor => `${vendor} answered in a way this app did not expect.`,
};

export interface VoiceFailureInit {
	readonly status?: number;
	readonly detail?: string;
}

export class VoiceFailure extends Error {
	override readonly name = "VoiceFailure";
	readonly vendor: string;
	readonly kind: VoiceFailureKind;
	readonly status: number | undefined;
	readonly detail: string | undefined;

	constructor(vendor: string, kind: VoiceFailureKind, init: VoiceFailureInit = {}) {
		const sentence = SENTENCES[kind](vendor);
		super(init.detail ? `${sentence} ${init.detail}` : sentence);
		this.vendor = vendor;
		this.kind = kind;
		this.status = init.status;
		this.detail = init.detail;
	}
}

export function kindForHttpStatus(status: number): VoiceFailureKind {
	if (status === 401 || status === 403) return "key";
	if (status === 404) return "not-offered";
	if (status === 402 || status === 429) return "busy";
	if (status >= 500) return "provider";
	return "refused";
}

export function scrubSecret(text: string, secret: string): string {
	const clean = secret === "" ? text : text.replaceAll(secret, "<key>");
	return truncate(clean.trim().replaceAll(/\s+/g, " "));
}

export function failureMessage(error: unknown, vendor: string): string {
	if (error instanceof VoiceFailure) return error.message;
	return new VoiceFailure(vendor, "protocol").message;
}
