/**
 * BrowserRuntime — the browsers this pack holds, shared by the agent and the View.
 *
 * Design rules:
 *  - Actions execute when asked. The agent session (its permission mode, its
 *    own `ask`) decides whether to act; this runtime never second-guesses it.
 *  - One safety property is kept: an action that errors AFTER it was
 *    dispatched is reported `unknown` — it may have taken effect — and is never
 *    retried here. Only a caller that knows the page can decide to retry.
 *  - `browserId` is an opaque capability minted per open, never listed and
 *    never re-handed-out, except to the chat that already holds it;
 *    `profileList()` says whose a profile is, never by id.
 *  - Foreign locks are never stolen, a
 *    profile lock is released only once the owned Chrome process is gone, and a
 *    relay (the human's own Chrome) is never closed.
 *  - A browser opened without a profile is throwaway: its own directory under
 *    `ephemeral/`, no lock, deleted once its Chrome process is gone (and swept by
 *    the next server if this one died first). It keeps no sign-in, so whatever
 *    needs a saved profile refuses it (`profile_required`). Nobody can be
 *    relied on to close it (the host never says a session ended), so one a
 *    chat opened is also closed after THROWAWAY_IDLE_MS with no call (kept up
 *    to HELD_IDLE_MS while a page holds unsent input or its chat is at work or
 *    waiting on the person). A close that hangs is answered by killing the
 *    browser's process tree; the slot is freed only on a confirmed exit.
 *  - Whole tasks run on the jev agent loop against the
 *    same Chrome, through `task.ts`. We keep its progress, not its logic.
 *  - Sign-in is only ever OBSERVED, never derived: a probe that saw the
 *    signed-in marker (or, on a site's front or login page, its absence) after
 *    a page loaded in a saved profile, or a publish result that says
 *    signed-in, not-signed-in or posted, is persisted per profile (never for
 *    the relay) and announced to `onConnectionsChanged` listeners, which the
 *    server turns into its connection report (connection.ts). A page with no
 *    probe is only "visited", never signed in or out.
 */
import { randomBytes } from "node:crypto";
import { existsSync, type FSWatcher, watch } from "node:fs";
import { join } from "node:path";
import { type ConnectionObservations, isPublicSite, siteHost } from "./connection.js";
import { checkNewProfile, cleanAvatar, isProfileColour, matchProfiles, PROFILE_COLOURS, type ResolvedProfileMeta, resolveProfileMeta } from "./profile-meta.js";
import { DEFAULT_PROFILE, profileSlug, RELAY_PROFILE } from "./profile-name.js";
import { buildProfileList, profileSites, signedInHosts, type HoldFact } from "./profile-list.js";
import { probeFor, readProbe, type SiteProbe, type ProbeVerdict } from "./probes.js";
import { PROBE_DEBOUNCE_MS, RELOOK_MS, SETTLE_MS } from "./probe-timing.js";
import { signInWallOf } from "./sign-in-wall.js";
import type { HostSessions } from "./host-session.js";
import type {
	BrowserApp,
	BrowserOpener,
	ProfileHolder,
	ProfileHold,
	ControlMode,
	NewProfileRequest,
	RemovedProfile,
	ProfileListing,
	EffectGuard,
	LeaveOutcome,
	OpenBrowserListing,
	ActionResult,
	ActManyResult,
	BatchStep,
	EvalStep,
	LogEntry,
	ModelShot,
	ShotRequest,
	PageScroll,
	TabOp,
	CredentialUse,
	HandledDialog,
	BrowserAction,
	BrowserAnnotationContext,
	BrowserEngine,
	BrowserFrame,
	BrowserOpenOptions,
	BrowserRegion,
	BrowserRuntimePort,
	BrowserState,
	MouseButton,
	PresetRef,
	PublishCheck,
	PublishMode,
	PublishRecipe,
	PublishRecord,
	ReadRequest,
	ReadResult,
	TabRequest,
	SignInWallState,
	UploadRequest,
	TaskRequest,
	TaskRun,
	TaskStep,
	ToolCaller,
	Viewport,
	InspectResult,
	WaitRequest,
	WaitResult,
	StepOutcome,
	StepStatus,
} from "./contracts.js";
import { BROWSER_ENGINES, CONTROL_MODES, MAX_ANNOTATION_REGIONS, MAX_BATCH_STEPS, MAX_EVAL_EXPRESSION_CHARS, MAX_EVAL_RESULT_CHARS, MAX_VIEWPORT, MAX_WAIT_MS, MIN_VIEWPORT } from "./contracts.js";
import { CredentialKey, credentialOrigin, resolveCredential, savedPassword, savedPasswords } from "./credentials.js";
import { assertEngineAvailable, createEngineDriver } from "./engines/index.js";
import { withTimeout } from "./engines/launch.js";
import { launchReader, NO_TAB_OF_YOURS } from "./engines/puppeteer.js";
import { requireLocalFiles } from "./files.js";
import type { AttachTarget } from "./engines/attach.js";
import { DEFAULT_SEAT, type EngineDriver, type EngineSeat, type EngineState, type EvalOutcome, type LiveFrame, type PageReader, type PasswordSource, type PerformOutcome, type UnsavedInput, type WaitCondition } from "./engines/types.js";
import { AnnotationFiles } from "./annotation-file.js";
import { clampRegion, MAX_FRAME_BYTES } from "./image.js";
import { BrowserLanes } from "./lanes.js";
import { type AdmittedInput, admitInput } from "./input.js";
import { type Publication, cancel, confirm, isPending, prepare, publishRecord, requirePending, validateMode, validateRecipe, waitSettled } from "./publish.js";
import { BrowserPool, type Place, type PoolOptions } from "./pool.js";
import { blockedReason, DEFAULT_READ_CHARS, MAX_READ_CHARS, READ_TIMEOUT_MS, readPolicy, TIMEOUT_REASON } from "./read.js";
import { ActionNotDispatched, fail, MAX_PROFILES, ProfileStore, validateProfile } from "./store.js";
import { describeMachineHold, type MachineHoldChannel, machineHoldReader, stopHoldRefusal } from "@dimension/sdk/process";
import { READS_AT_ONCE, READS_AT_ONCE_WHEN_MEMORY_IS_SHORT, SharedReader } from "./shared-reader.js";
import { type RunningWorker, releaseSpare, startWorker } from "./task.js";
import { createGuardedTaskEndpoint } from "./task-authority.js";
import type { CodeLifetime, CodeSeam, ContinueListener, EndListener, EndWhy } from "./code/host/runtime-port.js";
// ---------------------------------------------------------------------------
// Bounds. Every unbounded thing in a long-lived runtime is a leak or a weapon.
// ---------------------------------------------------------------------------
/** The browser applications a profile's logins may have been saved in, as a person names them. */
const APP_NAMES: Record<string, string> = { chrome: "Chrome", msedge: "Edge", chromium: "Chromium", custom: "a custom browser" };
/** The look at close never holds a close up longer than this. */
const PROBE_CLOSE_MS = 2_500;
/** The same sign-in fact is not rewritten more often than this; a visit to a site with no probe, less often still. */
const CHECK_RENOTE_MS = 30_000;
const VISIT_RENOTE_MS = 10 * 60_000;
/** The sites a profile is signed in to are read from its file at most this often when nothing was noted (the state that carries them is sampled several times a second; a site's claim also ages out). */
const SIGNED_IN_CACHE_MS = 60_000;
/** Remembered "last noted" facts; the table is emptied when it grows past this. */
const MAX_NOTED = 512;
/** browser_read's reader browser is closed this long after its last read. */
const READER_IDLE_MS = 60_000;
/**
 * A throwaway browser a chat opened and nobody has called for this long is closed. The host stamps every call with its session but
 * sends this server no word when a session ends, so a browser whose chat is gone looks exactly like one whose model is thinking:
 * silence is the only evidence there is. Long on purpose: a model that works elsewhere for a few minutes keeps its page. A chat that comes back to a closed
 * browser is told what happened (`released`), not that its id is unknown.
 */
const THROWAWAY_IDLE_MS = 10 * 60_000;
const PROFILE_IDLE_MS = 30 * 60_000;
const UNHELD_IDLE_MS = 5 * 60_000;
/**
 * The end of the wait for a browser its chat still has a use for: a page holds typed input nobody submitted, or the chat is running a
 * turn or waiting on the person. A person asked a question may be asleep, so half a day; then the browser goes, and the chat is told
 * what went with it.
 */
const HELD_IDLE_MS = 12 * 60 * 60_000;
/** What a closing browser is given to say what it still held. */
const UNSAVED_WAIT_MS = 3_000;
/** The longest delay a timer holds: a larger one fires after 1 ms, which would turn the idle check into a busy loop. */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * How long a throwaway's polite close gets before its process tree is killed: the driver's own 15 s bound on the browser exiting,
 * plus what runs before it (CDP detaches that a frozen browser never answers). Under the host's 30 s tool-call limit with the kill.
 */
const GRACEFUL_CLOSE_MS = 20_000;
/** A throwaway that could not be stopped is tried again after this long, or one idle period when that is shorter. */
const CLOSE_RETRY_MS = 30_000;
/** Ids of browsers the runtime closed on its own that are remembered, so their chats are told why; the oldest are forgotten first. */
const MAX_RELEASED = 64;
const MAX_ISSUED_IDS = 4_096;
/**
 * The fallback for a View that is truly gone without having handed the wheel back (the app was killed, the window closed before its
 * hand-back arrived): the person took a browser over and no View has been joined to its stream for this long, so the wheel goes back to
 * the agent. It is NOT how a person who stepped away loses the wheel. A View whose document is hidden (minimised, covered by another
 * window, another tab in front) closes its stream (use-browser-stream) and joins a new one, with a new token, when it is shown again,
 * so "no View is joined" alone does not say the person is gone; a short clock would take the wheel from someone copying a value out of
 * another window and let the agent carry on in their half-filled form. A real departure hands the wheel back at once: the View
 * unmounting or the chat closing (`browser_control` `return`), switching to another profile (`browser_leave`), or Hand back.
 */
const VIEW_GONE_MS = 30 * 60_000;
const MAX_FRAMES_RETAINED = 8;
const MAX_CONTINUATION_HOPS = 16;
/** A batch takes no new step after this long: a host times a tool call out (the desktop at 30 s). */
const ACT_BUDGET_MS = 20_000;
/** While a cell holds a browser the runtime reports an agent as acting on it, as of the last multiple of this: the View keeps its Take over for the whole run
 *  (a cell is one long call, not a series of timed actions), and a state read is not different every millisecond, so the stream does not push one every sample. */
const CELL_ACTIVITY_BEAT_MS = 2_000;
/** Dialogs a batch reports, as many as a state does. */
const MAX_BATCH_DIALOGS = 5;
const MAX_SNAPSHOT_CHARS = 20_000;
const MAX_ELEMENT_CHARS = 4_000;
const MAX_TEXT_INPUT = 4_096;
const MAX_SELECTOR_CHARS = 512;
/** How long, in all, a capture waits for a scrolling page to come to rest: this many captures this far apart. */
const SCROLL_SETTLE_ATTEMPTS = 6;
const SCROLL_SETTLE_MS = 100;
const MAX_TAB_ID_CHARS = 128;
const MOUSE_BUTTONS: readonly MouseButton[] = ["left", "right", "middle"];
const MAX_URL_LENGTH = 2_048;
const MAX_SCROLL_DELTA = 5_000;
const MAX_TASK_CHARS = 8_192;
const MAX_TASK_STEPS = 200;
const DEFAULT_WAIT_MS = 5_000;
const MAX_WAIT_MATCH_CHARS = 2_048;
const DEFAULT_TASK_STEPS = 60;
const TASK_STEPS_RETAINED = 100;
const DEFAULT_VIEWPORT: Viewport = { width: 1_280, height: 800 };
const NAMED_KEYS: Record<string, true> = {
	Enter: true,
	Tab: true,
	Escape: true,
	Backspace: true,
	Delete: true,
	ArrowUp: true,
	ArrowDown: true,
	ArrowLeft: true,
	ArrowRight: true,
	Home: true,
	End: true,
	PageUp: true,
	PageDown: true,
	Space: true,
};
const KEY_ALIASES: Readonly<Record<string, string>> = { " ": "Space", "\r": "Enter", "\n": "Enter" };
/** View input that can press the site's own submit; scroll, hover and navigation cannot. */
const TOUCHING_KINDS: Partial<Record<BrowserAction["kind"], true>> = { click: true, press: true, type: true, insert: true };
const BROWSER_WIDE_STEPS: Partial<Record<BatchStep["kind"], true>> = { resize: true };
/** The same, for the direct channel: a press, a release, a key or pasted text can press the site's own submit; a move and a wheel cannot. */
const touchesPage = (event: AdmittedInput): boolean => event.kind !== "wheel" && !(event.kind === "mouse" && event.type === "move");

export interface BrowserRuntimeOptions {
	/** Profile root; defaults to `$INSO_HOME/browser` else `~/.inso/browser`. */
	rootDir?: string;
	/** Chrome/Chromium binary. Omitted → the View picks installed Chrome, then Edge, then a Chromium (engines/launch.ts); the reader uses puppeteer's `chrome` channel. */
	executablePath?: string;
	/** chrome-relay CDP endpoint. Defaults to http://127.0.0.1:9224. */
	relayUrl?: string;
	/** Explicit browser visibility; omitted uses each engine's supported default. */
	headless?: boolean;
	/** TESTS ONLY: extra Chrome arguments for every browser and the reader (a GPU-less Chrome, to see the software renderer masked). Not reachable from any tool input. */
	launchArgs?: readonly string[];
	/** How long a batch (`actMany`) may go on taking steps; defaults to ACT_BUDGET_MS. */
	actBudgetMs?: number;
	/** How long a throwaway browser a chat opened may go without a call (and with no View joined) before it is closed; defaults to THROWAWAY_IDLE_MS, at most 2147483647 (a timer's limit). */
	throwawayIdleMs?: number;
	profileIdleMs?: number;
	unheldIdleMs?: number;
	/** How long one with unsent input, or whose chat is at work or waiting on the person, may; defaults to HELD_IDLE_MS. */
	heldIdleMs?: number;
	/** How long a browser the person took over may go with no View joined before the wheel goes back to the agent (a fallback for a View that vanished without handing it back); defaults to VIEW_GONE_MS, at most 2147483647. */
	viewGoneMs?: number;
	/**
	 * TESTS ONLY: exact hostnames browser_read may reach although they are
	 * loopback/private (the local fixture on 127.0.0.1). Never set in
	 * production; it is not reachable from any tool input.
	 */
	allowPrivateReadHosts?: readonly string[];
	/**
	 * TESTS ONLY: replaces the shipped site probes, how long a missing marker is waited for, how long after that
	 * a page that still shows none is looked at again, and which hosts a visit is recorded for (the local fixture
	 * is on loopback, which is never a site); `looked` hears the url of every page a look finished on, whether it
	 * found anything or not, and of the page a dropped re-look was meant for. Not reachable from any tool input.
	 */
	probes?: { table?: readonly SiteProbe[]; settleMs?: number; relookMs?: number; recordVisit?: (url: string) => boolean; looked?: (url: string) => void };
	machineHold?: MachineHoldChannel;
	testLaunchers?: { driver?: typeof createEngineDriver; reader?: typeof launchReader };
	testPool?: PoolOptions;
}

/** A wait step after `validateWait`. */
interface PlannedWait { kind: "wait"; condition: WaitCondition; timeoutMs: number }

/** What one step did, before it is filed in a result. */
interface StepDone { status: StepStatus; error?: string; credential?: CredentialUse; dialogs?: HandledDialog[]; value?: string; truncated?: boolean }

/** A dispatched action either completed or was reported `failed`/`unknown`, never a throw. */
type Dispatched = { status: "completed"; credential?: CredentialUse; dialogs?: HandledDialog[] } | { status: "failed" | "unknown"; error: string };

interface WorkOptions { evenIfClosed?: boolean; guard?: EffectGuard }

/** A tab step after `admitTab`: `url`, when given, is already canonical. */
interface PlannedTab { kind: "tab"; op: TabOp; tabId?: string; url?: string }

/** An eval step that was admitted: the browser is a throwaway one. */
interface PlannedEval { kind: "eval"; expression: string }

type PlannedStep = BrowserAction | PlannedWait | PlannedTab | PlannedEval;

/** A png frame the View was handed. The picture itself is the View's; this is what annotating it must still agree with. */
interface FrameRecord {
	id: string;
	url: string;
	title: string;
	revision: number;
	seat: string;
	viewport: Viewport;
	/** Where the page was scrolled when the picture was taken. */
	scroll: PageScroll;
	capturedAt: string;
}

/** The page a look found no signed-in marker on: the one its re-look is of. */
interface MissedPage {
	readonly url: string;
	readonly tabId: string;
	readonly seat: string;
}

interface Seat {
	key: string;
	readonly page: EngineSeat;
	url: string;
	/** A path once walled that this seat's own navigation reached; the settled passive look confirms the sign-in. */
	reachedGated?: string;
	title: string;
	documentId: string;
	revision: number;
	viewport: Viewport;
	logRead: number;
	logNoticed: number;
}

interface Entry {
	/** Opaque capability. Never listed, never re-handed-out. */
	browserId: string;
	/** null: a throwaway browser (no saved profile). */
	profile: string | null;
	engine: BrowserEngine;
	ownsProcess: boolean;
	viewport: Viewport;
	driver: EngineDriver;
	seats: Map<string, Seat>;
	continued: Map<string, string>;
	watching: Map<string, number>;
	wheelSeat: string | undefined;
	release(): void;
	frames: FrameRecord[];
	lanes: BrowserLanes;
	chatsWorkSideBySide: boolean;
	inputQueue: Promise<unknown>;
	closed: boolean;
	/** The running or most recent task. */
	task: TaskRun | null;
	/** The live task worker, while one runs. */
	worker: { process: RunningWorker; finished: Promise<TaskRun> } | null;
	/** Host-stamped session that started the active task; never inferred from browser holder. */
	taskSession?: string;
	/** Closed synchronously on cancel/end/revoke, before waiting for worker exit. */
	taskEndpoint?: { close(): void };
	/** The current or most recent publish (publish.ts). */
	publish: Publication | null;
	/**
	 * Saved passwords this browser typed or handed a task worker. With every
	 * password the profile holds on disk, they are replaced in every page read
	 * handed back (snapshot, state, act results, annotation context), so a page
	 * that reveals or copies one — a show-password toggle flipping the field to
	 * text — never returns it. Kept in memory too: a deleted or unreadable
	 * credentials file must not un-redact a password already typed.
	 */
	secrets: Set<string>;
	/**
	 * Who has work on it, one entry per host session (the person's View open is one too), as the host stamped the calls: what `heldBy` and a second
	 * open of the same profile are judged by. A saved profile is ONE Chrome and one cookie jar, so chats share the browser and are told apart by
	 * which tabs they own (doc 77 §7.4.5): each session opens its own and never drives another's.
	 */
	openers: Map<string, BrowserOpener>;
	/** The person has the wheel: an agent's page actions are refused until they hand it back (`control`). Reads are not. */
	takenOver: boolean;
	/** Gives the wheel back when no View has been joined to this browser's stream for VIEW_GONE_MS (`watchWheel`). */
	wheelTimer: NodeJS.Timeout | undefined;
	/**
	 * Something an agent is part-way through that parks or drives this page and is not yet visible as `publish` or `task`: a post being
	 * filled (parked only once the fill ends) or a task being started (its worker spawns only after the page was read). The person cannot
	 * take the wheel under it (`control`), or the post would be parked on a page they drive and the worker spawned onto it. Set in the
	 * same synchronous run as the check that admitted it, before its first await, and cleared when it settles, so `control`, which is
	 * not queued, always sees it.
	 */
	starting: "post" | "task" | null;
	/** When an agent (anyone but the View) last ran a page action here; the View shows it as "working" for a few seconds. */
	agentAt: number | null;
	/** How the profile is shown (label, colour, avatar); fixed while the browser is open, so read once at launch. null: throwaway, or the relay. */
	look: ResolvedProfileMeta | null;
	/** Set at launch when the browser build under this profile changed; handed to the opener once, by `open`. */
	notice?: string;
	/** The passive sign-in look: debounced after a page loads, one at a time, a miss on it looked at once more as the page is, once more as the browser closes. */
	probe: { timer: NodeJS.Timeout | undefined; relook: NodeJS.Timeout | undefined; running: Promise<void> | undefined; seat: string; settling: Set<string>; due: Set<string> };
	/** Where the detail documents of what the human marks in this browser are kept: shared for a saved profile, its own throwaway folder otherwise. */
	annotations: AnnotationFiles;
	/** `performance.now()` when a call last reached this browser, from anyone: what the idle timeout and the least-recently-used order read. */
	lastUsed: number;
	readonly openedAt: number;
	/** Views joined to its live stream right now (stream.ts, through `viewing`). While any is, nobody may give the browser up. */
	viewers: number;
	/** Page-work calls queued or running. A browser with one is working, whatever the clocks say. */
	pending: number;
	/** Cells holding it right now (the code seam's `hold`). While any does, an agent is acting on it. */
	cells: number;
	idle: NodeJS.Timeout | undefined;
	retiring: Promise<void> | undefined;
	/** A throwaway's polite close has failed once: it is killed from then on, because puppeteer treats a second close as already done. */
	closeFailed: boolean;
	/** Set when a cell's `browser.open` made it (doc 77 §7.4.3): what the browser IS (its kind, its label, whether closing it ends an application), and `persist` keeps the whole browser. The first open to make it sets these — one browser is one thing; later chats joining it add openers, not a second identity. */
	code?: CodeLifetime;
}

/**
 * Who a browser is open for. The key carries the caller as well as the host session: a chat's own View open (`app`) and its cells (`model`) are two
 * holds on one session, and letting go of one must never give up the other (the person's eyes outrank a cell's tidy-up).
 */
function openerKey(opener: BrowserOpener): string {
	return `${opener.caller ?? ""} ${opener.session ?? ""}${opener.cell ? " cell" : ""}`;
}

/** Whether `asker`'s session has this browser open — their View, their cells, or both. */
function openedBy(openers: Map<string, BrowserOpener>, asker: string | undefined): boolean {
	if (asker === undefined) return false;
	for (const opener of openers.values()) if (opener.session === asker) return true;
	return false;
}

/** Whether the person has this browser open in a View (their open is one of its openers). */
function personallyOpen(openers: Map<string, BrowserOpener> | undefined): boolean {
	if (openers === undefined) return false;
	for (const opener of openers.values()) if (opener.caller === "app") return true;
	return false;
}

/** Whether any AGENT has work on this browser: one that did is never closed from under its chat. */
function openedByAgent(openers: Map<string, BrowserOpener>): boolean {
	for (const opener of openers.values()) if (opener.caller !== "app") return true;
	return false;
}

/** The opener to name in a message: the asker's own when they have one, else the first. */
function openerFor(openers: Map<string, BrowserOpener>, asker: string | undefined): BrowserOpener {
	if (asker !== undefined) {
		for (const opener of openers.values()) if (opener.session === asker) return opener;
	}
	return openers.values().next().value ?? {};
}

export class BrowserRuntime implements BrowserRuntimePort {
	private readonly store: ProfileStore;
	private readonly annotationFiles: AnnotationFiles;
	/** The key every profile's saved passwords are sealed under: one file in the root, beside `profiles/` (credentials.ts). */
	private readonly credentialKey: CredentialKey;
	private readonly options: BrowserRuntimeOptions;
	private readonly byId = new Map<string, Entry>();
	private readonly byProfile = new Map<string, Entry>();
	/**
	 * The browser the human opened or is viewing in each session, by the session id the HOST stamped on the call
	 * (never one a caller passed). It lets that session's model find a browser it was never handed an id for;
	 * an entry goes when its browser does.
	 */
	private readonly viewBySession = new Map<string, string>();
	/** In-flight launches, so a second open cannot race a first one. */
	private readonly opening = new Map<string, Promise<{ entry: Entry; state: BrowserState }>>();
	/** The openers of each launch whose browser is not in `byId` yet, so the pool counts every browser once. */
	private readonly starting = new Set<Map<string, BrowserOpener>>();
	private readonly opensUnderWay = new Set<{ opener: BrowserOpener; sessionEnded: boolean; leaveLine(): void }>();
	private readonly pool: BrowserPool;
	/**
	 * browser_read's headless reader (no profile; a fresh incognito context per
	 * read).
	 */
	private readonly reader = new SharedReader(() => this.launchReader(), READER_IDLE_MS, () => (this.pool.memoryIsShort ? READS_AT_ONCE_WHEN_MEMORY_IS_SHORT : READS_AT_ONCE));
	/**
	 * Drivers whose rollback close failed during launch. Their shutdown is
	 * unconfirmed, so their profile lock is deliberately retained; keeping the
	 * driver here is what makes that close retryable instead of orphaning a
	 * process the runtime can no longer name.
	 */
	private readonly stranded = new Set<{ driver: EngineDriver; release: () => void }>();
	/** Throwaway directories being deleted; `close` and `dispose` wait for them. */
	private readonly removals = new Set<Promise<void>>();
	private disposed = false;
	/** The sessions whose opens are in flight on a saved profile's slot, so a chat opening it twice at once (or two chats joining) get one browser. */
	private readonly openers = new Map<string, Map<string, BrowserOpener>>();
	/** The last passive observation per profile and site, so a page that reloads does not rewrite the same fact. */
	private readonly lastNoted = new Map<string, { key: string; at: number }>();
	/** What `signedInTo` last read from disk per profile; a note written for the profile drops its entry. */
	private readonly signedInCache = new Map<string, { hosts: string[]; at: number }>();
	private readonly connectionListeners = new Set<() => void>();
	/** Profiles with persisted observations, so a deleted one is noticed and reported gone. */
	private readonly observedProfiles = new Set<string>();
	/** How long a throwaway may go without a call before it is closed (see THROWAWAY_IDLE_MS). */
	private readonly idleMs: number;
	private readonly profileIdleMs: number;
	private readonly unheldIdleMs: number;
	private readonly heldIdleMs: number;
	/** What the host said about the chats that opened browsers here; set by the server that takes their calls. */
	hostSessions: HostSessions | undefined;
	/** How long a taken-over browser may have no View joined before the wheel is given back (see VIEW_GONE_MS). */
	private readonly viewGoneMs: number;
	/** Why a browser the runtime closed on its own is gone, by id, so the chat that held it is told rather than sent "unknown". */
	private readonly released = new Map<string, string>();
	private readonly issuedIds = new Set<string>();
	/** Watches the profile root for deletions while anyone listens for connection changes. */
	private profileWatcher: FSWatcher | undefined;
	/** The code host (src/code/host) hears when a browser ends, and when a View joins one. */
	private readonly endListeners = new Set<EndListener>();
	private readonly viewListeners = new Set<(browserId: string) => void>();
	private readonly continueListeners = new Set<ContinueListener>();
	private seam: CodeSeam | undefined;
	private readonly machineHold: MachineHoldChannel | undefined;
	private readonly stopWatchingMachineHold: (() => void) | undefined;

	constructor(options: BrowserRuntimeOptions = {}) {
		this.options = options;
		this.pool = new BrowserPool(() => this.byId.size, () => this.starting.size, (since) => this.ownedOpenedSince(since), options.testPool);
		this.idleMs = timerMs("throwawayIdleMs", options.throwawayIdleMs, THROWAWAY_IDLE_MS);
		this.profileIdleMs = timerMs("profileIdleMs", options.profileIdleMs, PROFILE_IDLE_MS);
		this.unheldIdleMs = timerMs("unheldIdleMs", options.unheldIdleMs, UNHELD_IDLE_MS);
		this.heldIdleMs = timerMs("heldIdleMs", options.heldIdleMs, HELD_IDLE_MS);
		this.viewGoneMs = timerMs("viewGoneMs", options.viewGoneMs, VIEW_GONE_MS);
		this.machineHold = options.machineHold ?? machineHoldReader();
		this.stopWatchingMachineHold = this.machineHold?.subscribe(
			() => void this.applyMachineHold().catch((error: unknown) => console.error("A browser was not parked for the machine hold:", describe(error))),
		);
		this.store = new ProfileStore(options.rootDir);
		this.annotationFiles = new AnnotationFiles(join(this.store.rootDir, "annotations"));
		this.credentialKey = new CredentialKey(this.store.rootDir);
		// Only what a dead server abandoned: a live server's throwaway browsers are never touched.
		this.store.sweepEphemeral();
		this.store.sweepTombstones();
	}

	// -----------------------------------------------------------------------
	// Lifecycle
	// -----------------------------------------------------------------------

	/**
	 * Open a browser and mint a fresh capability for it.
	 *
	 * With a `profile` it runs on that persistent profile. One profile is ONE Chrome and ONE cookie jar, so a second open — the same chat's parallel
	 * call, or a second chat — joins the browser already open (or on its way up) and gets the same capability back, instead of forking the jar with a
	 * second Chrome. Chats are told apart by the tabs they own on it, not by the browser: each opens its own and never drives another's (doc 77 §7.4.5).
	 * What is refused is a second PROCESS on the same profile folder (`profile_locked`, from the on-disk `runtime.lock`): two Chromes would fork the
	 * cookie jar whatever the chats agreed. The id goes to every chat that opens the profile — they share the one browser — and to nobody else.
	 *
	 * `profile` is a slug or a label, in any case. An exact slug is always that
	 * profile; a label that two profiles share is refused (`profile_ambiguous`),
	 * never resolved to the closest. A name that matches none is refused
	 * (`profile_unknown`, naming the saved ones) unless `create` asks for a new one.
	 *
	 * Without a `profile` it is a throwaway browser: a directory of its own that
	 * is deleted when it closes, so it can never collide with another browser.
	 */
	async open(options: BrowserOpenOptions, opener: BrowserOpener = {}, code?: CodeLifetime, attach?: AttachTarget, guard?: EffectGuard, signal?: AbortSignal): Promise<BrowserState> {
		if (this.disposed) fail("disposed", "runtime has been disposed");
		if (guard !== undefined) await guard();
		guard?.assertCurrent();
		if (this.disposed) fail("disposed", "runtime has been disposed");
		// Only the person's own switch names a browser to leave; the host marks the tool app-only, and the runtime holds the rule itself, like `leave`.
		if (options.leaving !== undefined && opener.caller !== "app") fail("human_only", "only the person in the View can switch to another browser");
		const engine = normalizeEngine(options.engine);
		if (options.create === true && options.profile === undefined) fail("bad_profile", "create makes a new saved profile: pass the profile's name with it");
		const named = options.profile === undefined ? undefined : this.resolveProfile(options.profile, engine, options.create === true ? "create" : "open");
		const viewport = normalizeViewport(options.viewport);
		// A connected Chrome or a spawned application (a cell's `attach` target) is nobody's saved profile and not the one relay Chrome: it is attached to like
		// a throwaway browser, with nothing to launch and nothing of the person's to close.
		const attachedElsewhere = attach !== undefined && attach.kind !== "relay";
		// The relay is the human's own Chrome: there is nothing to make throwaway,
		// so no profile means the one it has.
		const profile = named ?? (engine === "chrome-relay" && !attachedElsewhere ? RELAY_PROFILE : null);

		// The relay is ONE already-running Chrome with ONE cookie jar, chosen by
		// the human inside Chrome. Named relay profiles would imply an isolation
		// that does not exist, so the slug "relay" is reserved for it and is the
		// only slug it accepts. Other engines own their persistent profile data.
		if (engine === "chrome-relay" && profile !== RELAY_PROFILE && !attachedElsewhere) {
			fail(
				"bad_profile",
				`the chrome-relay engine attaches to the one Chrome already running, so it always uses the reserved profile "${RELAY_PROFILE}"; ` +
					`choose another engine for separate, isolated profiles`,
			);
		}
		if (engine !== "chrome-relay" && profile === RELAY_PROFILE) {
			fail("bad_profile", `profile "${RELAY_PROFILE}" is reserved for the chrome-relay engine`);
		}
		const person = opener.caller === "app";
		let place: Place | undefined;
		let mayTakePersonsPlace = false;
		const leaveLine = (): void => {
			if (place !== undefined) this.pool.leave(place);
			place = undefined;
		};
		let whyFull = "none can be closed to make room: each is running a task, has a call in progress, is open in a View, is one the person has taken over, is still shutting down, was used recently, belongs to a chat at work or waiting on the person, or is a saved profile's";
		let mayReclaim = true;
		const underWay = { opener, sessionEnded: false, leaveLine };
		this.opensUnderWay.add(underWay);
		// A caller that cancels stops counting for those behind it at once, not when the host has answered.
		signal?.addEventListener("abort", leaveLine, { once: true });
		const stillNeedsPlace = (): boolean => !this.disposed && signal?.aborted !== true && !underWay.sessionEnded && place !== undefined && this.pool.needsOneClosed(place, this.leaving());
		try {
			for (;;) {
				if (this.disposed) fail("disposed", "runtime has been disposed");
				if (guard !== undefined) await guard();
				guard?.assertCurrent();
				if (this.disposed) fail("disposed", "runtime has been disposed");
				signal?.throwIfAborted();
				if (underWay.sessionEnded) fail("cancelled", "Browser operation was cancelled; anything already dispatched may have happened.");
				// Everything between these checks and the launch below is synchronous: a second open cannot take the slot or the profile in between.
				const launching = profile === null ? undefined : this.opening.get(profile);
				if (profile !== null && launching !== undefined) {
					// One profile is ONE Chrome and one cookie jar, so a second open joins the one on its way up instead of forking it: a chat opening it twice
					// at once (parallel tool calls) and a second chat are the same case. Each chat works on its own tabs (doc 77 §7.4.5).
					this.openers.get(profile)?.set(openerKey(opener), opener);
					leaveLine();
					const { entry } = await launching;
					entry.openers.set(openerKey(opener), opener);
					return await this.state(entry.browserId, guardedBy(guard, () => this.requireOpen(entry.browserId)), opener.session);
				}
				const live = profile === null ? undefined : this.byProfile.get(profile);
				if (profile !== null && live !== undefined) {
					// Shared: the second chat is added to it and gets the same browser back (with tabs of its own), not a refusal.
					live.openers.set(openerKey(opener), opener);
					leaveLine();
					return await this.state(live.browserId, guardedBy(guard, () => this.requireOpen(live.browserId)), opener.session);
				}
				if (this.pool.admits(person, place, mayTakePersonsPlace)) break;
				if ((await this.leaveForRoom(options.leaving, opener)) || (await this.closeUnheld())) continue;
				if (person && !mayTakePersonsPlace) {
					mayTakePersonsPlace = true;
					continue;
				}
				if (ownsProcess(engine, attach)) this.assertMachineHoldAdmits("browser");
				place ??= this.pool.join(person, opener.session);
				if (mayReclaim) {
					const reclaimed = await this.reclaimAbandoned(stillNeedsPlace);
					signal?.throwIfAborted();
					if (reclaimed === "stuck") {
						mayReclaim = false;
						whyFull = "the one chosen to make room is still shutting down and no other was closed";
					}
					if (reclaimed === "closed" || this.disposed || underWay.sessionEnded || this.pool.admits(person, place, mayTakePersonsPlace)) continue;
				}
				if (!(await this.pool.turn(place, signal))) fail("too_many_browsers", this.refusal(opener.session, whyFull));
			}
			if (ownsProcess(engine, attach)) this.assertMachineHoldAdmits("browser");
			assertEngineAvailable(engine);

			// A throwaway browser has no name to guard; its slot only counts against the bound. `:` is not a slug character.
			const slot = profile ?? `ephemeral:${randomBytes(8).toString("hex")}`;
			// The chats on their way up on this slot. Joiners above add themselves to it, and it becomes the entry's own set of openers.
			const openers = new Map<string, BrowserOpener>([[openerKey(opener), opener]]);
			this.starting.add(openers);
			const started = this.launch(profile, options.create === true || profile === DEFAULT_PROFILE || profile === RELAY_PROFILE, engine, viewport, openers, code, attach)
				.then(async (entry) => {
					try {
						const authorize: EffectGuard = guardedBy(guard, () => {
							if (this.disposed) fail("disposed", "runtime has been disposed");
						});
						const state = await this.state(entry.browserId, authorize, opener.session);
						if (guard !== undefined) await guard();
						guard?.assertCurrent();
						// Final local authority and commit share one synchronous continuation.
						if (this.disposed) fail("disposed", "runtime has been disposed");
						if (entry.closed || this.byId.get(entry.browserId) !== entry) this.refuseGone(entry.browserId);
						const completed = { entry, state: entry.notice === undefined ? state : { ...state, notice: entry.notice } };
						delete entry.notice;
						return completed;
					} catch (error) {
						// Revoked authority must not prevent rollback of the entry this launch owns.
						try {
							await this.alone(entry, () => this.teardown(entry), { evenIfClosed: true });
						} catch (cleanupError) {
							throw new AggregateError([error, cleanupError], "Browser open failed and owned browser cleanup could not be confirmed; its entry and profile lock remain held.");
						}
						await Promise.allSettled(this.removals);
						throw error;
					}
				})
				.finally(() => {
					this.starting.delete(openers);
					this.opening.delete(slot);
					this.openers.delete(slot);
					this.pool.changed();
				});
			this.opening.set(slot, started);
			this.openers.set(slot, openers);
			leaveLine();
			return (await started).state;
		} finally {
			this.opensUnderWay.delete(underWay);
			signal?.removeEventListener("abort", leaveLine);
			leaveLine();
			// Its session ended while the browser was coming up, so that end did not find it: the hold it took is given up now.
			if (underWay.sessionEnded && opener.session !== undefined) await this.endProfileSession(opener.session);
		}
	}

	private async launch(profile: string | null, mayCreate: boolean, engine: BrowserEngine, viewport: Viewport, openers: Map<string, BrowserOpener>, code?: CodeLifetime, attach?: AttachTarget): Promise<Entry> {
		const opener = openerFor(openers, undefined);
		// A saved profile is locked while its browser runs; a throwaway one gets a
		// directory of its own that goes with the browser.
		let directory: string;
		let free: () => void;
		let annotations = this.annotationFiles;
		if (profile === null) {
			const ephemeral = this.store.createEphemeral();
			directory = ephemeral.userDataDir;
			free = () => this.discard(ephemeral.dir);
			// What the human marked on a throwaway page is as private as the page: the folder goes when the browser does.
			annotations = new AnnotationFiles(join(ephemeral.dir, "annotations"));
		} else {
			const lock = this.store.acquireLock(profile, mayCreate);
			// Native backends never reuse an incompatible engine's cookie store.
			directory = engine === "chromium" ? this.store.userDataDir(profile) : join(this.store.profileDir(profile), engine);
			free = () => this.store.releaseLock(lock);
		}
		let released = false;
		let entry: Entry | undefined;
		let driver: EngineDriver | undefined;
		const release = (): void => {
			if (released) return;
			free();
			released = true;
			if (entry) this.detach(entry);
		};
		try {
			driver = await (this.options.testLaunchers?.driver ?? createEngineDriver)(engine, {
				profileDirectory: directory, viewport, onClosed: release,
				...(this.hostSessions === undefined ? {} : { region: this.hostSessions.region(opener.session) }),
				// The passive sign-in look: a saved profile on our own Chrome, never the relay's and never a throwaway.
				...(profile !== null && engine === "chromium" ? { onPageLoaded: (seat: string) => { if (entry !== undefined) this.schedulePageProbe(entry, seat); } } : {}),
				...(this.options.headless === undefined ? {} : { headless: this.options.headless }),
				// A browser nobody keeps (no profile) is the agent's own to present as a browser bot checks let through; a saved profile, the View and the relay are the person's and stay as they are (doc 77 §12 decision 2).
				...(profile === null && engine === "chromium" ? { agent: true } : {}),
				...(this.options.launchArgs ? { launchArgs: this.options.launchArgs } : {}),
				...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}),
				...(this.options.relayUrl && engine === "chrome-relay" ? { relayUrl: this.options.relayUrl } : {}),
				...(attach === undefined ? {} : { attach }),
			});
			const launchingSeat = opener.session ?? DEFAULT_SEAT;
			const initial = await driver.seat(launchingSeat).state();
			if (released) fail("browser_closed", "The browser closed during initialization.");
			const browserId = randomBytes(24).toString("base64url");
			this.issuedIds.add(browserId.toLowerCase());
			if (this.issuedIds.size > MAX_ISSUED_IDS) this.issuedIds.delete(this.issuedIds.values().next().value as string);
			entry = {
				browserId,
				profile, engine, ownsProcess: ownsProcess(engine, attach), viewport: initial.viewport, driver, seats: new Map(), continued: new Map(), watching: new Map(), wheelSeat: undefined,
				release, frames: [], lanes: new BrowserLanes(), chatsWorkSideBySide: engine === "chromium" && this.options.headless !== false, inputQueue: Promise.resolve(), closed: false,
				task: null, worker: null, publish: null, secrets: new Set(), annotations,
				openers, takenOver: false, starting: null, agentAt: null, look: profile === null || profile === RELAY_PROFILE ? null : resolveProfileMeta(profile, this.store.meta(profile)),
				probe: { timer: undefined, relook: undefined, running: undefined, seat: launchingSeat, settling: new Set(), due: new Set() },
				lastUsed: performance.now(), openedAt: performance.now(), viewers: 0, pending: 0, cells: 0, idle: undefined, retiring: undefined, closeFailed: false, wheelTimer: undefined,
			};
			if (code !== undefined) entry.code = code;
			this.seatOf(entry, launchingSeat);
			if (profile !== null && profile !== RELAY_PROFILE) entry.notice = this.touchProfile(profile, driver.app);
			this.byId.set(entry.browserId, entry);
			this.starting.delete(openers);
			if (profile !== null) this.byProfile.set(profile, entry);
			const chatsOwnClock = (profile === null || code !== undefined) && opener.caller !== "app";
			if (isSavedProfile(entry) || chatsOwnClock) this.watchIdle(entry, this.idleOf(entry));
			return entry;
		} catch (error) {
			// A factory owns rollback until it returns; only its confirmed-close
			// callback may release a failed launch. Never infer exit from failure.
			if (driver) {
				const orphan = driver;
				try {
					await orphan.close();
					release();
				} catch {
					// Shutdown unconfirmed: keep the lock, and keep the driver
					// reachable so dispose() retries instead of losing a process
					// that may still hold the profile. The launch error is what
					// the caller needs; the close failure is ours to retry.
					this.stranded.add({ driver: orphan, release });
				}
			}
			// A failed throwaway launch leaves nothing behind by the time the caller hears of it.
			await Promise.allSettled(this.removals);
			throw error;
		}
	}

	/** Delete a throwaway browser's directory in the background; `close` and `dispose` wait for it. */
	private discard(dir: string): void {
		const removal: Promise<void> = this.store.removeEphemeral(dir).finally(() => this.removals.delete(removal));
		this.removals.add(removal);
	}

	/**
	 * Let go of a browser. Several chats work on one saved-profile browser at once, each on its own tabs, so a chat's close only ever gives up its own
	 * hold (`by`) while anyone else is on it — ending another chat's tabs is controlling them (doc 77 §7.4.5). The person's own close is the one gesture
	 * that ends the browser however many chats are on it: it is theirs to end. Without a `by` the caller wants the browser itself gone. Answers whether
	 * the browser was closed. Refused (`publish_pending`) while a publish awaits confirmation, unless `caller` is "app".
	 */
	async close(browserId: string, caller?: ToolCaller, guard?: EffectGuard, by?: BrowserOpener): Promise<boolean> {
		// A failed close revokes reads/actions but remains retryable for cleanup.
		const entry = this.byId.get(browserId);
		if (!entry) {
			// Already closed by the runtime (idle): what was asked for is true, so it is not an error.
			if (this.released.has(browserId)) return true;
			fail("unknown_browser", "Unknown or already closed browserId.");
		}
		const mine = by === undefined ? undefined : openerKey(by);
		const admitted = async (): Promise<void> => {
			if (guard !== undefined) await guard();
			guard?.assertCurrent();
		};
		// Decided before anything is awaited: the last one on it takes its place in line now, so what its chat asks for next comes after the close.
		if (mine !== undefined && by?.caller !== "app" && !(entry.openers.has(mine) && this.lastOneOn(entry))) {
			const left = await this.onTab(entry, by?.session, async () => {
				await admitted();
				return await this.stepAway(entry, mine, by?.session);
			}, { evenIfClosed: true });
			if (left) return false;
		}
		let closed = false;
		await this.alone(entry, async () => {
			await admitted();
			if (mine !== undefined && by?.caller !== "app" && (await this.stepAway(entry, mine, by?.session))) return;
			if (!entry.closed) {
				refuseWhilePublishing(entry, caller);
				// An agent closing a browser the person took over would end what they are doing in it.
				refuseWhileTakenOver(entry, caller);
			}
			if (by?.caller === "app") {
				this.remember(browserId, `the person closed it in the Browser View; open it again with ${reopenWith(entry)}`);
			}
			// The hold is given up only once the close is admitted: a close that was refused keeps it.
			if (mine !== undefined) entry.openers.delete(mine);
			await this.teardown(entry);
			closed = true;
		}, { evenIfClosed: true });
		// A throwaway browser's data is gone by the time its close resolves.
		await Promise.allSettled(this.removals);
		return closed;
	}

	private async stepAway(entry: Entry, mine: string, session: string | undefined): Promise<boolean> {
		// Not this hold's to give up (a caller that never opened this browser): nothing of anyone's is ended by it.
		if (!entry.openers.has(mine)) return true;
		if (this.lastOneOn(entry)) return false;
		entry.openers.delete(mine);
		await this.leaveSeat(entry, session);
		if (entry.openers.size === 0) this.watchUnheld(entry);
		return true;
	}

	private lastOneOn(entry: Entry): boolean {
		return entry.openers.size === 1 && entry.viewers === 0 && !entry.takenOver;
	}

	private async teardown(entry: Entry): Promise<void> {
		if (this.byId.get(entry.browserId) !== entry) return;
		settleOnClose(entry);
		clearTimeout(entry.wheelTimer);
		const ending = !entry.closed;
		entry.closed = true;
		if (ending) this.notifyEnd(entry, entry.retiring === undefined ? "closed" : "retired");
		entry.frames.length = 0;
		try {
			// A task agent drives this Chrome; it stops before the browser does.
			await this.stopTask(entry);
			// One last look at the page the person leaves on: a sign-in done in place never loads a page. It must not hold a close up.
			await this.probeAtClose(entry);
			await this.stopBrowser(entry);
		} catch (error) {
			this.retryClose(entry);
			throw error;
		}
		this.markUsed(entry);
		entry.release();
	}

	/**
	 * Stop `entry`'s browser. A saved profile's gets the driver's own confirmed close and nothing harder: its lock holds until the
	 * process is provably gone, and a hard kill could cut a write to logins that matter. A throwaway keeps nothing, so a close that
	 * hangs or fails is answered by killing the process tree (a Chrome seen hanging on exit never leaves by itself), and its slot is
	 * freed only once the driver has seen the process exit. A close that failed once is not asked again: puppeteer takes a second one
	 * for done at once, and releasing on that would free the slot of a Chrome that may still be running.
	 */
	private async stopBrowser(entry: Entry): Promise<void> {
		// A cell's `close({ kill: true })` on a spawned application: the driver lets go of it, then ends the process the pack started (only the application is ended on this path; the fallback below never is).
		if (entry.code?.kill === true) return await entry.driver.kill({ application: true });
		if (entry.profile !== null) return await entry.driver.close();
		if (!entry.closeFailed) {
			try {
				return await withTimeout(entry.driver.close(), GRACEFUL_CLOSE_MS, "browser close");
			} catch (error) {
				entry.closeFailed = true;
				console.error("A throwaway browser did not close politely; its process tree is killed:", describe(error));
			}
		}
		await entry.driver.kill();
	}

	private retryClose(entry: Entry): void {
		if (this.disposed) return;
		clearTimeout(entry.idle);
		entry.idle = setTimeout(() => {
			void this.alone(entry, () => this.teardown(entry), { evenIfClosed: true })
				.then(() => Promise.allSettled(this.removals))
				.catch((error: unknown) => console.error("A browser still would not close:", describe(error)));
		}, Math.min(this.idleMs, CLOSE_RETRY_MS));
		entry.idle.unref();
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.pool.changed();
		this.stopWatchingMachineHold?.();
		this.connectionListeners.clear();
		this.profileWatcher?.close();
		this.profileWatcher = undefined;
		// The spare task worker waiting for the next task belongs to no browser: it goes with the runtime.
		releaseSpare();
		// Let in-flight launches finish first: a browser born after we started
		// disposing would otherwise outlive the runtime holding its lock.
		await Promise.allSettled(this.opening.values());
		const errors: string[] = [];
		await this.closeReader().catch((err) => errors.push(describe(err)));
		for (const entry of [...this.byId.values()]) {
			await this.alone(entry, () => this.teardown(entry), { evenIfClosed: true }).catch((err) =>
				errors.push(describe(err)),
			);
		}
		for (const orphan of [...this.stranded]) {
			try {
				await orphan.driver.close();
				orphan.release();
				this.stranded.delete(orphan);
			} catch (err) {
				errors.push(describe(err));
			}
		}
		await Promise.allSettled(this.removals);
		// A task whose start was already queued when this dispose began has run by now (every browser's queue drained above) and, taking
		// no notice of the flag, kept a new spare: an interpreter holding jev's key in its environment that belongs to no browser.
		releaseSpare();
		if (errors.length > 0) fail("dispose_incomplete", `some browsers did not shut down cleanly: ${errors.join("; ")}`);
	}

	/**
	 * The last resort of a server that is being ended hard (stdio.ts, when `dispose` has not finished in time): the process tree of every throwaway browser is killed at once, with no polite close, and the
	 * call returns when they are gone or `limitMs` has passed. A saved profile's browser is left alone: its lock holds until its own close is confirmed, and a hard kill could cut a write to logins that matter.
	 * A driver that is already closing is safe to kill (its `kill` is made for a `close` that hung).
	 */
	async killThrowaways(limitMs: number): Promise<void> {
		const drivers = [...this.byId.values()].filter((entry) => entry.profile === null).map((entry) => entry.driver);
		for (const orphan of this.stranded) drivers.push(orphan.driver);
		await Promise.allSettled(drivers.map((driver) => withTimeout(driver.kill(), limitMs, "killing a browser")));
	}

	/** Drop in-memory state and make the capability dead. Does NOT free the lock. */
	private detach(entry: Entry): void {
		settleOnClose(entry);
		entry.closed = true;
		entry.frames.length = 0;
		entry.worker?.process.cancel();
		clearTimeout(entry.probe.timer);
		clearTimeout(entry.probe.relook);
		clearTimeout(entry.idle);
		clearTimeout(entry.wheelTimer);
		this.byId.delete(entry.browserId);
		if (entry.profile !== null && this.byProfile.get(entry.profile) === entry) this.byProfile.delete(entry.profile);
		for (const [session, browserId] of this.viewBySession) if (browserId === entry.browserId) this.viewBySession.delete(session);
		this.previewLast.delete(entry.browserId);
		this.pool.changed();
	}

	bindView(session: string, browserId: string): void {
		const entry = this.byId.get(browserId);
		if (entry && !entry.closed) this.viewBySession.set(session, browserId);
	}

	viewOf(session: string): string | undefined {
		return this.viewBySession.get(session);
	}
	previewAccess(session: string, browserId: string): { ok: true; profile: "throwaway" | "saved"; url: string; title: string } | { ok: false; code: "not_owner" | "unknown_source" | "source_closed" | "not_headless" } {
		const entry = this.byId.get(browserId);
		if (!entry) return { ok: false, code: "unknown_source" };
		if (entry.closed) return { ok: false, code: "source_closed" };
		if (!openedBy(entry.openers, session) && this.viewOf(session) !== browserId) return { ok: false, code: "not_owner" };
		if (entry.engine !== "chromium" || this.options.headless === false) return { ok: false, code: "not_headless" };
		const seat = entry.seats.get(this.seatKey(entry, session));
		if (seat === undefined) return { ok: false, code: "source_closed" };
		const state = this.redact(entry, { url: seat.url, title: seat.title });
		return { ok: true, profile: entry.profile === null ? "throwaway" : "saved", url: state.url, title: state.title };
	}

	private readonly previewLast = new Map<string, number>();

	async previewStill(session: string, browserId: string): Promise<string | undefined> {
		const access = this.previewAccess(session, browserId);
		if (!access.ok || access.profile !== "throwaway") return undefined;
		const now = Date.now();
		if (now - (this.previewLast.get(browserId) ?? 0) < 1_000) return undefined;
		this.previewLast.set(browserId, now);
		const entry = this.byId.get(browserId);
		const seat = entry === undefined ? undefined : entry.seats.get(this.seatKey(entry, session));
		const jpeg = seat === undefined ? undefined : await seat.page.previewStill().catch(() => undefined);
		return jpeg && jpeg.byteLength <= 64 * 1024 ? Buffer.from(jpeg).toString("base64") : undefined;
	}

	// -----------------------------------------------------------------------
	// Throwaway browsers nobody is using
	// -----------------------------------------------------------------------

	/**
	 * Close `entry` for a reason the chat that held it is told on its next call, and return once its Chrome is gone and its directory is
	 * deleted. The reason also names the input that went unsent with it. One close per browser: a second caller gets the first one's
	 * outcome. A close that fails rejects, and `teardown` has by then scheduled another try.
	 */
	private retire(entry: Entry, reason: string): Promise<void> {
		entry.retiring ??= (async () => {
			this.remember(entry.browserId, reason);
			await this.alone(entry, async () => {
				if (!entry.closed) {
					const lost = unsavedText(await this.unsavedOf(entry));
					if (lost !== undefined) this.remember(entry.browserId, this.redact(entry, `${reason}. ${lost}`));
				}
				await this.teardown(entry);
			}, { evenIfClosed: true });
			await Promise.allSettled(this.removals);
		})().catch((error: unknown) => {
			// No longer on its way out, so nobody waits for it; it keeps its slot until a retry stops it.
			entry.retiring = undefined;
			this.pool.changed();
			throw error;
		});
		return entry.retiring;
	}

	async applyMachineHold(): Promise<void> {
		await Promise.allSettled(this.opening.values());
		const hold = this.machineHold?.current();
		if (hold?.level !== "stop" || this.disposed) return;
		const parking: Promise<void>[] = [];
		for (const entry of this.byId.values()) {
			if (entry.closed || !entry.ownsProcess) continue;
			if (entry.code?.kind?.kind === "spawned") entry.code.kill = true;
			parking.push(this.retire(entry, `the machine hold parked it: ${describeMachineHold(hold)}; open it again with ${reopenWith(entry)} once the hold ends`));
		}
		parking.push(this.closeReader());
		const failures = (await Promise.allSettled(parking)).flatMap((outcome) => (outcome.status === "rejected" ? [describe(outcome.reason)] : []));
		if (failures.length > 0) fail("machine_hold_park_incomplete", `some browsers did not close for the machine hold: ${failures.join("; ")}`);
	}

	private assertMachineHoldAdmits(what: string): void {
		const refusal = stopHoldRefusal(this.machineHold?.current(), what);
		if (refusal !== undefined) fail("machine_hold", refusal.message);
	}

	private remember(browserId: string, reason: string): void {
		this.released.set(browserId, reason);
		if (this.released.size <= MAX_RELEASED) return;
		for (const oldest of this.released.keys()) {
			this.released.delete(oldest);
			break;
		}
	}

	/** A call is queued or running, or a task agent is driving it: nothing may close this browser under that work. */
	private working(entry: Entry): boolean {
		return entry.pending > 0 || entry.worker !== null;
	}

	/**
	 * The fallback that gives the wheel back to the agent when the View is gone for good without having handed it back: no View has been
	 * joined to the browser's stream for `viewGoneMs`. A hidden document closes its stream too, so this clock is long and is not what takes
	 * the wheel from a person who stepped away; a departure the View can see (unmount, chat closed, profile switch) hands it back at once.
	 * A View that joins first keeps it. One timer per unwatched stretch; called whenever the wheel is taken or a View joins or leaves.
	 */
	private watchWheel(entry: Entry): void {
		clearTimeout(entry.wheelTimer);
		entry.wheelTimer = undefined;
		if (!entry.takenOver || entry.viewers > 0 || entry.closed || this.disposed) return;
		entry.wheelTimer = setTimeout(() => {
			entry.wheelTimer = undefined;
			if (entry.takenOver && entry.viewers === 0) this.returnWheel(entry);
		}, this.viewGoneMs);
		entry.wheelTimer.unref();
	}

	private returnWheel(entry: Entry): void {
		entry.takenOver = false;
		const seat = entry.wheelSeat;
		entry.wheelSeat = undefined;
		if (seat !== undefined) this.dropIfLeft(entry, seat);
	}

	private dropIfLeft(entry: Entry, session: string): void {
		if (entry.closed) return;
		void this.onTab(entry, session, () => this.leaveSeat(entry, session)).catch((error: unknown) => console.error("A chat's tabs were not closed:", describe(error)));
	}

	/** Look at `entry` again after `afterMs`. One timer per idle period, never one per call: a call only stamps `lastUsed`. */
	private watchIdle(entry: Entry, afterMs: number): void {
		clearTimeout(entry.idle);
		entry.idle = setTimeout(() => this.checkIdle(entry), afterMs);
		entry.idle.unref();
	}

	private checkIdle(entry: Entry): void {
		if (entry.closed || entry.retiring !== undefined) return;
		const quietMs = performance.now() - entry.lastUsed;
		const idleMs = this.idleOf(entry);
		const occupied = this.occupied(entry);
		if (occupied || quietMs < idleMs) {
			this.watchIdle(entry, occupied ? idleMs : idleMs - quietMs);
			return;
		}
		void this.closeIdle(entry, quietMs, idleMs).catch((error: unknown) => console.error("An idle browser was not closed:", describe(error)));
	}

	private occupied(entry: Entry): boolean {
		return this.working(entry) || entry.viewers > 0 || entry.takenOver || (entry.code?.persist === true && entry.openers.size > 0);
	}

	/** Its idle limit has passed: close it, unless its chat still has a use for it, and then look again each idle period up to `heldIdleMs`. */
	private async closeIdle(entry: Entry, quietMs: number, idleMs: number): Promise<void> {
		const usedAt = entry.lastUsed;
		if (quietMs < this.heldIdleMs && (await this.stillWanted(entry))) {
			this.watchIdle(entry, Math.min(idleMs, this.heldIdleMs - quietMs));
			this.pool.changed();
			return;
		}
		if (entry.closed || entry.retiring !== undefined) return;
		// A call or a View may have come while the page and the host were asked.
		if (entry.lastUsed !== usedAt || this.occupied(entry)) {
			this.watchIdle(entry, idleMs);
			return;
		}
		const what = isSavedProfile(entry) ? `the browser of the saved profile "${entry.profile}" (its sign-ins are kept)` : `a ${entry.code === undefined ? "throwaway" : "code"} browser`;
		const reason = `it was ${what}, closed after ${(quietMs < this.heldIdleMs ? idleMs : Math.max(idleMs, this.heldIdleMs)) / 1_000} s with no calls; open a new one with ${reopenWith(entry)}`;
		await this.retire(entry, reason);
	}

	/** Whether a chat that holds it is at work or waiting on the person, or a page holds input nobody submitted. */
	private async stillWanted(entry: Entry): Promise<boolean> {
		if (entry.openers.size === 0) return false;
		return (await this.chatAtWork(entry)) || (await this.unsavedOf(entry)).length > 0;
	}

	private async chatAtWork(entry: Entry): Promise<boolean> {
		const hosts = this.hostSessions;
		if (hosts === undefined) return false;
		const sessions = new Set([...entry.openers.values()].flatMap((opener) => opener.session ?? []));
		return (await Promise.all([...sessions].map((session) => hosts.busy(session)))).includes(true);
	}

	private async unsavedOf(entry: Entry): Promise<UnsavedInput[]> {
		const reads = [...entry.seats.values()].map((seat) => withTimeout(seat.page.unsaved(), UNSAVED_WAIT_MS, "unsaved input").catch(() => []));
		return (await Promise.all(reads)).flat();
	}

	private watchUnheld(entry: Entry): void {
		if (entry.closed || entry.retiring !== undefined || entry.profile === RELAY_PROFILE || this.disposed) return;
		this.watchIdle(entry, Math.max(0, this.idleOf(entry) - (performance.now() - entry.lastUsed)));
	}

	private async closeUnheld(): Promise<boolean> {
		for (const entry of this.byId.values()) {
			if (entry.profile !== null || entry.openers.size > 0 || entry.closed || entry.retiring !== undefined || this.occupied(entry)) continue;
			await this.retire(entry, this.madeRoom(entry)).catch((error: unknown) => console.error("A browser nobody held was not closed:", describe(error)));
			return true;
		}
		return false;
	}

	/** Browsers on their way out, whoever closes them. One whose close failed has nothing pending between retries and is not counted. */
	private leaving(): number {
		let count = 0;
		for (const entry of this.byId.values()) if (entry.retiring !== undefined || (entry.closed && entry.pending > 0)) count += 1;
		return count;
	}

	private ownedOpenedSince(since: number): number {
		let count = 0;
		for (const entry of this.byId.values()) if (entry.ownsProcess && entry.openedAt > since) count += 1;
		return count;
	}

	private async reclaimAbandoned(needed: () => boolean): Promise<"closed" | "stuck" | "none"> {
		if (!needed()) return "none";
		// A person who hid the app to fetch a sign-in code has no View joined: their own browser gets as long as the wheel does.
		const quietLimit = (entry: Entry): number => (personallyOpen(entry.openers) ? Math.max(this.idleOf(entry), this.viewGoneMs) : this.idleOf(entry));
		const abandoned = (entry: Entry): boolean =>
			entry.profile === null && !entry.closed && entry.retiring === undefined && !this.occupied(entry) && performance.now() - entry.lastUsed >= quietLimit(entry);
		const chatsFirstThenLongestQuiet = (a: Entry, b: Entry): number => Number(personallyOpen(a.openers)) - Number(personallyOpen(b.openers)) || a.lastUsed - b.lastUsed;
		const candidates = [...this.byId.values()].filter(abandoned).sort(chatsFirstThenLongestQuiet);
		// Asked all at once: a host that does not answer costs one timeout, not one per browser.
		const atWork = await Promise.all(candidates.map((entry) => this.chatAtWork(entry)));
		const chosen = candidates.find((entry, index) => atWork[index] === false && abandoned(entry));
		// Places may have come free, and others may have closed browsers, while the host was asked.
		if (chosen === undefined || !needed()) return "none";
		try {
			await this.retire(chosen, this.madeRoom(chosen));
			return "closed";
		} catch (error) {
			console.error("A throwaway browser was not closed to make room:", describe(error));
			return "stuck";
		}
	}

	private madeRoom(entry: Entry): string {
		return `it was a ${entry.code === undefined ? "throwaway" : "code"} browser, closed to make room for another chat's (at most ${this.pool.limit()} are open at once); open a new one with ${reopenWith(entry)}`;
	}

	private refusal(asker: string | undefined, because: string): string {
		const held = asker === undefined ? [] : [...this.byId.values()].filter((entry) => openedBy(entry.openers, asker) && !entry.closed).map((entry) => entry.browserId);
		const why = `at most ${this.pool.limit()} browsers may be open at once, and ${because}`;
		return held.length > 0 ? `${why}. You hold ${held.join(", ")}: browser_close the ones you are done with` : `${why}. None is yours; try again shortly`;
	}

	/** Someone other than a cell is about to use the browser live (a View joined, a task agent began): the code host thaws its tabs, because a frozen page draws nothing and answers no timer. */
	private wake(browserId: string): void {
		for (const listener of [...this.viewListeners]) listener(browserId);
	}

	/**
	 * A View joined `browserId`'s live stream (stream.ts): while any View is joined nobody may give the browser up, and it is not idle.
	 * Returns what ends that. A count, not a clock: a View whose page answers slowly is still watching.
	 */
	viewing(browserId: string, session: string | undefined): () => void {
		const entry = this.require(browserId);
		const key = this.liveSeat(entry, session).key;
		entry.watching.set(key, (entry.watching.get(key) ?? 0) + 1);
		entry.viewers += 1;
		this.watchWheel(entry);
		this.wake(browserId);

		let ended = false;
		return () => {
			if (ended) return;
			ended = true;
			entry.viewers -= 1;
			entry.lastUsed = performance.now();
			const now = this.seatKey(entry, session);
			const left = (entry.watching.get(now) ?? 1) - 1;
			if (left > 0) entry.watching.set(now, left);
			else entry.watching.delete(now);
			this.watchWheel(entry);
			if (left <= 0) this.dropIfLeft(entry, now);
		};
	}
	previewHolding(browserId: string): () => void {
		const entry = this.require(browserId);
		entry.pending += 1;
		this.wake(browserId);
		let ended = false;
		return () => {
			if (ended) return;
			ended = true;
			entry.pending -= 1;
			entry.lastUsed = performance.now();
		};
	}

	private idleOf(entry: Entry): number {
		const own = entry.code?.idleMs ?? (isSavedProfile(entry) ? this.profileIdleMs : this.idleMs);
		return entry.openers.size === 0 ? Math.min(own, this.unheldIdleMs) : own;
	}

	// -----------------------------------------------------------------------
	// The code seam (src/code/host): a browser a cell opens is an entry like any other
	// -----------------------------------------------------------------------

	private notifyEnd(entry: Entry, why: EndWhy, reason = this.released.get(entry.browserId)): void {
		for (const listener of [...this.endListeners]) {
			try {
				listener(entry.browserId, why, reason);
			} catch (error) {
				console.error("A browser-end listener failed:", describe(error));
			}
		}
	}

	/** One call in flight on `entry`, for a cell: out of idle close and make-room, refused like a page call while a task or a pending publish owns the page. Returns what ends it.
	 *  A cell that drives is an agent acting here, as a step tool is (`admitCaller`): the View offers Take over while it runs and for a few seconds after. */
	private holdWork(entry: Entry): () => void {
		refuseWhileBusy(entry, undefined, "code");
		entry.pending += 1;
		entry.cells += 1;
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			entry.pending -= 1;
			entry.cells -= 1;
			// The release that follows the person's take-over ends a cell they stopped: nobody is driving, so it says nothing about an agent acting.
			if (!entry.takenOver) entry.agentAt = Date.now();
			entry.lastUsed = performance.now();
		};
	}

	/** The closures the code host drives. The runtime stays the one owner of browsers, locks, sessions and the View's stream; the host owns workers and cells. */
	codeSeam(): CodeSeam {
		return (this.seam ??= {
			open: async (options, opener, code, attach, signal) => await this.open(options, opener, code, attach, undefined, signal),
			admitLaunch: (what) => this.assertMachineHoldAdmits(what),
			resize: async (browserId, session, viewport, scale) => await this.resize(browserId, viewport, scale, session),
			close: async (browserId, session) => await this.close(browserId, undefined, undefined, session),
			require: (browserId) => this.require(browserId),
			resolveProfile: (raw) => this.resolveProfile(raw, "chromium"),
			peek: (browserId) => {
				const entry = this.byId.get(browserId);
				return entry === undefined || entry.closed ? undefined : entry;
			},
			browsersOf: (session) => [...this.byId.values()].filter((entry) => !entry.closed && (entry.profile === null || entry.profile === RELAY_PROFILE) && openedBy(entry.openers, session)),
			viewOf: (session) => {
				const id = this.viewOf(session);
				const entry = id === undefined ? undefined : this.byId.get(id);
				return entry?.profile === null || entry?.profile === RELAY_PROFILE ? id : undefined;
			},
			shownTo: (session) => {
				const id = this.viewOf(session);
				const entry = id === undefined ? undefined : this.byId.get(id);
				return entry === undefined || entry.closed ? undefined : entry;
			},
			bindView: (session, browserId) => this.bindView(session, browserId),
			hold: (entry) => this.holdWork(entry as Entry),
			working: (entry) => this.working(entry as Entry),
			serialize: (entry, session, work) => this.onTab(entry as Entry, session, work),
			onEnd: (listener) => {
				this.endListeners.add(listener);
				return () => void this.endListeners.delete(listener);
			},
			onViewed: (listener) => {
				this.viewListeners.add(listener);
				return () => void this.viewListeners.delete(listener);
			},
			onContinued: (listener) => {
				this.continueListeners.add(listener);
				return () => void this.continueListeners.delete(listener);
			},
		});
	}

	// -----------------------------------------------------------------------
	// Read paths
	// -----------------------------------------------------------------------

	async state(browserId: string, guard?: EffectGuard, session?: string): Promise<BrowserState> {
		return await this.onTab(this.require(browserId), session, async (entry) => this.redact(entry, await this.buildState(entry, this.seatOf(entry, session))), { guard });
	}

	watchFrames(browserId: string, session: string | undefined, onFrame: (frame: LiveFrame) => void, size?: "view" | { maxWidth: 480 | 1280 }): () => void {
		const entry = this.require(browserId);
		return this.liveSeat(entry, session).page.watchFrames(onFrame, size);
	}

	async liveState(browserId: string, session: string | undefined, remote = false): Promise<BrowserState> {
		const entry = this.require(browserId);
		const seat = this.liveSeat(entry, session);
		const [state, fields] = await Promise.all([this.buildState(entry, seat), remote ? seat.page.fields() : []]);
		const picker = seat.page.picker();
		const field = seat.page.field();
		return this.redact(entry, { ...state, ...(picker === null ? {} : { picker }), ...(field === null ? {} : { field }), ...(remote ? { fields } : {}) });
	}

	async input(browserId: string, session: string | undefined, events: unknown): Promise<void> {
		const entry = this.require(browserId);
		const seat = this.liveSeat(entry, session);
		const admitted = admitInput(events, seat.viewport);
		const run = async (): Promise<void> => {
			if (entry.closed) fail("unknown_browser", "unknown or already closed browserId");
			refuseWhileBusy(entry, "app");
			refuseWhileSubmitting(entry);
			const touching = admitted.some(touchesPage) ? await this.pinnedPublish(entry, seat) : null;
			refuseWhileSubmitting(entry);
			const touchedBefore = touching?.touchedWhilePending ?? false;
			if (touching) touching.touchedWhilePending = true;
			try {
				await seat.page.input(admitted);
			} catch (error) {
				if (error instanceof ActionNotDispatched) {
					if (touching) touching.touchedWhilePending = touchedBefore;
				} else {
					seat.revision += 1;
				}
				throw error;
			}
		};
		const next = entry.inputQueue.then(run, run);
		entry.inputQueue = next.catch(() => undefined);
		return next;
	}

	private async pinnedPublish(entry: Entry, seat: Seat): Promise<Publication | null> {
		const pinned = isPending(entry.publish) ? entry.publish : null;
		if (pinned === null || pinned.seat !== seat.key) return null;
		const shown = await seat.page.state().catch(() => null);
		return (shown?.activeTabId ?? pinned.record.tabId) === pinned.record.tabId ? pinned : null;
	}

	async frame(browserId: string, session?: string): Promise<BrowserFrame> {
		return await this.onTab(this.require(browserId), session, async (entry) => {
			const seat = this.seatOf(entry, session);
			const before = await this.refreshState(entry, seat);
			const revision = seat.revision;
			const url = before.url;
			const { shot, scroll } = await this.captureSettled(seat);
			const capturedAt = new Date().toISOString();
			const state = await this.buildState(entry, seat);
			if (seat.revision !== revision || state.url !== url) {
				fail("stale_frame", "The page navigated during capture; request a new frame.");
			}
			const bytes = Buffer.from(shot.buffer, shot.byteOffset, shot.byteLength);
			if (bytes.length > MAX_FRAME_BYTES) {
				fail("frame_too_large", `screenshot is ${bytes.length} bytes, above the ${MAX_FRAME_BYTES} byte limit`);
			}
			const record: FrameRecord = {
				id: randomBytes(12).toString("hex"),
				url,
				title: state.title,
				revision,
				seat: seat.key,
				viewport: seat.viewport,
				scroll,
				capturedAt,
			};
			entry.frames.push(record);
			while (entry.frames.length > MAX_FRAMES_RETAINED) entry.frames.shift();
			return {
				state: this.redact(entry, state),
				frameId: record.id,
				mimeType: "image/png" as const,
				data: bytes.toString("base64"),
				capturedAt: record.capturedAt,
			};
		});
	}

	private async captureSettled(seat: Seat): Promise<{ shot: Uint8Array; scroll: PageScroll }> {
		for (let attempt = 1; ; attempt += 1) {
			const from = await seat.page.scroll();
			const shot = await seat.page.screenshot();
			const scroll = await seat.page.scroll();
			if (scroll.x === from.x && scroll.y === from.y) return { shot, scroll };
			if (attempt === SCROLL_SETTLE_ATTEMPTS) fail("stale_frame", "The page kept scrolling while the picture was taken; request a new frame.");
			const { promise: rested, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, SCROLL_SETTLE_MS);
			await rested;
		}
	}

	async shot(browserId: string, request: ShotRequest = {}, guard?: EffectGuard, session?: string): Promise<ModelShot> {
		const scale = request.scale;
		if (scale !== undefined && !(Number.isFinite(scale) && scale > 0 && scale <= 1)) fail("bad_shot", "scale must be above 0 and at most 1");
		if (request.fullPage && request.selector !== undefined) fail("bad_shot", "pass fullPage or selector, not both");
		const selector = request.selector === undefined ? undefined : requireReadSelector(request.selector);
		return await this.onTab(this.require(browserId), session, async (entry) => {
			const seat = this.seatOf(entry, session);
			const state = await this.refreshState(entry, seat);
			const picture = await seat.page.shotForModel({
				...(request.fullPage ? { fullPage: true } : {}),
				...(selector === undefined ? {} : { selector }),
				...(scale === undefined ? {} : { scale }),
			});
			return { ...picture, url: this.redact(entry, state.url) };
		}, { guard });
	}

	async logs(browserId: string, guard?: EffectGuard, session?: string): Promise<LogEntry[]> {
		const entry = this.require(browserId);
		if (guard !== undefined) await guard();
		guard?.assertCurrent();
		const seat = this.seatOf(entry, session);
		const fresh = seat.page.logs().filter((log) => log.n > seat.logRead);
		seat.logRead = Math.max(seat.logRead, fresh.at(-1)?.n ?? 0);
		return this.redact(entry, fresh);
	}

	private noticeLogs(seat: Seat): number {
		const told = Math.max(seat.logRead, seat.logNoticed);
		const entries = seat.page.logs();
		seat.logNoticed = Math.max(told, entries.at(-1)?.n ?? 0);
		return entries.filter((log) => log.n > told).length;
	}

	async snapshot(browserId: string, guard?: EffectGuard, session?: string): Promise<{ state: BrowserState; text: string }> {
		return await this.onTab(this.require(browserId), session, async (entry) => {
			const seat = this.seatOf(entry, session);
			for (let attempt = 1; ; attempt += 1) {
				await this.refreshState(entry, seat);
				const revision = seat.revision;
				const text = await seat.page.snapshot(MAX_SNAPSHOT_CHARS);
				const state = await this.buildState(entry, seat);
				if (seat.revision === revision) return this.redact(entry, { state, text });
				if (attempt === 2) fail("stale_snapshot", "The document changed during inspection.");
			}
		}, { guard });
	}

	async annotate(browserId: string, frameId: string, regions: readonly BrowserRegion[], session?: string): Promise<BrowserAnnotationContext> {
		const entry = this.require(browserId);
		if (!Array.isArray(regions) || regions.length === 0 || regions.length > MAX_ANNOTATION_REGIONS) {
			fail("bad_region", `annotate needs between 1 and ${MAX_ANNOTATION_REGIONS} regions`);
		}
		return await this.onTab(entry, session, async () => {
			const seat = this.seatOf(entry, session);
			await this.refreshState(entry, seat);
			const record = entry.frames.find((f) => f.id === frameId && f.seat === seat.key);
			if (!record) {
				fail("unknown_frame", `frame ${frameId} is not retained (only the last ${MAX_FRAMES_RETAINED} frames are)`);
			}
			if (record.revision !== seat.revision) {
				fail(
					"stale_frame",
					`frame ${frameId} was captured at revision ${record.revision}; the page is now at revision ${seat.revision}. Capture a new frame.`,
				);
			}
			const clamped = regions.map((region) => clampRegion(region, record.viewport));
			const read = await seat.page.elements(clamped, MAX_ELEMENT_CHARS);
			await this.refreshState(entry, seat);
			if (record.revision !== seat.revision) fail("stale_frame", "The document changed while reading annotation context.");
			if (read.scroll.x !== record.scroll.x || read.scroll.y !== record.scroll.y) {
				fail(
					"stale_frame",
					`The page is scrolled to ${read.scroll.x},${read.scroll.y} now and was at ${record.scroll.x},${record.scroll.y} when the picture was taken. Capture a new frame.`,
				);
			}
			return this.redact(entry, {
				url: record.url,
				title: record.title,
				capturedAt: record.capturedAt,
				readAt: new Date().toISOString(),
				viewport: record.viewport,
				scroll: record.scroll,
				regions: clamped.map((region, index) => ({
					region,
					elements: read.regions[index]?.elements ?? [],
					truncated: read.regions[index]?.truncated ?? false,
				})),
			});
		});
	}

	/** Keeps the kit's detail document for the browser the human marked in: a throwaway browser's goes with it. */
	saveAnnotationDetail(browserId: string, json: string): string {
		return this.require(browserId).annotations.save(json);
	}

	async endProfileSession(sessionId: string): Promise<void> {
		for (const underWay of this.opensUnderWay) {
			if (underWay.opener.session !== sessionId) continue;
			underWay.sessionEnded = true;
			underWay.leaveLine();
		}
		this.pool.changed();
		for (const entry of [...this.byId.values()]) {
			if (entry.worker && entry.taskSession === sessionId) await this.stopTask(entry);
			if (releaseSessionHolds(entry, sessionId) && entry.openers.size === 0) this.watchUnheld(entry);
			await this.onTab(entry, sessionId, () => this.leaveSeat(entry, sessionId)).catch((error: unknown) => console.error("A session's tabs were not closed:", describe(error)));
		}
	}

	continueProfileSession(previous: string, successor: string): void {
		if (previous === successor) return;
		const shown = this.viewBySession.get(previous);
		if (shown !== undefined) {
			this.viewBySession.delete(previous);
			if (!this.viewBySession.has(successor)) this.viewBySession.set(successor, shown);
		}
		let cellsFollow = true;
		for (const listener of [...this.continueListeners]) if (!listener(previous, successor)) cellsFollow = false;
		for (const openers of this.openers.values()) moveHolds(openers, previous, successor, cellsFollow);
		for (const entry of this.byId.values()) {
			if (entry.closed) continue;
			moveHolds(entry.openers, previous, successor, cellsFollow);
			if (entry.taskSession === previous) entry.taskSession = successor;
			if (entry.publish?.seat === previous) entry.publish.seat = successor;
			if (entry.probe.seat === previous) entry.probe.seat = successor;
			for (const chats of [entry.probe.settling, entry.probe.due]) if (chats.delete(previous)) chats.add(successor);
			for (const frame of entry.frames) if (frame.seat === previous) frame.seat = successor;
			if (entry.wheelSeat === previous) entry.wheelSeat = successor;
			const seat = entry.seats.get(previous);
			if (seat === undefined) continue;
			entry.seats.delete(previous);
			if (!entry.seats.has(successor)) {
				seat.key = successor;
				entry.seats.set(successor, seat);
				entry.continued.set(previous, successor);
				const watched = entry.watching.get(previous);
				if (watched !== undefined) {
					entry.watching.delete(previous);
					entry.watching.set(successor, (entry.watching.get(successor) ?? 0) + watched);
				}
			}
			if (entry.chatsWorkSideBySide) entry.lanes.move(previous, successor);
			entry.driver.moveSeat(previous, successor);
		}
		for (const { opener } of this.opensUnderWay) if (opener.session === previous && (!opener.cell || cellsFollow)) opener.session = successor;
		this.pool.continued(previous, successor);
	}

	private seatKey(entry: Entry, session: string | undefined): string {
		let key = session ?? DEFAULT_SEAT;
		for (let hop = 0; hop < MAX_CONTINUATION_HOPS; hop += 1) {
			const next = entry.continued.get(key);
			if (next === undefined) break;
			key = next;
		}
		return key;
	}

	private liveSeat(entry: Entry, session: string | undefined): Seat {
		const seat = entry.seats.get(this.seatKey(entry, session));
		if (seat === undefined) fail("no_seat", "this chat has left the browser and its tabs are closed; open the browser again to see it");
		return seat;
	}

	private seatOf(entry: Entry, session: string | undefined): Seat {
		const key = session ?? DEFAULT_SEAT;
		const known = entry.seats.get(key);
		if (known !== undefined) return known;
		const seat: Seat = { key, page: entry.driver.seat(key), url: "", title: "", documentId: "", revision: 1, viewport: entry.viewport, logRead: 0, logNoticed: 0 };
		entry.seats.set(key, seat);
		return seat;
	}

	private async leaveSeat(entry: Entry, session: string | undefined): Promise<void> {
		if (session === undefined || session === DEFAULT_SEAT) return;
		const kept = (): boolean => entry.closed || openedBy(entry.openers, session) || this.personHolds(entry, session);
		if (kept()) return;
		if (entry.worker && entry.taskSession === session) await this.stopTask(entry);
		if (kept()) return;
		if (entry.publish !== null && entry.publish.seat === session && !entry.publish.confirming && isPending(entry.publish)) {
			cancel(entry.publish, "The chat that prepared this post left the browser and its tab was closed. Nothing was submitted.");
		}
		entry.seats.delete(session);
		for (const [from, to] of [...entry.continued]) if (to === session) entry.continued.delete(from);
		for (let index = entry.frames.length - 1; index >= 0; index -= 1) if (entry.frames[index]?.seat === session) entry.frames.splice(index, 1);
		await entry.driver.dropSeat(session);
	}

	private personHolds(entry: Entry, session: string): boolean {
		return (entry.watching.get(session) ?? 0) > 0 || (entry.takenOver && entry.wheelSeat === session);
	}

	requireOpen(browserId: string, allowClosed = false): void {
		if (this.disposed) fail("disposed", "runtime has been disposed");
		const entry = this.byId.get(browserId);
		if (entry === undefined) {
			if (allowClosed && this.released.has(browserId)) return;
			this.refuseGone(browserId);
		}
		if (entry.closed && !allowClosed) this.refuseGone(browserId);
	}

	async profileList(asker?: string): Promise<ProfileListing[]> {
		return buildProfileList(this.store, (slug) => this.holdFact(slug, asker), Date.now());
	}

	/** Who holds `slug` as `asker` sees it, and what that holder is doing. A browser still launching counts; so does one open in another server. */
	private holdFact(slug: string, asker: string | undefined): HoldFact {
		const entry = this.byProfile.get(slug);
		const openers = entry?.openers ?? this.openers.get(slug);
		if (openers !== undefined) {
			const heldBy = this.holderOf(openers, asker);
			// A browser still launching has no id yet; another chat's id is never handed over (it is a capability).
			return { heldBy, hold: this.holdOf(entry, openers), ...(heldBy === "this chat" && entry !== undefined ? { browserId: entry.browserId } : {}) };
		}
		// Open in another server (or another runtime on this root): not ours to name, and not free.
		return { heldBy: this.store.heldElsewhere(slug) ? "another chat" : null };
	}

	/**
	 * What `entry` (absent while it is still launching) is doing, for the View's menu. `by` is who the person should recognise as being on it: they have
	 * it open themselves when one of its openers is their own, else an agent opened it. Several chats can share one saved-profile browser; the word
	 * names the person's own presence, not a count.
	 */
	private holdOf(entry: Entry | undefined, openers: Map<string, BrowserOpener>): ProfileHold {
		return {
			by: personallyOpen(openers) ? "person" : "agent",
			task: entry?.task?.status === "running",
			takenOver: entry?.takenOver === true,
			post: entry !== undefined && (isPending(entry.publish) || entry.starting === "post"),
		};
	}

	/** The browsers `asker`'s chat holds that are not saved profiles: Private ones and the person's own Chrome. Nothing of another chat's. */
	async openBrowsers(asker?: string): Promise<OpenBrowserListing[]> {
		return [...this.byId.values()].flatMap((entry) =>
			entry.closed || entry.retiring !== undefined || (entry.profile !== null && entry.profile !== RELAY_PROFILE) || this.holderOf(entry.openers, asker) !== "this chat"
				? []
				: [{ browserId: entry.browserId, kind: entry.profile === null ? ("private" as const) : ("chrome" as const), hold: this.holdOf(entry, entry.openers) }],
		);
	}

	async profileMeta(): Promise<Record<string, ResolvedProfileMeta>> {
		const meta: Record<string, ResolvedProfileMeta> = {};
		for (const slug of this.store.list()) if (slug !== RELAY_PROFILE) meta[slug] = resolveProfileMeta(slug, this.store.meta(slug));
		return meta;
	}

	async addProfile(request: NewProfileRequest, caller?: ToolCaller): Promise<ProfileListing> {
		if (this.disposed) fail("disposed", "runtime has been disposed");
		// The tool is app-only at the host, but a plain MCP client does not apply that rule: the runtime holds it itself, like `control`.
		if (caller !== "app") fail("human_only", "only the person in the View can add a profile; to have a profile of your own, open a browser with a new short lowercase profile name and create: true");
		if (typeof request?.name !== "string") fail("bad_profile_name", "Give the profile a name.");
		if (request.colour !== undefined && !isProfileColour(request.colour)) fail("bad_profile", `colour must be one of: ${PROFILE_COLOURS.join(", ")}`);
		if (request.avatar !== undefined && cleanAvatar(request.avatar) === undefined) fail("bad_profile", "avatar must be a single emoji");
		// Read, checked and created without an await between: two adds of one name in this server cannot both pass.
		const listed = this.store.list();
		this.requireRoomForProfile(listed);
		const taken = listed.filter((slug) => slug !== RELAY_PROFILE).map((slug) => ({ slug, label: resolveProfileMeta(slug, this.store.meta(slug)).label }));
		const check = checkNewProfile(request.name, taken, (slug) => this.store.exists(slug));
		if (!check.ok) fail("bad_profile_name", check.problem);
		this.store.saveMeta(check.slug, { label: check.label, ...(request.colour === undefined ? {} : { colour: request.colour }), ...(request.avatar === undefined ? {} : { avatar: request.avatar }) });
		const created = (await this.profileList()).find((profile) => profile.name === check.slug);
		if (created === undefined) fail("profile_missing", "the profile was created but cannot be read back");
		this.observedProfiles.add(check.slug);
		this.connectionsChanged();
		return created;
	}

	async removeProfile(raw: string, caller?: ToolCaller): Promise<RemovedProfile> {
		if (this.disposed) fail("disposed", "runtime has been disposed");
		if (caller !== "app") fail("human_only", "only the person in the View can remove a profile");
		const slug = this.resolveProfile(raw, "chromium", "remove");
		if (slug === DEFAULT_PROFILE || slug === RELAY_PROFILE) fail("profile_kept", `the ${JSON.stringify(slug)} profile is the person's own browser and is never removed`);
		if (this.byProfile.has(slug) || this.opening.has(slug) || this.openers.has(slug) || this.store.heldElsewhere(slug)) {
			fail("profile_in_use", `profile ${JSON.stringify(slug)} is open in a browser; it can be removed once that browser is closed`);
		}
		const tombstone = this.store.retireProfile(slug);
		this.observedProfiles.delete(slug);
		this.signedInCache.delete(slug);
		this.connectionsChanged();
		await this.store.removeTombstone(tombstone);
		return { removed: slug };
	}

	async control(browserId: string, mode: ControlMode, caller?: ToolCaller, session?: string): Promise<BrowserState> {
		if (caller !== "app") fail("human_only", "only the person in the View can take a browser over or hand it back");
		if (!CONTROL_MODES.includes(mode)) fail("bad_control", `mode must be one of: ${CONTROL_MODES.join(", ")}`);
		const entry = this.require(browserId);
		if (mode === "take") {
			// The page being confirmed must not be navigated away from, or its post lost, by someone reaching for the wheel.
			if (isPending(entry.publish)) fail("publish_pending", "a post awaits confirmation on this browser; take over once it is posted or cancelled");
			if (entry.task?.status === "running") fail("task_running", "a browser_task is running here; stop it first");
			// Not parked and not running yet, but on its way: the person would be driving the page the post is typed into or the task begins on.
			if (entry.starting === "post") fail("publish_pending", "a post is being prepared on this browser; take over once it is posted or cancelled");
			if (entry.starting === "task") fail("task_running", "a browser_task is starting on this browser; take over once it has finished or been cancelled");
		}
		// Not queued behind page work: it must hold before the agent's next step, not after its whole batch.
		if (mode === "take") {
			entry.takenOver = true;
			entry.wheelSeat = this.seatKey(entry, session);
		} else if (entry.takenOver) this.returnWheel(entry);
		this.watchWheel(entry);
		// The code host holds this browser's tabs in a worker: it drops them, and stops a cell that is using the page (the cell is told human_driving) before the person's first click lands in the middle of it.
		if (mode === "take") this.notifyEnd(entry, "taken-over");
		return this.redact(entry, await this.buildState(entry, this.seatOf(entry, session)));
	}

	async leave(browserId: string, caller?: ToolCaller): Promise<LeaveOutcome> {
		if (caller !== "app") fail("human_only", "only the person in the View can leave a browser for another profile");
		const entry = this.byId.get(browserId);
		if (entry === undefined) {
			// Already closed by the runtime (idle): what was asked for is true.
			if (this.released.has(browserId)) return { closed: true };
			fail("unknown_browser", "Unknown or already closed browserId.");
		}
		if (entry.closed || entry.retiring !== undefined) return { closed: true };
		// Not queued behind page work, like `control`: a browser nobody is looking at must not stay refused to the agent.
		const heldWheel = entry.takenOver;
		if (entry.takenOver) this.returnWheel(entry);
		clearTimeout(entry.wheelTimer);
		entry.wheelTimer = undefined;
		if (this.keptOnLeave(entry, heldWheel)) return { closed: false };
		await this.retire(entry, `the person left it for another profile in the Browser View, which closed it; open it again with ${reopenWith(entry)}`);
		return { closed: true };
	}

	/**
	 * The slot of the browser the person is leaving, for the open that replaces it, when the pool is full (`open`). It is closed only when
	 * leaving it would close it (`keptOnLeave` decides: a browser that stays frees nothing, and its wheel is not touched here), and only
	 * if it is the asking chat's own. True: it is gone and the open looks again. A close that fails is the open's failure.
	 */
	private async leaveForRoom(browserId: string | undefined, opener: BrowserOpener): Promise<boolean> {
		if (browserId === undefined) return false;
		const entry = this.byId.get(browserId);
		if (entry === undefined || entry.closed || entry.retiring !== undefined || this.holderOf(entry.openers, opener.session) !== "this chat") return false;
		if (this.keptOnLeave(entry, entry.takenOver)) return false;
		return (await this.leave(browserId, "app")).closed;
	}

	/**
	 * Does something outlive the person's interest in `entry`? An agent opened it (it may be using it), a call is in progress or a task runs on
	 * it (`working`: a post being filled and a task being started are calls too), a post awaits confirmation on it, the person had the wheel
	 * (they were doing something in it), or it is their own Chrome (closing it would close the tabs they were working in). Whatever stays is
	 * listed in the View's menu and closed from there.
	 */
	private keptOnLeave(entry: Entry, heldWheel: boolean): boolean {
		// An AGENT has work on it (any one of its openers, however the person came to be on it too): its chat may be mid-task, so the person's switch
		// never closes it. A browser only the person opened is theirs to leave behind.
		return openedByAgent(entry.openers) || entry.profile === RELAY_PROFILE || heldWheel || this.working(entry) || isPending(entry.publish);
	}

	async connections(): Promise<ConnectionObservations> {
		return this.store.allConnections();
	}

	onConnectionsChanged(listener: () => void): () => void {
		this.connectionListeners.add(listener);
		if (this.profileWatcher === undefined && !this.disposed) {
			for (const profile of Object.keys(this.store.allConnections())) this.observedProfiles.add(profile);
			try {
				// A deleted profile directory takes its observations with it; say so.
				this.profileWatcher = watch(this.store.profilesRoot, { persistent: false }, () => {
					const gone = [...this.observedProfiles].filter((profile) => !existsSync(this.store.profileDir(profile)));
					if (gone.length === 0) return;
					for (const profile of gone) {
						this.observedProfiles.delete(profile);
						this.signedInCache.delete(profile);
					}
					this.connectionsChanged();
				});
				this.profileWatcher.on("error", () => {
					this.profileWatcher?.close();
					this.profileWatcher = undefined;
				});
			} catch (error) {
				console.error("Browser profile watch failed; a deleted profile is reported at the next observation:", describe(error));
			}
		}
		return () => {
			this.connectionListeners.delete(listener);
			if (this.connectionListeners.size > 0) return;
			this.profileWatcher?.close();
			this.profileWatcher = undefined;
		};
	}

	/**
	 * Persist what a probe or a publish just saw about `origin`'s sign-in on this
	 * profile (`signedIn: null`: only visited) and tell the listeners. Never
	 * throws: a report is never worth failing what observed it.
	 */
	private observeConnection(profile: string, origin: string, signedIn: boolean | null, account: string | undefined): void {
		const host = siteHost(origin);
		if (profile === RELAY_PROFILE || host === null) return;
		try {
			this.store.recordConnection(profile, host, { signedIn, observedAt: Date.now(), ...(signedIn === true && account !== undefined ? { account } : {}) });
		} catch (error) {
			console.error("Browser sign-in observation was not saved:", describe(error));
			return;
		}
		this.signedInCache.delete(profile);
		this.observedProfiles.add(profile);
		this.connectionsChanged();
	}

	private connectionsChanged(): void {
		for (const listener of this.connectionListeners) {
			try {
				listener();
			} catch (error) {
				console.error("Browser connection listener failed:", describe(error));
			}
		}
	}

	// -----------------------------------------------------------------------
	// Whose a profile is, and which one a name means
	// -----------------------------------------------------------------------

	/**
	 * Who holds a browser, from the side of `asker` (a host session id): this chat when it is one of its openers, else the human when a View has it open,
	 * else another chat. Several chats can hold one saved-profile browser at once — they work on their own tabs — and each is told its own answer.
	 */
	private holderOf(openers: Map<string, BrowserOpener> | undefined, asker: string | undefined): Exclude<ProfileHolder, null> {
		if (openers === undefined || openers.size === 0) return "another chat";
		if (openedBy(openers, asker)) return "this chat";
		return personallyOpen(openers) ? "human" : "another chat";
	}

	/** Profiles are listed up to MAX_PROFILES; one more would exist where nothing lists it and the duplicate check cannot see it. */
	private requireRoomForProfile(listed: readonly string[]): void {
		if (listed.length >= MAX_PROFILES) fail("too_many_profiles", `at most ${MAX_PROFILES} profiles can be kept; delete a profile folder you no longer use before making another`);
	}

	private resolveProfile(raw: unknown, engine: BrowserEngine, intent: "open" | "create" | "remove" = "open"): string {
		if (engine === "chrome-relay" || typeof raw !== "string") return validateProfile(raw);
		if (intent !== "remove" && this.issuedIds.has(raw.trim().toLowerCase())) fail("profile_is_browser_id", `${JSON.stringify(raw)} is a browserId, not a profile: pass it as browserId to show or use that browser.`);
		const known = this.store.list().filter((slug) => slug !== RELAY_PROFILE).map((slug) => ({ slug, label: resolveProfileMeta(slug, this.store.meta(slug)).label }));
		const matches = matchProfiles(raw, known);
		if (matches.length > 1) fail("profile_ambiguous", `more than one saved profile answers to ${JSON.stringify(raw)}: ${nameProfiles(matches)}. Ask the human which one; do not guess.`);
		const slug = matches[0]?.slug ?? profileSlug(raw);
		if (slug !== null && (matches.length === 1 || slug === DEFAULT_PROFILE || slug === RELAY_PROFILE || this.store.exists(slug))) return slug;
		if (slug !== null && intent === "create") {
			this.requireRoomForProfile(this.store.list());
			return slug;
		}
		const choices = `Saved profiles: ${known.length === 0 ? "none" : nameProfiles(known)}.`;
		fail(
			"profile_unknown",
			`no saved profile is named ${JSON.stringify(raw)}. ${choices}${intent === "remove" ? "" : " Ask the human which one, pass create: true with a short lowercase name to make a new saved profile, or leave profile out for a throwaway browser."}`,
		);
	}

	/**
	 * Record that a saved profile is being opened (its last use, and the browser
	 * application that runs it). Returns what a person should be told when that
	 * application is not the one that made the logins: a different browser build
	 * cannot read the first one's encrypted cookies, so they may be signed out.
	 * Never throws: metadata is never worth failing an open.
	 */
	private touchProfile(profile: string, app: BrowserApp | null): string | undefined {
		try {
			const before = this.store.meta(profile).app;
			this.store.saveMeta(profile, { lastUsed: Date.now(), ...(app === null ? {} : { app }) });
			if (app === null || before === undefined || before === app) return undefined;
			const notice = `This profile was last opened in ${APP_NAMES[before] ?? before}; this browser is ${APP_NAMES[app] ?? app}. A different browser often cannot read the logins the first one saved, so you may be signed out.`;
			console.error(`[browser] profile "${profile}": ${notice}`);
			return notice;
		} catch (error) {
			console.error("Browser profile metadata was not saved:", describe(error));
			return undefined;
		}
	}

	private markUsed(entry: Entry): void {
		if (entry.profile === null || entry.profile === RELAY_PROFILE) return;
		try {
			this.store.saveMeta(entry.profile, { lastUsed: Date.now() });
		} catch (error) {
			console.error("Browser profile metadata was not saved:", describe(error));
		}
	}

	// -----------------------------------------------------------------------
	// The passive sign-in look
	// -----------------------------------------------------------------------

	/** How long a page that has just loaded is waited on for its marker. */
	private get pageSettleMs(): number {
		return this.options.probes?.settleMs ?? SETTLE_MS;
	}

	/** A page just loaded (or changed route) in the active tab: look at it shortly, once however many events come. */
	private schedulePageProbe(entry: Entry, seat: string): void {
		if (this.disposed || entry.closed) return;
		if (!entry.seats.has(seat)) return;
		entry.probe.seat = seat;
		entry.probe.settling.add(seat);
		clearTimeout(entry.probe.timer);
		clearTimeout(entry.probe.relook);
		const timer = setTimeout(() => {
			for (const chat of entry.probe.settling) entry.probe.due.add(chat);
			entry.probe.settling.clear();
			void this.probeLoaded(entry);
		}, PROBE_DEBOUNCE_MS);
		timer.unref();
		entry.probe.timer = timer;
	}

	/**
	 * A look that found no marker where its absence decides is not a verdict yet: a page still drawing (a cold load after a sign-in, a
	 * redirect chain) shows none and is not signed out. That page is looked at once more, as it is, this long after; a page that loads in
	 * the meantime or the browser closing takes its place.
	 */
	private scheduleRelook(entry: Entry, missed: MissedPage): void {
		if (this.disposed || entry.closed) return;
		clearTimeout(entry.probe.relook);
		const timer = setTimeout(() => void this.probeLoaded(entry, missed), this.options.probes?.relookMs ?? RELOOK_MS);
		timer.unref();
		entry.probe.relook = timer;
	}

	/**
	 * One look at a time per browser. A load that arrives during one earns a page look after it; a re-look never waits its turn, because a
	 * look that is running means a page has loaded since the miss, and that page's look is the one that counts.
	 */
	private async probeLoaded(entry: Entry, missed?: MissedPage): Promise<void> {
		const { probe } = entry;
		if (probe.running !== undefined) return;
		probe.running = (async () => {
			try {
				if (missed !== undefined) await this.probeOnce(entry, missed.seat, 0, false, missed);
				for (const seat of probe.due) {
					if (entry.closed || this.disposed) break;
					probe.due.delete(seat);
					await this.probeOnce(entry, seat, this.pageSettleMs, false);
				}
			} finally {
				probe.running = undefined;
			}
		})();
		await probe.running;
	}

	/**
	 * The last look, as the browser closes: no waiting for a page to draw (it has been open), and never longer
	 * than PROBE_CLOSE_MS in all, so closing is never held up by a page that will not answer.
	 */
	private async probeAtClose(entry: Entry): Promise<void> {
		if (entry.profile === null || entry.profile === RELAY_PROFILE) return;
		clearTimeout(entry.probe.timer);
		clearTimeout(entry.probe.relook);
		let timer: NodeJS.Timeout | undefined;
		const giveUp = new Promise<void>((resolve) => {
			timer = setTimeout(resolve, PROBE_CLOSE_MS);
		});
		try {
			await Promise.race([(async () => { await entry.probe.running; await this.probeOnce(entry, entry.probe.seat, 0, true); })(), giveUp]);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Look at the active tab once and note what it shows, if anything: a known site gives a verdict (signed in with
	 * its account, or signed out where that decides), any other public site is only "visited". Nothing here throws:
	 * a page that changed under a read, or a browser going away, is simply not observed this time.
	 */
	private async probeOnce(entry: Entry, key: string, settleMs: number, closing: boolean, relook?: MissedPage): Promise<void> {
		const profile = entry.profile;
		if (profile === null || profile === RELAY_PROFILE) return;
		let looked: string | undefined;
		try {
			const seat = entry.seats.get(key);
			const page = seat?.page;
			if (seat === undefined || page === undefined) return;
			const before = await page.state();
			if ((entry.closed && !closing) || before.loading) return;
			// A re-look is of the page that missed; the person may have switched tabs (which loads nothing) since.
			if (relook !== undefined && (before.url !== relook.url || before.activeTabId !== relook.tabId)) {
				looked = relook.url;
				return;
			}
			looked = before.url;
			if (seat.reachedGated !== undefined && seat.reachedGated === before.url) {
				seat.reachedGated = undefined;
				const site = siteHost(before.url);
				if (site !== null) this.noteSignIn(profile, site, true);
			}
			const host = siteHost(before.url);
			if (host === null) return;
			const probe = probeFor(host, this.options.probes?.table);
			if (probe === undefined) {
				this.noteVisit(profile, before.url, host);
				return;
			}
			const verdict = await readProbe(page, probe, before.url, settleMs);
			if (verdict === undefined) return;
			// The verdict belongs to the page it was read on: if the person moved on while it was read, it is dropped.
			const after = await page.state();
			if (after.url !== before.url || after.activeTabId !== before.activeTabId) return;
			// A miss after waiting is only provisional: the look as a page is (`settleMs: 0`, the re-look and the one at close) is the one that makes a miss a verdict.
			if (!verdict.signedIn && settleMs > 0) {
				this.scheduleRelook(entry, { url: before.url, tabId: before.activeTabId, seat: page.key });
				return;
			}
			this.noteVerdict(entry, profile, before.url, host, verdict);
		} catch {
			// Not observed this time; the next page that loads is looked at again.
		} finally {
			if (looked !== undefined) this.options.probes?.looked?.(looked);
		}
	}

	private noteVerdict(entry: Entry, profile: string, url: string, host: string, verdict: ProbeVerdict): void {
		// A page can show anything, a saved password included: the account is scrubbed like every other page read before it is kept.
		const account = verdict.signedIn ? this.redact(entry, verdict.account) : undefined;
		if (this.alreadyNoted(profile, host, `${verdict.signedIn}|${account ?? ""}`, CHECK_RENOTE_MS)) return;
		this.observeConnection(profile, url, verdict.signedIn, account);
	}

	/** A site only visited is never allowed to replace a check that was made, and a loopback or private host is not a site. */
	private noteVisit(profile: string, url: string, host: string): void {
		if (!(this.options.probes?.recordVisit ?? isPublicSite)(url)) return;
		if (this.alreadyNoted(profile, host, "visited", VISIT_RENOTE_MS)) return;
		const current = this.store.connections(profile)[host];
		if (current !== undefined && current.signedIn !== null) return;
		this.observeConnection(profile, url, null, undefined);
	}

	/** True when the same fact about this site was noted less than `windowMs` ago; otherwise remembers it as noted now. */
	private alreadyNoted(profile: string, host: string, key: string, windowMs: number): boolean {
		const id = `${profile}\n${host}`;
		const now = Date.now();
		const last = this.lastNoted.get(id);
		if (last !== undefined && last.key === key && now - last.at < windowMs) return true;
		// One entry per site ever visited would grow without bound in a long session.
		if (this.lastNoted.size >= MAX_NOTED) this.lastNoted.clear();
		this.lastNoted.set(id, { key, at: now });
		return false;
	}

	// -----------------------------------------------------------------------
	// Tabs
	// -----------------------------------------------------------------------

	async resize(browserId: string, viewport: Viewport, scale = 1, session?: string): Promise<BrowserState> {
		const entry = this.require(browserId);
		const size = normalizeViewport(viewport);
		const ratio = Number.isFinite(scale) ? Math.min(2, Math.max(1, Math.round(scale * 4) / 4)) : 1;
		return await this.onTab(entry, session, async () => {
			const seat = this.seatOf(entry, session);
			await seat.page.resize(size, ratio);
			return this.redact(entry, await this.buildState(entry, seat));
		});
	}

	private async ensureTab(seat: Seat, opening: boolean, guard?: EffectGuard): Promise<void> {
		if (seat.page.activeTabId() !== undefined) return;
		if (!opening) fail("no_tab_of_yours", NO_TAB_OF_YOURS);
		await seat.page.openTab(undefined, undefined, guard);
	}

	async tab(browserId: string, request: TabRequest, caller?: ToolCaller, session?: string): Promise<BrowserState> {
		const entry = this.require(browserId);
		return await this.onTab(entry, session, async () => {
			admitCaller(entry, caller);
			const seat = this.seatOf(entry, session);
			const planned = admitTab(request);
			await this.applyTab(seat, planned);
			const state = await this.buildState(entry, seat);
			const judged = planned.op === "new" && planned.url !== undefined ? this.judgeLanding(entry, seat, planned.url, state) : state;
			return this.redact(entry, judged);
		});
	}

	private async applyTab(seat: Seat, tab: PlannedTab, guard?: EffectGuard): Promise<void> {
		switch (tab.op) {
			case "new":
				await seat.page.openTab(tab.url, undefined, guard).catch((error: unknown) => {
					if (error instanceof ActionNotDispatched) throw error;
					return fail("tab_failed", `opening a new tab${tab.url ? ` at ${tab.url}` : ""} failed: ${describe(error)}`);
				});
				break;
			case "activate":
				await seat.page.activateTab(tab.tabId as string, guard);
				break;
			case "close":
				await seat.page.closeTab(tab.tabId as string, guard);
				break;
		}
	}

	async act(browserId: string, input: BrowserAction, caller?: ToolCaller, session?: string, guard?: EffectGuard, opening = false): Promise<ActionResult> {
		const entry = this.require(browserId);
		return await this.onTab(entry, session, async () => {
			admitCaller(entry, caller, !opening);
			const seat = this.seatOf(entry, session);
			const action = this.admit(entry, input, caller);
			let done: Dispatched;
			try {
				if (!BROWSER_WIDE_STEPS[action.kind]) await this.ensureTab(seat, action.kind === "navigate", guard);
				done = await this.dispatch(entry, seat, action, caller, guard);
			} catch (error) {
				done = { status: "failed", error: describe(error) };
			}
			const result = await this.actionResult(entry, seat, done);
			return action.kind === "navigate" && action.url !== undefined && result.status === "completed"
				? { ...result, state: this.judgeLanding(entry, seat, action.url, result.state) }
				: result;
		}, { guard });
	}

	async upload(browserId: string, request: UploadRequest, caller?: ToolCaller, session?: string, guard?: EffectGuard): Promise<ActionResult> {
		const entry = this.require(browserId);
		return await this.onTab(entry, session, async () => {
			admitCaller(entry, caller);
			if (caller === "app") fail("bad_action", "upload is the agent's: the person picks files with the page's own picker");
			const seat = this.seatOf(entry, session);
			const admitted: UploadRequest = {
				selector: requireSelector(request.selector),
				paths: requireLocalFiles(request.paths, "paths", this.store.rootDir),
				origin: requireOrigin(request.origin, "origin"),
				...(request.frameOrigin === undefined ? {} : { frameOrigin: requireOrigin(request.frameOrigin, "frameOrigin") }),
			};
			let done: Dispatched;
			try {
				await this.ensureTab(seat, false, guard);
				const outcome = await seat.page.upload(admitted, guard);
				done = { status: "completed", ...(outcome.dialogs ? { dialogs: outcome.dialogs } : {}) };
			} catch (error) {
				done = notCompleted(seat, error);
			}
			return await this.actionResult(entry, seat, done);
		}, { guard });
	}

	private async actionResult(entry: Entry, seat: Seat, done: Dispatched): Promise<ActionResult> {
		if (done.status !== "completed") {
			const failedState = await this.buildState(entry, seat).catch(() => this.staleState(entry, seat));
			return this.redact(entry, { status: done.status, error: done.error, state: failedState });
		}
		const state = await this.buildState(entry, seat);
		return this.redact(entry, {
			status: "completed" as const,
			state,
			...(done.credential ? { credential: done.credential } : {}),
			...(done.dialogs ? { dialogs: done.dialogs } : {}),
		});
	}

	async actMany(browserId: string, steps: readonly BatchStep[], caller?: ToolCaller, session?: string, guard?: EffectGuard): Promise<ActManyResult> {
		const entry = this.require(browserId);
		if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_BATCH_STEPS) fail("bad_action", `actions must be 1-${MAX_BATCH_STEPS} steps`);
		return await this.onTab(entry, session, async () => {
			admitCaller(entry, caller);
			const seat = this.seatOf(entry, session);
			const plan = steps.map((step) => this.admitStep(entry, step, caller));
			const budget = this.options.actBudgetMs ?? ACT_BUDGET_MS;
			const deadline = Date.now() + budget;
			const outcomes: StepOutcome[] = [];
			const dialogs: HandledDialog[] = [];
			let valueChars = MAX_EVAL_RESULT_CHARS;
			let stopped: StepDone | undefined;
			for (const [index, step] of plan.entries()) {
				const authorization = guard?.();
				if (authorization !== undefined) await authorization;
				guard?.assertCurrent();
				if (index > 0 && caller !== "app" && entry.takenOver) {
					stopped = { status: "failed", error: TAKEN_OVER_MESSAGES.steps };
					break;
				}
				if (index > 0 && Date.now() >= deadline) {
					stopped = { status: "timeout", error: `the batch's time budget (${budget} ms) ran out after ${index} of ${plan.length} steps; send the remaining steps in a new call` };
					break;
				}
				const done = await this.runStep(entry, seat, step, caller, valueChars, guard);
				valueChars -= done.value?.length ?? 0;
				outcomes.push({
					kind: step.kind,
					status: done.status,
					...(done.error === undefined ? {} : { error: done.error }),
					...(done.credential ? { credential: done.credential } : {}),
					...(done.value === undefined ? {} : { value: done.value }),
					...(done.truncated ? { truncated: true as const } : {}),
				});
				if (done.dialogs) dialogs.push(...done.dialogs);
				if (done.status !== "completed") {
					stopped = done;
					break;
				}
			}
			const state = stopped ? await this.buildState(entry, seat).catch(() => this.staleState(entry, seat)) : await this.buildState(entry, seat);
			const completed = outcomes.filter((outcome) => outcome.status === "completed").length;
			const newErrors = caller === "app" ? 0 : this.noticeLogs(seat);
			return this.redact(entry, {
				status: stopped?.status ?? "completed",
				...(stopped?.error === undefined ? {} : { error: stopped.error }),
				completed,
				steps: outcomes,
				state,
				...(dialogs.length === 0 ? {} : { dialogs: dialogs.slice(-MAX_BATCH_DIALOGS) }),
				...(newErrors === 0 ? {} : { newErrors }),
			});
		}, { guard });
	}

	private async runStep(entry: Entry, seat: Seat, step: PlannedStep, caller: ToolCaller | undefined, valueChars: number, guard: EffectGuard | undefined): Promise<StepDone> {
		if (step.kind === "tab") return await this.tabStep(seat, step, guard);
		if (!BROWSER_WIDE_STEPS[step.kind]) {
			try {
				await this.ensureTab(seat, step.kind === "navigate", guard);
			} catch (error) {
				return { status: "failed", error: describe(error) };
			}
		}
		switch (step.kind) {
			case "wait":
				return this.waitStep(entry, seat, step);
			case "eval":
				return this.evalStep(seat, step, valueChars);
			default:
				return this.dispatch(entry, seat, step, caller, guard);
		}
	}

	/**
	 * What about one action needs no page: its shape, and who may use a saved password where. Throws before
	 * anything of a batch is dispatched, so an action that cannot run never leaves its predecessors half done.
	 */
	private admit(entry: Entry, input: BrowserAction, caller: ToolCaller | undefined): BrowserAction {
		const action = normalizeAction(input);
		if (action.useSavedPassword || action.generatePassword) {
			// Opt-in only, and never for the View: the human's keystrokes and
			// pastes arrive as insert and must type exactly what they typed.
			if (caller === "app") fail("bad_action", "useSavedPassword and generatePassword are for the agent; the Browser View types exactly what the human typed");
			this.savedProfile(entry, "typing a saved password");
		}
		return action;
	}

	private admitStep(entry: Entry, step: BatchStep, caller: ToolCaller | undefined): PlannedStep {
		if (!step || typeof step !== "object") fail("bad_action", "each step must be an object");
		switch (step.kind) {
			case "wait":
				return { kind: "wait", ...validateWait(step) };
			case "tab":
				return admitTab(step);
			case "eval":
				return this.admitEval(entry, step);
			default:
				return this.admit(entry, step, caller);
		}
	}

	/** Model-written JavaScript runs only where nothing of the person's is in reach. */
	private admitEval(entry: Entry, step: EvalStep): PlannedEval {
		if (typeof step.expression !== "string" || step.expression.length === 0 || step.expression.length > MAX_EVAL_EXPRESSION_CHARS) {
			fail("bad_action", `eval.expression must be a string of 1-${MAX_EVAL_EXPRESSION_CHARS} characters`);
		}
		if (entry.profile !== null || entry.engine !== "chromium") {
			fail("eval_needs_throwaway", "eval runs your JavaScript in the page, so it only runs in a throwaway browser (no profile, engine chromium); this one holds a saved profile or is the user's own Chrome. Open a throwaway browser with browser_open and eval there.");
		}
		return { kind: "eval", expression: step.expression };
	}

	private async dispatch(entry: Entry, seat: Seat, action: BrowserAction, caller: ToolCaller | undefined, guard?: EffectGuard): Promise<Dispatched> {
		const touching = caller === "app" && TOUCHING_KINDS[action.kind] ? await this.pinnedPublish(entry, seat) : null;
		let created = false;
		let password: PasswordSource | undefined;
		if (action.generatePassword || action.useSavedPassword) {
			const profileDir = this.store.profileDir(this.savedProfile(entry, "typing a saved password"));
			password = action.generatePassword
				? (origin: string) => {
					// The signup rule the task credential uses: the saved one, else mint and save.
					const credential = resolveCredential(profileDir, { origin, mode: "signup" }, this.credentialKey);
					created = credential.created;
					entry.secrets.add(credential.password);
					return credential.password;
				}
				: (origin: string) => {
					const value = savedPassword(profileDir, origin, this.credentialKey);
					if (value) entry.secrets.add(value);
					return value;
				};
		}
		let outcome: PerformOutcome;
		try {
			outcome = await seat.page.perform(action, password, guard);
			if (touching) touching.touchedWhilePending = true;
		} catch (error) {
			if (touching && !(error instanceof ActionNotDispatched)) touching.touchedWhilePending = true;
			return notCompleted(seat, error);
		}
		return {
			status: "completed",
			...(outcome.passwordOrigin ? { credential: { origin: outcome.passwordOrigin, created } } : {}),
			...(outcome.dialogs ? { dialogs: outcome.dialogs } : {}),
		};
	}

	private async waitStep(entry: Entry, seat: Seat, step: PlannedWait): Promise<StepDone> {
		const held = await seat.page.waitFor(step.condition, step.timeoutMs, (value) => this.redact(entry, value));
		return held ? { status: "completed" } : { status: "timeout", error: `wait timed out after ${step.timeoutMs} ms` };
	}

	private async tabStep(seat: Seat, step: PlannedTab, guard?: EffectGuard): Promise<StepDone> {
		try {
			await this.applyTab(seat, step, guard);
		} catch (error) {
			return { status: error instanceof ActionNotDispatched ? "failed" : "unknown", error: describe(error) };
		}
		return { status: "completed" };
	}

	private async evalStep(seat: Seat, step: PlannedEval, limit: number): Promise<StepDone> {
		let outcome: EvalOutcome;
		try {
			outcome = await seat.page.evaluate(step.expression, limit);
		} catch (error) {
			seat.revision += 1;
			return { status: "unknown", error: `The script was sent to the page, then failed; it may or may not have taken effect. (${describe(error)})` };
		}
		if (!outcome.ok) return { status: outcome.ran ? "unknown" : "failed", error: outcome.error };
		return { status: "completed", ...(outcome.value === undefined ? {} : { value: outcome.value }), ...(outcome.truncated ? { truncated: true } : {}) };
	}

	/**
	 * Wait until the page shows what the caller is waiting for, or `timeoutMs`
	 * passes. Queued and refused exactly like `act`, so a wait never runs beside
	 * a task or a pending publish. A timeout is a result, not an error: the state
	 * is what the browser shows now.
	 */
	async wait(browserId: string, request: WaitRequest, caller?: ToolCaller, session?: string): Promise<WaitResult> {
		const entry = this.require(browserId);
		const { condition, timeoutMs } = validateWait(request);
		return await this.onTab(entry, session, async () => {
			admitCaller(entry, caller);
			const seat = this.seatOf(entry, session);
			const held = await seat.page.waitFor(condition, timeoutMs, (value) => this.redact(entry, value));
			return this.redact(entry, { status: held ? ("completed" as const) : ("timeout" as const), state: await this.buildState(entry, seat) });
		});
	}

	async inspect(browserId: string, selector: string, guard?: EffectGuard, session?: string): Promise<InspectResult> {
		const entry = this.require(browserId);
		const css = requireReadSelector(selector);
		return await this.onTab(entry, session, async () => this.redact(entry, (await this.seatOf(entry, session).page.inspect(css)) ?? { found: false as const }), { guard });
	}

	// -----------------------------------------------------------------------
	// Tasks — upstream agent loops on this browser
	// -----------------------------------------------------------------------

	/**
	 * Run a whole task on an upstream agent loop. The agent attaches to this
	 * browser's Chrome; tabs it opens become the active tab, so frames show the
	 * agent working. Resolves with the finished run.
	 */
	async runTask(browserId: string, request: TaskRequest, onStep?: (step: TaskStep, run: TaskRun) => void): Promise<TaskRun> {
		const entry = this.require(browserId);
		return this.redact(entry, cloneTask(await (await this.beginTask(browserId, request, onStep)).finished));
	}

	/** Start a task and return as soon as it runs; follow it with `waitTask`. */
	async startTask(browserId: string, request: TaskRequest, caller?: ToolCaller, session?: string, guard?: EffectGuard, workerGuard?: EffectGuard): Promise<TaskRun> {
		const entry = this.require(browserId);
		const { run } = await this.beginTask(browserId, request, undefined, caller, session, guard, workerGuard);
		return this.redact(entry, cloneTask(run));
	}

	private async beginTask(
		browserId: string,
		request: TaskRequest,
		onStep?: (step: TaskStep, run: TaskRun) => void,
		caller?: ToolCaller,
		session?: string,
		guard?: EffectGuard,
		workerGuard?: EffectGuard,
	): Promise<{ run: TaskRun; finished: Promise<TaskRun> }> {
		const entry = this.require(browserId);
		// The task agent takes a browser-level CDP endpoint and acts on the whole
		// browser. On the relay that is the human's own Chrome, which this pack
		// owns only one tab of.
		if (entry.engine === "chrome-relay") {
			fail("task_unsupported_engine", "the task agent drives a whole browser, and chrome-relay is your own Chrome — open a chromium profile for browser_task");
		}
		const task = typeof request.task === "string" ? request.task.trim() : "";
		if (task.length === 0 || task.length > MAX_TASK_CHARS) fail("bad_task", `task must be 1-${MAX_TASK_CHARS} characters`);
		const maxSteps = Math.min(MAX_TASK_STEPS, Math.max(1, Math.floor(request.maxSteps ?? DEFAULT_TASK_STEPS)));
		if (request.credential !== undefined) credentialOrigin(request.credential.origin);

		return await this.alone(entry, async () => {
			if (entry.worker) fail("task_running", "a task is already running on this browser");
			refuseWhilePublishing(entry, caller);
			refuseWhileTakenOver(entry, caller);
			entry.starting = "task";
			let endpoint: { url: string; close(): void } | undefined;
			try {
			const taskSeat = this.seatOf(entry, session);
			const state = await this.refreshState(entry, taskSeat);
			// `control` refuses the wheel while the page is read, so this holds; it is the last look before a worker is spawned on the page.
			refuseWhileTakenOver(entry, caller);
			if (guard !== undefined) await guard();
			guard?.assertCurrent();
			if (caller === "model" && entry.profile !== null && entry.profile !== RELAY_PROFILE) {
				const authorize = workerGuard ?? guard;
				if (authorize === undefined) fail("profile_consent_required", "Saved-profile tasks require current host authority.");
				endpoint = await createGuardedTaskEndpoint(entry.driver.cdpEndpoint(), authorize);
				await authorize();
				authorize.assertCurrent();
				if (guard !== undefined) await guard();
				guard?.assertCurrent();
			}
			if (this.disposed) fail("disposed", "runtime has been disposed");
			if (entry.closed || this.byId.get(entry.browserId) !== entry) this.refuseGone(entry.browserId);
			// Resolved (and, for a sign-up, minted) only once the task will run.
			const credential = request.credential ? resolveCredential(this.store.profileDir(this.savedProfile(entry, "a task credential")), request.credential, this.credentialKey) : undefined;
			if (credential) entry.secrets.add(credential.password);
			const run: TaskRun = {
				id: randomBytes(8).toString("hex"), task, status: "running", summary: "",
				steps: [], stepCount: 0, startedAt: new Date().toISOString(), elapsedMs: 0,
				usage: { modelCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: null },
				...(credential ? { credential: { origin: credential.origin, created: credential.created } } : {}),
			};
			const releaseClaim = taskSeat.page.claimNewTabs();
			let worker: RunningWorker;
			try {
				worker = startWorker(
					{ cdpUrl: endpoint?.url ?? entry.driver.cdpEndpoint(), task, maxSteps, startUrl: state.url, ...(credential ? { credential: { origin: credential.origin, password: credential.password } } : {}) },
					(step) => {
						const record: TaskStep = { n: step.n, action: step.action, url: step.url, elapsedMs: step.elapsedMs };
						run.steps.push(record);
						if (run.steps.length > TASK_STEPS_RETAINED) run.steps.shift();
						run.stepCount = Math.max(run.stepCount, step.n);
						run.elapsedMs = step.elapsedMs;
						run.usage = step.usage;
						if (onStep) onStep(this.redact(entry, record), this.redact(entry, cloneTask(run)));
					},
				);
			} catch (error) {
				releaseClaim();
				throw error;
			}
			entry.taskSession = caller === "model" ? session : undefined;
			entry.taskEndpoint = endpoint;
			const finished = worker.done.finally(releaseClaim).then((result) => {
				endpoint?.close();
				entry.taskEndpoint = undefined;
				Object.assign(run, {
					status: result.status,
					summary: result.summary,
					stepCount: Math.max(run.stepCount, result.steps),
					elapsedMs: result.elapsedMs || Date.now() - Date.parse(run.startedAt),
					usage: result.usage.modelCalls > 0 || result.usage.inputTokens > 0 ? result.usage : run.usage,
				});
				for (const seat of entry.seats.values()) seat.revision += 1;
				entry.worker = null;
				entry.taskSession = undefined;
				entry.lastUsed = performance.now();
				return run;
			});
			entry.task = run;
			entry.worker = { process: worker, finished };
			this.wake(entry.browserId);
			return { run, finished };
			} catch (error) {
				endpoint?.close();
				throw error;
			} finally {
				entry.starting = null;
			}
		}, { guard });
	}

	/**
	 * The current task, once it has finished or `ms` has passed — whichever is
	 * first. Lets a caller follow a long task in bounded calls instead of one
	 * call a host may time out.
	 */
	async waitTask(browserId: string, ms: number): Promise<TaskRun> {
		const entry = this.require(browserId);
		if (!entry.task) fail("no_task", "no task has run on this browser");
		const worker = entry.worker;
		if (worker) {
			const { promise: elapsed, resolve } = Promise.withResolvers<void>();
			const timer = setTimeout(resolve, Math.max(0, ms));
			await Promise.race([worker.finished, elapsed]);
			clearTimeout(timer);
		}
		return this.redact(entry, cloneTask(entry.task));
	}

	async cancelTask(browserId: string, guard?: EffectGuard): Promise<TaskRun> {
		const entry = this.require(browserId);
		if (guard !== undefined) await guard();
		guard?.assertCurrent();
		const worker = entry.worker;
		if (!worker) {
			if (!entry.task) fail("no_task", "no task has run on this browser");
			return this.redact(entry, cloneTask(entry.task));
		}
		entry.taskEndpoint?.close();
		worker.process.cancel();
		return this.redact(entry, cloneTask(await worker.finished));
	}

	/** Stop a running task and wait for its worker to exit. */
	private async stopTask(entry: Entry): Promise<void> {
		const worker = entry.worker;
		if (!worker) return;
		entry.taskEndpoint?.close();
		worker.process.cancel();
		await worker.finished;
	}

	// -----------------------------------------------------------------------
	// Publishing — fill, park for a confirm, submit once (publish.ts)
	// -----------------------------------------------------------------------

	async publish(browserId: string, recipe: PublishRecipe, mode: PublishMode, caller?: ToolCaller, preset?: PresetRef, guard?: EffectGuard, session?: string): Promise<PublishCheck | PublishRecord> {
		const entry = this.require(browserId);
		const profile = this.savedProfile(entry, "publishing");
		const valid = validateRecipe(recipe);
		const selected = validateMode(mode);
		return await this.alone(entry, async () => {
			refuseWhileBusy(entry, caller);
			// Even from the View: a check or a second post would navigate away from the page awaiting confirmation.
			if (isPending(entry.publish)) {
				fail("publish_pending", "a publish is already awaiting confirmation; it must be posted, cancelled or expire first");
			}
			entry.starting = "post";
			let outcome: PublishCheck | Publication;
			try {
				if (guard !== undefined) await guard();
				guard?.assertCurrent();
				outcome = await prepare(this.seatOf(entry, session).page, profile, valid, selected, guard);
			} finally {
				entry.starting = null;
			}
			guard?.assertCurrent();
			// `control` refuses the wheel while the fill runs, so this holds; it is the last look before a post is parked on the page.
			refuseWhileTakenOver(entry, caller);
			if (!("record" in outcome)) {
				// The account is page text: scrubbed like every other page read before it is persisted or reported.
				const shown = this.redact(entry, outcome);
				if (shown.status !== "failed") this.observeConnection(profile, valid.origin, shown.status === "signed-in", shown.account);
				return shown;
			}
			// The relay is the human's own Chrome: they can use this page without the runtime seeing it.
			outcome.sharedPage = entry.engine === "chrome-relay";
			if (preset !== undefined) outcome.record.preset = { name: preset.name, verified: preset.verified };
			entry.publish = outcome;
			return this.redact(entry, publishRecord(outcome));
		}, { guard });
	}

	async confirmPublish(browserId: string, publishId: string, caller?: ToolCaller, guard?: EffectGuard): Promise<PublishRecord> {
		const entry = this.require(browserId);
		return await this.alone(entry, async () => {
			const publication = requirePending(entry.publish, publishId);
			refuseWhileTakenOver(entry, caller);
			if (entry.task?.status === "running") {
				fail("task_running", "a browser_task owns this page; wait for it or cancel it");
			}
			if (guard !== undefined) await guard();
			guard?.assertCurrent();
			const seat = entry.seats.get(publication.seat);
			if (seat === undefined) fail("publish_gone", "the chat that prepared this post has left the browser and its tab is closed; prepare the post again");
			await confirm(seat.page, publication, guard);
			if (publication.record.status === "posted") this.observeConnection(publication.record.profile, publication.recipe.origin, true, this.redact(entry, publication.account));
			return this.redact(entry, publishRecord(publication));
		}, { guard });
	}

	async cancelPublish(browserId: string, publishId: string, guard?: EffectGuard): Promise<PublishRecord> {
		const entry = this.require(browserId);
		return await this.alone(entry, async () => {
			const publication = requirePending(entry.publish, publishId);
			cancel(publication);
			return this.redact(entry, publishRecord(publication));
		}, { guard });
	}

	/** Not queued: it only reads the record, and must not wait behind a confirm. */
	async waitPublish(browserId: string, publishId: string, ms: number): Promise<PublishRecord> {
		const entry = this.require(browserId);
		const publication = entry.publish;
		if (!publication || publication.record.publishId !== publishId) fail("unknown_publish", "no such publish on this browser");
		await waitSettled(publication, ms);
		return this.redact(entry, publishRecord(publication));
	}

	// -----------------------------------------------------------------------
	// Reading — one logged-out read on this runtime's own headless reader (read.ts)
	// -----------------------------------------------------------------------

	/**
	 * Read `url` in a fresh incognito context of the reader browser. A mirror
	 * or private-address target is refused before anything launches or
	 * navigates, and every request of the read (redirects included) goes
	 * through the same policy; a page that will not serve a logged-out reader
	 * comes back `blocked` with the reason, never retried. No profile and no
	 * Browser View browser is ever involved.
	 */
	async read(request: ReadRequest, signal?: AbortSignal): Promise<ReadResult> {
		if (this.disposed) fail("disposed", "runtime has been disposed");
		if (!request || typeof request !== "object") fail("bad_read", "read request must be an object");
		const url = navigationUrl(request.url, "url", "bad_url");
		const maxChars = request.maxChars ?? DEFAULT_READ_CHARS;
		if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > MAX_READ_CHARS) {
			fail("bad_read", `maxChars must be an integer from 1 to ${MAX_READ_CHARS}`);
		}
		const policy = readPolicy(this.options.allowPrivateReadHosts);
		const refused = await policy.navigation(url);
		if (refused !== null) return { status: "blocked", url, reason: refused };
		return await this.reader.use(async (reader): Promise<ReadResult> => {
			const outcome = await reader.read(url, maxChars, READ_TIMEOUT_MS, policy, signal);
			if (outcome.kind === "timeout") return { status: "blocked", url, reason: TIMEOUT_REASON };
			if (outcome.kind === "refused") return { status: "blocked", url: outcome.url, reason: outcome.reason };
			const seen = outcome.page;
			// The mirror check again, on where the page landed: a redirect the
			// policy did not see (a same-document URL change) is still a mirror.
			const landed = await policy.navigation(seen.url);
			const reason = landed ?? blockedReason(seen);
			if (reason !== null) return { status: "blocked", url: seen.url, reason };
			return { status: "ok", url: seen.url, title: seen.title, text: seen.text, ...(seen.truncated ? { truncated: true as const } : {}) };
		}, signal);
	}

	private async launchReader(): Promise<PageReader> {
		if (this.disposed) fail("disposed", "runtime has been disposed");
		this.assertMachineHoldAdmits("reader browser");
		return await (this.options.testLaunchers?.reader ?? launchReader)({
			...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}),
			...(this.options.launchArgs ? { launchArgs: this.options.launchArgs } : {}),
		});
	}

	private closeReader(): Promise<void> {
		return this.reader.close();
	}

	// -----------------------------------------------------------------------
	// Internals
	// -----------------------------------------------------------------------

	private require(browserId: string): Entry {
		const entry = typeof browserId === "string" ? this.byId.get(browserId) : undefined;
		if (!entry || entry.closed) this.refuseGone(browserId);
		entry.lastUsed = performance.now();
		return entry;
	}

	/**
	 * One error for "never existed" and "closed": the id is a capability and the difference is not something an unauthorized caller should
	 * learn. A browser this runtime closed on its own is the exception, and only for its own id, which the chat it is telling already holds.
	 */
	private refuseGone(browserId: string): never {
		const why = this.released.get(browserId);
		// The View reads this very phrase as "this browser is gone for good" (app/view/use-browser-stream.ts); the reason follows it.
		fail("unknown_browser", why === undefined ? "unknown or already closed browserId" : `unknown or already closed browserId: ${why}`);
	}

	private onTab<T>(entry: Entry, session: string | undefined, work: (entry: Entry) => Promise<T>, options: WorkOptions = {}): Promise<T> {
		return entry.lanes.tab(entry.chatsWorkSideBySide ? session ?? DEFAULT_SEAT : DEFAULT_SEAT, this.admitted(entry, work, options));
	}

	private alone<T>(entry: Entry, work: (entry: Entry) => Promise<T>, options: WorkOptions = {}): Promise<T> {
		return entry.lanes.alone(this.admitted(entry, work, options));
	}

	private admitted<T>(entry: Entry, work: (entry: Entry) => Promise<T>, options: WorkOptions): () => Promise<T> {
		entry.pending += 1;
		return async () => {
			try {
				if (entry.closed && !options.evenIfClosed) this.refuseGone(entry.browserId);
				const authorization = options.guard?.();
				if (authorization !== undefined) await authorization;
				options.guard?.assertCurrent();
				if (entry.closed && !options.evenIfClosed) this.refuseGone(entry.browserId);
				const result = await work(entry);
				options.guard?.assertCurrent();
				return result;
			} finally {
				entry.pending -= 1;
				entry.lastUsed = performance.now();
				// A close that failed frees no place: an open that waited for it looks again.
				if (entry.closed) this.pool.changed();
			}
		};
	}

	private async refreshState(entry: Entry, seat: Seat): Promise<EngineState> {
		if (entry.closed) fail("unknown_browser", "Unknown or already closed browserId.");
		const state = await seat.page.state();
		if (entry.closed) fail("unknown_browser", "The browser closed during inspection.");
		seat.url = state.url;
		seat.title = state.title;
		if (state.documentId !== seat.documentId || state.viewport.width !== seat.viewport.width || state.viewport.height !== seat.viewport.height) {
			seat.revision += 1;
			seat.documentId = state.documentId;
			seat.viewport = state.viewport;
		}
		return state;
	}

	private async buildState(entry: Entry, seat: Seat): Promise<BrowserState> {
		const state = await this.refreshState(entry, seat);
		return {
			browserId: entry.browserId, profile: entry.profile, look: entry.look, engine: entry.engine, app: entry.driver.app,
			url: state.url, title: state.title, revision: seat.revision,
			viewport: state.viewport, task: entry.task ? cloneTask(entry.task) : null,
			tabs: state.tabs, activeTabId: state.activeTabId, loading: state.loading,
			canGoBack: state.canGoBack, canGoForward: state.canGoForward,
			publish: this.publishOf(entry, seat),
			dialogs: state.dialogs,
			takenOver: entry.takenOver, agentActionAt: agentActionAt(entry), signedInTo: this.signedInTo(entry.profile),
		};
	}

	private judgeLanding(entry: Entry, seat: Seat, askedUrl: string, state: BrowserState): BrowserState {
		seat.reachedGated = undefined;
		const asked = URL.canParse(askedUrl) ? new URL(askedUrl) : null;
		const askedSite = asked === null ? null : siteHost(asked.href);
		if (asked === null || askedSite === null || signInWallOf(asked.href) !== null) return state;
		if (!(this.options.probes?.recordVisit ?? isPublicSite)(asked.href)) return state;
		const saved = entry.profile === null || entry.profile === RELAY_PROFILE ? null : entry.profile;
		const wall = signInWallOf(state.url);
		if (wall === null) {
			const landed = URL.canParse(state.url) ? new URL(state.url) : null;
			if (saved !== null && landed !== null && siteHost(landed.href) === askedSite && landed.pathname === asked.pathname && this.store.gatedPaths(askedSite).includes(landed.pathname)) {
				seat.reachedGated = landed.href;
			}
			return state;
		}
		if (wall.site !== askedSite) return state;
		try {
			this.store.recordGatedPath(askedSite, asked.pathname);
		} catch (error) {
			console.error("Browser sign-in wall was not saved:", describe(error));
		}
		if (saved !== null) this.noteSignIn(saved, askedSite, false);
		const signedInProfiles = Object.entries(this.store.allConnections())
			.filter(([profile, sites]) => profile !== saved && sites[askedSite]?.signedIn === true)
			.map(([profile]) => profile);
		return { ...state, signInWall: { site: askedSite, signedInProfiles } satisfies SignInWallState };
	}

	private noteSignIn(profile: string, site: string, signedIn: boolean): void {
		if (probeFor(site, this.options.probes?.table) !== undefined) return;
		if (this.store.connections(profile)[site]?.signedIn === signedIn) return;
		this.observeConnection(profile, `https://${site}/`, signedIn, undefined);
	}

	private staleState(entry: Entry, seat: Seat): BrowserState {
		return {
			browserId: entry.browserId, profile: entry.profile, look: entry.look, engine: entry.engine, app: entry.driver.app, url: "", title: "",
			revision: seat.revision, viewport: seat.viewport, task: entry.task ? cloneTask(entry.task) : null,
			tabs: [], activeTabId: "", loading: false, canGoBack: false, canGoForward: false,
			publish: this.publishOf(entry, seat),
			dialogs: [], takenOver: entry.takenOver, agentActionAt: entry.agentAt, signedInTo: this.signedInTo(entry.profile),
		};
	}

	private publishOf(entry: Entry, seat: Seat): PublishRecord | null {
		return entry.publish !== null && entry.publish.seat === seat.key ? publishRecord(entry.publish) : null;
	}

	/** The sites a saved profile was last seen signed in to, newest first: what the View's chip names. Nothing for a throwaway or the relay. */
	private signedInTo(profile: string | null): string[] {
		if (profile === null || profile === RELAY_PROFILE) return [];
		const now = Date.now();
		const cached = this.signedInCache.get(profile);
		if (cached !== undefined && now - cached.at < SIGNED_IN_CACHE_MS) return [...cached.hosts];
		const hosts = signedInHosts(profileSites(this.store, profile, now));
		this.signedInCache.set(profile, { hosts, at: now });
		return [...hosts];
	}

	/**
	 * `value` with every saved password of this profile (on disk, plus any this
	 * browser used) scrubbed out. An unreadable credentials file still scrubs
	 * the ones in memory.
	 */
	private redact<T>(entry: Entry, value: T): T {
		const secrets = new Set(entry.secrets);
		if (entry.profile !== null) {
			try {
				for (const secret of savedPasswords(this.store.profileDir(entry.profile), this.credentialKey)) secrets.add(secret);
			} catch {
				// credentials_unreadable: the in-memory set is all there is to scrub.
			}
		}
		return secrets.size === 0 ? value : scrub(value, secrets);
	}

	/**
	 * The saved profile behind `entry`. A throwaway browser keeps nothing, so a
	 * sign-in, a saved password or a credential has no home on it: refused
	 * before anything reaches the page, naming the fix.
	 */
	private savedProfile(entry: Entry, needing: string): string {
		if (entry.profile === null) {
			fail("profile_required", `${needing} needs a saved profile, and this browser is a throwaway one (opened without a profile). Close it and open it again with a saved profile from browser_profiles, or a new short lowercase name with create: true, to keep logins.`);
		}
		return entry.profile;
	}
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function admitTab(request: TabRequest): PlannedTab {
	if (!request || typeof request !== "object") fail("bad_tab", "tab request must be an object");
	if (request.op !== "new" && request.op !== "activate" && request.op !== "close") fail("bad_tab", "op must be one of: new, activate, close");
	if (request.op !== "new" && (typeof request.tabId !== "string" || request.tabId.length === 0 || request.tabId.length > MAX_TAB_ID_CHARS)) {
		fail("bad_tab", `${request.op} needs the tabId from state.tabs`);
	}
	const url = request.op === "new" && request.url !== undefined ? normalizeAction({ kind: "navigate", url: request.url }).url : undefined;
	return { kind: "tab", op: request.op, ...(request.tabId === undefined ? {} : { tabId: request.tabId }), ...(url === undefined ? {} : { url }) };
}

function normalizeEngine(engine: BrowserEngine | undefined): BrowserEngine {
	const selected = engine ?? "chromium";
	if (BROWSER_ENGINES.includes(selected)) return selected;
	fail("bad_engine", `Unsupported engine ${JSON.stringify(engine)}`);
}

function ownsProcess(engine: BrowserEngine, attach: AttachTarget | undefined): boolean {
	return engine !== "chrome-relay" || attach?.terminate !== undefined;
}

function normalizeViewport(viewport: Viewport | undefined): Viewport {
	if (!viewport) return DEFAULT_VIEWPORT;
	const { width, height } = viewport;
	if (!Number.isFinite(width) || !Number.isFinite(height)) fail("bad_viewport", "viewport dimensions must be numbers");
	return {
		width: Math.min(MAX_VIEWPORT.width, Math.max(MIN_VIEWPORT.width, Math.floor(width))),
		height: Math.min(MAX_VIEWPORT.height, Math.max(MIN_VIEWPORT.height, Math.floor(height))),
	};
}

/** An http(s) URL to navigate to, canonicalized; refused (`code`) as anything else. */
function navigationUrl(url: unknown, name: string, code: string): string {
	if (typeof url !== "string" || url.length > MAX_URL_LENGTH) {
		fail(code, `${name} must be a string of at most ${MAX_URL_LENGTH} characters`);
	}
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		fail(code, `${name} ${JSON.stringify(url)} is not an absolute URL`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		// javascript:, file:, data:, blob:, chrome: are all refused — a
		// navigation must never become script execution or local file reads.
		fail(code, `only http and https navigations are allowed, got ${parsed.protocol}`);
	}
	if (parsed.username || parsed.password) {
		fail(code, "Credentials in navigation URLs are not supported; sign in through the browser.");
	}
	return parsed.toString();
}

/**
 * `value` with every one of `secrets` replaced by `[saved password]` in every
 * string it holds (keys untouched), raw and as a URL carries it: percent-
 * encoded (`encodeURIComponent`, and with `+` for spaces), and form-encoded
 * the way a GET form puts `?pass=…` in the page's URL (which also encodes
 * `!'()~`, left alone by `encodeURIComponent`).
 */
function scrub<T>(value: T, secrets: ReadonlySet<string>): T {
	const forms = new Set<string>();
	for (const secret of secrets) {
		if (secret.length === 0) continue;
		const encoded = encodeURIComponent(secret);
		forms.add(secret).add(encoded).add(encoded.replace(/%20/g, "+")).add(new URLSearchParams([["", secret]]).toString().slice(1));
	}
	return scrubForms(value, [...forms]);
}

function scrubForms<T>(value: T, forms: readonly string[]): T {
	if (typeof value === "string") {
		let out: string = value;
		for (const form of forms) out = out.replaceAll(form, "[saved password]");
		return out as T;
	}
	if (Array.isArray(value)) return value.map((item) => scrubForms(item, forms)) as T;
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubForms(item, forms)])) as T;
	}
	return value;
}

/** `useSavedPassword` or `generatePassword` is `true` and stands in for `text`: exactly one of the three. */
function passwordFlag(action: BrowserAction): { useSavedPassword: true } | { generatePassword: true } {
	const given = [action.text !== undefined, action.useSavedPassword !== undefined, action.generatePassword !== undefined].filter(Boolean).length;
	if (given !== 1) fail("bad_action", `${action.kind}: pass exactly one of text, useSavedPassword: true or generatePassword: true`);
	if (action.useSavedPassword === true) return { useSavedPassword: true };
	if (action.generatePassword === true) return { generatePassword: true };
	return fail("bad_action", `${action.kind}: useSavedPassword and generatePassword can only be true`);
}

/** Validate and canonicalize an action before anything touches the page. */
function normalizeAction(action: BrowserAction): BrowserAction {
	if (!action || typeof action !== "object") fail("bad_action", "action must be an object");
	switch (action.kind) {
		case "navigate":
			return { kind: "navigate", url: navigationUrl(action.url, "navigate.url", "bad_action") };
		case "click": {
			const button = action.button ?? "left";
			if (!MOUSE_BUTTONS.includes(button)) fail("bad_action", `click.button must be one of: ${MOUSE_BUTTONS.join(", ")}`);
			const clickCount = action.clickCount ?? 1;
			if (clickCount !== 1 && clickCount !== 2 && clickCount !== 3) fail("bad_action", "click.clickCount must be 1, 2 or 3");
			const options = { ...(button === "left" ? {} : { button }), ...(clickCount === 1 ? {} : { clickCount }) };
			if (typeof action.selector === "string") {
				return { kind: "click", selector: requireSelector(action.selector), ...options };
			}
			const x = requireCoordinate(action.x, "click", "x");
			const y = requireCoordinate(action.y, "click", "y");
			return { kind: "click", x, y, ...options };
		}
		case "hover": {
			const x = requireCoordinate(action.x, "hover", "x");
			const y = requireCoordinate(action.y, "hover", "y");
			return { kind: "hover", x, y };
		}
		case "insert": {
			if (action.useSavedPassword !== undefined || action.generatePassword !== undefined) return { kind: "insert", ...passwordFlag(action) };
			if (typeof action.text !== "string" || action.text.length === 0 || action.text.length > MAX_TEXT_INPUT) {
				fail("bad_action", `insert.text must be a string of 1-${MAX_TEXT_INPUT} characters`);
			}
			return { kind: "insert", text: action.text };
		}
		case "back":
		case "forward":
		case "reload":
		case "stop":
			return { kind: action.kind };
		case "type": {
			if (action.useSavedPassword !== undefined || action.generatePassword !== undefined) return { kind: "type", selector: requireSelector(action.selector), ...passwordFlag(action) };
			// An empty string is legal and means "clear the field".
			if (typeof action.text !== "string" || action.text.length > MAX_TEXT_INPUT) {
				fail("bad_action", `type.text must be a string of at most ${MAX_TEXT_INPUT} characters`);
			}
			return { kind: "type", selector: requireSelector(action.selector), text: action.text };
		}
		case "select": {
			if (typeof action.value !== "string" || action.value.length > MAX_TEXT_INPUT) {
				fail("bad_action", `select.value must be a string of at most ${MAX_TEXT_INPUT} characters`);
			}
			return { kind: "select", selector: requireSelector(action.selector), value: action.value };
		}
		case "press": {
			const key = action.key;
			if (typeof key !== "string" || (!NAMED_KEYS[key] && [...key].length !== 1)) {
				fail("bad_action", `press.key must be a single character or one of: ${Object.keys(NAMED_KEYS).join(", ")}`);
			}
			return { kind: "press", key: KEY_ALIASES[key] ?? key };
		}
		case "resize": {
			if (typeof action.width !== "number" || typeof action.height !== "number") fail("bad_action", "resize needs a numeric width and height");
			return { kind: "resize", ...normalizeViewport({ width: action.width, height: action.height }) };
		}
		case "scroll": {
			const deltaX = requireDelta(action.deltaX ?? 0, "deltaX");
			const deltaY = requireDelta(action.deltaY ?? 0, "deltaY");
			if (deltaX === 0 && deltaY === 0) fail("bad_action", "scroll needs a non-zero deltaX or deltaY");
			return { kind: "scroll", deltaX, deltaY };
		}
		default:
			fail("bad_action", `unsupported action kind ${JSON.stringify((action as BrowserAction).kind)}`);
	}
}

function notCompleted(seat: Seat, error: unknown): Dispatched {
	if (error instanceof ActionNotDispatched) return { status: "failed", error: describe(error) };
	seat.revision += 1;
	return { status: "unknown", error: `The action was sent to the page, then failed; it may or may not have taken effect. Check the page before retrying. (${describe(error)})` };
}

function requireOrigin(value: unknown, name: string): string {
	let origin: string | undefined;
	try {
		origin = typeof value === "string" ? new URL(value).origin : undefined;
	} catch {
		origin = undefined;
	}
	if (origin === undefined || origin === "null" || origin !== value) fail("bad_action", `${name} must be an origin exactly as the tab's url gives it, scheme and host only (https://example.com), got ${JSON.stringify(value)}`);
	return origin;
}

function requireSelector(selector: unknown): string {
	if (typeof selector !== "string" || selector.trim().length === 0 || selector.length > MAX_SELECTOR_CHARS) {
		fail("bad_action", `selector must be a non-empty CSS selector of at most ${MAX_SELECTOR_CHARS} characters`);
	}
	return selector.trim();
}

/**
 * The selector of a read that answers "is it there?": plain CSS only. Puppeteer's
 * `text/`, `xpath/`, `aria/`, `pierce/` handlers and `::-p-*` selectors match on
 * page text, which would let a caller probe text the runtime masks, a guess at a time.
 */
function requireReadSelector(selector: unknown): string {
	const css = requireSelector(selector);
	if (/::-p-/i.test(css) || /^(?:@\S+\s+)?(?:aria|text|xpath|pierce|p)\//i.test(css)) {
		fail("bad_action", "selector must be plain CSS: text/, xpath/, aria/, pierce/ and ::-p-* query handlers are not allowed here");
	}
	return css;
}

/** A finite coordinate. Whether it lies inside the viewport is the driver's to say: it is a failed action (`off_viewport`), not a malformed one. */
function requireCoordinate(value: unknown, kind: string, name: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		fail("bad_action", `${kind} needs ${kind === "click" ? "a selector or " : ""}a finite ${name} coordinate`);
	}
	return Math.floor(value);
}

/** Exactly one condition, and a timeout inside the cap. */
function validateWait(request: WaitRequest): { condition: WaitCondition; timeoutMs: number } {
	if (!request || typeof request !== "object") fail("bad_wait", "wait request must be an object");
	if ([request.selector, request.text, request.url].filter((given) => given !== undefined).length !== 1) {
		fail("bad_wait", "pass exactly one of selector, text or url");
	}
	const timeoutMs = request.timeoutMs ?? DEFAULT_WAIT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_MS) fail("bad_wait", `timeoutMs must be between 0 and ${MAX_WAIT_MS}`);
	if (request.selector !== undefined) return { condition: { selector: requireReadSelector(request.selector) }, timeoutMs };
	const value = request.text ?? request.url;
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_WAIT_MATCH_CHARS) {
		fail("bad_wait", `text and url must be strings of 1-${MAX_WAIT_MATCH_CHARS} characters`);
	}
	return { condition: request.text !== undefined ? { text: value } : { url: value }, timeoutMs };
}

function requireDelta(value: unknown, name: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) fail("bad_action", `scroll.${name} must be a number`);
	return Math.max(-MAX_SCROLL_DELTA, Math.min(MAX_SCROLL_DELTA, Math.floor(value)));
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** A task's page is its own, and a pending publish pins the page: neither takes another caller's page work. */
function refuseWhileBusy(entry: Entry, caller: ToolCaller | undefined, tools: Tools = "steps"): void {
	if (entry.task?.status === "running") {
		fail("task_running", "a browser_task owns this page; wait for it or cancel it");
	}
	refuseWhilePublishing(entry, caller);
	refuseWhileTakenOver(entry, caller, tools);
}

/**
 * The tools of the model that is refused, because the two sets do not share a name: a cell drives a page with `tab.*` and reads it with `tab.observe()`; the step tools read it with browser_snapshot and browser_state, which
 * a code or build model does not have (doc 77 §7.5a).
 */
type Tools = "steps" | "code";

/** What an agent is told when the person has the wheel: why it was refused, and that reading is still open to it. */
const TAKEN_OVER_MESSAGES: Record<Tools, string> = {
	steps: "the person took over this browser in the View, so your actions on it are paused. You can still read it (browser_snapshot, browser_state); ask them to hand it back before you act.",
	code: "the person took over this browser in the View, so your actions on it are paused. You can still read it (tab.observe(), tab.url()); ask them to hand it back before you act.",
};

function unsavedText(pages: readonly UnsavedInput[]): string | undefined {
	if (pages.length === 0) return undefined;
	const lost = pages.map(({ url, fields, more }) => {
		const page = URL.canParse(url) ? new URL(url) : undefined;
		const names = fields.map((field) => JSON.stringify(field)).join(", ");
		return `${names}${more > 0 ? ` and ${more} more` : ""} at ${page === undefined ? "a page" : `${page.host}${page.pathname}`}`;
	});
	return `Input that was not submitted is lost: ${lost.join("; ")}`;
}

/** The way back to a browser that was given up, in the words of the model that has to say it: the tool its opener used (a code or build model has `browser_view` and not `browser_open`), a cell's `browser.open` for a code browser, and `browser_view` for the person's own, which every space has. */
function reopenWith(entry: Entry): string {
	if (entry.code !== undefined) return "browser.open";
	const opener = openerFor(entry.openers, undefined);
	if (opener.caller === "app") return "browser_view";
	return opener.tool ?? "browser_open";
}

function timerMs(name: string, value: number | undefined, fallback: number): number {
	const ms = value ?? fallback;
	if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_TIMER_MS) {
		throw new RangeError(`${name} must be a number of milliseconds above 0 and at most ${MAX_TIMER_MS}, got ${String(value)}`);
	}
	return ms;
}

function isSavedProfile(entry: Entry): boolean {
	return entry.profile !== null && entry.profile !== RELAY_PROFILE;
}

function moveHolds(openers: Map<string, BrowserOpener>, previous: string, successor: string, cellsFollow: boolean): void {
	for (const [key, opener] of [...openers]) {
		if (opener.session !== previous || (opener.cell && !cellsFollow)) continue;
		openers.delete(key);
		const moved: BrowserOpener = { ...opener, session: successor };
		openers.set(openerKey(moved), moved);
	}
}

function releaseSessionHolds(entry: Entry, sessionId: string): boolean {
	let wasHolding = false;
	for (const [key, opener] of [...entry.openers]) {
		if (opener.session !== sessionId) continue;
		entry.openers.delete(key);
		wasHolding = true;
	}
	return wasHolding;
}

/** The person's wheel: only the View's own input drives a browser they took over. Refused as `human_driving`. */
function refuseWhileTakenOver(entry: Entry, caller: ToolCaller | undefined, tools: Tools = "steps"): void {
	if (caller !== "app" && entry.takenOver) fail("human_driving", TAKEN_OVER_MESSAGES[tools]);
}

/** `refuseWhileBusy`, then (unless `noting` is false) notes that an agent is acting on this browser (the View shows it, with a way to take over). */
function admitCaller(entry: Entry, caller: ToolCaller | undefined, noting = true): void {
	refuseWhileBusy(entry, caller);
	if (noting && caller !== "app") entry.agentAt = Date.now();
}

/** When an agent last acted on `entry`, for the View: while a cell holds it, the start of the current beat (so it reads as acting for the whole run). */
function agentActionAt(entry: Entry): number | null {
	return entry.cells > 0 ? Date.now() - (Date.now() % CELL_ACTIVITY_BEAT_MS) : entry.agentAt;
}

/**
 * While a post awaits confirmation the page is pinned: only the Browser View's
 * own input ("app") may drive it. Anything else could change what is being
 * confirmed between the fill and the Post. Confirm and cancel are not gated
 * here; any caller may settle the publish.
 */
function refuseWhilePublishing(entry: Entry, caller: ToolCaller | undefined): void {
	if (caller !== "app" && isPending(entry.publish)) {
		fail("publish_pending", "a post awaits confirmation on this browser; confirm or cancel it (browser_publish_confirm / browser_publish_cancel) or wait with browser_publish_wait");
	}
}

/** The bar's Post is clicking submit and waiting for its receipt: the page is its alone until it settles, or the human could post twice or change what is posted. */
function refuseWhileSubmitting(entry: Entry): void {
	if (entry.publish?.confirming && isPending(entry.publish)) {
		fail("publish_pending", "the Post is being submitted; the page takes no input until it is done");
	}
}

/**
 * The browser is going away under a pending publish: settle it first, so a
 * `browser_publish_wait` hears the outcome instead of waiting out the expiry.
 * A confirm already under way settles itself.
 */
function settleOnClose(entry: Entry): void {
	if (entry.publish && !entry.publish.confirming && isPending(entry.publish)) {
		cancel(entry.publish, "The browser was closed. Nothing was submitted.");
	}
}

function cloneTask(run: TaskRun): TaskRun {
	return { ...run, steps: run.steps.map((step) => ({ ...step })), usage: { ...run.usage } };
}

function describe(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Profiles as a refusal names them for a person to choose from: label and slug only, never anything about their logins. */
function nameProfiles(profiles: readonly { slug: string; label: string }[]): string {
	const shown = profiles.slice(0, 20).map(({ slug, label }) => (label === slug ? slug : `${label} (${slug})`));
	return profiles.length > shown.length ? `${shown.join(", ")} and ${profiles.length - shown.length} more` : shown.join(", ");
}

function guardedBy(guard: EffectGuard | undefined, check: () => void): EffectGuard {
	return Object.assign(() => guard?.(), { assertCurrent: () => { guard?.assertCurrent(); check(); } });
}
