# Qwen voice

## What it is

A speech provider for Dimension on Alibaba Cloud Model Studio: **live voice conversations** through
Qwen-Audio-3.1-Live (full duplex: it listens while it speaks and hands anything about your repo to your own agent),
an agent's replies spoken by Qwen-Audio-3.1-TTS-Flash or TTS-Plus, and dictation by Qwen-Audio-3.1-ASR-Flash. A voice
profile picks it by naming the provider `qwen`.

## What it contains

- **The `qwen` speech provider** (`src/index.ts`), declared `speak: true`, `listen: true`, `converse: true`, and
  publishing a catalog model for each: `qwen-audio-3.1-live` and `qwen-audio-3.1-realtime-flash` (converse, eight
  voices such as `yunshu`), `qwen-audio-3.1-tts-flash` (speak, four voices that also speak Chinese dialects, fifteen
  English voices and one native voice for each of 65 languages) and `qwen-audio-3.1-tts-plus` (speak, the four
  multilingual voices), and `qwen-audio-3.1-asr-flash` (listen). The catalog takes any voice id, not only the listed
  ones.
- **Speaking** (`src/speak.ts`). Each sentence group of at most 2,000 characters is one streamed request; the audio
  comes back as 24 kHz PCM and is played in order, two requests in flight. A profile entry may add `instruction` (or
  `style`), a spoken style for TTS-Plus, and `language`, a hint.
- **Listening** (`src/listen.ts`). The microphone is never streamed: an end-of-speech detector on this machine cuts
  each stretch of speech when you pause for the profile's `endSilenceMs`, and only that stretch is sent, as one WAV, to
  be transcribed. Muting ends the stretch in progress. A failed transcription ends the session with the reason.
- **Live calls** (`src/live/`). The engine holds the call's socket and carries microphone audio up and the voice down.
  When the voice decides a request needs your agent it delegates it; the agent's progress goes back to the voice as
  silent context and its final answer as something to say. `qwen-audio-3.1-live` talks over you the way people do;
  `qwen-audio-3.1-realtime-flash` takes turns.
- **Failures in plain words.** Whatever fails, the message is one of the pack's own sentences ("Qwen did not accept
  the connected API key", "Could not reach Qwen") and never the provider's text or the key. An error thrown from
  opening a voice, a listener or a call also carries `status`, `code: "no-key"` or `unreachable: true`, so the engine
  can classify it without reading the message.
- **Two voice profiles.** `qwen` (`voice-profiles/qwen.yml`) listens with ASR-Flash (language `en`) and speaks with
  TTS-Flash in the `Emily_v3.1` voice and names nothing else, so choosing it can never start an on-device model
  download. `live-qwen` (`voice-profiles/live-qwen.yml`) puts Qwen-Audio-3.1-Live under `converse`, TTS-Flash under
  `speak` (with an on-device Kokoro voice as the spoken fallback) and a local Parakeet listener.
- **A connect form** (`connect/key.template.json`) for the API key, the workspace ID and the region.

No tools, skills, prompts or rules.

## Who can use it

Anyone running Dimension 0.11.4 or newer (`requires.dimension`). It is off until you enable it
(`defaultEnabled: false`) and connect it. You need an Alibaba Cloud Model Studio account and three things from it:

1. **An API key**, created under Model Studio, API Keys, in the region you will use. A key works only in its own
   region.
2. **The workspace ID** from the same region (Model Studio, Settings, Workspace; it looks like `llm-...`).
   Qwen-Audio-3.1 answers only on a workspace's own address.
3. **The region**: Singapore (`ap-southeast-1`, the default) or China (Beijing) (`cn-beijing`).

Paste them into the pack's connect form, then choose Qwen in a voice profile. A key that is only set in the
environment (`DASHSCOPE_API_KEY`) is not used; the pack says so when it finds one.

## Limits and risks

- **The key.** It is stored only on this machine (`~/.config/dimension-speech/qwen.json`) and is sent only, as a
  `Bearer` header, to your workspace's own address, `<workspace>.<region>.maas.aliyuncs.com`. A redirect is refused,
  so the key is never sent anywhere else. It is never logged, put in a URL or echoed in an error, and an error body is
  read only up to 4 KB.
- **A live call is billed per second it is open**, silence included, by Model Studio. Hang up when you are done; the
  engine's own idle hang-up also ends a quiet call. Check Model Studio's pricing page before relying on a figure.
- **What leaves the machine.** Text to be spoken, each stretch of dictated speech, and during a live call your
  microphone audio, the call's transcripts and the answers your agent gives the voice. A delegated request is sent to
  your agent with at most 2,000 characters of the call's recent lines.
- **Proxies.** `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` (and their lower-case forms) are honoured.

## Build and test

```sh
bun test                          # from this folder: provider, account, speaking, listening, live calls, protocol, profiles
bunx tsc --noEmit -p tsconfig.json
bun run check                     # biome
bun run smoke <out-dir>           # live check against Model Studio; needs DASHSCOPE_API_KEY and DASHSCOPE_WORKSPACE_ID, skipped without them
```

There is no build step: the engine loads `src/index.ts`. The tests run against local fake servers and never reach
Alibaba Cloud.
