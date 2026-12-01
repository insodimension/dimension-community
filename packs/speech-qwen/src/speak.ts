import { classifyQwenFailure, QWEN_VENDOR, QwenError } from "./failure";
import { scrubSecret } from "./kit/failure";
import { isRecord } from "./kit/guards";
import { requestVoice } from "./kit/http";
import { originOf, type QwenCall, requestHeaders } from "./socket";

const TTS_PATH = "/api/v1/services/audio/tts/SpeechSynthesizer";
export const TTS_SAMPLE_RATE = 24_000;
export const TTS_MAX_INPUT_CHARACTERS = 2_000;

export interface SynthesisInput {
	readonly model: string;
	readonly voice: string;
	readonly text: string;
	readonly instruction?: string;
	readonly language?: string;
}

function synthesisRequest(input: SynthesisInput): unknown {
	return {
		model: input.model,
		input: {
			text: input.text,
			voice: input.voice,
			format: "pcm",
			sample_rate: TTS_SAMPLE_RATE,
			...(input.instruction ? { instruction: input.instruction } : {}),
			...(input.language ? { language_hints: [input.language] } : {}),
		},
	};
}

function audioOfEvents(body: string, key: string): Uint8Array {
	const chunks: Buffer[] = [];
	for (const line of body.split(/\r?\n/)) {
		if (!line.startsWith("data:")) continue;
		let event: unknown;
		try {
			event = JSON.parse(line.slice(5));
		} catch {
			continue;
		}
		if (isRecord(event) && typeof event.code === "string" && event.code !== "") {
			const verdict = classifyQwenFailure(400, event);
			throw new QwenError(
				verdict.kind,
				verdict.detail === undefined ? {} : { detail: scrubSecret(verdict.detail, key) },
			);
		}
		const output = isRecord(event) && isRecord(event.output) ? event.output : undefined;
		const audio = output !== undefined && isRecord(output.audio) ? output.audio : undefined;
		if (typeof audio?.data === "string" && audio.data !== "") chunks.push(Buffer.from(audio.data, "base64"));
	}
	const pcm = Buffer.concat(chunks);
	return new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength - (pcm.byteLength % 2));
}

export async function synthesizeQwen(call: QwenCall, input: SynthesisInput): Promise<Uint8Array> {
	const { account, env, signal, transport } = call;
	const pcm = await requestVoice(
		{
			vendor: QWEN_VENDOR,
			url: `${originOf(transport, account, "https")}${TTS_PATH}`,
			method: "POST",
			headers: { ...requestHeaders(account, env), "X-DashScope-SSE": "enable" },
			body: synthesisRequest(input),
			secret: account.key,
			timeoutMs: transport.requestTimeoutMs,
			signal,
			env,
			classify: classifyQwenFailure,
			...(call.fetch ? { fetch: call.fetch } : {}),
		},
		async response => audioOfEvents(await response.text(), account.key),
	);
	if (pcm.byteLength === 0) throw new QwenError("protocol", { detail: "The answer carried no audio." });
	return pcm;
}
