import { homedir } from "node:os";
import type { ConverseSession, SpeechProvider } from "@dimension/sdk/provider";
import { type AccountRead, ConnectedQwenAccount, QWEN_PROVIDER_ID, readStoredAccount } from "./account";
import { DEFAULT_LIVE_VOICE, DEFAULT_TTS_VOICE, LIVE_MODEL, QWEN_CATALOG } from "./catalog";
import { QWEN_VENDOR, QwenError } from "./failure";
import { ClipSpeakSession } from "./kit/clip-session";
import { failureMessage } from "./kit/failure";
import { QwenListenSession, transcribeQwen } from "./listen";
import { DEFAULT_LIVE_TUNING, LiveSession, type LiveTuning } from "./live/session";
import { DEFAULT_TRANSPORT, type QwenTransport } from "./socket";
import { synthesizeQwen, TTS_MAX_INPUT_CHARACTERS, TTS_SAMPLE_RATE } from "./speak";

export interface QwenDeps {
	readonly fetch?: typeof fetch;
	readonly userHome?: string;
	readonly account?: () => Promise<AccountRead>;
	readonly transport?: QwenTransport;
	readonly live?: LiveTuning;
}

function option(options: Readonly<Record<string, unknown>> | undefined, name: string): string | undefined {
	const value = options?.[name];
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function createQwenProvider(deps: QwenDeps = {}): SpeechProvider {
	const connected = new ConnectedQwenAccount(deps.account ?? (() => readStoredAccount(deps.userHome ?? homedir())));
	const transport = deps.transport ?? DEFAULT_TRANSPORT;
	const live = deps.live ?? DEFAULT_LIVE_TUNING;
	const viaFetch = deps.fetch ? { fetch: deps.fetch } : {};

	return {
		id: QWEN_PROVIDER_ID,

		catalog: async () => QWEN_CATALOG,

		async status(ctx) {
			const readiness = await connected.readiness(ctx.env);
			return { speak: readiness, listen: readiness, converse: readiness };
		},

		async openSpeak(ctx, entry, opts) {
			const account = await connected.require();
			opts.signal.throwIfAborted();
			const instruction = option(entry.options, "instruction") ?? option(entry.options, "style");
			const language = option(entry.options, "language");
			return new ClipSpeakSession({
				sampleRate: TTS_SAMPLE_RATE,
				maxInputCharacters: TTS_MAX_INPUT_CHARACTERS,
				synthesize: (text, signal) =>
					synthesizeQwen(
						{ account, transport, env: ctx.env, signal, ...viaFetch },
						{
							model: entry.model,
							voice: entry.voice.trim() || DEFAULT_TTS_VOICE,
							text,
							...(instruction ? { instruction } : {}),
							...(language ? { language } : {}),
						},
					),
				describeFailure: error => failureMessage(error, QWEN_VENDOR),
				signal: opts.signal,
			});
		},

		async openListen(ctx, entry, opts) {
			const account = await connected.require();
			opts.signal.throwIfAborted();
			const language = entry.language?.trim() || undefined;
			return new QwenListenSession({
				model: entry.model,
				...(language ? { language } : {}),
				endSilenceMs: opts.endSilenceMs,
				transcribe: (input, signal) =>
					transcribeQwen({ account, transport, env: ctx.env, signal, ...viaFetch }, input),
				signal: opts.signal,
			});
		},

		async openConverse(ctx, entry, opts): Promise<ConverseSession> {
			if (opts.signal.aborted) throw new QwenError("cancelled");
			const account = await connected.require();
			const session = new LiveSession({
				account,
				env: ctx.env,
				transport,
				tuning: live,
				model: entry.model?.trim() || LIVE_MODEL,
				voice: entry.voice?.trim() || DEFAULT_LIVE_VOICE,
				instructions: opts.instructions,
				signal: opts.signal,
			});
			try {
				await session.start();
				return session;
			} catch (error) {
				session.dispose();
				throw error;
			}
		},
	};
}

export function createSpeechProvider(): SpeechProvider {
	return createQwenProvider();
}
