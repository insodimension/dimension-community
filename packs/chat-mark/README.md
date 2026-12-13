# Chat Mark

## What it is

The Chat space's icon in the space switcher: a solid speech bubble with a four-bar voice cut through it. At rest it is still. On hover the bars dip and recover once; when Chat is the open space the bars rise into place in amber; while Aether is working (a running session in the Chat space or opened as `aether`) the bars speak, each at its own rate.

## What it contains

One component, `chat-mark`, filling the `mark` slot (`dist/index.mjs`, export `ChatMark`, also the default export). No tools, skills, prompts or rules. Its only import is `react`; it reads `sessions/list` from the host Store it is handed.

## Who can use it

Anyone on Dimension 0.12.26 or later, on by default. The Chat space binds it as its `mark.fill` and requires it. Where it cannot mount, the rail draws the space's `mark.art`, the same bubble and bars as line art.

## Limits and risks

- Motion is off under `prefers-reduced-motion` unless Dimension's motion setting is forced to full, and every animation also waits on the host's `animate` flag.
- The tile and ink colours match the other shipped space marks, so they are fixed values rather than theme tokens; the light theme has its own set.

## Build and test

```
bun run build   # vite build -> dist/index.mjs (committed: the host loads the built bundle)
```
