# Watch

## What it is

Lets your agent watch a video from a link or a file: it samples frames with `ffmpeg` and reads a transcript with timestamps.

## What it contains

- **Native tool `watch`**, loaded on demand: frame sampling, a timestamped transcript (native captions, then a local Whisper CLI, then a cloud API only with explicit consent), and `op:cleanup` for its run directories.
- **Skill `watch`**: the pipeline, its gotchas and its threat model.
- **Rule `watch-context`**: always on: frames are the token cost, never set `allowRemoteTranscription` on your own, never `rm -rf` a path from a watch report, and where to send the user when `ffmpeg` is missing. It stays always on rather than moving to the first `watch` call because it was always applied in the measured Prompt 2 arm D configuration.
- **Rule `watch-tool`**: the operating detail for the tool. Dimension 0.12.8 and later show it on the first `watch` call. An older Dimension lists it in the rulebook, where the agent reads it before calling `watch`.

## Who can use it

On by default. It needs `ffmpeg`; Plugins → Watch → Install runs the install command for your system.

## Build and test

`python -m pytest test/` from this folder runs the media, transcript, yt-dlp and pack-contract tests.
