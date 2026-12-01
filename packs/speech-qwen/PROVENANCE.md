# Provenance — Qwen voice

## Three licences, kept apart

- **The pack's code and docs** (`src/`, `test/`, `scripts/`, `README.md`) are MIT, see the repository `LICENSE`.
- **The end-of-speech detector in `src/kit/endpointer.ts`** is copied from the oh-my-pi fork and keeps its own MIT
  licence (below).
- **The Qwen mark in `assets/icon.svg`** is a **trademark of Alibaba Cloud**. The MIT licence does not cover it, and
  this pack implies no affiliation with or endorsement by Alibaba Cloud or the Qwen team.
- **The glyph path data** is taken verbatim from [Simple Icons](https://github.com/simple-icons/simple-icons),
  released under **CC0-1.0**. CC0 covers the path data's copyright only and grants no trademark rights; using the
  mark is subject to Alibaba Cloud's brand rules.

## The icon

| | |
|---|---|
| Path data | [`icons/qwen.svg`](https://raw.githubusercontent.com/simple-icons/simple-icons/b272c440b09ea0d2518bc5f3f27bfd028382dcde/icons/qwen.svg) at Simple Icons 16.39.0, commit `b272c440b09ea0d2518bc5f3f27bfd028382dcde` (`develop`, 2026-12-01); the icon was added in commit `6e41e4e2f46bb4418837b6a8c6e5e4f5e02362a7` (#14634) |
| Brand hex | `#6950EF` (`data/simple-icons.json` at the same commit, source https://qwen.ai) |

`assets/icon.svg` puts the path, untouched at 24 units tall and centred, on a white rounded square 72 units across,
filled with the brand hex. Only the holder is the pack's own, with a hairline edge so it keeps its shape on a light
card. The holder is part of the file because Dimension draws a pack's icon as an image, where a card's theme cannot
reach in.

If Alibaba Cloud asks for the mark to be removed or changed, replace `assets/icon.svg`.

## Vendored code

A community pack may import only the runtime's own modules (`node:*`, `bun`), so the helpers the pack needs are
copied into `src/kit/` instead of imported.

| File | Copied from | Licence |
|---|---|---|
| `src/kit/endpointer.ts` | `packages/coding-agent/src/stt/endpointer.ts` in [insodimension/oh-my-pi](https://github.com/insodimension/oh-my-pi) (a fork of [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi)), verbatim at commit `42a200eac701217f7e8641432e7095417e0f498b` (file last changed in `f403d12fe9e8fb036ccb010c752b31f444fc4d24`) | MIT, Copyright (c) 2025 Mario Zechner, Copyright (c) 2025-2026 Can Bölük, Copyright (c) 2026 Stencil Labs, Inc. |
| every other file in `src/kit/` | `packages/speech-kit/src/` in [insodimension/dimension](https://github.com/insodimension/dimension) at commit `653c366684`, trimmed to what this pack uses (the WAV reader moved to `test/wav.ts`) | MIT, as the pack |

The oh-my-pi licence, which applies to `src/kit/endpointer.ts`:

```
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
