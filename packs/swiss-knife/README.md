# Swiss Knife

## What it is

A group of small useful things behind one switch: `present` shows you a file as a card in the thread,
the Viewer opens that file beside the conversation and lets you annotate it, and two stream rules stop
the agent mid-edit when it writes a code comment.

Replaces the separate Viewer and Ban Comments plugins; if you still have them installed the app removes them for you.

## What it contains

- **Tool `present`**, loaded eagerly. One parameter, `path`: a file path, or an array of up to 12 (a
  relative path is read from the session's working directory). The model gets one line per file
  (`Presented report.pdf (PDF, 41 KB).`) or a plain reason it was refused; the thumbnail goes to the
  card, never to the model. Its card is the built-in `presentation` card, declared in `plugin.json`.
- **The Viewer**, an artifactory (an MCP App; server `viewer`, started by `ai.insodimension.dimension/mcp.json`)
  with host-click `view_file`, app-only document reads, and recording open/close tools. It draws images, PDF, HTML, Markdown, Word, PowerPoint,
  Excel, text and code, audio and video, without external network access in a sandboxed frame, and annotates them with ONE annotation
  toolbar per file kind, always shown (no mode to switch on, no Done): pins, boxes, circles, arrows and freehand on a
  picture or on a video frame, comments on text, a pick of an element on a page, a moment or a stretch of a
  recording (on a waveform for audio, on a filmstrip for video). A file opens behind one continuous opening surface
  instead of a flash. The card's Open and Annotate buttons come from the `opens` rows in `plugin.json`. Depth: `viewer/README.md` in this plugin's folder.
- **Tool `artifacts`**, loaded eagerly. The user's library of files shown or made here: `search` finds one to present
  again (by text, kind and `tags`: a file must carry every tag given, whole-tag, case-insensitive for A to Z), `get` reads one row with its links and comments, and `stamp`, `update`, `discard` and `restore` keep it tidy.
  The Library icon (`assets/library.svg`) is the face of its card, titled per op ("Library · search"), and of the `present` card.
  The Library (the dock's launcher, a pinned tab in the Viewer) is the person's side of the same store: search as you
  type, filter by kind, tag and workspace (a tag chip on a card filters by it), a virtualized grid or list, posters for videos and PDFs, a page per file (the file large; View, Comments, Share
  and Details on top; shared comments drawn on the file; Details names the session that made the file and opens it), and a Share dialog with the choices of doc 103 (Dimension
  cloud, this computer, your own server). Depth: `viewer/README.md`, doc 103.
- **Two stream rules**, `ban-comments` (`.ts .tsx .js .jsx .rs .go`) and `ban-comments-python` (`.py`).
  When the agent writes a code comment in an `edit` or a `write`, the engine stops that output, tells the
  model to delete the comment and carry its meaning in names, types and structure, and the model writes
  the line again. Directive comments stay (`@ts-`, `eslint-`, `# noqa`, `#!` and the like). To turn them
  off alone, add both names to the `ttsr.disabledRules` setting; it belongs to the `ttsr` plugin (on by
  default), so it works only while `ttsr` is enabled, and with `ttsr` off the rules still fire. A
  same-named file in `.inso/rules/` overrides their text instead.

No skills or prompts (a test keeps those out).

## Who can use it

Anyone on either release ring, stable or canary.
It is on once installed, in every space: its audience is `everywhere`, so an agent that carries only its
space's packs still has it. It needs Dimension 0.10.24 or later, the first release whose engine honours the
rules' `except:` field. The Library's dock entry is a launcher, which Dimension shows from 0.11.13; on
an older release the agent's `artifacts` tool still works, but the Library tab has no way in.
No sign-in, CLI or key.

There is one switch. Turning Swiss Knife off turns off `present`, the Viewer, the Library, the `artifacts`
tool and the comment rule
together; none can be switched on its own. No agent is offered `view_file`: a person opens a file from
a `present` card or an Open button, and the Viewer is not a tool the model calls.

## Limits and risks

- **`present` writes only a copy, into the engine's blob store or, above 25 MiB, `<engine home>/presented/blobs`.** Its approval class is `read`. It refuses secrets (credential folders such
  as `.ssh`, `.aws`, `.git` and any folder named `locker`, `.env` files, private keys, token and cookie
  stores, the engine's own state; on Windows also network, device and alternate-data-stream paths), on
  the path as written and on its real path, naming a category and never content. The Viewer uses the
  same table, `viewer/src/fence.ts`. Regular files only; an empty file is refused, and so is an MP4, MOV or M4V video with no complete `moov` box (a
  recording that was never finalised, which no player opens), found by reading its top-level box headers only (a handful of small reads, never the
  whole file; WebM, Matroska and AVI are not checked); paths past the first 12 are reported, not
  presented; a file is read for its first block, an image whole up to 25 MiB and 25 megapixels, and any
  file that gets a copy whole up to 25 MiB; a larger one is streamed to its copy through 1 MiB of memory.
- **A card opens the file as it was presented.** Each file of at most 25 MiB (100 MiB per call) is copied
  into the session blob store (`<agent>/blobs/<sha256>.<ext>`), so an agent that later overwrites the path
  does not change what an older card opens. The copy carries the file's own extension, and only one the
  Viewer will lend: a file with no extension or an odd one (a space, more than 32
  characters), a database (`.db`, `.sqlite`, `.sqlite3` and their journals), and a durable copy (`.bak`,
  `.corrupt-*`) get no copy and are not read for one; they open as they are when clicked, like a file
  whose copy failed. Whenever a file is only linked, the model's line says so and why, and once that file is
  gone, opening its card says it is not there any more.
  The Viewer lends a copy only as the exact file a click lent, never because a folder in `VIEWER_ROOTS`
  covers the engine home. `omp gc` removes a copy once no session refers to it.
- **A film is copied too, within limits.** A file above 25 MiB is copied to `<engine home>/presented/blobs`, up to 2 GiB
  each and 4 GiB per call; an HTML page that large is only linked, because it plays the recordings beside it. All
  these copies together take at most 10 GiB, and a copy always leaves 10 GiB free on the disk. When a new one does not
  fit, the copies presented or played longest ago are removed first, never one from the last hour, and the model's line
  says how many. A recording open in the Viewer counts as played for as long as it is open, so a film is not removed
  while it plays. Opening the card of a removed copy says the file is not there any more, even if the original still
  is. If removing them would not be enough, none is removed and the new file is only linked. The call waits while the
  copy is written. The Library keeps such a file as a link to the original, not to the copy.
- **The Viewer reads only what it is lent**: the vault, folders in `VIEWER_ROOTS`, the one file a person clicks
  Open on, and the recordings an HTML page it opened names by a relative path, from the page's own folder (for a
  presented page, the folder of the file it was copied from), never from a home, Downloads, Desktop or drive root.
  Recordings play through fenced loopback HTTP ranges without a file-size cap or whole-file download before playback. An HTML page runs its own scripts in a sealed
  frame (no network, storage, nested frames or WebRTC), with Stop scripts to show it without them; Pick starts down and
  picks from a still of the page in a second frame under a CSP that admits one script.
- **A waveform exists for a WAV or a strict MP3, and nothing else.** Drawing one decodes the whole recording, and
  a container's header can lie about its length (a 110 KB FLAC with a patched header decoded to 200 MB), so the
  decoder is only handed a file whose size the bytes themselves prove: a WAV judged on its own header, or an MP3
  whose frames are counted from the bytes (the first frame at byte 0 or right after a verified ID3v2 tag, no other
  container's magic in the first 16 bytes, frames unbroken to the end, at most 545 s and 32 MiB, and the player's own
  length must agree). One decode at a time, 96 MiB of samples at most. Ogg, FLAC, MP4 and M4A, WebM, AIFF and AAC
  still play; they get a flat track, and notes work the same on it.
- **Accepted residual risks**, each needing an agent that can already write to the disk: a hard link to
  a secret under a harmless name is not seen; a link to a missing target and one to a protected target
  answer differently; a path swapped for a link between the check and the open is opened as the link
  says (its type is re-checked).
- **The comment rule reads text, not code**: a `//` inside a string literal can trip it, and each hit
  costs the model one rewind and a rewrite.
- **Context cost.** `present` is in context on every turn: a budget of 115 tokens, held by
  `test/context-cost.test.ts`. The rules cost 0 until they fire (the engine files a stream rule as
  resident 0); the same test runs the engine's own bucketing to prove neither is a prompt rule.
- **The library's own cost.** `artifacts` is the second eager tool; its wire entry (name, description, parameters and
  the intent field) is held to 240 tokens by the same test. The Library tab, its thumbnails and its search cost
  nothing until it is opened: they run in the Viewer's server and the View, never in the model's context.
- **The library is the Palace.** Since 0.8.0 the Library is the Personal Palace store the host keeps
  (`<home>/palace/personal/palace.db`, one record per file, never a copy of it), read and written through the host's
  `palace` door (the `palace` grant in `plugin.json`), with the Palace's trigram search. The first time 0.8.0 starts,
  the Viewer writes `library.cutover`: the host imports what an older Library left in `<home>/artifacts/library.db`
  one last time, in the same writer request, and marks the cutover; until then every host open imports what an older
  swiss-knife added. 0.8.0 never reads or writes `library.db` again, and the file is left in place. A record is
  created by `present`, by the agent's `artifacts stamp`, or by a person's Add file; `artifacts
  discard` and the Library's Discard revoke every live link, drop the thumbnail and, when asked, send the file to the
  OS recycle bin (never delete it outright); a discarded row can be restored for 30 days and is purged after.
  `artifacts` is read-class for `search`, `get` and `comments`, write-class for the rest; secrets are refused when a
  file is stamped, on the path as written and on its real path. Nothing leaves the machine until a person presses
  Create link in the Share dialog; comments that come back are shown to the agent as input, labelled as input.

## Build and test

```sh
bun run build        # dist/index.mjs (present), then viewer/app/server.mjs and viewer/app/dist
bun run test         # bun test test/ viewer/test/
bun run check:types  # both tsconfigs
```

The host loads the committed bundles, not `src/`: `test/bundle.test.ts` and `viewer/test/bundle.test.ts`
fail when a committed file is not what its source builds to, so rebuild and commit with every change.
