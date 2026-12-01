import type { SpeechModelInfo, SpeechProviderCatalog } from "@dimension/sdk/provider";
import { FLASH_VOICES, POLYGLOT_VOICES } from "./voices";

export const LIVE_MODEL = "qwen-audio-3.1-live";
export const REALTIME_FLASH_MODEL = "qwen-audio-3.1-realtime-flash";
export const TTS_FLASH_MODEL = "qwen-audio-3.1-tts-flash";
const TTS_PLUS_MODEL = "qwen-audio-3.1-tts-plus";
export const ASR_FLASH_MODEL = "qwen-audio-3.1-asr-flash";

const LIVE_VOICES = [
	["yunshu", "Yunshu"],
	["xiaoman", "Xiaoman"],
	["wanfeng", "Wanfeng"],
	["qingyou", "Qingyou"],
	["poxiao", "Poxiao"],
	["maiya", "Maiya"],
	["wulong", "Wulong"],
	["xuesong", "Xuesong"],
] as const;

export const DEFAULT_LIVE_VOICE = "yunshu";
export const DEFAULT_TTS_VOICE = "longanhuan_v3.1";

const LIVE_VOICE_INFO = LIVE_VOICES.map(([id, label]) => ({ id, label }));

const CONVERSE_MODELS: readonly SpeechModelInfo[] = [
	{
		id: LIVE_MODEL,
		label: "Qwen-Audio-3.1-Live",
		description:
			"Talk live: a full-duplex voice listens while it speaks, hands anything about the repo to your agent and says the answer in its own words. Billed by Model Studio per second the call is open, silence included.",
		voices: LIVE_VOICE_INFO,
	},
	{
		id: REALTIME_FLASH_MODEL,
		label: "Qwen-Audio-3.1-Realtime-Flash",
		description:
			"The same live call with the faster Flash voice taking turns instead of talking over you. Billed by Model Studio per second the call is open.",
		voices: LIVE_VOICE_INFO,
	},
];

const SPEAK_MODELS: readonly SpeechModelInfo[] = [
	{
		id: TTS_FLASH_MODEL,
		label: "Qwen-Audio-3.1-TTS-Flash",
		description:
			"Fast speech in 65 languages: four voices that also speak Chinese dialects, premium English voices and one native voice per language.",
		voices: FLASH_VOICES,
	},
	{
		id: TTS_PLUS_MODEL,
		label: "Qwen-Audio-3.1-TTS-Plus",
		description:
			"Qwen's highest-quality voices, steerable by a spoken style. Slower than Flash: suited to narration more than quick replies.",
		voices: POLYGLOT_VOICES,
	},
];

const LISTEN_MODELS: readonly SpeechModelInfo[] = [
	{
		id: ASR_FLASH_MODEL,
		label: "Qwen-Audio-3.1-ASR-Flash",
		description:
			"Dictation in 59 languages and Chinese dialects: each stretch of speech is transcribed when you pause.",
	},
];

export const QWEN_CATALOG: SpeechProviderCatalog = {
	converse: CONVERSE_MODELS,
	speak: SPEAK_MODELS,
	listen: LISTEN_MODELS,
	converseMedia: "relay",
	freeFormVoice: true,
	audioTags: false,
};
