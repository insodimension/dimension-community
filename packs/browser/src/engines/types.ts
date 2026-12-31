import type { AdmittedInput } from "../input.js";
import type { AttachTarget } from "./attach.js";
import type { ClientRegion } from "../host-session.js";
import type { BrowserAction, BrowserApp, BrowserRegion, EditableField, EffectGuard, ElementInspection, HandledDialog, LogEntry, ModelShot, NativePicker, PageElements, PageScroll, ShotRequest, TabInfo, UploadRequest, Viewport } from "../contracts.js";
import type { TabRef, WaitUntil } from "../code/contracts.js";

export const DEFAULT_SEAT = "";

/** One page's typed and unsent input: the labels of the first few fields, and how many more there are. */
export interface UnsavedInput { url: string; fields: string[]; more: number }

export interface EngineState {
  url: string;
  title: string;
  /** Stable for one document; MUST change on reload, same-URL navigation and tab switch. */
  documentId: string;
  viewport: Viewport;
  /** Every page tab this driver owns, in opening order. */
  tabs: TabInfo[];
  activeTabId: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** The last five dialogs the browser answered on the active tab, oldest first. */
  dialogs: HandledDialog[];
}

/** One live picture of the active tab. */
export interface LiveFrame {
  /** Changes whenever the picture does. */
  id: string;
  jpeg: Uint8Array;
  /** The page size (CSS px) it was taken at: a point on the picture maps to the page by this, not by whatever the viewport is now. */
  viewport: Viewport;
  /** Epoch ms. */
  capturedAt: number;
}

/** A publish field as read from the page. A password input is recognised and never read. */
export type FieldRead = { state: "absent" | "password" | "not-editable" } | { state: "value"; value: string };

/** What one read navigation saw: the status and final URL from the browser, the rest from the fixed read script. */
export interface PageRead {
  /** The main document's HTTP status; null when it had no network response. */
  httpStatus: number | null;
  /** The final URL, after redirects. */
  url: string;
  title: string;
  /** `document.body.innerText`, whitespace-collapsed, cut at the limit. */
  text: string;
  truncated: boolean;
  /** Length of the whole body text, before the cut. */
  bodyChars: number;
  /**
   * A visible password input (open shadow roots included): the largest share
   * (0..1) of the first viewport covered by a form or dialog around it — the
   * field itself when there is none. Null when no password input is visible.
   */
  passwordShare: number | null;
  /** The page's VISIBLE iframes, open shadow roots included (bounded): src and the share (0..1) of the first viewport each covers. */
  frames: Array<{ src: string; share: number }>;
}

/**
 * What the reader may fetch during one read. Each answer is a refusal reason,
 * or null to let the request through.
 */
export interface ReadPolicy {
  /** A navigation (main frame or subframe, redirects included): mirror hosts and private addresses. */
  navigation(url: string): Promise<string | null>;
  /** Any other request: private addresses only. */
  subresource(url: string): Promise<string | null>;
  /** The address the browser actually connected to for `url` — catches a DNS answer that changed after the check. */
  connected(url: string, ip: string): string | null;
}

/** One read's outcome: the page, a main-frame request the policy refused, or no `load` in time. */
export type ReadOutcome =
  | { kind: "read"; page: PageRead }
  | { kind: "refused"; url: string; reason: string }
  | { kind: "timeout" };

/**
 * browser_read's headless reader. No profile, no persistent cookie jar: every
 * read runs in a fresh incognito context on one tab and is disposed with it.
 */
export interface PageReader {
  /** False once the browser disconnected or began closing; the runtime then replaces it. */
  readonly usable: boolean;
  /**
   * Navigate a fresh context's only tab to `url` (already validated), wait for
   * `load` up to `timeoutMs`, and read it with the fixed read script. Every
   * request goes through `policy`; the context is closed before this returns.
   */
  read(url: string, limit: number, timeoutMs: number, policy: ReadPolicy, signal?: AbortSignal): Promise<ReadOutcome>;
  /** Resolve once the browser process is gone; a failed close may be retried. */
  close(): Promise<void>;
}

/**
 * The password to type for a document origin (`useSavedPassword`: the saved
 * one; `generatePassword`: the saved one, else one minted and saved first), or
 * undefined when there is none. May throw (an unreadable store, an origin a
 * password may not be bound to).
 */
export type PasswordSource = (origin: string) => string | undefined;
/** What `perform` did beyond the action itself: the frame origin whose password it typed, if it did. */
export interface PerformOutcome { passwordOrigin?: string; dialogs?: HandledDialog[] }
/** What `waitFor` holds out for: an element that is visible, text on the page, or a substring of the URL. */
export type WaitCondition = { selector: string } | { text: string } | { url: string };
/** What `evaluate` answered: the value as JSON text (absent for `undefined`), or the error the expression threw. */
export type EvalOutcome = { ok: true; value?: string; truncated: boolean } | { ok: false; ran: boolean; error: string };

export interface EngineDriver {
  readonly app: BrowserApp | null;
  seat(key: string): EngineSeat;
  ownerOf(tabId: string): string | undefined;
  dropSeat(key: string): Promise<void>;
  moveSeat(from: string, to: string): void;
  cdpEndpoint(): string;
  close(): Promise<void>;
  kill(options?: { application?: boolean }): Promise<void>;
}

export interface EngineSeat {
  readonly key: string;
  /** What the person or the agent typed into this seat's pages and did not submit: which fields, never what they hold. */
  unsaved(): Promise<UnsavedInput[]>;
  activeTabId(): string | undefined;
  claimNewTabs(): () => void;
  state(): Promise<EngineState>;
  screenshot(): Promise<Uint8Array>;
  shotForModel(request: ShotRequest): Promise<Omit<ModelShot, "url">>;
  logs(): LogEntry[];
  evaluate(expression: string, limit: number): Promise<EvalOutcome>;
  watchFrames(listener: (frame: LiveFrame) => void, size?: "view" | { maxWidth: 480 | 1280 }): () => void;
  previewStill(): Promise<Uint8Array | undefined>;
  input(events: readonly AdmittedInput[]): Promise<void>;
  picker(): NativePicker | null;
  /** The field the page has focused, while it takes text; what the View's keyboard is for. */
  field(): EditableField | null;
  /** Where the text fields now in view are, for a View that must raise its keyboard inside the tap itself. */
  fields(): Promise<EditableField[]>;
  snapshot(limit: number): Promise<string>;
  elements(regions: readonly BrowserRegion[], limit: number): Promise<{ scroll: PageScroll; regions: PageElements[] }>;
  scroll(): Promise<PageScroll>;
  perform(action: BrowserAction, password?: PasswordSource, guard?: EffectGuard): Promise<PerformOutcome>;
  upload(request: UploadRequest, guard?: EffectGuard): Promise<PerformOutcome>;
  fill(selector: string, text: string, guard?: EffectGuard): Promise<void>;
  waitFor(condition: WaitCondition, timeoutMs: number, mask: (value: string) => string): Promise<boolean>;
  inspect(selector: string): Promise<ElementInspection | null>;
  hasElement(selector: string): Promise<boolean>;
  readField(selector: string): Promise<FieldRead>;
  readText(selector: string, limit: number): Promise<string | null>;
  readLabel(selector: string, limit: number): Promise<string | null>;
  linkHrefs(selector: string, limit: number): Promise<string[]>;
  openTab(url?: string, options?: OpenTabOptions, guard?: EffectGuard): Promise<TabRef>;
  tabs(): Promise<TabRef[]>;
  navigateTab(tabId: string, url: string, options: NavigateTabOptions, guard?: EffectGuard): Promise<TabRef>;
  setDialogPolicy(tabId: string, policy: DialogPolicy | undefined): void;
  setFrozen(tabId: string, frozen: boolean): Promise<void>;
  adoptTab(options?: { match?: string; preferVisible?: boolean }): Promise<TabRef>;
  activateTab(tabId: string, guard?: EffectGuard): Promise<void>;
  closeTab(tabId: string, guard?: EffectGuard): Promise<void>;
  resize(viewport: Viewport, scale: number, guard?: EffectGuard): Promise<void>;
}

export interface EngineOptions {
  /** Private user-data directory the driver owns: a saved profile's (protected by the runtime lock) or a throwaway browser's own. */
  profileDirectory: string;
  viewport: Viewport;
  /** The person's time zone and language, which the pages of a headless browser this driver launches report. */
  region?: ClientRegion;
  /** Undefined permits the engine's supported default; explicit values must be honored. */
  headless?: boolean;
  executablePath?: string;
  /** A throwaway agent browser (no profile; see `agent-browser.ts`). Never set for a saved profile, the View or the relay. */
  agent?: boolean;
  /** TESTS ONLY: extra Chrome arguments (a GPU-less Chrome, to see the software renderer masked). Not reachable from any tool input. */
  launchArgs?: readonly string[];
  relayUrl?: string;
  /**
   * A browser to attach to instead of launching one (a cell's `connected`, `spawned` or `relay` kind). Only with the `chrome-relay` engine. The driver
   * adopts a page the browser already has (`adoptTab`) rather than opening its own, and closing it disconnects and leaves the browser and its pages alone.
   */
  attach?: AttachTarget;
  /**
   * Release callback, NOT merely a disconnected notification. Call exactly when
   * owned profile resources are confirmed stopped, including failed initialization
   * before anything launched. A failed/unconfirmed shutdown MUST retain the lock.
   * Do not call this for a parent/foreign browser that this driver does not own.
   */
  onClosed(): void;
  onPageLoaded?(seat: string): void;
}

/** What the engine answers a dialog with, for a tab whose opener asked: every dialog accepted, or every dialog dismissed. */
export type DialogPolicy = "accept" | "dismiss";

/** How a tab is navigated: the lifecycle event to wait for, the budget, and an abort (a stalled page is stopped, never left loading). */
export interface NavigateTabOptions {
  waitUntil?: WaitUntil;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface OpenTabOptions extends NavigateTabOptions {
  /** The browser's launch tab, still blank and never handed out, is used instead of opening a second page. */
  reuseBlank?: boolean;
  dialogs?: DialogPolicy;
}
