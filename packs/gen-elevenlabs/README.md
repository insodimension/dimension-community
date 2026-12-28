# ElevenLabs Music and SFX

## What it is

ElevenLabs music and sound effects for the agent, through the ElevenLabs API, fal or WaveSpeed. It is a
connector for the engine's `generation` jobs and adds no tool of its own.

## What it contains

- **A `generation` provider, id `elevenlabs`.** It produces `music` and `sfx` (`runtime: "api"`).
- **Three models**:
  - `music_v2_5`, Eleven Music v2.5: ElevenLabs `music_v2_5`, fal `elevenlabs/music/v2.5`, WaveSpeed
    `elevenlabs/music-v2.5`. Options: `durationSeconds` (3 to 600 s through the ElevenLabs API, 3 to 120 s through
    fal or WaveSpeed, default 10) and `instrumental` (default `true`). A longer track than fal and WaveSpeed take
    runs on the direct route.
  - `eleven_text_to_sound_v3`, Eleven SFX v3: ElevenLabs `eleven_text_to_sound_v3`, fal
    `elevenlabs/sound-effects/v3`, WaveSpeed `elevenlabs/sound-effects-v3`. Options: `duration` (0.5 to 30 s,
    default 5) and `promptInfluence` (0 to 1, default 0.3).
  - `eleven_text_to_sound_v2`, Eleven SFX v2: the same, up to 22 s, plus `loop`. ElevenLabs removes v2 on
    2027-03-01.
- **`production`.** Every model also takes `production`, the id of an existing production: the finished file
  is vetted and landed in that production's `media/` folder with an asset record (provider `elevenlabs`, the
  model id above), through `@dimension/media-process`. Inside a production's folder it is used without being
  named.
- **The ElevenLabs API answers with the audio itself.** A sound effect is written into the job's folder at submit.
  Music is made in the background for up to 20 minutes: the job answers at once, reads `running` until the track
  arrives, and lands it then. ElevenLabs gives no way to stop or resume a request, so a running music job cannot
  be cancelled, and one that is running when Dimension quits is lost and held at its quote.
- **Routes, cheapest first.** The `route` setting (Tools → ElevenLabs Music and SFX) is `auto` or one route.
  `auto` prices the request on every ready route and runs the cheapest: WaveSpeed and fal by their live
  pricing APIs, the direct route by the price `models.json` records with its source and date. The quote names
  the route it chose, and the result's `meta` records the route and the vendor's task id. A pinned route that
  is not connected makes the pack say so instead of switching.

No tools, skills, rules or components.

## Who can use it

Off by default (`defaultEnabled: false`); switch it on, then connect a route. This pack has no Connect form:
the direct route uses the ElevenLabs API key connected on the **ElevenLabs** speech pack
(`~/.config/dimension-speech/elevenlabs.json`), sent only to `api.elevenlabs.io`, so one key serves speech,
music and sound effects. A route through fal or WaveSpeed is ready when that generators pack is connected
(`~/.config/dimension-gen-fal/key.json`, `~/.config/dimension-gen-wavespeed/key.json`): the key is read from
there and sent only to that aggregator.

## Limits and risks

- **Every job spends real money.** ElevenLabs lists music at $0.15 a minute and sound effects at $0.12 a
  minute; on a subscription plan the job spends the account's credits. fal bills music at $0.60 and WaveSpeed
  at $0.75 per started minute, so a short cue costs a whole minute there (the recorded fallback price rounds
  the length up to whole minutes too); fal bills sound effects at $0.002 a
  second, WaveSpeed $0.0022 (v2) and $0.002 (v3) (2026-11-25).
- **No licence is cleared by default.** ElevenLabs allows commercial use on paid plans only, and its music
  terms exclude film, TV, radio and studio games below the Enterprise Music plan. The plan is the account's,
  which this pack cannot see, so every route records `unknown` until you turn on **My ElevenLabs plan allows
  commercial use** (Tools → ElevenLabs Music and SFX, `gen-elevenlabs.commercialUse`, off by default): jobs
  through your ElevenLabs key then record commercial use `yes`, with a note naming the setting. That is your
  statement, not the pack's check.
- **An ElevenLabs request that times out is held at its quote**: it may have reached ElevenLabs.
- **Aggregator output is not cleared.** fal and WaveSpeed pass ElevenLabs' own terms through, and those were
  not reviewed for output made through them: a job on either records commercial use `unknown`.
- **WaveSpeed cannot cancel.** A job on WaveSpeed you stop in Dimension still finishes and is billed as
  quoted. fal can cancel a queued job, and bills only successful output.

## Build and test

`src/index.js` is built, not written here. The source is `packages/gen-elevenlabs` in the Dimension repository, where
it is tested; `stagePack` (`packages/sdk/src/space-release/stage-pack.ts`) bundles it with `@inso/gen-kit` into this
one file. A Dimension that ships the same version or a newer one inside the app uses its own copy.
