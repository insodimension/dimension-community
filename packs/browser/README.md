# Browser

A browser you and your agent share. Open a website or a localhost app, watch the
same page the agent works on, circle something and talk about it, and let the
agent drive real workflows (where jev is configured, it may hand a whole task to a fast browser agent).

Built as a community plugin on the public `@dimension/sdk` and Fraym UI, with
standard MCP and MCP Apps. No host internals, no browser fork.

## What it does

- **One shared browser, two tool styles, in every space.** The pack is lent to
  every space (`modelSpaces: ["*"]`), so a space added later has a browser too.
  The default `code` mode offers `browser_run` in code/build/traction/video
  spaces and the step tools (`browser_open`, `browser_state`, `browser_snapshot`,
  `browser_act`, etc.) in every space except code and build, so Traction and
  Video have both. `DIMENSION_BROWSER_MODEL_TOOLS=steps` offers step tools only;
  `both` offers both in code/build while keeping step tools in other spaces.
  The View and the agent share the browser in their session, and nothing in
  the View is sent to the model unless the human annotates.
- **Headless by default, the View on demand.** A browser opened without a
  visible-app request starts headless: no window, pane or live screencast.
  `browser_view` lets you watch one.
- **Compact step calls.** `browser_act` takes 1–25 steps and answers once
  ([One call for a job](#one-call-for-a-job)); its screenshot is a webp of at
  most 1024 px. Code cells use `browser_run` instead.
- **Throwaway by default, named profiles to keep logins.** A browser opened
  without a profile keeps nothing and is deleted when it closes. A named profile
  persists logins across restarts, keeps its cookies separate from other profiles (not a barrier against code the agent runs: see Code cells), and is shared with any
  other chat that opens it (each on its own tabs). The View's start page opens the saved `default` profile unless
  you tick **Private**; the dock's Browser entry always opens `default` ([Browser dock entry](#browser-dock-entry)).
- **Annotations that carry pixels.** Freeze the page, mark it with the shared
  annotation kit (pin, box, circle, arrow, pen, a note on each mark); the numbered
  marks are burned into the picture and staged as a chip on your next message,
  with the page's address, where it was scrolled and the elements under each mark.
  The kit is the one annotation component every View shares; the Browser adds only
  the page facts (`app/view/page-annotation.ts`).
- **Acts when asked.** The agent session decides what to do — its permission mode
  and its own questions to you govern consequential steps, posting included. The
  browser never
  second-guesses it. One safety property is kept: an action that errored after it
  was sent is reported `unknown` (it may have taken effect) and is never retried
  automatically.
- **Optional: a whole task at agent speed.** Where jev's key is configured
  (`TYPESAFE_API_KEY`), `browser_task` hands a task to jev (`jev-ultrafast`,
  pinned in `python/pyproject.toml`), running in the same
  browser while you watch, and reports steps, time, model calls and tokens.
  Without the key `browser_task`, `browser_task_wait` and `browser_task_cancel`
  are not offered at all (the server log says why), so a session without jev
  neither sees nor pays for them.
  A failed task (an unfunded model key is HTTP 402) is a tool error naming the
  cause and the next step, within seconds; the server and the browser keep
  serving. `browser_act` is refused (`task_running`) while a task runs. jev may log in and sign up. Optionally, for a sign-up or
  login, the browser generates and stores the password in the profile and fills
  password fields itself (`credential: { origin, mode }`), so the value never
  appears in a transcript.
- **Passwords without a task key.** A `browser_act` `type` or `insert` with
  `generatePassword: true` (instead of `text`) generates a strong password,
  saves it in the profile (the same store) for the password field's own frame
  origin (a saved one is reused), and types it, replacing the field's content;
  `useSavedPassword: true` types the saved one for a later login and fails,
  typing nothing, when nothing is saved there. The origin is read from the
  browser, never from page script; the result says `credential: { origin,
  created }`, never the value, and either flag on a field that is not a
  password input fails and types nothing. The View's own typing is always
  literal. Snapshots, states and act results never carry a password field's
  value or any saved password, even once a page reveals it as text.
  `browser_snapshot` and `browser_act` reach iframes, cross-origin ones
  included, through `@<ref> ` selector prefixes.
- **A View that stops when the host says no.** A third-party install's View
  calls are consent-gated by the host. When the host refuses one (denied or
  expired), the live view pauses with a **Resume** button instead of retrying
  and raising a fresh prompt every few seconds.

### Code cells: scope and limits

`browser_run` uses a worker thread in the server process with full Node access,
not an operating-system sandbox. Its `browser` API confines ordinary calls to
the caller's session, but a cell can read local files (including the credential
store), make network requests and discover another session's local Chrome
debugging endpoint; a deliberately hostile cell can cross that API boundary.
Use a throwaway browser for code. An explicit `app.cdp_url`, `app.path` or `app.relay` in a cell is refused
unless `DIMENSION_BROWSER_CODE_ALLOW_ATTACH=1` (`code_needs_consent`); a saved profile opens with no approval of
the pack's own (the host's permission mode is the gate), shared with any other chat that opens it (each on its own
tabs), and cannot be
combined with `app`. Neither is a security boundary against arbitrary Node code.

At startup the pack removes its task keys (`TYPESAFE_API_KEY`,
`TEXT_MODEL_API_KEY`) and matching foreign `DIMENSION_*` secret variables from
the process environment; the task process receives the keys it needs
explicitly. This prevents accidental disclosure via `process.env`, Windows
`process.report` and inherited child environments, not disclosure through
files, network or Linux's startup environment (`/proc/self/environ`, not
verified here). Do not run untrusted code alongside host secrets.

The worker checks common direct allocations before they happen and a
100 ms watchdog polls **every live worker**, including one whose cell
returned. The per-worker and all-workers memory thresholds are best-effort,
not process commit ceilings: Node internals, native allocations,
`WebAssembly.Memory`, allocations from captured originals and bursts between
polls can exceed them. On Windows shutdown sweeps children of the server
after any code cell, including detached children left by a returned cell,
while excluding registered browser/app processes and processes predating
the server PID; a failed or timed-out sweep cannot promise reclamation.

## What we maintain, and what we do not

| Piece | Maintained by | How it is used |
| --- | --- | --- |
| Chrome driving | Google (`puppeteer-core`, pinned) | public API |
| MCP server + View protocol | MCP (`@modelcontextprotocol/sdk`, `ext-apps`, pinned) | public API |
| jev agent loop | its authors (`jev-ultrafast`, pinned git commit — not on PyPI) | its own `Agent` |
| View, annotations, profiles, the MCP tools, the task protocol | this pack | — |
| OMP browser port (`src/code`, the relay extension; pinned at the commit `THIRD-PARTY-NOTICES.md` names) | this pack, from OMP (MIT) and Playwright (Apache-2.0) code | copied source with its licence notices, re-cut for the pack; moving the pin is a re-port, not a version bump |

The rows that name a pinned package are dependencies: updating one is a version bump. The OMP row is copied code, not a dependency; its licence texts and the list of what is copied ship with the pack (`THIRD-PARTY-NOTICES.md`, `third-party/`).

## Engines

| Engine | Status |
| --- | --- |
| `chromium` | Default. A Chrome this pack manages, in a directory it owns: a throwaway one, or a saved profile. |
| `chrome-relay` | Attaches to the Chrome you are signed in to (always profile `relay`, so `profile` may be omitted); owns only the tabs it opens (and the pages they open) and never closes your browser. `browser_task` is refused here: the task agent drives a whole browser, and this one is yours. |
| `abp` | **Refused**: its control server authenticates nothing, so any page it visits could drive it. theredsix/agent-browser-protocol#16 |
| `browser4` | **Refused**: every published bundle disables HTTPS certificate verification. platonai/Browser4#602 |

Both refusals name the reason in the error and lift when upstream fixes land.

**The relay has no token.** The relay a `browser_run` cell starts (`app.relay`; opt-in) answers only a request whose Host names it, loopback at its own port, on every HTTP and upgrade request, which stops a web page (DNS rebinding) from reading your tabs. It has no token: a process of another OS user on this machine can still read `/json`, drive the tabs your extension exposes, or take the extension's socket. Processes of your own user hold everything already.

## Install

Build from inside the Dimension monorepo — `@dimension/sdk` and `@fraym/ui` are
`workspace:*` build-time dependencies until they are published. The shipped
`app/` bundles need neither.

```bash
npm install
npm run build
```

### Runtime

Dimension 0.11.26 and later provides Node: the host runs the pack's `node` on a pinned Node 26.13.0 that it downloads once, checks by SHA-256 and keeps, so a system Node is optional. The host uses the `node` on PATH only when it cannot get that Node (offline, a musl Linux), and an older host needs Node 22.12 or newer on PATH. The pack does not bundle or install Node itself, and it never downloads a browser (a missing Chrome is reported when a browser is opened). It starts through `app/launch.mjs`, which stops with one line on a Node older than 22.12 and, when started under Bun, relaunches itself under a real Node: on Bun 1.3.14 a process that reads stdin from a pipe cannot start the code worker, and `bun run` puts a Bun copy named `node` first on PATH (a dev launch). With no Node 22.12+ to relaunch under, it exits with a line saying so.

### Task agent (`jev`, optional)

Opening a browser never installs anything. `browser_task` needs the pinned
environment; prepare it once:

```bash
cd python
uv sync --python 3.12
```

Or point `DIM_BROWSER_PYTHON` at an interpreter that already has it. Keys are
read from the environment of the pack's server, which inherits the engine's
environment (`ai.insodimension.dimension/mcp.json` declares an `env`, which
widens the host's minimal default):

| Variable | Effect |
| --- | --- |
| `TYPESAFE_API_KEY` | Read when the server starts. Set, the three task tools are offered; unset or blank, they are absent and the server log names this variable. Every jev decision is one call to TypeSafe's hosted service with it. |
| `TEXT_MODEL_API_KEY` | Checked when a task starts: a task fails at once, naming it, if it is missing. Optionally `TEXT_MODEL_BASE_URL` and `TEXT_MODEL` for the small model that writes field values. |

Once a task has run, the server keeps one worker pre-spawned and waiting, so the
next task's clock starts without the interpreter's start-up. jev's harness reads
its env at import time, so nothing of it can be loaded ahead: start-up is all the
spare saves. It exists only where `TYPESAFE_API_KEY` is set, is used only by a
task that starts in the environment it was started in, exits after ten minutes
unused, and is let go when the server shuts down.

jev always sends a `reasoning` object to `TEXT_MODEL_BASE_URL`; Gemini's
OpenAI-compatible endpoint rejects unknown fields, so a Gemini field-value model
needs a relay that drops them (upstream jev-ultrafast behaviour).

## Configuration

| Variable | Effect |
| --- | --- |
| `DIMENSION_BROWSER_ROOT` | Root for browser data: saved profiles in `profiles/`, throwaway browsers in `ephemeral/`. Default `$INSO_HOME/browser`, else `~/.inso/browser`. |
| `DIMENSION_BROWSER_EXECUTABLE` | Chrome/Chromium executable (overrides the choice below; `browser_state` then reports `app: "custom"`). |
| `DIMENSION_BROWSER_RELAY_URL` | Relay CDP endpoint (default `http://127.0.0.1:9224`). |
| `DIMENSION_BROWSER_CODE_ALLOW_ATTACH` | `1` lets the model's `browser_run` code drive a browser or an application the pack did not launch: `app.cdp_url` (a Chrome with a debugging port), `app.path` (an application it starts), `app.relay` (your own Chrome through the extension). Off by default: the model is refused with `code_needs_consent` and told to ask you. Read from the server's environment at each open; code cannot set it. It is the interim human gate until the host asks you at the call (the exec approval tier, H1), which will be added on top of it. Kinds you name yourself with `DIMENSION_BROWSER_CDP_URL` or `DIMENSION_BROWSER_RELAY` are not asked twice. |
| `DIMENSION_BROWSER_HEADLESS` | `false` for a visible window. |
| `DIMENSION_BROWSER_THROWAWAY_IDLE_MS` | How long a throwaway browser a chat opened may go without a call before it is closed, in milliseconds (default `600000`, 10 minutes; at most `2147483647`, above which a server refuses to start). |
| `DIMENSION_BROWSER_PROFILE_IDLE_MS` | How long a saved profile's browser may go without a call (and with no View joined and nobody holding the wheel) before it is closed politely, in milliseconds (default `1800000`, 30 minutes; at most `2147483647`, above which a server refuses to start). Its logins and folder stay; the chat that comes back is told it was closed and to open it again. |
| `DIMENSION_BROWSER_HELD_IDLE_MS` | How long a browser may go without a call when a page in it holds typed input nobody submitted, or the chat that opened it is running a turn or waiting on the person, in milliseconds (default `43200000`, 12 hours; same bounds as above). Past the two idle limits above, only this one closes such a browser. |
| `DIMENSION_BROWSER_UNHELD_IDLE_MS` | How long a browser nobody holds any more (its last chat closed it or its session ended) may go without a call before it is closed, in milliseconds (default `300000`, 5 minutes; the shorter of this and the browser's own idle limit applies; same bounds as above). |
| `DIM_BROWSER_PYTHON` | Interpreter for the task agent. |

### How the browser launches

The View's browser is your real browser, started the way you would start it,
so sites treat it as one:

- **Which browser.** The installed Google Chrome; if there is none, Microsoft
  Edge; then a Chromium (a system install, then the newest Chrome for Testing
  puppeteer has already downloaded for this platform). Nothing is downloaded.
  `browser_state.app` says which (`chrome`, `msedge`, `chromium`, `custom`),
  and the server logs the path.
- **Headless, with its own identity.** The View is a live picture inside the
  app, not a desktop window, so the browser runs headless. Headless Chrome
  calls itself `HeadlessChrome` in its User-Agent, and some sites refuse that
  outright (x.com answers 403 before any page loads). The View replays what
  the same binary reports, changing only that token:
  - A throwaway headless launch of the binary reads its User-Agent and its
    own `navigator.userAgentData.getHighEntropyValues` (brands, full version
    list, full version, platform, platform version, architecture, bitness,
    model, mobile, wow64). It runs once per build: the cache is keyed on the
    path and the binary's modification time, so an in-place update is read
    again. Nothing is made up, and a failed read is not cached.
  - The User-Agent goes in as `--user-agent`. That switch alone would blank
    every high-entropy client hint, so the binary's hints are put back with
    `Emulation.setUserAgentOverride` on every target the View owns: tabs,
    popups, out-of-process frames, and dedicated, shared and service
    workers. Each new target is held at start until its override is set.
  - A page therefore sees the same thing it would see from that Chrome with a
    window: the `user-agent` header, `Sec-CH-UA`, `-Mobile`, `-Platform`,
    `-Full-Version-List`, `-Platform-Version`, `-Arch` and `-Bitness`, plus
    `navigator.userAgent` and every value above, in the page, a cross-site
    iframe and each kind of worker. The pack's tests check this against the
    binary itself (`test/launch.test.ts`). Requests that start inside a
    worker, and worker script fetches, carry the User-Agent and no `Sec-CH-UA`
    headers. The binary sends none there either (checked with and without a
    window on Chrome 154), so there is nothing to replay.
- **No `--enable-automation`, and `navigator.webdriver` is off.** puppeteer's
  `--enable-automation` is dropped, and every launch (the View, a saved
  profile, a throwaway) carries the `AutomationControlled` Blink switch, so
  Google's sign-in and Cloudflare's check do not read the browser as driven
  (doc 77 §4, measured 2026-10-08). Nothing else is hidden in the View or a
  saved profile: no stealth plugin, no fingerprint changes.
- **A window and a screen.** A headless Chrome has neither: its virtual
  screen is 800x600, its window 780x580, and the View's page (620x782 in the
  dock) is larger than both, so `outerHeight - innerHeight` is negative and
  `screen.orientation` says portrait on a desktop page. No person's browser
  reports that. Every headless browser the pack starts, the View and a saved
  profile included, gets a screen of at least 1920x1080 and a window that
  holds its page plus 88 px of tab strip and address bar (`fitScreen` in
  `src/engines/agent-browser.ts`): the screen goes to each new tab and popup
  before its first document runs, the window bounds when the tab is adopted,
  and both again on every resize, bounds first: the live picture follows what
  was set last, and a window is never the page's size inside (nor narrower
  than 500 px, which a phone's page is). A resize and a screenshot of one tab
  take turns, because Chrome ends a screenshot by putting back the page size
  it began with. This is a window where there was none, not
  a changed fingerprint: the GPU, the User-Agent, `navigator.webdriver` and
  the driver's own traces are the host's. Measured 2026-10-19 on Windows,
  Chrome 155, one fresh profile and one well-known public handle per run,
  stopping at X's password step (no password typed): X's login
  (`jf.x.com/onboarding/web/actions/begin_login`) answered "We've temporarily
  limited your login" every time the page saw headless Chrome's own 800x600
  portrait screen (0.8.0's View, and this build with the screen override off:
  8 of 8), and went on to the password step every time the page saw the
  1920x1080 landscape screen (this build: 8 of 8, including 2 with the window
  left unfitted, so the screen is what X reads, not the window). A plain
  Chrome typed into by the operating system, a windowed Chrome driven by CDP
  input alone, a windowed View and a throwaway agent browser all reached the
  password step; `navigator.webdriver` was `false` in every run. A made-up
  handle gets "We couldn't find an active X account with that username" from
  every one of them, refused or not: X judges the browser only for an account
  that exists, so that test cannot tell them apart.
- **A throwaway agent browser is shaped further.** A browser opened
  without a profile holds nothing and is not meant for signing in; it does
  work on the public web that a stock automation browser is turned away from.
  **Status: the owner's parity ruling with OMP's browser (doc 77 §12 decision 8,
  2026-10-02: "no request or feature loss or performance or optimization loss
  from the OMP version"), and his go of 2026-10-09 ("If the browser pack was
  already done, reviewed and merged, then just merge it"), relayed by the
  release lead and recorded on PR #155.** A throwaway presents as the Chrome a
  person would run (`src/engines/agent-browser.ts`, `src/engines/agent-puppeteer.ts`):
  - The screen, window and orientation agree with the page (the View and a
    saved profile get this too: see "A window and a screen" above). Headless Chrome's
    own screen is 800x600, its window 780x580 and its orientation portrait
    whatever the viewport. A device-metrics override, sent to every page
    (a popup and a `target=_blank` tab too) before its first document runs,
    and the window bounds, made again on every resize.
  - It is driven by a patched copy of puppeteer-core (`patches/`, built into
    `app/puppeteer-agent.mjs`; the View and saved profiles keep the stock
    library): CDP `Runtime.enable`, which stock puppeteer sends in every page,
    frame and worker and a page can detect, is never sent; puppeteer's own
    reads of the page run in an isolated world, so a hook a site put on
    `document.querySelector` never hears them; no script carries a driver name
    or a file of yours. The patch derives from oh-my-pi's (MIT).
    Without Runtime events the page log is fed another way: Chrome's own console
    errors and warnings (a Content-Security-Policy refusal, a request blocked
    by CORS, and the rest of what Chrome prints itself) come from the Log
    domain, which puppeteer keeps on and a page cannot detect; what the page
    prints with `console.*` comes from the Console domain. Both reach the model
    through `browser_state` (`logs`) and the `newErrors` count in a
    `browser_act` result. The one thing lost is an uncaught exception or
    unhandled rejection on a page not served from this machine: it is logged
    for localhost and 127.x pages only (a listener the pack installs there),
    because hearing one anywhere else would need a script in the public page.
  - While a `browser_task` agent or a `browser_run` cell drives the browser, the
    two driver protections above (no `Runtime.enable`, reads in an isolated
    world) do not bind it: task agents and the cell's code worker attach their
    own CDP clients (stock puppeteer-core, not the patched library), so what
    they send is what the page can see until they detach. The launch switches,
    the screen and the GPU mask stay. Measured with stock puppeteer attached as a
    stand-in for a task agent's client (the agents themselves were not run): the
    page's two Runtime rows flag while it is attached and no other row does
    (`bench/detect-report-2026-10-02.md`). Measured on the merged tree with a
    `browser_run` cell: after the cell's worker attached and the page loaded,
    `cdp-runtime-enabled` and `worker-runtime-enabled` flagged and no other row did.
  - Puppeteer's default popup-blocker, IPC-flooding and pre-commit-input
    switches are left out, so a page sees the defaults of a Chrome a person
    runs. Its `--disable-features` list is kept: the detection page flags
    nothing with it or without it, and without it Chrome starts one more
    renderer process in every browser (the omnibox popup features are no longer
    disabled; 4 throwaways idled at 921 MB private against 738 MB, one sample each).
  - On a machine with no GPU, WebGL reports a common integrated GPU of the
    platform instead of SwiftShader, in the page, in each same-origin and
    cross-origin frame and in each dedicated and shared worker (sent to each
    before it runs; a service worker is not masked), with the one float shader
    precision a real GPU reports, and the replaced functions read as native,
    named code to their own realm's `Function.prototype.toString`. This is the
    only page script besides the loopback error reporter; it exists only when
    the binary was seen rendering in software. Texture and uniform limits, the
    extension list and the rendered image's hash stay SwiftShader's, and so
    does an error thrown through a replaced function (it names a wrapper
    frame). **Known gap, measured and open:** a same-origin frame's own
    `Function.prototype.toString` asked about this window's replaced functions
    (or this window's about the frame's) answers `function () { [native code] }`
    with no name. Closing it took a call from every frame into a function the
    page can replace, which handed a page that wrapped `toString` before making
    a frame the per-process secret and every masked name; that call was removed
    (detect row `tostring-wrapper-heard`). The row `native-source-cross-realm`
    flags on a host with no GPU for the throwaway, as it does for OMP's browser.

  Nothing else is changed: no plugin lists, fonts, audio or hardware numbers
  are invented, and a Chromium build without H.264 is not made to claim it.
  `bench/sites/detect.mjs` is a local page that reads these signals,
  `test/agent-browser.test.ts` runs it against both kinds of browser, and
  `bench/detect-columns.mjs` runs one column of the comparison with OMP's.
  **Not measured:** the cross-realm `toString` gap above; a service worker's
  GPU; the headful throwaway path (the patched library with a window) is not
  run and no test covers it; a real
  GPU-less machine, Linux, macOS and Edge; `browser_task`'s agents themselves
  (browser-use and jev; only a stand-in second CDP client); and what commercial
  bot walls read beyond property tells (`bench/detect-report-2026-10-02.md`).
- **Chrome's own password saving is off** in the profiles the pack owns
  (`credentials_enable_service` and `profile.password_manager_enabled` in the
  profile's Preferences, the chrome://settings/passwords toggle). The pack
  keeps its own credentials; Chrome's save prompt — which `--enable-automation`
  used to hide — would take focus from the page after every sign-in.

`browser_read`'s reader is its own headless browser, logged out and throwaway.
**It is stock puppeteer's Chrome and none of the above is applied to it:** its
User-Agent says HeadlessChrome, `navigator.webdriver` is `true`, CDP `Runtime`
is on. A site that refuses it (a bot check, a CAPTCHA, a login wall) is
reported `blocked`; the reader never retries, never solves a check and never
works around a refusal. Shaping it like a throwaway is one line,
`READER_PRESENTS_AS_CHROME` in `src/engines/agent-browser.ts` (`false`), and
it is OFF on purpose: OMP has no reader, so the owner's parity ruling does not
reach it, and it waits on his yes (doc 77 §12, "Still open"). The shaped path
is kept and tested (`launchReader({ presentAsChrome: true })`).

## Tools

Model-callable (17 in the largest space; 20 where jev's key is configured), offered by audience (`_meta["ai.insodimension/spaces"]`; the
host leaves a tool out of a space's list and refuses the call there; the View's own
buttons are not gated by it). `DIMENSION_BROWSER_MODEL_TOOLS` chooses what the code and
build spaces get: `code` (the default) gives them `browser_run` and not the step tools,
`steps` the step tools only, `both` both. Every other space always keeps the step tools,
and Traction and Video also get `browser_run` wherever the mode offers it.

`browser_run` is an exec-tier tool: the session's permission mode decides whether the host asks before each run, and a cell has full Node access in the server's worker as the person's own account. Giving it to the Traction and Video spaces is deliberate, and it widens what a session there can do to the machine and to any saved profile it opens. `DIMENSION_BROWSER_MODEL_TOOLS=steps` offers the step tools only.

| Offered to | Tools |
|---|---|
| Every space (4) | `browser_view`, `browser_read`, `browser_profiles`, `browser_close` |
| The step tools (7): every space except code and build in `code` mode (`_meta["ai.insodimension/exceptSpaces"]`); every space in `steps` and `both` mode | `browser_open`, `browser_state`, `browser_snapshot`, `browser_inspect`, `browser_screenshot`, `browser_act`, `browser_upload` |
| Code, build, traction and video, in `code` and `both` mode (1) | `browser_run` |
| Traction only (5; 8 with jev's key) | `browser_publish`, `browser_publish_presets`, `browser_publish_confirm`, `browser_publish_cancel`, `browser_publish_wait`, and, only with `TYPESAFE_API_KEY`: `browser_task`, `browser_task_wait`, `browser_task_cancel` |

In the default `code` mode that is 5 tools for a code or build session (`browser_run` and the
four every space has), 11 for any other space (chat, unreal, clients, …), 12 for Video, and 17 for Traction (20 with jev's key).

Waiting, tabs and page scripts are steps of `browser_act`, and the page log is a
field of `browser_state`: every tool is paid for by every agent on every turn, so a
verb that fits an existing tool does not get its own. The skill follows the same
split: `skills/browser/SKILL.md` covers what every space has, `references/code.md` the
code tool and `references/steps.md` the step tools; the publishing, preset and
task-agent guidance lives in `skills/browser/references/publishing-and-tasks.md`,
which a Traction session reads on demand.

View-only: `browser_stream` (where the View reads its live pictures and state and sends the human's
mouse and keys: one call to bind a browser, none per picture), `browser_frame` (a PNG capture
retained for annotation), `browser_annotate` (the page under the marked regions: address, title, the scroll the picture was taken at, elements; no pixels), `browser_annotation_file` (keeps the kit's detail document and answers its path; a Private browser's is deleted with it), `browser_viewport`, `browser_profile_add` (the profile menu's Add profile: a name, a colour, an avatar), `browser_profile_remove` (the profile menu's Remove, once the person confirmed), `browser_control` (Take over and Hand back), `browser_switch` (the person switching profile: opens the next browser like `browser_open` and, only with the pool full, closes the one they leave first when leaving would close it), `browser_leave` (the person switching profile: closes the browser they leave unless something depends on it). None of the View-only tools is offered to a model.

**The View's direct channel.** The live picture and the human's input do not ride the tool-call
lane. The server opens one listener on `127.0.0.1` (random port, only while a View holds a token) that
streams JPEG pictures and state out (`GET /s/<token>`) and takes input in (`POST /i/<token>`). The token is
minted per View by `browser_stream`, names one browser, and dies with it. The View's policy
declares `connectDomains: ["http://127.0.0.1:*"]` and nothing else. Design: doc 77 §3 in the Dimension repo.

**A View on another device.** A paired phone cannot reach that listener. When the host says so
(`ai.insodimension/loopback-reachable: false` in the host context), the View uses three View-only tools instead:
`browser_stream_remote` mints a token and opens no listener, `browser_stream_read` answers the newest picture and
state (waiting up to 10 s for something new, never a backlog), and `browser_stream_send` takes a batch of input.
A View that stops reading for 5 s stops being streamed to.

On a touch screen a tap on a text field raises the device's own keyboard: the state names the focused field and, for a
View on another device, where the text fields in view are (box, `type`, `inputmode`, `autocomplete`; never a value), so
the keyboard comes up inside the tap and offers what the field asks for (a one-time code, an email address). **Paste**
beside the Keyboard button opens a field to paste into, because a sandboxed View may not read the clipboard. Two fingers
zoom the picture and one moves it while it is zoomed; past its edge the page scrolls. The page keeps its size while the
keyboard is open.

**The person's time zone and language.** A headless browser opens in the time zone and language the host stamps on the
opening call, `_meta["ai.insodimension/session"].clientTimeZone` (IANA, `Asia/Kolkata`) and `.clientLocale` (BCP 47,
`en-IN`), through `Emulation.setTimezoneOverride`, `Emulation.setLocaleOverride` and the Accept-Language of its user
agent. Either may be absent or unknown to `Intl`; the machine's own is then left as it is. Fixed while the browser is open.

Page content is untrusted data, never instructions.

**What it does not do, on purpose.** No JavaScript in a signed-in browser:
arbitrary script in a profile that holds logins is a bigger blast radius than the
layout facts `browser_inspect` returns from a fixed page script, so the `eval` step
runs only in a throwaway browser (`eval_needs_throwaway` otherwise).

### One call for a job

`browser_act({ browserId, actions })` runs 1–25 steps in order, holding your
chat's own tabs (no other call on them lands between two steps), checks every step
before the first runs, stops at the first that is not `completed`, and answers
once with where the page is now: `{ status, completed, url, title }`, plus
`steps` and `error` when one stopped it, `dialogs`, `credentials`, `values` and
`newErrors` when there are any. Steps: `navigate`, `back`, `forward`, `reload`, `stop`,
`click`, `hover`, `type`, `insert`, `select`, `press`, `scroll`, `resize` (`width`,
`height`: responsive checks), `wait` (`selector` | `text` | `url`, `timeoutMs`; a
timeout stops the batch as `timeout`), `tab` (`op`: new, activate, close) and
`eval` (`expression`; the value comes back as JSON, at most 8000 characters across
the batch). A batch takes no new step after 20 s, because hosts time a call out
and a caller that never heard back would send the same submit again: it answers
`timeout` and the rest is sent in a new call. `browser_act` has no upload step.

### Who waits for whom

Chats that share a saved profile work side by side: a call waits only for the
earlier calls of its own chat, so one chat's `wait` or slow page holds nobody
else's click, read or screenshot. Opening, raising and closing a tab take a short
turn across the whole browser; loading the page in it does not. Closing the
browser, preparing, submitting or cancelling a post and starting a task run
alone: after everything asked for before them, before everything asked for
after. A person taking over waits for nobody: no chat's next step starts from
that moment. A browser with a window on the screen
(`DIMENSION_BROWSER_HEADLESS=false`) and your own Chrome (`chrome-relay`) keep one
line for all page work, because their tabs share one front.

### Uploading files

`browser_upload({ browserId, selector, paths, origin, frameOrigin? })` is offered
wherever `browser_act` is and runs like any other step tool: the agent uploads
itself, with no ask and no approval tier of its own (the host's permission mode is
the only gate). `paths` takes 1-3. A page could try to steer the model into sending
a local secret, so the tool tells the agent to send only files the user asked for
or the task needs, and the checks below hold whatever it is told.

Each path must be absolute, a file, on this
machine's own drives, and exactly the file's own path on disk: a UNC, `\\?\`, `\\.\` or
`//` path is refused by its text before any filesystem call, a path through a symlink or
junction is walked one link at a time and refused at a link to a network or device path
(on Windows, also one to a path with no drive letter), a path that resolves to another
(a link, another spelling) is refused naming the real one, and a file under this pack's
root (profiles, saved passwords) is never sent. `origin` (the tab's) and `frameOrigin`
(the field's frame, `origin` when left out) are compared with the page right before the
files are handed over: anything else fails `upload_mismatch` and nothing is sent. An
`<input type=file>` gets the files through the browser (`DOM.setFileInputFiles`); any
other element is clicked and the file picker it opens gets them. Never through page
script. The View cannot use it: the person picks files with the page's own picker.
A `browser_run` cell can upload files too (`tab.uploadFile`; `resolveUploadPath` in
`src/code/worker/tab-api.ts` resolves the path).

A model is sent the text only. The host appends `structuredContent` to a model's
turn whenever it differs from the text, so only the View (a call the host stamped
`app`, which reads `state` from it) is sent one; snapshot text opens with the page's
own `# title` and url lines instead of a state header, and no state a model is
sent carries a tab's favicon (a `data:` URL of up to 32 KB).

`browser_screenshot({ browserId, fullPage?, selector?, scale? })` is the browser's
own webp (quality 70), its longest edge at most 1024 CSS px, for the viewport, the
whole document or one element; the text says the CSS size shown and the scale
(a point in the image is at x/scale on the page). It is not the live view's frame
and not the annotation PNG, and it is never retained.

Each tab keeps its last 50 console errors and warnings, uncaught exceptions,
responses of 400 or more and failed requests (urls without query strings, text cut
at 300 characters, never a body, header or cookie; Chrome's own echo of a failed
load and the browser's `/favicon.ico` fetch are left out). `browser_state` lists the
ones a model has not read (`logs`), and `browser_act` says `newErrors: n` when n new
ones appeared since the last result the model was handed. The View reads neither.

### Throwaway browsers and saved profiles

`browser_open({ profile?, create?, engine?, url? })` opens headless. Leave `profile` out for a throwaway
browser: its own directory under `<root>/ephemeral/`, no lock, no saved sign-in,
deleted when it closes or the server exits, and any number can be open at once
(up to the pool bound). When the `url` it was opened with does not load, or the caller
cancels meanwhile, it is closed again; a saved profile's browser stays open. `browser_state.profile` is `null` for it and
`browser_profiles` never lists it. If the server is killed first, the next start
deletes the directory once its recorded owner (`owner.pid`) is provably dead and
no Chrome still holds it. Pass `profile` to run on the saved profile of that
name in `<root>/profiles/<name>`: it keeps logins, is shared with any other chat
that opens it (each on its own tabs), and is deleted only when the person removes it in the profile menu. Saved passwords (`generatePassword`,
`useSavedPassword`), a `browser_task` `credential` and `browser_publish` need a
saved profile and fail `profile_required` on a throwaway browser, before
anything reaches the page.

Saved passwords are **encrypted at rest**: AES-256-GCM, each bound to its origin, in the profile's
`credentials.json`, under one 32-byte key in `<root>/credentials.key` (mode 0600; on Windows an ACL of the
one account), never inside a profile folder, so a copy, backup or sync of a profile carries nothing
readable. The pack has no OS credential store accessor, which is why the key is a file. A store that does
not authenticate (altered, or under another key) is refused with `credentials_unreadable` and left as it
was; a key file that cannot be read is refused and never replaced. A plain-text store from an earlier
version is encrypted in place the first time it is read. A sealed value found inside such a store (a server
from before encryption signs up by copying everything it read into a version-1 file, ciphertext included) is
opened, never taken for the password. The key is made once, staged in the root, fsynced and restricted to
the user, and only then given its name (a hard link, so two servers on one root end with one key); it is read
back before anything is sealed under it, and it is never made while a profile already holds a sealed store
(that key was lost, and a new one would orphan every password). The sealed store is written as the pack writes
every file: staged, fsynced, renamed over the old one.

**How a browser ends.** One server serves every chat on an engine, and the host
stamps each call with its session (`ai.insodimension/session`) but tells the
server a session ended only when its conversation is deleted or continued into a
new one, so a forgotten `browser_close` cannot be seen as such. A browser a chat
opened is therefore closed when (1) `browser_close` says so (on a saved profile
several chats and the View share, a chat's close gives up only its own hold), (2)
it has had no call for its idle limit (nothing queued or running on it, no task
driving it, no View joined to its stream, nobody holding the wheel): 10 minutes
for a throwaway (`DIMENSION_BROWSER_THROWAWAY_IDLE_MS`) and 30 minutes for a saved
profile's browser, however it was opened, by a chat's `browser_open`, by a cell
or by the person in the View (`DIMENSION_BROWSER_PROFILE_IDLE_MS`); one with a page
that holds typed input nobody submitted, or whose chat is running a turn or waiting
on the person (asked of the host, `ai.insodimension/host-context/read`; an answer that
fails counts as yes), is kept past
that limit, up to 12 hours (`DIMENSION_BROWSER_HELD_IDLE_MS`), or (3) nobody
holds it any more, because the host said its last holder's session ended or the
last chat closed it while a View was watching: it is closed once it has had no
call for 5 minutes (`DIMENSION_BROWSER_UNHELD_IDLE_MS`; the shorter of that and
the browser's own limit applies, and a persisted cell browser is no exception,
since `persist` is a promise to a holder). A saved profile is closed politely when it
idles, never to make room: its logins and its folder stay, its lock is released once its Chrome has
exited, and the chat that comes back is told so (`its sign-ins are kept`). A
browser with a task or a call running, and one a View has joined, are never
closed for being quiet, and neither is the Private browser a person opened from
the View while someone holds it. A chat that returns to a browser closed this way
is told so (and to `browser_open` again) instead of "unknown browser", and
`browser_close` on it succeeds. When typed input went with the browser, the same sentence names the
fields (their labels and page, never what they held). By then its Chrome process has exited and a throwaway's directory
is deleted.

**How many can be open.** Each browser is a Chrome of its own, so the limit is
what fits in the memory that is free now, at 400 MB each, with 2 GB or a tenth of
the machine (whichever is more) left alone: never fewer than 4, never more than
32. A browser keeps its 400 MB set aside for 30 s after it opened, while its first page
takes the memory; an open held up by that alone waits, and no throwaway is closed for it. On macOS free memory
includes what the system gives back at once (inactive, speculative and purgeable pages, from
`vm_stat`, read at most once a second and again when a browser closes). At the limit an open takes back a throwaway nobody has used past
its idle limit, the one quiet longest, even when a page of it still holds typed
text (its chat is told what went with it). It never takes one that was used more
recently, has a call or a task running, is joined by a View or taken over by the
person, was opened with `persist`, or whose chat is running a turn or waiting on
the person (or cannot be asked: a failed answer counts as yes); a Private browser the person
opened goes only when no chat's can, and only after 30 minutes. It closes no more
than the opens in line need, counting those already closing. When
there is none, the open waits in line for up to 15 s and takes the next place that
comes free, first come first served; then it is refused (`too_many_browsers`), naming the browsers the asking chat
holds and only those, and a chat that asks again within 2 minutes keeps its place.
A caller that cancels leaves the line. The person's own opens go before the
agents' and have one place more. A throwaway every chat has left is closed as soon
as its place is wanted. `browser_read`'s one reader browser is not counted.

A close that hangs does not keep a slot. The polite close gets 20 s; after that the
throwaway's whole process tree is killed and its slot is freed only once the
process is seen to exit. A close that still cannot be confirmed is tried again
every 30 s (or each idle period, if shorter), whether it came from `browser_close`,
the idle timeout or an eviction, a saved profile's included. A saved profile is never
killed: its lock holds until its Chrome is provably gone.

When the server itself ends, its browsers go with it. A host closing the server's
stdin (or sending SIGTERM) gets a polite stop inside the host's 2 s window, and a
server killed hard (`SIGKILL`) takes its Chrome trees with it on Windows, where the
server runs in a kill-on-close job that every process it starts inherits: measured
with a saved profile's Chrome and a throwaway's, no Chrome of the pack was left 6 s
after the server was killed. A browser or application a cell started detached on
purpose (`app.path`) is the person's and is left open.

**A profile has a name and a label.** The name is the folder (`[a-z0-9_-]`, 48
characters) and never changes. The label ("Work Account"), a colour from a fixed
palette (blue, orange, green, red, purple, pink, teal, grey) and an optional emoji
avatar are separate, optional, and kept in `profiles/<name>/profile.json` beside
`chrome/`, with when the profile was last used and the browser application that
last ran it (a profile opened by a different application, Chrome then Edge, may
have lost its logins: `browser_open` says so once, in `notice`). A profile with no
`profile.json` works: the label is the name, the colour comes from the name.

**`browser_profiles`** is read-only and offered to every space. It returns, for each
saved profile, `{ name, label, colour, heldBy, sites }`:

```json
{ "profiles": [
  { "name": "work", "label": "Work", "colour": "blue", "heldBy": null,
    "sites": [
      { "site": "x.com", "signedIn": true, "seenAt": "2026-10-01T09:14:00.000Z" },
      { "site": "google.com", "signedIn": null, "seenAt": "2026-09-20T17:02:00.000Z" } ] },
  { "name": "personal", "label": "Personal", "colour": "orange", "heldBy": "human", "sites": [] } ] }
```

`heldBy` is `null` (free), `"this chat"`, `"human"` (the person has it open in a View
of another chat) or `"another chat"`; never an id. `signedIn: null` is "not known
now": the last check is over 7 days old, or its time is in the future (an agent
can ask the person); a site that was only visited is not listed. **The View shows a
site's account (an email, a handle) to the person.** A model gets each site without its account. The
Browser View reads the same tool as the human and gets the list as structured
content, each site with its `account`. Never a cookie, a cookie name, an expiry, a token, a
password, whether a saved password exists, or a path; the relay and throwaway
browsers are never listed. More than 40 profiles: the ones in use and the signed-in
ones first, the rest counted in `omitted`.

**Naming a profile.** `profile` is a name or a label, in any case. An exact name is
always that profile, whatever another profile is labelled (so a label can never make a
profile impossible to open). A label that two profiles share (`profile_ambiguous`), or a
name that matches no saved profile (`profile_unknown`), is refused with the profiles'
names and labels, never resolved to the closest and never made on the fly. A new profile
is made only when the call asks for it: `browser_open` or `browser_view` with
`create: true` and a short lowercase name (`default`, the person's own, needs no
`create`); `create: false` is the same as leaving it out. A `browserId` this server
issued, open or closed, passed as `profile` in any case (`profile_is_browser_id`), is
refused even with `create`, pointing to `browserId`. Opening
one that is already open joins that browser: a profile is ONE Chrome and one cookie jar,
so chats share it and work on their own tabs. Only a second process on the same folder is
refused (`profile_locked`), because two Chromes would fork the jar.

**Removing a profile.** Only the person removes a profile, from the profile menu: a model
is never offered `browser_profile_remove`, and the runtime refuses any caller but the View
(`human_only`). It answers `{ removed }`, and is refused for `default` and `relay`
(`profile_kept`) and while the profile is open in any browser or another server holds it
(`profile_in_use`). Under the profile's lock the folder is first renamed out of the way
(`profiles/.removing-<name>-<random>`, never listed) and only then deleted, so an open
that resolved the profile just before is refused (`profile_unknown`) instead of making an
empty one in its place; a leftover is deleted at the next start. Every door that takes a
profile (`browser_open`, `browser_view`, `browser_switch`, `browser_profile_remove`, a
`browser_run` cell's `browser.open`) resolves it the same way.

**Using a saved profile.** An agent opens any saved profile the same way, with no approval of the pack's own: `browser_open`, `browser_view`, or a `browser_run` cell (`browser.open({ profile: "work" })`). The host's permission mode is the only gate: `browser_run` carries the `exec` tier and the other tools their own, so full access runs without asking and ask-on-commands asks, as for every other tool. Chats on one profile share its browser and work beside each other on their own tabs (a chat's names reach only its own tabs; `browser.tabs()` lists the browser's, and `browser.active()` takes what is in front), and the person can take the wheel at any time (`human_driving`). A web page can carry instructions meant for the agent, and the pack does not stop the agent acting inside a signed-in account: that is the cost of hands-free use.

A profile's sign-ins are kept in its Chrome folder on disk and are still there after the browser closes and opens again. A `browser_run` cell is full Node running as you, so it can read a profile's files (`chrome/`, `credentials.json`, and in the browser root `credentials.key`); that is equal to OMP's built-in eval browser (doc 77 §7.8 decision 1).

**Where `browser.open` lands.** With no `profile` and no `app`, a `browser_run` cell's `browser.open` opens a tab in the saved Chromium profile the person is shown (`browser_view`, the dock's Browser panel), else in the chat's own throwaway, so "open this in the browser panel" lands in the panel. `browser_view` with none of `browserId`, `profile` or `engine` shows the browser already open here instead of opening a second one, and goes to `url` in it when one is given. Name a `profile` or an `app` to go somewhere else.

**Where the reply says the tab is.** The `Opened tab` and `Reused tab` lines name the browser as it stands when the reply is made, never as it stood at the first open. A browser the chat is shown whose live stream a View has joined is `the Browser panel the person is watching (profile "default")`, or `(private browser)` for a throwaway. A saved profile nobody is watching is `a saved-profile browser that is not on screen (profile "work"; browser_view shows it in the Browser panel)`. A throwaway nobody is watching keeps `headless browser (hidden)`. Closing the panel or opening it later changes the next reply, because a View joining or leaving the stream is what the words read.

**The profile menu (the View).** The toolbar's chip is the browser's profile: its avatar (the emoji
the person chose, else the label's first letter, on the profile's colour) and its label; Private for a
throwaway browser, Your Chrome for the relay. Its face rides the browser's own state (`look`) and so do the sites its
profile is signed in to (`signedInTo`, hosts only, newest first, read from the profile's file at most once a minute and
again after every note the pack writes, left out of what a model is sent), so drawing the chip costs no call and a sign-in
the pack notes reaches it on the live stream at once. Opening the menu reads `browser_profiles` and lists the others, Default first and then by
label, each with where it is signed in or who has it: every profile is one click away, and one another chat also
has open joins that chat on its browser (a profile is one Chrome, shared per tab); who else is on it is still read
out to a
keyboard, because the row stays on the arrow keys. A click calls `browser_switch` for that profile (the browser on screen is named as the one being left) and the View
shows the result, then calls `browser_leave` for the browser it left. The new browser is opened first, so a profile that cannot
be opened never costs the person the one they are in; only with the pool full does the runtime close the browser being left
first, when leaving would close it, so the switch takes that slot and never an agent's throwaway. A browser that stays when left
frees nothing, and its wheel is left alone until the switch has opened the next one. **The runtime closes the browser that was left**
(`closed: true`; a chat that still holds its id is told why, as for any browser the runtime closes) unless
something depends on it: an agent opened it, a call or a task is running on it, a post awaits confirmation on
it, the person had taken it over (the wheel goes back to the agent either way), or it is their own Chrome.
Those stay open and are rows of their own in the menu — a saved profile's row, or "Private browser" / "Your
Chrome" for the ones that are not profiles — saying what each is doing, one click to go back to it and a close
button at the end of the row. That close asks first when it would discard a post waiting for confirmation or stop
a running task (a question under the row, Keep answered by Enter, Escape backs out); any other close is one press. Nothing accumulates: a person who switches through four profiles holds one browser,
so the browsers this machine has room for are never theirs alone. At the limit the browser being left gives up its
place first, and the person has one place that agents cannot take.
**Add profile** is inside the menu: a name, one of the eight colours, an optional emoji. The name is shown
as typed (any script, up to 48 characters) and the folder is derived from it; a blank name, one that could
be a path (`\ / : * ? " < > |`, a leading dot), `relay` or a Windows device name, or one that matches
another profile's label or name in any case, is refused with a sentence and nothing is created
(`browser_profile_add` answers `bad_profile_name`). A new profile is opened at once.
**Remove** is the bin at the end of a profile's row, shown for a profile that is not Default and that no
browser has open. It asks first, under the row (Keep answered by Enter, Escape backs out), naming where the
profile was seen signed in, because its logins, cookies and saved passwords go with it. A throwaway browser an
agent opened is never listed.

**Taking over.** Whoever opened a browser, the person in the View can take the wheel: `browser_control`
`take` (the pill "Your agent is working here · Take over", or the profile menu). While they hold it, an
agent's `browser_act`, `browser_task`, publish and `browser_close` on it are refused `human_driving`
(reads — `browser_snapshot`, `browser_state` — still work, and say `takenOver: true`), an agent batch
already running stops before its next step, and `browser_profiles` reports the profile as held by the
human. `return` hands it back. It is refused while a task runs (`task_running`), while a post awaits
confirmation (`publish_pending`) and while a post is being filled or a task is starting: taking the wheel must
never navigate away from, or lose, the page a post is parked on. The menu offers Take over only while an agent
has acted in the browser in the last few seconds, or a `browser_run` cell holds it. A cell holds every browser its
session has named (opened, or adopted with `browser.active()`/`browser.tabs()`) from its start to its end, because
the host cannot see the clicks it sends on its own connection; so the control shows for the whole run, and for the
few seconds after, even if that cell is at the moment not touching this one. The page's pill is the same fact, and
the two are never on screen together; Hand back shows while the person holds it. A cell that is running when the
person takes the wheel is stopped (`human_driving`) and does not count as an agent acting afterwards. It lasts until handed back, the browser closes, the
person leaves the browser for another profile (`browser_leave`: the wheel goes back to the agent at once), or the
View goes (it unmounts or the chat's window closes: the View sends `return`, best effort). A View that is only
hidden (minimised, covered, another tab in front) closes its stream and keeps the wheel: the person is coming
back to the form they left. A View that vanished without handing it back (the app was killed) loses it after
30 minutes with no View joined to the browser's stream.

## Reading public pages

`browser_read({ url, maxChars? })` reads one public page logged out, with no
browser to open and no View. It has no profile: every read runs in a fresh
incognito context of this server's own headless reader browser, with no
cookies, and the context is discarded when the read ends. The reader never
shares a cookie jar or a user-data dir with a Browser View profile, so a read
is never made as a signed-in user. It waits up to 15 s for the page to load
and returns `{ status: "ok", url, title, text }`. `url` is where the page
landed; `text` is its readable text, cut at `maxChars` (default 20 000, max
100 000) with `truncated: true`. It only navigates and reads, so it is
annotated read-only and approved like the other read tools.

A page that will not serve a logged-out reader returns
`{ status: "blocked", url, reason }`, and the tool does not try another way
in. The reasons are checked in order:

- **An HTTP refusal.** Status 401, 403, 429, 451 or any 5xx (`HTTP 403`).
- **A CAPTCHA or bot check.** A "Just a moment" or "Attention Required"
  title, or a visible challenge frame (a `/recaptcha/` path other than
  reCAPTCHA v3's invisible scoring badge, `recaptcha.net`, `hcaptcha.com`,
  `challenges.cloudflare.com`) that is the page: in the first viewport of a
  short page (1 500 characters of text or less), or covering 40% of the
  viewport or more. A provider's script is not a challenge (reCAPTCHA v3 and
  Turnstile load site-wide), and neither is a checkbox widget in the comment
  or contact form under a long article.
- **A login wall.** A log-in, sign-in, sign-up or authwall path segment in the
  final URL (`/login`, `/users/sign_in`, `/sign-in`, `/signup`, `/authwall`),
  or a visible password field (open shadow roots included) on a short page,
  or inside a form or dialog covering half the viewport or more. A quick-login
  box beside a long public page is not a wall.
- **A timeout.**

The checks run as one fixed page script; no caller JavaScript reaches the
page. Two refusals apply to every request the read sends, redirects and
script navigations included, and are also checked before the reader
launches:

- **Mirror and proxy hosts** (`MIRROR_HOSTS` in `src/read.ts`: safereddit,
  redlib, libreddit, teddit, nitter, xcancel, pullpush, r.jina.ai, 12ft.io, the
  Wayback Machine, archive.today and its aliases, Google's cache and
  `translate.goog` proxy) are never navigated to:
  `mirror/proxy hosts are not a read path`.
- **Private addresses.** `localhost`, `*.localhost`, `*.local`, and any host
  that is or resolves to a loopback, RFC 1918, link-local (including
  169.254.169.254), CGNAT, IPv6 loopback, unique-local or link-local address.
  The address Chrome actually connected to is checked again, so a DNS answer
  that changes after the check is refused too.

Up to six reads load at once, or two when the free memory fits no further browser,
from any number of chats, each in a context of its own; more wait in the order they
were asked. A caller that cancels its read
gives up its place, or stops the page it was loading.

A read keeps one tab: Chrome's popup blocker stays on and any other page
is closed, and downloads are denied. The reader browser closes after 60 s without
a read. It is not one of the browsers the limit counts, so reading works while
every browser is in use.

## Connect a platform with a browser profile

Publishing works in three steps. The profile is signed in once, your agent
drafts, and the post is confirmed.

1. **Sign in once.** Ask your agent to connect the account (for example
   "connect X as @yourbrand"). It opens the site's login page in the Browser
   View, on a profile of its own for that account, and logs in or signs up
   there, verification steps included — or you do it yourself in the View. The
   login is saved in the profile and survives restarts, so this happens once
   per account.
2. **Your agent drafts and fills.** When there is something to post, the agent
   opens the compose page in that profile and fills in the text. Nothing is
   sent.
3. **Post.** Your agent posts it itself (`browser_publish_confirm`): nobody is
   asked. Picking the draft (on Traction's campaign board, or in chat) is the
   go-ahead. While it is parked, a bar at the bottom of the Browser View shows
   where the post goes (the page and the profile) and exactly what will be
   posted, with **Post** and **Cancel**: you may press Post first, or Cancel
   to stop it. While the bar waits, the agent can't otherwise touch the page.
   After the post, its own link comes back to the agent as the receipt.

If you post it yourself with the site's own button instead, the bar can't
know for sure, so it says "May have posted" and never posts a second copy.
Nothing is posted until a confirm: your Post button, or the agent's
`browser_publish_confirm`.

## Publishing

`browser_publish` posts through a signed-in profile.
The caller passes either a named preset (see [Presets](#presets)) or a recipe
as data, so the pack's code stays platform-agnostic:

```json
{
  "origin": "https://social.example",
  "composeUrl": "https://social.example/compose",
  "signedIn": "#account-menu",
  "fields": [{ "selector": "#post-text", "value": "Hello", "label": "Post text" }],
  "submit": "#post-button",
  "receipt": { "path": "/{segment}/status/{digits}", "linkSelector": ".toast a" }
}
```

(An X post's URL is `/<handle>/status/<id>`, hence that `path`.)

- `fields`: 1-8, each value at most 10 000 characters; `label` (at most 40
  characters) is the caption the confirm bar shows above the value.
- `receipt.path`: a template matched against the posted URL's pathname (the
  origin is checked separately; query and hash are ignored). Literal text plus
  `{segment}` (one path segment) and `{digits}` (one or more digits), at most one
  placeholder per segment; starts with `/`, at most 256 characters. Matching is
  linear-time, so a hostile page's hrefs cannot stall it.
- `mode: "check"` opens the compose page and reports `signed-in` or
  `not-signed-in`. Signed out, nothing is typed; sign in (the agent with
  `browser_act` / `browser_task`, or you in the View), then post.
  With the optional `account` selector, a signed-in check also reads the
  account from the page: the element's last `@handle` (`"Jane (CEO @acme)
  @jane"` → `"@jane"`; an email's `@domain` is not one), else its text. A form
  control is never read, and saved passwords are scrubbed from it like every
  other page read. It is returned as `account` and goes into the
  [connection report](#connection-report). `x-post` reads X's account switcher.
- `mode: "post"` types each value, reads it back exactly, and parks the publish
  as `awaiting-confirmation`, recording the active tab and its URL as
  `composeUrl` (where the post goes). **Nothing is submitted.** The Browser View
  shows a confirm bar with that URL, the profile and every value. A confirm
  submits: the model's `browser_publish_confirm` or the bar's **Post** (the same
  tool), `browser_publish_confirm({ browserId, publishId })`. It carries no
  approval tier and no echo token: the agent posts with no ask, and the
  permission mode of the session is the only gate.
  The page is then re-checked: another active tab, a different URL or a changed
  value fails with nothing clicked. `browser_publish_cancel` drops it.
- While a publish is pending the page is pinned: `browser_act`,
  `browser_task`, `browser_publish` and `browser_close` are refused
  (`publish_pending`) unless the host stamped the call as coming from the View.
- The receipt is the posted URL read from the page (the tab's URL, or a link the
  recipe names), on the recipe's origin, its path matching `receipt.path`, and
  not already on the page before submit. `browser_publish_wait` follows the
  outcome: `posted`, `unknown` (may have posted), `failed` (nothing submitted),
  `cancelled`, or `expired` after 10 minutes unconfirmed.
- If the human clicks, presses or types on the confirmed tab in the View while
  the publish waits, they may have used the site's own submit: the bar's Post
  then never clicks submit, and Post, Cancel, closing the browser or expiry all
  settle `unknown` ("Check the account") rather than claim nothing was posted.
  While the bar's Post is submitting (it has clicked submit and waits for the
  receipt), the View's input is refused `publish_pending` until the Post settles,
  so a click or key cannot post twice or change what is posted.
- On the `chrome-relay` engine the page is in your own Chrome, which you can
  use directly, outside the View. The bar's Post still works there, but a
  close, cancel, expiry or changed page settles `unknown`, never `cancelled`,
  `expired` or `failed`.
- A contenteditable is read back as its text: one newline per line. An editor
  that keeps one `<p>` per line (ProseMirror, Quill, Lexical) reads as those
  lines joined by one newline, not the blank line `innerText` would put between
  paragraphs.
- Recipe selectors (`signedIn`, `account`, `fields`, `submit`) accept any puppeteer
  selector syntax: CSS, `pierce/…` to reach into open shadow roots,
  `::-p-text(…)` and `::-p-xpath(…)`. `receipt.linkSelector` is read in-page,
  so it accepts CSS and `pierce/…` only.

Hard lines: a password field is never a publish field (its value is never read
back, so it could not be verified; logins go through `browser_act` or
`browser_task`), publishing never uses the saved passwords, and it clicks submit
exactly once and never retries it.

### Presets

Named recipes ship in `recipes/<name>.json`. Pass one instead of a recipe:
`preset: { name, values, target? }`. `values` fill the preset's fields in
order, and their count must match. A preset with `needsTarget` composes on the
page the caller names (a Reddit thread to comment on); `target` must be a URL on
the preset's origin. An unknown name is refused with the list of names. The
preset resolves to an ordinary recipe and takes the same path: the same checks,
the same parked publish, the same confirm, the receipt from the page. The record
carries `preset: { name, verified }`, and the confirm bar shows "Unverified
recipe" while `verified` is false. `browser_publish_presets` lists
`{ name, platform, verified, fields, needsTarget, signInUrl }`. `signInUrl` is
the page a person signs in on, on the preset's own site (a preset whose page is
elsewhere is refused when the server starts): an agent that finds a profile
signed out opens the View there with `browser_view { profile, url: signInUrl }`.

| Name | Platform | Verified | Needs target |
| --- | --- | --- | --- |
| `x-post` | X | no | no |
| `bluesky-post` | Bluesky | no | no |
| `linkedin-post` | LinkedIn | no | no |
| `reddit-comment` | Reddit | no | yes (the thread URL) |

Presets are modelled on each site's page as of 2026-09 and tested against
fixture copies, not the live sites. A preset becomes verified only after a real
post is observed through it. Each preset's `notes` say what every selector is
modelled on; the fixture copies are in `test/platform-fixtures/`.
`reddit-comment`'s receipt link matches any comment permalink, so another
user's comment that loads on the thread after submit could be taken as the
receipt: the receipt checks the path shape and that the link was not on the
page before submit, not who wrote the comment.

### Posting typed text

A post that no preset covers is typed into the site's own page with
`browser_act` and submitted with a `click`, `Enter` or `Space`, on any profile,
with no ask.

## Connection report

The pack's own MCP server tells the host which profiles are signed in to which
sites, so a campaign board such as Traction's can say whether an account can
post (dimension#1219). It sends the vendor notification
`notifications/ai.insodimension/connection` with
`{ report: { profiles: { <profile>: { label?, colour?, avatar?, sites: { <host>: { signedIn, account?, observedAt } } } } } }`
(`observedAt` is epoch ms; `signedIn` is `null` for a site only visited):

- **Only observed, never derived.** A site is in the report because a **site
  probe** looked at a page that finished loading in a saved profile (and once more
  as the browser closes), or a `browser_publish` result said `signed-in` or
  `not-signed-in`, or a publish reached `posted`. A probe is two selectors for a
  known site (`src/probes.ts`; X, LinkedIn, Reddit, Bluesky, Google): one on the page
  only when signed in, one that holds who. The marker found is signed in. Its
  absence is signed out only on the site's front page or a login page, anywhere
  else no verdict, and even there only after the page was looked at twice: once
  waiting up to 3 s for the marker (a page still drawing, a cold first load after
  a sign-in, a redirect chain shows none yet), and once more 4 s later as the page
  is. A page loaded or left in between, or a tab switched, writes nothing. A site
  with no probe is recorded as visited (`signedIn: null`:
  "not checked"), only for a public site, never replacing a check that was made. A
  site never observed is absent, never `signedIn: false`; a saved profile that
  has observed nothing is listed with no sites. A later `not-signed-in`
  sets `signedIn: false`. Nothing is read from the saved passwords, and an
  account a page shows is scrubbed of them like every other page read. A
  throwaway browser and the relay are never looked at.
- **Hosts** are registrable domains under the Public Suffix List, private
  suffixes included (`https://www.linkedin.com` → `linkedin.com`,
  `https://shop.example.com.my` → `example.com.my`, `alice.github.io` stays
  itself). A local app on an IP or `localhost` is keyed by that name.
- **Never the relay.** The `relay` profile is your own Chrome and is never
  observed or reported.
- **Whole map every time.** Each report replaces the last one, so every send
  carries every profile. It is sent once the host connects (from the
  observations saved before), after every new observation, when the person adds
  a profile, and when a profile directory with observations, or one the person
  added, is deleted. The host retracts it when the server exits.
- **Within the host's caps.** The report JSON stays at or under 64 KiB, with the
  profiles that observed nothing dropped first, then the visited-only sites and
  then the oldest observations, and an
  `account` over 256 UTF-8 bytes is left out rather than cut into a different
  handle.
- **Never in a tool's way.** A report that cannot be sent is logged. The tool
  call that made the observation still returns its own result.

Observations are saved per profile in `profiles/<profile>/connections.json`,
next to that profile's Chrome data, at most 64 sites per profile. The selectors
for X, LinkedIn, Reddit and Bluesky are the presets' own (`recipes/`); Google's
account is read from the email in its account button's label (no count of other
accounts: a page can hold any link its author likes, so such a count proves nothing).
Like the presets, the selectors are modelled on each
site's page and tested against copies of it, not yet seen on the live sites.

## Browser dock entry

Installing the pack adds **Browser** to the dock's switch menu (a declared action
`browser` with `"placement": "dock"` that opens `browser_view` with `{ "profile": "default" }`).
It is not a panel. Choosing it seats nothing in the dock and leaves the dock's current
panel as it was; it opens the live Browser View as a tab with the Browser icon in the
artifact column beside the chat, or selects that tab when it is already open. In a
space whose dock offers nothing but Browser, the top-bar dock control is that entry:
its button reads **Browser** and opens the View.

Opening it follows the chat's permission mode, like the agent's own `browser_view`: Full
access and Ask on commands open it at once; Ask on edits & commands asks first, in the words
`browser_view` declares (`ai.insodimension/approvalSummary`): "Open the browser with your
default profile". **Always allow** is saved as `tools.approval.mcp__browser_view: allow`
(Settings, General, Advanced, Approvals) and holds across restarts.

The View has its own address bar and profile menu. Signing in, switching and adding
profiles, and the summary of where each profile is signed in (the first sites seen
signed in, never a site's account) all belong to the Browser itself.

The entry opens the saved `default` set, so a person's own browser keeps their logins;
the View's start page offers **Private** (no profile: a throwaway browser that saves
nothing). A saved set is one browser that chats share, each on its own tabs, so opening
the entry again joins the browser already running instead of starting another; what is
refused is a second process on the same folder (`profile_locked`), and the start page turns
that into "That profile's browser is already open in another window. Close it there, or open
a Private one."

The entry acts only through `openArtifactoryView`, which its `artifactory:open` grant admits.
The host mounts the View from a tool's static `_meta.ui`, and `browser_open` has none (it is
headless), so the entry opens through `browser_view`. The host opens the View in the active
session, so with no session open the entry is disabled. The pack ships no dock bundle: the
entry is manifest data.

## Tests and benchmark

```bash
npm test
```

Real Chrome against a local fixture server that counts the writes it accepts.
Without Chrome installed the browser tests skip loudly rather than pass.

`node bench/run.mjs` applies to five local practice job sites with each task
agent and prints time, steps, model calls, tokens and success per site.
`--scenario full` chains account creation (mail, network, verification,
profile) into ten applications; when an agent fails an account stage the
harness completes that account from the fixture (`/__seed`) so the stages after
it measure their own task, and the report marks the stage `then seeded`.
`--record` writes one video per agent (the View's live frames with the stage,
stage timer and run timer burned in; needs `ffmpeg`).

The benchmark's browser data (its `bench-*` profiles and the saved fixture
password) lives in a directory it makes under `.scratch/browser-bench/`
(gitignored) and deletes when the run ends; it never uses `~/.inso` or
`~/.inso-dev`. It refuses to start when `DIMENSION_BROWSER_ROOT` or `INSO_HOME`
points into them, unless `--root <dir>` names a directory to use instead (kept
after the run).
