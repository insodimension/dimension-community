import { writeFile } from "node:fs/promises";
import type { ConverseEvent, ListenEvent, SpeakEvent, SpeechProviderContext } from "@dimension/sdk/provider";
import { DEFAULT_QWEN_REGION, parseAccount } from "../src/account";
import { ASR_FLASH_MODEL, LIVE_MODEL, TTS_FLASH_MODEL } from "../src/catalog";
import { createQwenProvider } from "../src/index";
import { pcm16Wav } from "../src/kit/wav";

const STEP_TIMEOUT_MS = 90_000;
const SENTENCE = "Please check how many tests are in this repository and tell me the number.";
const MIC_CHUNK_BYTES = 640;
const MIC_BYTES_PER_MS = 32;
const RESAMPLE_RATIO = 24_000 / 16_000;

const key = process.env.DASHSCOPE_API_KEY?.trim();
const workspaceId = process.env.DASHSCOPE_WORKSPACE_ID?.trim();
const outDir = process.argv[2];
if (!key || !workspaceId || !outDir) {
	console.log("smoke: skipped, needs DASHSCOPE_API_KEY, DASHSCOPE_WORKSPACE_ID and an output directory");
	process.exit(0);
}
const read = parseAccount({ access: key, workspaceId, region: process.env.DASHSCOPE_REGION ?? DEFAULT_QWEN_REGION });
if (!read.ok) throw new Error(`smoke: the account is incomplete (${read.missing})`);

const ctx: SpeechProviderContext = {
	home: ".",
	cwd: ".",
	env: process.env,
	settings: { get: () => undefined },
	credentials: {
		withAccess: () => Promise.reject(new Error("not used")),
		apiKey: () => Promise.reject(new Error("not used")),
	},
};
const provider = createQwenProvider({ account: async () => read });

function joined(chunks: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function downTo16k(pcm24: Uint8Array): Uint8Array {
	const input = new Int16Array(pcm24.buffer, pcm24.byteOffset, pcm24.byteLength / 2);
	const output = new Int16Array(Math.floor(input.length / RESAMPLE_RATIO));
	for (let i = 0; i < output.length; i++) output[i] = input[Math.floor(i * RESAMPLE_RATIO)] ?? 0;
	return new Uint8Array(output.buffer);
}

const speakStarted = performance.now();
const speak = await provider.openSpeak?.(
	ctx,
	{ model: process.env.SMOKE_TTS_MODEL ?? TTS_FLASH_MODEL, voice: process.env.SMOKE_VOICE ?? "Emily_v3.1" },
	{ signal: AbortSignal.timeout(STEP_TIMEOUT_MS), audioTags: false },
);
if (!speak) throw new Error("qwen offers no speak session");
speak.push(SENTENCE);
speak.flush();
const spoken: Uint8Array[] = [];
let firstAudioMs: number | undefined;
for await (const event of speak.events as AsyncIterable<SpeakEvent>) {
	if (event.t === "audio") {
		firstAudioMs ??= performance.now() - speakStarted;
		spoken.push(event.pcm);
	} else if (event.t === "error") throw new Error(`speak: ${event.message}`);
	else if (event.t === "end") break;
}
speak.close();
const speech24k = joined(spoken);
await writeFile(`${outDir}/speak.wav`, pcm16Wav({ sampleRate: speak.sampleRate, pcm: speech24k }));
console.log(
	`speak: ${(speech24k.byteLength / 48_000).toFixed(2)} s of audio, first audio after ${firstAudioMs?.toFixed(0)} ms`,
);

const speech16k = downTo16k(speech24k);
const silence = new Uint8Array(MIC_BYTES_PER_MS * 1_500);
const listen = await provider.openListen?.(
	ctx,
	{ model: ASR_FLASH_MODEL },
	{ signal: AbortSignal.timeout(STEP_TIMEOUT_MS), endSilenceMs: 600 },
);
if (!listen) throw new Error("qwen offers no listen session");
const heard: string[] = [];
const listening = (async () => {
	for await (const event of listen.events as AsyncIterable<ListenEvent>) {
		if (event.t === "final") {
			heard.push(event.text);
			return;
		}
		if (event.t === "status" && event.state === "error") throw new Error(`listen: ${event.message}`);
	}
})();
const mic = joined([speech16k, silence]);
for (let at = 0; at < mic.byteLength; at += MIC_CHUNK_BYTES) listen.push(mic.subarray(at, at + MIC_CHUNK_BYTES));
await listening;
listen.close();
console.log(`listen: "${heard.join(" ")}"`);

const live = await provider.openConverse?.(
	ctx,
	{ model: process.env.SMOKE_LIVE_MODEL ?? LIVE_MODEL },
	{
		signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
		instructions:
			"You are a voice assistant. Hand any question about the repository to the client and say its answer.",
		agentName: "Dimension",
		sessionId: "smoke",
	},
);
if (!live) throw new Error("qwen offers no converse session");
const reply: Uint8Array[] = [];
const transcript: string[] = [];
let delegated = "";
const callStarted = performance.now();
const call = (async () => {
	for await (const event of live.events as AsyncIterable<ConverseEvent>) {
		if (event.t === "audio") reply.push(event.pcm);
		else if (event.t === "transcript" && event.final) transcript.push(`${event.role}: ${event.text}`);
		else if (event.t === "delegate") {
			delegated = event.task;
			live.final(event.id, "Agent Final Message:\n\nThere are 42 tests.");
		} else if (event.t === "error") console.log(`live error: ${event.message}`);
		else if (event.t === "end") return event.reason;
	}
	return "closed";
})();
for (let at = 0; at < mic.byteLength; at += MIC_CHUNK_BYTES) {
	live.pushAudio?.(mic.subarray(at, at + MIC_CHUNK_BYTES));
	await Bun.sleep(MIC_CHUNK_BYTES / MIC_BYTES_PER_MS);
}
const quiet = new Uint8Array(MIC_CHUNK_BYTES);
while (performance.now() - callStarted < 25_000) {
	live.pushAudio?.(quiet);
	await Bun.sleep(MIC_CHUNK_BYTES / MIC_BYTES_PER_MS);
}
live.close();
const reason = await call;
const replyPcm = joined(reply);
await writeFile(`${outDir}/live.wav`, pcm16Wav({ sampleRate: 24_000, pcm: replyPcm }));
console.log(`live: ended (${reason}), ${(replyPcm.byteLength / 48_000).toFixed(2)} s of reply audio`);
console.log(`live: delegated task: ${delegated === "" ? "(none)" : JSON.stringify(delegated)}`);
for (const line of transcript) console.log(`live: ${line}`);
