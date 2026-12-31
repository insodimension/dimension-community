/**
 * Puppeteer engine driver — the `chromium` and `chrome-relay` engines.
 *
 * What lives here: launching / attaching and the ownership rules that go with
 * each, the tabs this browser owns, the document identity frames and
 * annotations are pinned to, the live screencast, and one native dispatch per
 * action. Frame storage, cropping and validation live in the runtime.
 *
 * Ownership rules, restated because they are the whole safety story:
 *  - `chromium` owns the Chrome it launched AND the persistent profile
 *    directory behind it — every page in it is one of our tabs. `onClosed`
 *    (the profile-lock release) is called only once that process is CONFIRMED
 *    gone — a timed-out or unconfirmed shutdown keeps the lock, because a lock
 *    claiming "free" while a Chrome may still be writing the user-data dir is
 *    how one profile ends up with two Chromes.
 *  - `chrome-relay` owns NOTHING of the human's browser except the tabs it
 *    opened and the pages those tabs open (task agents are refused on the
 *    relay). It never adopts a tab the human is looking at and never closes the
 *    browser — only its own tabs, then disconnects. For the relay the leased
 *    resource is the attachment itself, so a confirmed disconnect IS a
 *    confirmed release.
 *
 * browser_read's reader (`launchReader`) is separate from both: a headless
 * Chrome with no profile of ours (a throwaway user-data dir), one incognito
 * context per read, one tab, popups blocked, downloads denied, and every
 * request screened by the read policy before it is sent.
 *
 * Every page script executed here is a fixed compiled function from
 * `page-scripts.ts`. The one exception is `evaluate`: the runtime lets a
 * model's own JavaScript reach it on a throwaway browser only.
 */
import { type ChildProcess, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import puppeteer from "puppeteer-core";
import type { Browser, BrowserContext, CDPSession, ElementHandle, Frame, HTTPRequest, HTTPResponse, JSHandle, KeyInput, Page, Protocol, Target } from "puppeteer-core";
import { type BrowserAction, type BrowserApp, type BrowserRegion, type DialogType, type EditableField, type EffectGuard, type ElementInspection, type HandledDialog, type LogEntry, MAX_ELEMENT_ID_CHARS, MAX_ELEMENT_LABEL_CHARS, MAX_ELEMENT_TAG_CHARS, MAX_ELEMENTS_PER_REGION, MAX_EDITABLE_FIELDS, MAX_FIELD_HINT_CHARS, MAX_LOG_ENTRIES, MAX_PICKER_LABEL_CHARS, MAX_PICKER_OPTIONS, type ModelShot, type NativePicker, type PageElements, type PageScroll, type ShotRequest, type TabInfo, type UploadRequest, type Viewport } from "../contracts.js";
import { originOf } from "../address.js";
import { FaviconCache } from "../favicon.js";
import { MAX_FRAME_BYTES } from "../image.js";
import { ActionNotDispatched, BrowserRuntimeError, fail } from "../store.js";
import {
	ELEMENT_LABEL_SCRIPT,
	ELEMENT_TEXT_SCRIPT,
	ELEMENTS_IN_REGIONS_SCRIPT,
	SCROLL_SCRIPT,
	GEOMETRY_SCRIPT,
	FAVICON_HREF_SCRIPT,
	FOCUSED_FRAME_SCRIPT,
	FOCUSED_LEAF_SCRIPT,
	FRAME_INSET_SCRIPT,
	OPEN_PICKER_SCRIPT,
	EDITABLE_FIELDS_SCRIPT,
	UNSAVED_INPUT_SCRIPT,
	GRAPHICS_SCRIPT,
	INSPECT_SCRIPT,
	IS_PASSWORD_SCRIPT,
	INSERT_PASSWORD_SCRIPT,
	LINK_HREFS_SCRIPT,
	PAGE_TEXT_SCRIPT,
	READ_FIELD_SCRIPT,
	READ_PAGE_SCRIPT,
	SAVED_PASSWORD_TARGET_SCRIPT,
	SELECT_ALL_SCRIPT,
	READ_TEXT_SCRIPT,
	TYPE_TARGET_SCRIPT,
	EVAL_RESULT_SCRIPT,
	UA_HINTS_SCRIPT,
} from "./page-scripts.js";
import { LOOPBACK_EXCEPTIONS, watchPageLog } from "./page-log.js";
import { ToolError } from "../code/errors.js";
import { pickInCombobox, SELECT_TARGET_SCRIPT } from "../code/worker/combobox.js";
import { type AdmittedInput, inputCall, type PickInput } from "../input.js";
import { AGENT_IGNORED_DEFAULT_ARGS, type AgentShape, fitScreen, fitTargetEarly, maskedGraphics, READER_PRESENTS_AS_CHROME, type ScreenFit, shapeTargetEarly } from "./agent-browser.js";
import { agentPuppeteer } from "./agent-puppeteer.js";
import { type AttachTarget, BROWSER_PROTOCOL_TIMEOUT_MS, connectAttached, pickAttachedPage, relayTarget } from "./attach.js";
import { environmentLaunchArgs } from "./launch-env.js";
import { type HeadfulIdentity, headfulIdentity, identityPerBinary, NAVIGATOR_WEBDRIVER_OFF_SWITCH, type ReportedIdentity, type ResolvedBrowser, resolveBrowser, turnOffPasswordSaving, UA_HINTS, viewLaunchOptions, withTimeout } from "./launch.js";
import type { TabRef } from "../code/contracts.js";
import { ownedPids } from "../owned-pids.js";
import type { DialogPolicy, EngineDriver, EngineOptions, EngineSeat, EngineState, EvalOutcome, FieldRead, LiveFrame, NavigateTabOptions, OpenTabOptions, PageRead, PageReader, PasswordSource, PerformOutcome, ReadOutcome, ReadPolicy, UnsavedInput, WaitCondition } from "./types.js";
import type { ClientRegion } from "../host-session.js";

export const NOT_YOUR_TAB = "not_your_tab: a tab another chat opened is theirs to drive; each chat opens, activates and closes only its own tabs. Open one of yours with tab new ({\"kind\":\"tab\",\"op\":\"new\"}) and work there.";
export const NO_TAB_OF_YOURS = "no_tab_of_yours: you have no tab of your own in this browser; each chat works on its own tabs. Open one first with tab new ({\"kind\":\"tab\",\"op\":\"new\"}) or browser_open with a url.";

const NAVIGATE_TIMEOUT_MS = 30_000;
/** Child frames a snapshot lists controls for, depth first. */
const MAX_SNAPSHOT_FRAMES = 16;
/**
 * A selector aimed into a child frame: `@<ref> <css>`, where `ref` is the
 * frame's 1-based child-index path from the main frame plus `~` and a tag of
 * that frame's identity and origin (`@1~3fa92c0d`, `@1.2~…`), as the snapshot
 * names it. Any frame, cross-origin and out-of-process included. The tag is
 * what makes a ref safe to reuse: an index alone shifts when an earlier
 * sibling iframe goes away, and would then aim at a different site.
 */
const FRAME_SELECTOR = /^@(\d{1,3}(?:\.\d{1,3}){0,7})~([0-9a-f]{8})\s+([\s\S]+)$/;
/** Anything that looks like a frame ref, well-formed or not (a stale or hand-written one is refused, never run as CSS). */
const FRAME_REF_LIKE = /^@\d/;
const ACTION_TIMEOUT_MS = 15_000;
const LAUNCH_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 15_000;
/** After a kill, how long the browser process gets to be seen exiting before the kill itself is called unconfirmed. */
const KILL_CONFIRM_MS = 5_000;
/** What a hard stop of an attached browser gives the pages this driver opened itself to close before the connection is dropped. */
const KILL_TAB_CLOSE_MS = 1_000;
const FAVICON_SCRIPT_TIMEOUT_MS = 2_000;
const GEOMETRY_TIMEOUT_MS = 1_000;
const STILL_CAPTURE_TIMEOUT_MS = 2_000;
/** How long a freshly started screencast gets to deliver its first picture before one is captured: Chrome sends nothing for a page that is not changing. */
const FIRST_FRAME_WAIT_MS = 150;
const SCREENCAST_QUALITY = 70;
/** A batch of the human's input gets this long: a renderer stuck in a navigation never acknowledges, and the View must hear that. */
const INPUT_TIMEOUT_MS = 5_000;
const PICKER_READ_MS = 500;
const UNSAVED_READ_MS = 2_000;
const MAX_PICKER_FRAME_DEPTH = 8;
/** Input types a keyboard types nothing into. */
const TEXTLESS_INPUTS = ["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"];
/** Fields one page's unsaved input names, and the longest name: it goes into one sentence an agent reads. */
const MAX_UNSAVED_FIELDS = 5;
const MAX_UNSAVED_LABEL_CHARS = 40;
const PICKER_KEYS = { Home: 36, End: 35, ArrowUp: 38, ArrowDown: 40, Enter: 13 } as const;
type PickerKey = keyof typeof PICKER_KEYS;
/** A model's picture: the browser's own webp at this quality, its longest edge at most this many CSS px. */
const MODEL_SHOT_QUALITY = 70;
const MODEL_SHOT_EDGE = 1_024;
/** An eval step gets this long to run its script, plus a grace for a promise it awaits. */
const EVAL_TIMEOUT_MS = 10_000;
const EVAL_GROUP = "dimension-eval";
/** Dialogs kept per tab for the model, and the longest message kept (a page's own text: bounded, untrusted). */
const MAX_DIALOGS = 5;
const MAX_DIALOG_CHARS = 300;
/** After input that can navigate: how long a navigation gets to start, and how long to wait for it to commit and finish loading. */
const NAVIGATION_GRACE_MS = 100;
const SETTLE_MS = 1_500;
const SETTLE_POLL_MS = 20;
/** The error a read gets when the document under it is replaced by a navigation. */
const NAVIGATED_UNDER_READ = /Execution context was destroyed|Cannot find context|Inspected target navigated|Target closed|Session closed/i;

/** A Chrome this server launched has its own end (a saved profile's is closed by its owner, a throwaway's is killed by `killThrowaways`): it is owned until it exits, and the shutdown sweep of what cells left behind never takes it (owned-pids.ts). */
function own(browser: Browser): void {
	const chrome = browser.process();
	if (chrome?.pid !== undefined) chrome.once("exit", ownedPids.add(chrome.pid));
}

/** One process-wide cache: an origin's icon is the same whichever browser shows it. */
const FAVICONS = new FaviconCache();

/**
 * Launch flags for the profile we own. Beyond the usual first-run noise these
 * switch OFF everything that would phone home from an agent's browser:
 * background networking (component updates, variations/field trials, the
 * safebrowsing list fetch), profile sync, crash upload, domain reliability
 * beacons, link pings and Chrome's bundled default apps / component extensions
 * with background pages. `--metrics-recording-only` keeps UMA local and
 * upload-free. User-installed extensions in this profile are NOT disabled;
 * only Chrome's own default payload is. A page cannot see any of these, so a
 * throwaway agent browser keeps them too (agent-browser.ts, AGENT_IGNORED_DEFAULT_ARGS,
 * lists the switches it does drop).
 */
const CHROMIUM_ARGS = [
	"--no-first-run",
	"--no-default-browser-check",
	"--disable-features=Translate,OptimizationHints,MediaRouter,InterestFeedContentSuggestions",
	"--disable-background-networking",
	"--disable-component-update",
	"--disable-sync",
	"--disable-domain-reliability",
	"--disable-breakpad",
	"--disable-crash-reporter",
	"--disable-client-side-phishing-detection",
	"--disable-default-apps",
	"--disable-component-extensions-with-background-pages",
	"--metrics-recording-only",
	"--no-pings",
];

export type PuppeteerEngine = "chromium" | "chrome-relay";

/**
 * Build a driver for one of the two Chrome-backed engines.
 *
 * Rejects rather than returning a degraded driver: there is no fallback engine
 * and no half-open browser. On every rejection path the profile lease is either
 * released (nothing is running, or shutdown was confirmed) or deliberately
 * retained with an explanatory error — never released on a guess.
 */
export async function createPuppeteerDriver(engine: PuppeteerEngine, options: EngineOptions): Promise<EngineDriver> {
	let released = false;
	/** Idempotent: several confirmations of the same shutdown may race. */
	const release = (): void => {
		if (released) return;
		released = true;
		options.onClosed();
	};

	if (engine === "chrome-relay") return await attachBrowser(options.attach ?? relayTarget(options.relayUrl), options, release);
	return await launchChromium(options, release);
}

/**
 * Attach to a Chrome somebody else owns.
 *
 * The `chrome-relay` engine (no `options.attach`) opens OUR OWN blank tab: the tab the human is looking at is never adopted, inspected or
 * navigated — `newPage()` is where every tab this driver owns begins. A cell's kind (`options.attach`: connected, spawned or the relay it asked
 * for by name) is the other way round, as OMP's is: the page the person is on is adopted as it is (`pickAttachedPage`), because driving that
 * page is the point. Adopted pages are marked `foreign`: they are not resized, kept rendering, or ever closed by this driver.
 */
async function attachBrowser(target: AttachTarget, options: EngineOptions, release: () => void): Promise<EngineDriver> {
	let browser: Browser | undefined;
	let page: Page | undefined;
	let created = false;
	try {
		browser = await connectAttached(target);
		if (options.attach) {
			// Only a browser a person is using has a page "in front"; an application the pack started gets its first usable page in CDP order, as in OMP.
			page = await pickAttachedPage(browser, { preferVisible: target.kind !== "spawned" });
		} else {
			page = await browser.newPage();
			created = true;
		}
		const tab = await prepareTab(page, options.viewport, 1, undefined, !created);
		if (!created) tab.foreign = true;
		return new PuppeteerDriver({ browser, tabs: [tab], viewport: options.viewport, ownsBrowser: false, release, app: null, ...(target.terminate ? { terminate: target.terminate } : {}), ...(options.attach ? { attached: true } : {}) });
	} catch (err) {
		// Roll back exactly what we created. Disconnecting ends the lease, which
		// is the only resource an attach engine holds — so the release here is
		// confirmed, not assumed. The human's browser, and any page of theirs, is never closed.
		if (created && page && !page.isClosed()) await page.close().catch(() => undefined);
		if (browser) await browser.disconnect().catch(() => undefined);
		release();
		throw err;
	}
}

/** The probe's page: loopback is a secure context (`userAgentData` needs one); the request is answered in-browser and never sent. */
const PROBE_URL = "http://127.0.0.1/";

/** What a running browser reports about itself: read on a loopback page (a secure context, which `userAgentData` needs) that is answered in the browser and never sent. */
async function readIdentity(browser: Browser): Promise<ReportedIdentity> {
	const page = (await browser.pages())[0] ?? (await browser.newPage());
	await page.setRequestInterception(true);
	page.on("request", (request) => void request.respond({ status: 200, contentType: "text/html", body: "" }).catch(() => undefined));
	await page.goto(PROBE_URL, { timeout: NAVIGATE_TIMEOUT_MS });
	const graphics = await page.evaluate(GRAPHICS_SCRIPT);
	return { userAgent: await browser.userAgent(), ...(graphics === undefined ? {} : { graphics }), hints: await page.evaluate(UA_HINTS_SCRIPT, [...UA_HINTS]) };
}

/**
 * Headful identity per browser binary, read from that binary: a throwaway
 * headless launch (no profile of ours) reports its User-Agent and client
 * hints, and `headfulIdentity` takes the headless token out.
 */
const binaryIdentities = identityPerBinary({
	stamp: (executablePath) => statSync(executablePath).mtimeMs,
	closeTimeoutMs: CLOSE_TIMEOUT_MS,
	async launch(executablePath, launchArgs) {
		// The same sandbox switches as the launch it is for: as a Linux root user Chrome refuses to start without them, and a probe that cannot start fails the open before it launches.
		const probe = await puppeteer.launch({ executablePath, headless: true, timeout: LAUNCH_TIMEOUT_MS, protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS, args: [...CHROMIUM_ARGS, ...environmentLaunchArgs({}), ...launchArgs] });
		own(probe);
		return {
			read: () => readIdentity(probe),
			close: () => probe.close(),
			kill: () => void probe.process()?.kill("SIGKILL"),
		};
	},
});

/**
 * Give every target of a headless View the binary's headful identity: pages,
 * popups, out-of-process frames, and dedicated, shared and service workers,
 * existing and future. The `--user-agent` switch blanks the high-entropy
 * client hints; `Emulation.setUserAgentOverride` with the binary's own
 * metadata restores them. Auto-attach holds each new target before it runs;
 * the override, the nested auto-attach and the release are sent in that order
 * on the target's own session, so nothing leaves before its override, and a
 * paused target is always released (a service worker answers only once it
 * runs, so nothing waits on a reply before the release). For an agent browser
 * `shape` is sent in the same breath, so a popup, a new tab, a frame or a
 * worker starts its first document already shaped (`shapeTargetEarly`). In any
 * headless browser `fit` gives each new page the screen that fits it before it
 * runs (`fitTargetEarly`).
 */
async function presentAsHeadful(browser: Browser, identity: HeadfulIdentity, shape?: AgentShape, fit?: ScreenFit, region: ClientRegion = {}): Promise<void> {
	const root = await attachTo(browser.target());
	const connection = root.connection();
	if (!connection) fail("launch_failed", "the browser's DevTools connection is gone");
	const { timeZone, locale } = region;
	const override = {
		userAgent: identity.userAgent,
		userAgentMetadata: identity.metadata,
		// `navigator.languages` and the Accept-Language header, as a Chrome set to that language sends them.
		...(locale === undefined ? {} : { acceptLanguage: [...new Set([locale, locale.split("-")[0]])].join(",") }),
	};
	const autoAttach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
	const adopting = new Set<Promise<unknown>>();
	const watch = (session: CDPSession): void => {
		session.on("Target.attachedToTarget", ({ sessionId, targetInfo, waitingForDebugger }: Protocol.Target.AttachedToTargetEvent) => {
			const child = connection.session(sessionId);
			if (!child) return;
			// A DevTools-attached service worker is never stopped when idle (the
			// reason puppeteer itself detaches from them), so it is let go once
			// released, as the user's Chrome would stop it.
			const serviceWorker = targetInfo.type === "service_worker";
			if (!serviceWorker) watch(child);
			const sent: Promise<unknown>[] = [child.send("Emulation.setUserAgentOverride", override)];
			if (!serviceWorker) sent.push(child.send("Target.setAutoAttach", autoAttach));
			// One process answers these once: a second target in it is refused and already has them.
			if (timeZone !== undefined) sent.push(child.send("Emulation.setTimezoneOverride", { timezoneId: timeZone }));
			if (locale !== undefined) sent.push(child.send("Emulation.setLocaleOverride", { locale }));
			sent.push(...(shape ? shapeTargetEarly(child, targetInfo.type, shape, fit) : fitTargetEarly(child, targetInfo.type, fit)));
			if (waitingForDebugger) sent.push(child.send("Runtime.runIfWaitingForDebugger"));
			const adopted = Promise.allSettled(sent).then(async () => {
				if (serviceWorker) await session.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
			});
			adopting.add(adopted);
			void adopted.then(() => adopting.delete(adopted));
		});
	};
	watch(root);
	await root.send("Target.setAutoAttach", autoAttach);
	// The targets already open (the first tab) carry the identity before any use.
	await withTimeout(Promise.all(adopting), ACTION_TIMEOUT_MS, "identity for the open tabs");
}

/**
 * How an agent browser's targets are shaped: the GPU it reports instead of a
 * software renderer (only when the binary renders in software here; undefined
 * when it has a GPU, or nothing was read).
 */
function agentShape(identity: HeadfulIdentity | undefined): AgentShape {
	return { early: identity !== undefined, graphics: identity?.softwareGraphics ? maskedGraphics(identity.metadata.platform) : undefined };
}

/** Launch the user's browser (launch.ts decides which, and how) on the profile directory this driver owns. */
async function launchChromium(options: EngineOptions, release: () => void): Promise<EngineDriver> {
	const userDataDir = options.profileDirectory;
	const headless = options.headless ?? true;
	const agent = options.agent === true;
	const launchArgs = options.launchArgs ?? [];
	let browser: Browser;
	let resolved: ResolvedBrowser;
	let identity: HeadfulIdentity | undefined;
	try {
		resolved = await resolveBrowser(options.executablePath);
		identity = headless ? await binaryIdentities.of(resolved.executablePath, launchArgs) : undefined;
		mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
		turnOffPasswordSaving(userDataDir);
		// The View and a saved profile are driven by the stock library; a throwaway agent browser by the patched copy (agent-puppeteer.ts).
		const driver = agent ? await agentPuppeteer() : puppeteer;
		browser = await driver.launch(viewLaunchOptions({
			browser: resolved, userDataDir, headless, args: [...CHROMIUM_ARGS, ...environmentLaunchArgs(), ...launchArgs], agent, timeout: LAUNCH_TIMEOUT_MS,
			...(identity ? { userAgent: identity.userAgent } : {}),
		}));
		console.error(`[browser] launched ${resolved.app} (${resolved.executablePath})${headless ? ", headless" : ""} on ${userDataDir}`);
	} catch (err) {
		// Nothing of ours is running: puppeteer kills a partially started Chrome
		// before rejecting, so the profile directory has no live writer.
		release();
		throw err;
	}

	// Process-exit handling goes in the moment the launch succeeds, BEFORE any
	// further setup can fail: a Chrome that dies inside the setup window is a
	// confirmed release, and without this listener that confirmation is lost and
	// the profile stays locked forever.
	browser.process()?.once("exit", release);
	own(browser);

	let shape: AgentShape | undefined;
	// A headless browser has no window or screen of its own: its pages get ones that fit (agent-browser.ts `fitScreen`), a saved profile's as well as an agent's.
	const screen: ScreenFit | undefined = headless ? { viewport: options.viewport, scale: 1 } : undefined;
	try {
		if (identity) {
			// An update the stamp missed shows as a version the identity does not
			// name: it is probed again, once, and the fresh identity is presented.
			// Only `--user-agent`, fixed at launch, keeps the old string until reopen.
			const running = (await browser.version()).split("/").pop() ?? "";
			identity = await binaryIdentities.confirm(resolved.executablePath, identity, running, launchArgs);
		}
		shape = agent ? agentShape(identity) : undefined;
		if (identity) await presentAsHeadful(browser, identity, shape, screen, options.region);
		const pages = await browser.pages();
		if (pages.length === 0) pages.push(await browser.newPage());
		const tabs: Tab[] = [];
		for (const page of pages) tabs.push(await prepareTab(page, options.viewport, 1, undefined, false, shape, screen));
		return new PuppeteerDriver({ browser, tabs, viewport: options.viewport, ownsBrowser: true, release, app: resolved.app, ...(shape ? { agent: shape } : {}), ...(screen ? { screen } : {}), ...(options.onPageLoaded ? { onPageLoaded: options.onPageLoaded } : {}) });
	} catch (err) {
		try {
			// `browser.close()` resolves once the process is gone; only then is the
			// profile actually free.
			await withTimeout(browser.close(), CLOSE_TIMEOUT_MS, "failed-launch cleanup");
			release();
		} catch (cleanupError) {
			if (hasExited(browser)) release();
			else {
				fail(
					"launch_cleanup_failed",
					`browser initialization failed (${describe(err)}), and shutdown is unconfirmed (${describe(cleanupError)}). ` +
						`The profile lease for ${userDataDir} is deliberately retained while that process may still be alive.`,
				);
			}
		}
		throw err;
	}
}

/**
 * While a cross-process navigation commits, the page's CDP session is briefly
 * detached ("Not attached to an active page", "Target closed" on the swapped
 * renderer). Reads have no effect, so they are retried across that window.
 */
const READ_RETRY_DELAYS_MS = [25, 50, 100, 200, 400, 800];

// ---------------------------------------------------------------------------
// browser_read's reader
// ---------------------------------------------------------------------------

/** The reader's page size; nobody watches it, it only has to lay the page out like a desktop. */
const READER_VIEWPORT: Viewport = { width: 1_280, height: 800 };
/** Visible iframes the read script reports; enough for any page's challenge widget. */
const MAX_READ_FRAMES = 500;

/**
 * Launch browser_read's headless reader. It has NO profile: puppeteer gives it
 * a throwaway user-data dir, deleted on close, and every read runs in its own
 * incognito context besides. Chrome's popup blocker stays ON (puppeteer turns
 * it off by default), so a page's `window.open` or popunder never opens a tab
 * or sends a request.
 *
 * It is STOCK puppeteer, exactly as before agent browsers were shaped, unless
 * `READER_PRESENTS_AS_CHROME` (agent-browser.ts) is on: OMP has no reader, so
 * the owner's parity ruling does not reach it, and shaping it waits on his yes
 * (doc 77 §12). `presentAsChrome` is that constant, overridable so a test can
 * launch both.
 */
export async function launchReader(options: { executablePath?: string; launchArgs?: readonly string[]; presentAsChrome?: boolean }): Promise<PageReader> {
	const launchArgs = options.launchArgs ?? [];
	if (options.presentAsChrome ?? READER_PRESENTS_AS_CHROME) return await launchShapedReader(options.executablePath ?? (await puppeteer.executablePath("chrome")), launchArgs);
	const browser = await puppeteer.launch({
		headless: true,
		timeout: LAUNCH_TIMEOUT_MS,
		defaultViewport: READER_VIEWPORT,
		...(options.executablePath ? { executablePath: options.executablePath } : { channel: "chrome" as const }),
		protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		args: [...CHROMIUM_ARGS, ...environmentLaunchArgs({}), ...launchArgs],
		ignoreDefaultArgs: ["--disable-popup-blocking"],
	});
	own(browser);
	return new PuppeteerReader(browser);
}

/**
 * The reader as an agent browser in every sense `agent-browser.ts` names: the binary's own headful identity, no
 * `navigator.webdriver`, a screen that fits, driven by the patched library. Only `launchReader` with the switch on.
 */
async function launchShapedReader(executablePath: string, launchArgs: readonly string[]): Promise<PageReader> {
	const browser = await (await agentPuppeteer()).launch({
		headless: true,
		timeout: LAUNCH_TIMEOUT_MS,
		defaultViewport: READER_VIEWPORT,
		executablePath,
		protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		args: [...CHROMIUM_ARGS, ...environmentLaunchArgs({}), ...launchArgs, NAVIGATOR_WEBDRIVER_OFF_SWITCH],
		// The reader also keeps Chrome's popup blocker ON (puppeteer turns it off by default): see AGENT_IGNORED_DEFAULT_ARGS.
		ignoreDefaultArgs: [...AGENT_IGNORED_DEFAULT_ARGS],
	});
	own(browser);
	try {
		// The identity comes from this browser itself when no other browser of the binary has been read: a probe launch in front of the first read would cost a second Chrome start.
		const running = (await browser.version()).split("/").pop() ?? "";
		const known = binaryIdentities.known(executablePath, launchArgs);
		let identity = known ? await known.catch(() => undefined) : undefined;
		if (!identity) identity = headfulIdentity(await readIdentity(browser));
		identity = await binaryIdentities.confirm(executablePath, identity, running, launchArgs);
		binaryIdentities.learn(executablePath, identity, launchArgs);
		const screen: ScreenFit = { viewport: READER_VIEWPORT, scale: 1 };
		await presentAsHeadful(browser, identity, agentShape(identity), screen);
		return new PuppeteerReader(browser, screen);
	} catch (err) {
		await withTimeout(browser.close(), CLOSE_TIMEOUT_MS, "failed reader launch cleanup").catch(() => undefined);
		throw err;
	}
}

class PuppeteerReader implements PageReader {
	readonly #browser: Browser;
	readonly #screen: ScreenFit | undefined;
	/** Set once closing starts, or when a read could not dispose of its context. */
	#spent = false;

	constructor(browser: Browser, screen?: ScreenFit) {
		this.#browser = browser;
		this.#screen = screen;
	}

	get usable(): boolean {
		return !this.#spent && this.#browser.connected;
	}

	async read(url: string, limit: number, timeoutMs: number, policy: ReadPolicy, signal?: AbortSignal): Promise<ReadOutcome> {
		// Nothing a page serves is written to disk. Said on the browser's own connection: two reads that each open and close a session on the browser at once make puppeteer lose the browser's target for good.
		const context = await this.#browser.createBrowserContext({ downloadBehavior: { policy: "deny" } });
		try {
			return await this.#readIn(context, url, limit, timeoutMs, policy, signal);
		} finally {
			// A context that will not close may still hold a page and its cookies:
			// retire the whole browser rather than read beside it.
			await withTimeout(context.close(), CLOSE_TIMEOUT_MS, "reader context close").catch(() => {
				this.#spent = true;
			});
		}
	}

	async #readIn(context: BrowserContext, url: string, limit: number, timeoutMs: number, policy: ReadPolicy, signal: AbortSignal | undefined): Promise<ReadOutcome> {
		// One tab: any other page in the context (a popup the blocker let
		// through) is closed the moment it appears.
		let primary: Target | undefined;
		context.on("targetcreated", (target: Target) => {
			if (primary === undefined || target === primary || target.type() !== "page") return;
			void target.page().then((page) => page?.close()).catch(() => undefined);
		});
		const page = await context.newPage();
		primary = page.target();
		// The session stays attached: a session's emulation is undone when it detaches. It goes with the page when the context closes.
		if (this.#screen) await fitScreen(await attachTo(page.target()), this.#screen.viewport, this.#screen.scale);

		// Set from event handlers; the cast keeps TypeScript from narrowing it to `null` here.
		let refusal = null as { url: string; reason: string } | null;
		const isMainNavigation = (request: HTTPRequest): boolean => {
			const frame = request.frame();
			return request.isNavigationRequest() && frame !== null && frame.parentFrame() === null;
		};
		await page.setRequestInterception(true);
		page.on("request", (request) => {
			const target = request.url();
			const check = request.isNavigationRequest() ? policy.navigation(target) : policy.subresource(target);
			void check
				.then(async (reason) => {
					if (reason === null) return await request.continue();
					if (isMainNavigation(request)) refusal ??= { url: target, reason };
					await request.abort("blockedbyclient");
				})
				.catch(() => undefined);
		});
		// The address Chrome actually connected to: a DNS answer that changed
		// after the policy's lookup (rebinding) is refused here, before any text
		// is returned.
		page.on("response", (response) => {
			if (!isMainNavigation(response.request())) return;
			const ip = response.remoteAddress().ip;
			const reason = ip ? policy.connected(response.url(), ip) : null;
			if (reason !== null) refusal ??= { url: response.url(), reason };
		});

		// puppeteer only listens for the abort: one that came during the setup above would leave the page loading until its timeout.
		signal?.throwIfAborted();
		let response: HTTPResponse | null;
		try {
			response = await page.goto(url, { waitUntil: "load", timeout: timeoutMs, ...(signal === undefined ? {} : { signal }) });
		} catch (err) {
			if (refusal) return { kind: "refused", ...refusal };
			if (isTimeout(err)) return { kind: "timeout" };
			throw err;
		}
		const seen = await withTimeout(settledRead(page, limit), ACTION_TIMEOUT_MS, "read");
		// A script navigation after `load` that the policy refused still refuses the read.
		if (refusal) return { kind: "refused", ...refusal };
		return { kind: "read", page: { httpStatus: response?.status() ?? null, url: page.url(), ...seen } };
	}

	async close(): Promise<void> {
		this.#spent = true;
		try {
			await withTimeout(this.#browser.close(), CLOSE_TIMEOUT_MS, "reader close");
		} catch (err) {
			if (!hasExited(this.#browser)) fail("close_failed", `the reader browser did not shut down (${describe(err)})`);
		}
	}
}

/**
 * The read script, retried across a navigation's detach window: a redirect
 * right after `load` (a script sending the reader to a sign-in page) swaps the
 * document under it. Reading has no effect, so re-reading is safe.
 */
async function settledRead(page: Page, limit: number): Promise<Omit<PageRead, "httpStatus" | "url">> {
	for (const delay of READ_RETRY_DELAYS_MS) {
		try {
			return await page.evaluate(READ_PAGE_SCRIPT, limit, MAX_READ_FRAMES);
		} catch {
			await sleep(delay);
		}
	}
	return await page.evaluate(READ_PAGE_SCRIPT, limit, MAX_READ_FRAMES);
}

interface Geometry {
	viewport: Viewport;
	scale: number;
}

/**
 * One page tab. `cdp` is a private session on the tab's target. The main
 * frame's id — the target id — is the tab id. `documentId` is the main frame's
 * `loaderId`, fresh for every committed document (including a reload and a
 * same-URL navigation): read once from `Page.getFrameTree`, then kept current
 * by `Page.frameNavigated`, so reading it never waits on a renderer that is
 * mid-navigation.
 */
interface Tab {
	id: string;
	documentId: string;
	page: Page;
	target: Target;
	cdp: CDPSession;
	loading: boolean;
	/** Counts every navigation this tab started or was asked to start; a change means one is under way. */
	navSeq: number;
	/** Every dialog this tab's page (or an iframe of it) opened, as answered. */
	dialogs: DialogLog;
	/** What went wrong on this page, newest last (bounded); `LogEntry.n` is the driver's, so it orders across tabs. */
	log: LogEntry[];
	/** The person's own page, adopted as it was (an attach engine's `adoptTab`): never resized, never kept rendering by us, never closed by this driver. */
	foreign?: boolean;
	measured?: Geometry;
	/** The one renderer measurement in flight, shared by every reader that asks while it runs. */
	measuring?: Promise<Geometry | undefined>;
	/** The capture or resize now under way: they take turns (`#inTurn`). */
	turn?: Promise<unknown>;
	seat: Seat | undefined;
}

/** The last MAX_DIALOGS dialogs answered, oldest first; `seq` counts them since the tab began. */
interface DialogLog {
	entries: Array<HandledDialog & { seq: number }>;
	seq: number;
	/** How this tab answers its dialogs when its opener asked for one way (`setDialogPolicy`); unset: alert and beforeunload accepted, confirm and prompt dismissed. */
	policy?: DialogPolicy;
	/** The page is the person's: dialogs are recorded, and answered only once a policy is set (`setDialogPolicy`). */
	observeOnly?: boolean;
}

/** A session that already answers its page's dialogs. */
interface Guarded {
	cdp: CDPSession;
	dialogs: DialogLog;
}

async function prepareTab(page: Page, viewport: Viewport, scale = 1, early?: Guarded, foreign = false, agent?: AgentShape, screen?: ScreenFit): Promise<Tab> {
	const { cdp, dialogs } = early ?? (await guardPage(await attachTo(page.target()), foreign));
	const tab: Tab = { id: "", documentId: "", page, target: page.target(), cdp, loading: false, navSeq: 0, dialogs, log: [], seat: undefined };
	// Subscribed before the first read: a commit racing setup is never missed.
	cdp.on("Page.frameNavigated", ({ frame }) => {
		if (frame.parentId === undefined) tab.documentId = frame.loaderId;
	});
	try {
		// The person's own page is left as it is: no viewport override and no focus emulation (it is the one they are looking at).
		if (!foreign) {
			await page.setViewport({ ...viewport, deviceScaleFactor: scale });
			if (screen) await fitScreen(cdp, viewport, scale);
			if (agent && !agent.early) await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: LOOPBACK_EXCEPTIONS });
			// A tab behind another (a background tab) is not rendered, and puppeteer's element clicks wait on rendering.
			// Focus emulation keeps our tabs rendering without stealing the window.
			await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
		}
		const { frameTree } = await cdp.send("Page.getFrameTree");
		// Responses and events share one ordered session: this is at least as
		// new as any event already handled, and later events override it.
		tab.id = frameTree.frame.id;
		tab.documentId = frameTree.frame.loaderId;
		if (!tab.documentId) fail("no_document", "the tab did not report a document identity; it may be closing");
		return tab;
	} catch (err) {
		await cdp.detach().catch(() => undefined);
		throw err;
	}
}

/**
 * Start answering a page's dialogs on `cdp`, before anything else runs on the
 * target — for a popup, before puppeteer even initialises its page, which an
 * open dialog would block for good.
 */
async function guardPage(cdp: CDPSession, foreign = false): Promise<Guarded> {
	// The person's own page is not answered for: a dialog on it waits for them, or for the cell's own `dialogs` policy, as OMP's worker leaves it.
	const dialogs: DialogLog = { entries: [], seq: 0, ...(foreign ? { observeOnly: true } : {}) };
	answerDialogs(cdp, dialogs);
	try {
		await cdp.send("Page.enable");
	} catch (err) {
		await cdp.detach().catch(() => undefined);
		throw err;
	}
	return { cdp, dialogs };
}

/**
 * An open JavaScript dialog freezes its page: every command to it waits for
 * an answer, so one unanswered `alert()` hangs the browser for good. Each is
 * answered the moment it opens, whoever caused it (the model's action, a
 * task agent driving the tab, the page itself, an iframe of it, cross-origin
 * ones included: Chrome delivers their dialogs to the page's own session): alert and
 * beforeunload are accepted (leaving is the point of a beforeunload), confirm
 * and prompt are dismissed. The outcome is recorded from Chrome's own "closed"
 * event, so it is true even when another client answered first.
 */
function answerDialogs(cdp: CDPSession, log: DialogLog): void {
	let open: { type: DialogType; message: string } | undefined;
	cdp.on("Page.javascriptDialogOpening", (event) => {
		open = { type: event.type, message: event.message.slice(0, MAX_DIALOG_CHARS) };
		if (log.observeOnly === true && log.policy === undefined) return;
		const accept = log.policy === undefined ? event.type === "alert" || event.type === "beforeunload" : log.policy === "accept";
		void cdp.send("Page.handleJavaScriptDialog", { accept }).catch(() => undefined);
	});
	cdp.on("Page.javascriptDialogClosed", (event) => {
		if (!open) return;
		log.entries.push({ seq: ++log.seq, type: open.type, message: open.message, handled: event.result ? "accepted" : "dismissed" });
		if (log.entries.length > MAX_DIALOGS) log.entries.shift();
		open = undefined;
	});
}

/** The live screencast of one tab: the page size it was started at and its newest picture. */
interface Screencast {
	tab: Tab;
	viewport: Viewport;
	frame: LiveFrame | null;
	onFrame: (event: Protocol.Page.ScreencastFrameEvent) => void;
	windowKey?: string;
	/** The picture size Chrome was asked to cast at (it downscales anything larger); the View cast only. */
	bounds?: { readonly width: number; readonly height: number };
	/** The cast began on a size measured for it, not on one cached across a load: its first picture needs no measurement. */
	fresh?: boolean;
	/** A still is being taken for it (`#still`). */
	stilling?: boolean;
}
/** Private, picture-only cast on its own CDP session; never changes the page or the View cast. */
interface CardCast extends Screencast {
	cdp: CDPSession;
	width: 480 | 1280;
}

type FrameListener = (frame: LiveFrame) => void;

/** What a page has focused that the View answers with a control of its own. */
type PageFocus = { picker: NativePicker } | { field: EditableField };

interface Seat {
	key: string;
	active: Tab | undefined;
	viewport: Viewport;
	scale: number;
	dropped: boolean;
	readonly watchers: Set<FrameListener>;
	cast: Screencast | undefined;
	castChain: Promise<void>;
	readonly cardWatchers: Map<480 | 1280, Set<FrameListener>>;
	readonly cardCasts: Map<480 | 1280, CardCast>;
	readonly cardChains: Map<480 | 1280, Promise<void>>;
	readonly cardRestartDirty: Set<480 | 1280>;
	/** What the active page had focused when it was last read. */
	shown: { tab: Tab; focus: PageFocus } | null;
	pickerRead: Promise<void> | undefined;
	pickerStale: boolean;
	readonly page: EngineSeat;
}

interface DriverParts {
	browser: Browser;
	/** At least one; the first becomes the active tab. */
	tabs: Tab[];
	viewport: Viewport;
	ownsBrowser: boolean;
	release: () => void;
	app: BrowserApp | null;
	/** Set for a throwaway agent browser: how each of its pages is shaped (agent-browser.ts). */
	agent?: AgentShape;
	/** Set for a headless browser: the screen and window its pages are fitted to, kept current as the viewport changes (agent-browser.ts `ScreenFit`). */
	screen?: ScreenFit;
	/** `AttachTarget.terminate`: what `kill` ends beyond closing (an attached application the pack started). */
	terminate?: () => Promise<void>;
	/** A cell's attach target: every page of this browser is the person's (a popup of one included), never resized, raised or answered for. */
	attached?: boolean;
	/** See `EngineOptions.onPageLoaded`. */
	onPageLoaded?: (seat: string) => void;
}

/** An action that did nothing beyond itself. */
const NONE: PerformOutcome = Object.freeze({});

const attaching = new WeakMap<Target, Promise<unknown>>();

/** A session of our own on `target`, one at a time per target: puppeteer takes the second of two attached at once for its own, and forgets the target when that session is detached. */
function attachTo(target: Target): Promise<CDPSession> {
	const next = (attaching.get(target) ?? Promise.resolve()).then(() => target.createCDPSession());
	attaching.set(target, next.catch(() => undefined));
	return next;
}

/** The id a code worker adopts the tab by: the page's own target id (the main frame's id is the same string, which is why `Tab.id` can stand in). */
function targetIdOf(tab: Tab): string {
	const raw = tab.target as unknown as { _targetId?: unknown };
	return typeof raw._targetId === "string" ? raw._targetId : tab.id;
}

/** How long a freeze or thaw gets: a page that will not change lifecycle state must not hold a cell up. */
const FREEZE_TIMEOUT_MS = 3_000;

class PuppeteerDriver implements EngineDriver {
	readonly app: BrowserApp | null;
	readonly #browser: Browser;
	readonly #tabs: Tab[] = [];
	readonly #seats = new Map<string, Seat>();
	readonly #taskClaims = new Map<symbol, Seat>();
	#launchTabs: Tab[] | undefined;
	#keepAlive: Tab | undefined;
	readonly #adopting = new Map<Target, Promise<Tab | undefined>>();
	readonly #viewport: Viewport;
	readonly #ownsBrowser: boolean;
	readonly #agent: AgentShape | undefined;
	readonly #screen: ScreenFit | undefined;
	readonly #terminate: (() => Promise<void>) | undefined;
	readonly #attached: boolean;
	readonly #release: () => void;
	readonly #onPageLoaded: ((seat: string) => void) | undefined;
	readonly #onTargetCreated: (target: Target) => void;
	readonly #onDisconnected: () => void;
	#frameSeq = 0;
	#logSeq = 0;
	#closed = false;
	#closing: Promise<void> | undefined;
	/** The launch tab while it is still blank and has not been handed to a code worker (`openTab` with `reuseBlank`); then undefined. */
	#fresh: Tab | undefined;
	#opensInFlight = 0;
	#tabStripTail: Promise<unknown> = Promise.resolve();
	readonly #deferredOpenTargets = new Set<Target>();

	/** Exact IDs we created but could not yet register or confirm reclaimed. */
	readonly #unregisteredOwnedTargets = new Set<string>();
	/** Retained tabs whose initial viewport/focus setup was interrupted. */
	readonly #pendingNativeTabSetup = new Set<Tab>();
	/** One read in flight per tab: a renderer that cannot answer keeps its own, and is not asked again until it does. */
	readonly #focusProbes = new WeakMap<Tab, Promise<PageFocus | null>>();
	readonly #fieldReads = new WeakMap<Tab, Promise<EditableField[]>>();

	constructor(parts: DriverParts) {
		this.#browser = parts.browser;
		this.app = parts.app;
		this.#viewport = parts.viewport;
		this.#ownsBrowser = parts.ownsBrowser;
		this.#agent = parts.agent;
		this.#screen = parts.screen;
		this.#terminate = parts.terminate;
		this.#attached = parts.attached === true;
		this.#release = parts.release;
		this.#onPageLoaded = parts.onPageLoaded;
		const first = parts.tabs[0];
		if (!first) fail("no_tab", "the browser has no page tab");
		if (parts.tabs.length === 1) this.#fresh = first;
		this.#launchTabs = [...parts.tabs];
		for (const tab of parts.tabs) {
			this.#tabs.push(tab);
			this.#adopting.set(tab.target, Promise.resolve(tab));
			this.#wire(tab);
		}
		this.#onTargetCreated = (target: Target): void => {
			if (target.type() !== "page") return;
			if (this.#opensInFlight > 0) {
				this.#deferredOpenTargets.add(target);
				return;
			}
			if (this.#closed || !this.#owns(target)) return;
			void this.#adoptUnclaimed(target).catch(() => undefined);
		};
		this.#onDisconnected = (): void => {
			if (this.#ownsBrowser) {
				// A dropped transport is NOT proof the process died, so this goes
				// through the normal confirmed shutdown rather than releasing.
				if (!this.#closed) void this.close().catch((err) => console.error("Owned browser cleanup failed:", err));
				return;
			}
			// Relay: the attachment IS the leased resource, and it is now provably
			// gone. Nothing of the human's browser was ever ours to close.
			this.#closed = true;
			this.#release();
		};
		parts.browser.on("targetcreated", this.#onTargetCreated);
		parts.browser.on("disconnected", this.#onDisconnected);
		// The person's own page is already where they left it: it is not raised.
		if (!first.foreign) void first.page.bringToFront().catch(() => undefined);
	}

	seat(key: string): EngineSeat {
		this.#assertOpen();
		return (this.#seats.get(key) ?? this.#makeSeat(key)).page;
	}

	ownerOf(tabId: string): string | undefined {
		return this.#tabs.find((tab) => tab.id === tabId)?.seat?.key;
	}

	async dropSeat(key: string): Promise<void> {
		const seat = this.#seats.get(key);
		if (seat === undefined || this.#closed) return;
		seat.dropped = true;
		this.#seats.delete(key);
		for (const [claim, holder] of this.#taskClaims) if (holder === seat) this.#taskClaims.delete(claim);
		await this.#silence(seat);
		await this.#inTabStripOrder(async () => {
			const leaving = this.#tabsOf(seat);
			if (leaving.length === 0 || this.#closed) return;
			const keepsBrowser = this.#tabs.some((tab) => tab.seat !== seat && !tab.foreign);
			if (!keepsBrowser && (this.#ownsBrowser || leaving.some((tab) => !tab.foreign))) await this.#openKeepAlive();
			await Promise.all(leaving.map(async (tab) => {
				if (tab.foreign) this.#forget(tab);
				else await tab.page.close().catch(() => undefined);
			}));
		});
	}

	moveSeat(from: string, to: string): void {
		const seat = this.#seats.get(from);
		if (seat === undefined || this.#closed || from === to) return;
		this.#seats.delete(from);
		const into = this.#seats.get(to);
		if (into === undefined) {
			seat.key = to;
			this.#seats.set(to, seat);
			return;
		}
		seat.dropped = true;
		for (const [claim, holder] of this.#taskClaims) if (holder === seat) this.#taskClaims.set(claim, into);
		const moving = this.#tabsOf(seat);
		for (const tab of moving) {
			tab.seat = into;
			if (!tab.foreign && (seat.viewport.width !== into.viewport.width || seat.viewport.height !== into.viewport.height || seat.scale !== into.scale)) {
				void this.#fit(tab, into.viewport, into.scale).catch(() => undefined);
			}
		}
		const shown = seat.active;
		void this.#silence(seat);
		if (into.active === undefined && shown !== undefined && moving.includes(shown)) void this.#activate(into, shown).catch(() => undefined);
	}

	#makeSeat(key: string): Seat {
		const seat: Seat = {
			key,
			active: undefined,
			viewport: this.#viewport,
			scale: 1,
			dropped: false,
			watchers: new Set(),
			cast: undefined,
			castChain: Promise.resolve(),
			cardWatchers: new Map(),
			cardCasts: new Map(),
			cardChains: new Map(),
			cardRestartDirty: new Set(),
			shown: null,
			pickerRead: undefined,
			pickerStale: false,
			page: {
				get key() {
					return seat.key;
				},
				state: () => this.#state(seat),
				activeTabId: () => seat.active?.id,
				screenshot: () => this.#screenshot(seat),
				shotForModel: (request) => this.#shotForModel(seat, request),
				logs: () => this.#logs(seat),
				evaluate: (expression, limit) => this.#evaluate(seat, expression, limit),
				watchFrames: (listener, size) => this.#watchFrames(seat, listener, size),
				previewStill: () => this.#previewStill(seat),
				input: (events) => this.#input(seat, events),
				unsaved: () => this.#unsaved(seat),
				picker: () => this.#picker(seat),
				field: () => this.#field(seat),
				fields: () => this.#fields(seat),
				snapshot: (limit) => this.#snapshot(seat, limit),
				elements: (regions, limit) => this.#elements(seat, regions, limit),
				scroll: () => this.#scroll(seat),
				perform: (action, password, guard) => this.#performOnce(seat, action, password, guard),
				upload: (request, guard) => this.#performOnce(seat, { kind: "upload", ...request }, undefined, guard),
				fill: (selector, text, guard) => this.#fill(seat, selector, text, guard),
				waitFor: (condition, timeoutMs, mask) => this.#waitFor(seat, condition, timeoutMs, mask),
				inspect: (selector) => this.#inspect(seat, selector),
				hasElement: (selector) => this.#hasElement(seat, selector),
				readField: (selector) => this.#readField(seat, selector),
				readText: (selector, limit) => this.#readText(seat, selector, limit),
				readLabel: (selector, limit) => this.#readLabel(seat, selector, limit),
				linkHrefs: (selector, limit) => this.#linkHrefs(seat, selector, limit),
				openTab: (url, options, guard) => this.#openTab(seat, url, options, guard),
				tabs: () => this.#tabRefs(seat),
				navigateTab: (tabId, url, options, guard) => this.#navigateTab(seat, tabId, url, options, guard),
				setDialogPolicy: (tabId, policy) => this.#setDialogPolicy(seat, tabId, policy),
				setFrozen: (tabId, frozen) => this.#setFrozen(seat, tabId, frozen),
				adoptTab: (options) => this.#adoptTab(seat, options),
				activateTab: (tabId, guard) => this.#activateTab(seat, tabId, guard),
				closeTab: (tabId, guard) => this.#closeTab(seat, tabId, guard),
				resize: (viewport, scale, guard) => this.#resize(seat, viewport, scale, guard),
				claimNewTabs: () => this.#claimNewTabs(seat),
			},
		};
		this.#seats.set(key, seat);
		const launched = (this.#launchTabs ?? []).filter((tab) => tab.seat === undefined && this.#tabs.includes(tab));
		this.#launchTabs = undefined;
		for (const tab of launched) tab.seat = seat;
		seat.active = launched[0];
		if (seat.active !== undefined && !seat.active.foreign) void seat.active.page.bringToFront().catch(() => undefined);
		return seat;
	}

	#tabsOf(seat: Seat): Tab[] {
		return this.#tabs.filter((tab) => tab.seat === seat);
	}

	#silence(seat: Seat): Promise<void> {
		seat.watchers.clear();
		const widths = [...seat.cardWatchers.keys()];
		seat.cardWatchers.clear();
		return Promise.all([this.#stopScreencast(seat), ...widths.map((width) => this.#restartCard(seat, width))]).then(() => undefined);
	}

	#claimNewTabs(seat: Seat): () => void {
		const claim = Symbol("task-claim");
		this.#taskClaims.set(claim, seat);
		return () => {
			this.#taskClaims.delete(claim);
		};
	}

	#taskClaimant(): Seat | undefined {
		let claimant: Seat | undefined;
		for (const seat of this.#taskClaims.values()) {
			if (claimant !== undefined && claimant !== seat) return undefined;
			claimant = seat;
		}
		return claimant?.dropped === false ? claimant : undefined;
	}

	async #adoptUnclaimed(target: Target): Promise<Tab | undefined> {
		const opener = target.opener();
		if (opener === undefined) return await this.#adopt(target, this.#taskClaimant(), true, this.#attached);
		const parent = this.#adopting.get(opener);
		const openedBy = parent === undefined ? undefined : await parent.catch(() => undefined);
		return await this.#adopt(target, openedBy?.seat, true, this.#attached);
	}

	async #opening<T>(open: () => Promise<T>): Promise<T> {
		this.#opensInFlight++;
		try {
			return await open();
		} finally {
			await this.#endOpen();
		}
	}

	async #endOpen(): Promise<void> {
		if (--this.#opensInFlight > 0) return;
		const deferred = [...this.#deferredOpenTargets];
		this.#deferredOpenTargets.clear();
		for (const target of deferred) {
			if (this.#adopting.has(target)) continue;
			if (this.#unregisteredOwnedTargets.size > 0) {
				const probe = await attachTo(target).catch(() => null);
				if (probe === null) continue;
				try {
					const info = await probe.send("Target.getTargetInfo");
					if (this.#unregisteredOwnedTargets.has(info.targetInfo.targetId)) continue;
				} catch {
					continue;
				} finally {
					await probe.detach().catch(() => undefined);
				}
			}
			this.#onTargetCreated(target);
		}
	}

	async #openKeepAlive(): Promise<void> {
		const blank = await this.#opening(async () => {
			const page = await this.#browser.newPage(this.#newPageOptions());
			return await this.#adopt(page.target(), undefined, false);
		});
		if (blank !== undefined) this.#keepAlive = blank;
	}

	#releaseKeepAlive(): void {
		const blank = this.#keepAlive;
		this.#keepAlive = undefined;
		if (blank === undefined || blank.seat !== undefined || blank.page.isClosed()) return;
		void blank.page.close().catch(() => undefined);
	}

	#newPageOptions(): { type: "window" } | undefined {
		return this.#ownsBrowser ? { type: "window" } : undefined;
	}

	// -----------------------------------------------------------------------
	// Reads
	// -----------------------------------------------------------------------

	async #state(seat: Seat): Promise<EngineState> {
		this.#assertOpen();
		if (seat.active === undefined) return { url: "", title: "", documentId: "", viewport: seat.viewport, tabs: [], activeTabId: "", loading: false, canGoBack: false, canGoForward: false, dialogs: [] };
		const active = this.#activeTab(seat);
		const [history, { viewport }] = await Promise.all([this.#read(() => active.cdp.send("Page.getNavigationHistory")), this.#geometry(active)]);
		const current = history.entries[history.currentIndex];
		if (!current) fail("no_document", "The browser did not report a current navigation entry.");
		const tabs = await Promise.all(
			this.#tabsOf(seat).map(async (tab): Promise<TabInfo> => {
				let url = current.url;
				let title = current.title;
				if (tab !== active) {
					const other = await tab.cdp.send("Page.getNavigationHistory").catch(() => null);
					const entry = other?.entries[other.currentIndex];
					url = entry?.url ?? tab.page.url();
					title = entry?.title ?? "";
				}
				return { id: tab.id, title, url, active: tab === active, loading: tab.loading, favicon: FAVICONS.get(url) };
			}),
		);
		return {
			url: current.url,
			title: current.title,
			// A tab switch is a document change for everything pinned to one.
			documentId: `${active.id}:${active.documentId}`,
			viewport,
			tabs,
			activeTabId: active.id,
			loading: active.loading,
			canGoBack: history.currentIndex > 0,
			canGoForward: history.currentIndex < history.entries.length - 1,
			dialogs: active.dialogs.entries.map(({ type, message, handled }) => ({ type, message, handled })),
		};
	}

	async #screenshot(seat: Seat): Promise<Uint8Array> {
		const tab = this.#activeTab(seat);
		const shot = await this.#inTurn(tab, () => tab.page.screenshot({ type: "png", captureBeyondViewport: false }));
		if (shot.length > MAX_FRAME_BYTES) {
			fail("frame_too_large", `screenshot is ${shot.length} bytes, above the ${MAX_FRAME_BYTES} byte limit`);
		}
		return shot;
	}

	async #shotForModel(seat: Seat, request: ShotRequest): Promise<Omit<ModelShot, "url">> {
		const tab = this.#activeTab(seat);
		const [metrics, { scale: pixelRatio }] = await Promise.all([this.#read(() => tab.cdp.send("Page.getLayoutMetrics")), this.#geometry(tab)]);
		const view = metrics.cssVisualViewport;
		// Clip and capture coordinates are the page's (document) CSS pixels, scrolled or not.
		let region: BrowserRegion = { x: view.pageX, y: view.pageY, width: view.clientWidth, height: view.clientHeight };
		if (request.fullPage) region = { x: 0, y: 0, width: metrics.cssContentSize.width, height: metrics.cssContentSize.height };
		else if (request.selector !== undefined) region = await this.#elementRegion(tab, request.selector, view);
		const width = Math.max(1, Math.ceil(region.width));
		const height = Math.max(1, Math.ceil(region.height));
		const scale = Math.min(1, MODEL_SHOT_EDGE / Math.max(width, height)) * (request.scale ?? 1);
		// Only a region past the viewport needs the page laid out beyond it (which can move viewport-relative CSS).
		const inView = region.x >= view.pageX && region.y >= view.pageY && region.x + width <= view.pageX + view.clientWidth && region.y + height <= view.pageY + view.clientHeight;
		const shot = await this.#inTurn(tab, () =>
			this.#read(() =>
				tab.cdp.send("Page.captureScreenshot", {
					format: "webp",
					quality: MODEL_SHOT_QUALITY,
					captureBeyondViewport: !inView,
					// The output is the clip's size times its scale times the page's pixel ratio.
					clip: { x: region.x, y: region.y, width, height, scale: scale / pixelRatio },
				}),
			),
		);
		return { mimeType: "image/webp", data: shot.data, width, height, scale: Math.round(scale * 1_000) / 1_000 };
	}

	/** The element's box in page pixels (an iframe's element too), or a refusal that nothing was captured. */
	async #elementRegion(tab: Tab, selector: string, view: { pageX: number; pageY: number }): Promise<BrowserRegion> {
		const { frame, css } = aim(tab.page, selector);
		const handle = await frame.$(css);
		if (!handle) throw new ActionNotDispatched("no_element", `${JSON.stringify(selector)} matches nothing on the page`);
		try {
			const box = await handle.boundingBox();
			if (!box || box.width < 1 || box.height < 1) throw new ActionNotDispatched("no_box", `${JSON.stringify(selector)} has no visible box to capture`);
			return { x: box.x + view.pageX, y: box.y + view.pageY, width: box.width, height: box.height };
		} finally {
			await handle.dispose().catch(() => undefined);
		}
	}

	#logs(seat: Seat): LogEntry[] {
		return seat.active?.log.map((entry) => ({ ...entry })) ?? [];
	}

	async #evaluate(seat: Seat, expression: string, limit: number): Promise<EvalOutcome> {
		const tab = this.#activeTab(seat);
		// The main world (no contextId), so the app's own globals are visible; `replMode` lets a snippet `await` and re-declare.
		const run = await withTimeout(
			tab.cdp.send("Runtime.evaluate", { expression, awaitPromise: true, replMode: true, returnByValue: false, timeout: EVAL_TIMEOUT_MS, objectGroup: EVAL_GROUP }),
			EVAL_TIMEOUT_MS + 5_000,
			"eval",
		);
		try {
			// `replMode` (top-level await) hands a plain promise back unawaited: settle it here. A rejection is an exception.
			let outcome: { result: Protocol.Runtime.RemoteObject; exceptionDetails?: Protocol.Runtime.ExceptionDetails } = run;
			if (!run.exceptionDetails && run.result.subtype === "promise" && run.result.objectId !== undefined) {
				outcome = await withTimeout(tab.cdp.send("Runtime.awaitPromise", { promiseObjectId: run.result.objectId, returnByValue: false }), EVAL_TIMEOUT_MS + 5_000, "eval");
			}
			const thrown = outcome.exceptionDetails;
			if (thrown) {
				const said = thrown.exception?.description ?? String(thrown.exception?.value ?? thrown.text);
				return { ok: false, ran: thrown.exception?.className !== "SyntaxError", error: said.split("\n", 1)[0] ?? "" };
			}
			const result = outcome.result;
			if (result.type === "undefined") return { ok: true, truncated: false };
			if (result.objectId === undefined) {
				const text = result.unserializableValue ?? JSON.stringify(result.value);
				return { ok: true, value: text.slice(0, limit), truncated: text.length > limit };
			}
			const described = await tab.cdp.send("Runtime.callFunctionOn", {
				objectId: result.objectId,
				functionDeclaration: String(EVAL_RESULT_SCRIPT),
				arguments: [{ value: limit }],
				returnByValue: true,
				silent: true,
			});
			const { text, truncated } = described.result.value as { text: string; truncated: boolean };
			return { ok: true, value: text, truncated };
		} finally {
			await tab.cdp.send("Runtime.releaseObjectGroup", { objectGroup: EVAL_GROUP }).catch(() => undefined);
		}
	}

	async #previewStill(seat: Seat): Promise<Uint8Array | undefined> {
		const tab = this.#activeTab(seat);
		return await this.#stillOf(tab, tab.cdp, 50, 480);
	}

	#watchFrames(seat: Seat, listener: FrameListener, size: "view" | { maxWidth: 480 | 1280 } = "view"): () => void {
		this.#assertOpen();
		if (size !== "view") {
			const width = size.maxWidth;
			let watchers = seat.cardWatchers.get(width);
			if (!watchers) seat.cardWatchers.set(width, watchers = new Set());
			watchers.add(listener);
			if (watchers.size === 1) void this.#restartCard(seat, width);
			const cast = seat.cardCasts.get(width);
			const shown = cast?.frame;
			if (shown && cast?.tab === seat.active && cast.viewport === seat.viewport) {
				queueMicrotask(() => {
					if (watchers.has(listener) && seat.cardCasts.get(width) === cast && cast.tab === seat.active && cast.viewport === seat.viewport) listener(shown);
				});
			}
			return () => {
				if (!watchers!.delete(listener) || watchers!.size > 0) return;
				seat.cardWatchers.delete(width);
				void this.#restartCard(seat, width);
			};
		}
		seat.watchers.add(listener);
		if (seat.watchers.size === 1) void this.#restartScreencast(seat).catch(() => undefined);
		else {
			const shown = seat.cast?.frame;
			if (shown) queueMicrotask(() => { if (seat.watchers.has(listener)) listener(shown); });
		}
		return () => {
			if (!seat.watchers.delete(listener) || seat.watchers.size > 0) return;
			void this.#stopScreencast(seat).catch(() => undefined);
		};
	}

	async #input(seat: Seat, events: readonly AdmittedInput[]): Promise<void> {
		const tab = this.#activeTab(seat);
		await withTimeout(
			(async () => {
				let sent = false;
				for (const event of events) {
					if (event.kind === "pick") {
						await this.#pick(tab, event).catch((error: unknown) => {
							throw sent && error instanceof ActionNotDispatched ? new Error(error.message) : error;
						});
					} else {
						const { method, params } = inputCall(event);
						await tab.cdp.send(method, params as never);
					}
					sent = true;
				}
			})(),
			INPUT_TIMEOUT_MS,
			"input",
		);
		const canOpenOrClose = events.some((event) => event.kind !== "wheel" && !(event.kind === "mouse" && event.type === "move"));
		if (canOpenOrClose && seat.watchers.size > 0) await withTimeout(this.#readPicker(seat, true), PICKER_READ_MS, "picker").catch(() => undefined);
	}

	#picker(seat: Seat): NativePicker | null {
		if (seat.watchers.size === 0 || seat.active === undefined) return null;
		void this.#readPicker(seat, false);
		const focus = this.#focusOf(seat);
		return focus !== null && "picker" in focus ? focus.picker : null;
	}

	/** Read by the look `#picker` starts: a state asks for both. */
	#field(seat: Seat): EditableField | null {
		const focus = this.#focusOf(seat);
		return focus !== null && "field" in focus ? focus.field : null;
	}

	#focusOf(seat: Seat): PageFocus | null {
		return seat.watchers.size > 0 && seat.shown !== null && seat.shown.tab === seat.active ? seat.shown.focus : null;
	}

	/** One read in flight per tab: a renderer that cannot answer is not asked again until it does. */
	#fields(seat: Seat): Promise<EditableField[]> {
		const tab = seat.active;
		if (tab === undefined) return Promise.resolve([]);
		let read = this.#fieldReads.get(tab);
		if (read === undefined) {
			read = utilityWorld(tab.page.mainFrame())
				.evaluate(EDITABLE_FIELDS_SCRIPT, MAX_EDITABLE_FIELDS, TEXTLESS_INPUTS, MAX_FIELD_HINT_CHARS)
				.catch(() => [])
				.finally(() => this.#fieldReads.delete(tab));
			this.#fieldReads.set(tab, read);
		}
		return withTimeout(read, PICKER_READ_MS, "fields").catch(() => []);
	}

	/** Every page of the seat and every frame of each. A frame that cannot answer in time has nothing a person could still use. */
	async #unsaved(seat: Seat): Promise<UnsavedInput[]> {
		const pages = this.#tabsOf(seat).filter((tab) => !tab.foreign).map(async (tab): Promise<UnsavedInput> => {
			const reads = await Promise.all(tab.page.frames().map((frame) =>
				withTimeout(utilityWorld(frame).evaluate(UNSAVED_INPUT_SCRIPT, MAX_UNSAVED_FIELDS, MAX_UNSAVED_LABEL_CHARS), UNSAVED_READ_MS, "unsaved input").catch(() => ({ fields: [], more: 0 }))));
			const fields = reads.flatMap((read) => read.fields);
			return { url: tab.page.url(), fields: fields.slice(0, MAX_UNSAVED_FIELDS), more: reads.reduce((sum, read) => sum + read.more, Math.max(0, fields.length - MAX_UNSAVED_FIELDS)) };
		});
		return (await Promise.all(pages)).filter((page) => page.fields.length > 0);
	}

	#readPicker(seat: Seat, fresh: boolean): Promise<void> {
		if (seat.pickerRead !== undefined) {
			if (fresh) seat.pickerStale = true;
			return seat.pickerRead;
		}
		const read = async (): Promise<void> => {
			do {
				seat.pickerStale = false;
				const tab = seat.active;
				if (tab === undefined) {
					seat.shown = null;
					return;
				}
				const focus = await this.#probeFocus(tab);
				if (focus === "busy") {
					// A list that cannot be read cannot be picked from; the field being typed into is still the one in use.
					if (seat.shown?.tab !== tab || "picker" in seat.shown.focus) seat.shown = null;
				} else {
					seat.shown = focus === null ? null : { tab, focus };
				}
			} while (seat.pickerStale && !this.#closed);
		};
		const pending = read().finally(() => {
			seat.pickerRead = undefined;
		});
		seat.pickerRead = pending;
		return pending;
	}

	/** A busy tab answers "busy" after PICKER_READ_MS, so it never holds up the read of the tab the person switched to, nor their input. */
	#probeFocus(tab: Tab): Promise<PageFocus | null | "busy"> {
		let probe = this.#focusProbes.get(tab);
		if (probe === undefined) {
			probe = this.#pageFocus(tab)
				.catch(() => null)
				.finally(() => this.#focusProbes.delete(tab));
			this.#focusProbes.set(tab, probe);
		}
		return withTimeout(probe, PICKER_READ_MS, "picker").catch(() => "busy" as const);
	}

	async #pageFocus(tab: Tab): Promise<PageFocus | null> {
		let frame = tab.page.mainFrame();
		let x = 0;
		let y = 0;
		for (let depth = 0; depth <= MAX_PICKER_FRAME_DEPTH; depth += 1) {
			const world = utilityWorld(frame);
			const read = await world.evaluate(OPEN_PICKER_SCRIPT, MAX_PICKER_OPTIONS, MAX_PICKER_LABEL_CHARS, TEXTLESS_INPUTS, MAX_FIELD_HINT_CHARS);
			if (read === null) return null;
			if (read.kind !== "frame") {
				const box = { x: Math.round(read.box.x + x), y: Math.round(read.box.y + y), width: Math.round(read.box.width), height: Math.round(read.box.height) };
				return read.kind === "field"
					? { field: { box, type: read.type, inputMode: read.inputMode, autocomplete: read.autocomplete } }
					: { picker: { id: `${frameTag(frame)}.${read.id}`, box, options: read.options, selected: read.selected, truncated: read.truncated } };
			}
			const handle = await world.evaluateHandle(FOCUSED_FRAME_SCRIPT);
			try {
				const child = await handle.asElement()?.contentFrame();
				if (!child) return null;
				frame = child;
			} finally {
				await handle.dispose().catch(() => undefined);
			}
			x += read.x;
			y += read.y;
		}
		return null;
	}

	async #pick(tab: Tab, event: PickInput): Promise<void> {
		const focus = await this.#pageFocus(tab);
		const picker = focus !== null && "picker" in focus ? focus.picker : null;
		if (picker === null || picker.id !== event.picker) throw new ActionNotDispatched("picker_closed", "The list closed before the choice reached it: open it again.");
		const choosable = picker.options.filter((option) => !option.disabled);
		const rank = choosable.findIndex((option) => option.index === event.index);
		if (rank === -1) throw new ActionNotDispatched("bad_input", `option ${event.index} is not one the open list offers`);
		const fromEnd = choosable.length - 1 - rank;
		const walk: PickerKey[] = !picker.truncated && fromEnd < rank ? ["End", ...Array<PickerKey>(fromEnd).fill("ArrowUp")] : ["Home", ...Array<PickerKey>(rank).fill("ArrowDown")];
		for (const key of [...walk, "Enter" as const]) {
			for (const type of ["down", "up"] as const) {
				const text = type === "down" && key === "Enter" ? { text: "\r" } : {};
				const { method, params } = inputCall({ kind: "key", type, key, code: key, keyCode: PICKER_KEYS[key], modifiers: 0, repeat: false, location: 0, ...text });
				await tab.cdp.send(method, params as never);
			}
		}
	}

	/**
	 * The main frame's text and controls, then each child frame's (depth first,
	 * cross-origin and out-of-process frames included) under `## frame @<ref>`,
	 * its selectors prefixed `@<ref> ` for browser_act and its centers in
	 * main-viewport pixels. A frame that is not rendered (no box) is left out.
	 */
	async #snapshot(seat: Seat, limit: number): Promise<string> {
		const tab = this.#activeTab(seat);
		const page = tab.page;
		const parts = [await this.#duringNavigation(tab, () => page.evaluate(PAGE_TEXT_SCRIPT, limit, null, 0, 0))];
		let left = limit - (parts[0]?.length ?? 0);
		for (const { frame, ref } of childFrames(page)) {
			if (left <= 0) break;
			const offset = await frameOffset(frame).catch(() => null);
			if (offset === null) continue;
			// A frame navigating or detaching mid-read is left out of this snapshot.
			const text = await frame.evaluate(PAGE_TEXT_SCRIPT, left, ref, offset.x, offset.y).catch(() => null);
			if (text === null) continue;
			parts.push(text);
			left -= text.length;
		}
		return parts.join("\n\n");
	}

	async #elements(seat: Seat, regions: readonly BrowserRegion[], limit: number): Promise<{ scroll: PageScroll; regions: PageElements[] }> {
		return await this.#activeTab(seat).page.evaluate(ELEMENTS_IN_REGIONS_SCRIPT, [...regions], limit, {
			tag: MAX_ELEMENT_TAG_CHARS,
			id: MAX_ELEMENT_ID_CHARS,
			label: MAX_ELEMENT_LABEL_CHARS,
			count: MAX_ELEMENTS_PER_REGION,
		});
	}

	async #scroll(seat: Seat): Promise<PageScroll> {
		return await this.#activeTab(seat).page.evaluate(SCROLL_SCRIPT);
	}

	// -----------------------------------------------------------------------
	// Publish — reads with fixed scripts, and one guarded fill
	// -----------------------------------------------------------------------

	async #fill(seat: Seat, selector: string, text: string, guard?: EffectGuard): Promise<void> {
		await withTimeout(guard === undefined ? this.#type(this.#activeTab(seat).page, selector, text, true) : this.#guardedFill(seat, selector, text, guard), ACTION_TIMEOUT_MS + 5_000, "fill");
	}

	// Publish reads: hasElement/readField/readText resolve the selector through
	// puppeteer's own query handlers (so `pierce/` reaches into shadow roots),
	// then run a fixed data-only script on the element handle. linkHrefs runs one
	// fixed script that takes the selector as a data argument (CSS or `pierce/`
	// only). No selector ever becomes page code.
	async #hasElement(seat: Seat, selector: string): Promise<boolean> {
		const handle = await this.#activeTab(seat).page.$(selector);
		if (handle === null) return false;
		await handle.dispose().catch(() => undefined);
		return true;
	}

	async #readField(seat: Seat, selector: string): Promise<FieldRead> {
		const handle = await this.#activeTab(seat).page.$(selector);
		if (handle === null) return { state: "absent" };
		try {
			return await handle.evaluate(READ_FIELD_SCRIPT);
		} finally {
			await handle.dispose().catch(() => undefined);
		}
	}

	async #readText(seat: Seat, selector: string, limit: number): Promise<string | null> {
		const handle = await this.#activeTab(seat).page.$(selector);
		if (handle === null) return null;
		try {
			return await handle.evaluate(ELEMENT_TEXT_SCRIPT, limit);
		} finally {
			await handle.dispose().catch(() => undefined);
		}
	}

	async #readLabel(seat: Seat, selector: string, limit: number): Promise<string | null> {
		const handle = await this.#activeTab(seat).page.$(selector);
		if (handle === null) return null;
		try {
			return await handle.evaluate(ELEMENT_LABEL_SCRIPT, limit);
		} finally {
			await handle.dispose().catch(() => undefined);
		}
	}

	async #linkHrefs(seat: Seat, selector: string, limit: number): Promise<string[]> {
		return await this.#activeTab(seat).page.evaluate(LINK_HREFS_SCRIPT, selector, limit);
	}

	// waitFor and inspect read only: a selector or a substring is data, and the one script that runs is compiled in page-scripts.ts.
	async #waitFor(seat: Seat, condition: WaitCondition, timeoutMs: number, mask: (value: string) => string): Promise<boolean> {
		const tab = this.#activeTab(seat);
		try {
			if ("selector" in condition) {
				const { frame, css } = aim(tab.page, condition.selector);
				const found = await frame.waitForSelector(css, { visible: true, timeout: Math.max(1, timeoutMs) });
				await found?.dispose().catch(() => undefined);
				return true;
			}
			// Text and URL are compared after masking: an unmasked match would tell the caller, a guess at a time, what a saved password is.
			const needle = "text" in condition ? condition.text : condition.url;
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				if (mask(await this.#waitSubject(tab, "text" in condition)).includes(needle)) return true;
				if (Date.now() >= deadline) return false;
				await sleep(SETTLE_POLL_MS * 5);
			}
		} catch (error) {
			if (isTimeout(error)) return false;
			throw error;
		}
	}

	/** The page's text, or its current URL, for a wait to match. A document replaced mid-read is an empty read: the next poll sees the new one. */
	async #waitSubject(tab: Tab, text: boolean): Promise<string> {
		if (!text) {
			const history = await this.#read(() => tab.cdp.send("Page.getNavigationHistory"));
			return history.entries[history.currentIndex]?.url ?? "";
		}
		try {
			return await tab.page.evaluate(READ_TEXT_SCRIPT);
		} catch (error) {
			if (NAVIGATED_UNDER_READ.test(describe(error))) return "";
			throw error;
		}
	}

	async #inspect(seat: Seat, selector: string): Promise<ElementInspection | null> {
		const page = this.#activeTab(seat).page;
		const { frame, css } = aim(page, selector);
		const handle = await frame.$(css);
		if (!handle) return null;
		try {
			const read = await handle.evaluate(INSPECT_SCRIPT);
			// An iframe's boxes are reported in main-viewport pixels, as a snapshot lists its controls.
			const offset = frame === page.mainFrame() ? null : await frameOffset(frame).catch(() => null);
			if (offset === null) return { found: true, ...read };
			const shift = (box: BrowserRegion): BrowserRegion => ({ ...box, x: Math.round((box.x + offset.x) * 100) / 100, y: Math.round((box.y + offset.y) * 100) / 100 });
			return { found: true, ...read, rect: shift(read.rect), parent: read.parent && shift(read.parent) };
		} finally {
			await handle.dispose().catch(() => undefined);
		}
	}

	// -----------------------------------------------------------------------
	// Actions
	// -----------------------------------------------------------------------

	async #performOnce(seat: Seat, action: DriverAction, password: PasswordSource | undefined, guard: EffectGuard | undefined): Promise<PerformOutcome> {
		const tab = this.#activeTab(seat);
		const seen = tab.dialogs.seq;
		const outcome = await withTimeout(this.#dispatch(seat, action, password, guard), NAVIGATE_TIMEOUT_MS + 5_000, `${action.kind}`);
		const dialogs = tab.dialogs.entries.filter((dialog) => dialog.seq > seen).map(({ type, message, handled }) => ({ type, message, handled }));
		return dialogs.length === 0 ? outcome : { ...outcome, dialogs };
	}

	async #dispatch(seat: Seat, action: DriverAction, password: PasswordSource | undefined, guard?: EffectGuard): Promise<PerformOutcome> {
		const tab = this.#activeTab(seat);
		const page = tab.page;
		const started = tab.navSeq;
		let effectsStarted = false;
		let delegated = false;
		try {
			switch (action.kind) {
				case "navigate": {
					const url = requireField(action.url, "navigate.url");
					delegated = true;
					await this.#goto(tab, url, guard?.stopLoading === undefined ? {} : { signal: guard.stopLoading }, guard);
					return NONE;
				}
				case "back":
				case "forward": {
					const history = await this.#read(() => tab.cdp.send("Page.getNavigationHistory"));
					const index = history.currentIndex + (action.kind === "back" ? -1 : 1);
					const entry = history.entries[index];
					if (!entry) throw new ActionNotDispatched("no_history", `there is no page to go ${action.kind} to`);
					if (guard === undefined) {
						await navigating(tab, action.kind === "back" ? page.goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS }) : page.goForward({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS }));
					} else {
						// Public waitForNavigation installs its watcher synchronously; abort
						// owns its cleanup even when admission fails before the history send.
						const waiter = new AbortController();
						const loaded = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS, signal: waiter.signal });
						void loaded.catch(() => undefined);
						try {
							const admission = guard();
							if (admission !== undefined) await admission;
							guard.assertCurrent();
							effectsStarted = true;
							const sent = tab.cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id });
							await navigating(tab, Promise.all([sent, loaded]));
						} finally {
							waiter.abort();
						}
					}
					return NONE;
				}
				case "reload": {
					if (guard === undefined) await navigating(tab, page.reload({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS }));
					else {
						const waiter = new AbortController();
						const loaded = page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS, signal: waiter.signal });
						void loaded.catch(() => undefined);
						try {
							const admission = guard();
							if (admission !== undefined) await admission;
							guard.assertCurrent();
							effectsStarted = true;
							const sent = tab.cdp.send("Page.reload");
							await navigating(tab, Promise.all([sent, loaded]));
						} finally {
							waiter.abort();
						}
					}
					return NONE;
				}
				case "stop": {
					if (guard !== undefined) {
						const admission = guard();
						if (admission !== undefined) await admission;
						guard.assertCurrent();
					}
					effectsStarted = true;
					await tab.cdp.send("Page.stopLoading");
					tab.loading = false;
					return NONE;
				}
				case "click": {
					const options = { button: action.button ?? "left", count: action.clickCount ?? 1 };
					if (action.selector === undefined) {
						const x = requireNumber(action.x, "click.x");
						const y = requireNumber(action.y, "click.y");
						await this.#assertInViewport(tab, "click", x, y);
						if (guard !== undefined) {
							const admission = guard();
							if (admission !== undefined) await admission;
							guard.assertCurrent();
						}
						effectsStarted = true;
						// Pinned CdpMouse.click starts move/down/up sends synchronously.
						await page.mouse.click(x, y, options);
					} else {
						const { handle, frame } = await this.#resolve(page, action.selector);
						try {
							if (guard === undefined) await handle.click(options);
							else {
								const client = (frame as Frame & { readonly client: CDPSession }).client;
								const backendNodeId = await handle.backendNodeId();
								// Match Puppeteer's read-only viewport preparation before
								// pointer dispatch; keep its scrolling behind our own fence.
								const inViewport = await handle.isIntersectingViewport({ threshold: 1 });
								if ((frame as Frame & { readonly client: CDPSession }).client !== client) throw new ActionNotDispatched("frame_changed", "the element changed renderer before clicking");
								const admission = guard();
								if (admission !== undefined) await admission;
								guard.assertCurrent();
								if (!inViewport) {
									effectsStarted = true;
									await client.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
								}
								const point = await handle.clickablePoint();
								const clickAdmission = guard();
								if (clickAdmission !== undefined) await clickAdmission;
								guard.assertCurrent();
								effectsStarted = true;
								await page.mouse.click(point.x, point.y, options);
							}
						} finally {
							await handle.dispose().catch(() => undefined);
						}
					}
					await this.#settle(tab, started, true);
					return NONE;
				}
				case "hover": {
					const x = requireNumber(action.x, "hover.x");
					const y = requireNumber(action.y, "hover.y");
					await this.#assertInViewport(tab, "hover", x, y);
					if (guard !== undefined) {
						const admission = guard();
						if (admission !== undefined) await admission;
						guard.assertCurrent();
					}
					effectsStarted = true;
					await page.mouse.move(x, y);
					return NONE;
				}
				case "insert": {
					if (action.useSavedPassword || action.generatePassword) {
						delegated = true;
						return await this.#typePassword(await this.#focusedField(page), action, password, guard);
					}
					const text = requireField(action.text, "insert.text");
					if (guard !== undefined) {
						const admission = guard();
						if (admission !== undefined) await admission;
						guard.assertCurrent();
					}
					effectsStarted = true;
					await page.keyboard.sendCharacter(text);
					return NONE;
				}
				case "type": {
					const selector = requireField(action.selector, "type.selector");
					delegated = true;
					if (action.useSavedPassword || action.generatePassword) return await this.#typePassword(await this.#resolve(page, selector), action, password, guard);
					const text = requireField(action.text, "type.text", true);
					if (guard === undefined) await this.#type(page, selector, text, false);
					else await this.#guardedFill(seat, selector, text, guard, false);
					return NONE;
				}
				case "select": {
					const wanted = requireField(action.value, "select.value", true);
					const selector = requireField(action.selector, "select.selector");
					delegated = true;
					if (await this.#selectInCombobox(page, selector, wanted, guard)) return NONE;
					if (guard !== undefined) {
						await this.#guardedSelect(seat, selector, wanted, guard);
						return NONE;
					}
					const { handle } = await this.#resolve(page, selector);
					try {
						const value = await handle.evaluate((el, wanted) => {
							if (!(el instanceof HTMLSelectElement)) return null;
							const option = Array.from(el.options).find((o) => o.value === wanted || o.text.trim() === wanted);
							return option ? option.value : null;
						}, wanted);
						if (value === null) throw new ActionNotDispatched("no_option", `${JSON.stringify(selector)} is not a <select> with an option ${JSON.stringify(wanted)}`);
						await handle.select(value);
					} finally {
						await handle.dispose().catch(() => undefined);
					}
					return NONE;
				}
				case "press": {
					const key = requireField(action.key, "press.key") as KeyInput;
					if (guard === undefined) await page.keyboard.press(key);
					else {
						const admission = guard();
						if (admission !== undefined) await admission;
						guard.assertCurrent();
						effectsStarted = true;
						try { await page.keyboard.down(key); }
						finally {
							// Release only our key even after revocation; never leave it held.
							await this.#releaseKey(page, key, guard);
						}
					}
					await this.#settle(tab, started, key === "Enter" || key === "Space" || key === " ");
					return NONE;
				}
				case "resize":
					delegated = true;
					await this.#resize(seat, { width: requireNumber(action.width, "resize.width"), height: requireNumber(action.height, "resize.height") }, seat.scale, guard);
					return NONE;
				case "scroll": {
					if (guard !== undefined) {
						const admission = guard();
						if (admission !== undefined) await admission;
						guard.assertCurrent();
					}
					effectsStarted = true;
					await page.mouse.wheel({ deltaX: action.deltaX ?? 0, deltaY: action.deltaY ?? 0 });
					return NONE;
				}
				case "upload": {
					const { selector, paths } = action;
					const { handle, frame } = await this.#resolve(page, selector);
					try {
						const target = await handle.evaluate((el) => {
							if (!(el instanceof HTMLInputElement)) return "opener";
							if (el.type.toLowerCase() !== "file") return "other-input";
							return el.multiple ? "multiple" : "single";
						});
						if (target === "other-input") throw new ActionNotDispatched("not_file_input", `${JSON.stringify(selector)} is an input that takes no files`);
						if (target === "single" && paths.length > 1) throw new ActionNotDispatched("bad_action", `${JSON.stringify(selector)} takes one file, not ${paths.length}`);
						if (target !== "opener") {
							const client = (frame as Frame & { readonly client: CDPSession }).client;
							const backendNodeId = await handle.backendNodeId();
							if (guard !== undefined) {
								const admission = guard();
								if (admission !== undefined) await admission;
								guard.assertCurrent();
							}
							const moved = uploadMismatch(page, frame, action);
							if (moved !== undefined) throw new ActionNotDispatched("upload_mismatch", `${moved}; nothing was uploaded`);
							effectsStarted = true;
							await client.send("DOM.setFileInputFiles", { backendNodeId, files: [...paths] });
							return NONE;
						}
					} finally {
						await handle.dispose().catch(() => undefined);
					}
					const before = uploadMismatch(page, frame, action);
					if (before !== undefined) throw new ActionNotDispatched("upload_mismatch", `${before}; nothing was clicked or uploaded`);
					delegated = true;
					const stopWaiting = new AbortController();
					const chooserOpened = page.waitForFileChooser({ timeout: ACTION_TIMEOUT_MS, signal: stopWaiting.signal });
					void chooserOpened.catch(() => undefined);
					try {
						await this.#dispatch(seat, { kind: "click", selector }, undefined, guard);
						const chooser = await chooserOpened;
						if (!chooser.isMultiple() && paths.length > 1) {
							await chooser.cancel();
							throw new Error(`the file picker ${JSON.stringify(selector)} opened takes one file, not ${paths.length}; it was cancelled`);
						}
						if (guard !== undefined) {
							const admission = guard();
							if (admission !== undefined) await admission;
							guard.assertCurrent();
						}
						const after = uploadMismatch(page, frame, action);
						if (after !== undefined) {
							await chooser.cancel();
							throw new Error(`upload_mismatch: ${after} once the picker opened; it was cancelled and no file was sent`);
						}
						await chooser.accept([...paths]);
					} finally {
						stopWaiting.abort();
						await (page as Page & { _client(): CDPSession })._client().send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => undefined);
					}
					return NONE;
				}
				default:
					throw new ActionNotDispatched("bad_action", `unsupported action kind ${JSON.stringify((action as DriverAction).kind)}`);
			}
		} catch (error) {
			if (guard !== undefined && effectsStarted && error instanceof ActionNotDispatched) throw new Error(`action may have changed the page: ${describe(error)}`);
			if (guard !== undefined && !effectsStarted && !delegated && !(error instanceof ActionNotDispatched)) throw new ActionNotDispatched("input_not_admitted", describe(error));
			throw error;
		}
	}

	/** Refresh normal key-up authority; revocation still releases only our held key as compensation. */
	async #releaseKey(page: Page, key: KeyInput, guard: EffectGuard): Promise<void> {
		let denied = false;
		let denial: unknown;
		try {
			const admission = guard();
			if (admission !== undefined) await admission;
			guard.assertCurrent();
		} catch (error) {
			denied = true;
			denial = error;
		}
		await page.keyboard.up(key);
		if (denied) throw denial;
	}

	/** A coordinate outside the viewport reaches no element: refused, with the way out. */
	async #assertInViewport(tab: Tab, kind: "click" | "hover", x: number, y: number): Promise<void> {
		const { width, height } = (await this.#geometry(tab)).viewport;
		if (x >= 0 && y >= 0 && x < width && y < height) return;
		throw new ActionNotDispatched(
			"off_viewport",
			`${kind} at ${x},${y} is outside the ${width}x${height} viewport, so nothing was ${kind === "click" ? "clicked" : "hovered"}. Scroll it into view with browser_act scroll, then take a new browser_snapshot for its fresh coordinates.`,
		);
	}

	/**
	 * A foreign tab is the person's own window, so its viewport and pixel ratio are read in its renderer. That renderer
	 * stalls while a navigation is in flight (the reason `state()` reads only browser-process facts), so a read during
	 * a load answers from the last measurement rather than waiting; otherwise one measurement runs at a time.
	 */
	async #geometry(tab: Tab): Promise<Geometry> {
		if (!tab.foreign) return this.#sizeOf(tab);
		if (!(tab.loading && tab.measured)) await this.#measure(tab);
		return tab.measured ?? this.#sizeOf(tab);
	}

	#sizeOf(tab: Tab): Geometry {
		return tab.seat === undefined ? { viewport: this.#viewport, scale: 1 } : { viewport: tab.seat.viewport, scale: tab.seat.scale };
	}

	/** One renderer measurement at a time; `undefined` when it failed (a stalled or torn-down renderer), so a caller can
	 *  tell a fresh size from the last one. */
	#measure(tab: Tab): Promise<Geometry | undefined> {
		tab.measuring ??= withTimeout(tab.page.evaluate(GEOMETRY_SCRIPT), GEOMETRY_TIMEOUT_MS, "viewport size")
			.then(
				(seen) => {
					if (!(seen.width > 0 && seen.height > 0)) return undefined;
					tab.measured = { viewport: { width: Math.round(seen.width), height: Math.round(seen.height) }, scale: seen.scale > 0 ? seen.scale : 1 };
					return tab.measured;
				},
				() => undefined,
			)
			.finally(() => {
				tab.measuring = undefined;
			});
		return tab.measuring;
	}

	async #stillOf(tab: Tab, cdp: CDPSession, quality: number, maxWidth: number): Promise<Buffer | undefined> {
		const capture = async (): Promise<Buffer> => {
			const [{ viewport }, metrics] = await Promise.all([this.#geometry(tab), this.#read(() => cdp.send("Page.getLayoutMetrics"))]);
			const { pageX: x, pageY: y } = metrics.cssVisualViewport;
			const shot = await cdp.send("Page.captureScreenshot", {
				format: "jpeg",
				quality,
				captureBeyondViewport: false,
				clip: { x, y, width: viewport.width, height: viewport.height, scale: Math.min(1, maxWidth / viewport.width) },
			});
			return Buffer.from(shot.data, "base64");
		};
		return await withTimeout(this.#inTurn(tab, capture), STILL_CAPTURE_TIMEOUT_MS, "page still").catch(() => undefined);
	}

	/**
	 * After input that can start a navigation: give one a moment to start (only
	 * for a click or Enter), then wait — bounded — for it to commit and finish
	 * loading, so the result names the page the input led to. Input that starts
	 * nothing costs only the grace.
	 */
	async #settle(tab: Tab, startedAt: number, mayStart: boolean): Promise<void> {
		if (mayStart) {
			const grace = Date.now() + NAVIGATION_GRACE_MS;
			while (tab.navSeq === startedAt && Date.now() < grace) await sleep(SETTLE_POLL_MS);
		}
		if (tab.navSeq !== startedAt) await this.#awaitLoad(tab);
	}

	async #awaitLoad(tab: Tab): Promise<void> {
		const deadline = Date.now() + SETTLE_MS;
		while (tab.loading && Date.now() < deadline) await sleep(SETTLE_POLL_MS);
	}

	/**
	 * A read that lost its document to a navigation is retried once, after the
	 * navigation has settled. Reading has no effect, so re-reading is safe.
	 */
	async #duringNavigation<T>(tab: Tab, read: () => Promise<T>): Promise<T> {
		try {
			return await read();
		} catch (error) {
			if (!NAVIGATED_UNDER_READ.test(describe(error))) throw error;
			await sleep(SETTLE_POLL_MS * 2);
			await this.#awaitLoad(tab);
			return await read();
		}
	}

	// -----------------------------------------------------------------------
	// Tabs
	// -----------------------------------------------------------------------

	async #openTab(seat: Seat, url?: string, options: OpenTabOptions = {}, guard?: EffectGuard): Promise<TabRef> {
		this.#assertOpen();
		const tab = await this.#inTabStripOrder(() => this.#newTab(seat, options, guard));
		if (options.dialogs !== undefined) tab.dialogs.policy = options.dialogs;
		if (url === undefined) return await this.#refOf(tab);
		if (guard !== undefined) {
			try {
				await this.#goto(tab, url, options, guard);
				const historyAdmission = guard();
				if (historyAdmission !== undefined) await historyAdmission;
				guard.assertCurrent();
				await tab.cdp.send("Page.resetNavigationHistory");
			} catch (error) {
				if (error instanceof ActionNotDispatched) throw new Error(`tab creation or activation may have occurred: ${describe(error)}`);
				throw error;
			}
			return await this.#refOf(tab);
		}
		await this.#goto(tab, url, options);
		// A tab opened at a URL starts there: the blank page it was born on is
		// not a place "back" should lead to.
		await tab.cdp.send("Page.resetNavigationHistory").catch(() => undefined);
		return await this.#refOf(tab);
	}

	#inTabStripOrder<T>(work: () => Promise<T>): Promise<T> {
		const next = this.#tabStripTail.then(work);
		this.#tabStripTail = next.catch(() => undefined);
		return next;
	}

	async #newTab(seat: Seat, options: OpenTabOptions = {}, guard?: EffectGuard): Promise<Tab> {
		this.#assertOpen();
		if (guard !== undefined) {
			let effectsStarted = false;
			let delegated = false;
			let root: CDPSession | undefined;
			let createdTargetId: string | undefined;
			let retained = false;
			let creating = false;
			try {
				options.signal?.throwIfAborted();
				const fresh = options.reuseBlank === true && this.#fresh?.seat === seat ? this.#fresh : undefined;
				let tab: Tab;
				if (fresh !== undefined && !fresh.page.isClosed() && fresh.page.url() === "about:blank") {
					tab = fresh;
					delegated = true;
					await this.#activate(seat, tab, guard);
					effectsStarted = true;
					this.#fresh = undefined;
				} else {
					root = await attachTo(this.#browser.target());
					this.#opensInFlight++;
					creating = true;
					const admission = guard();
					if (admission !== undefined) await admission;
					guard.assertCurrent();
					effectsStarted = true;
					const created = await root.send("Target.createTarget", { url: "about:blank", newWindow: this.#ownsBrowser });
					createdTargetId = created.targetId;
					this.#unregisteredOwnedTargets.add(created.targetId);
					// Match browser identity, never URL. Each probe owns its session.
					const target = await this.#browser.waitForTarget(async (candidate) => {
						if (candidate.type() !== "page") return false;
						const probe = await attachTo(candidate).catch(() => null);
						if (probe === null) return false;
						try {
							const info = await probe.send("Target.getTargetInfo");
							return info.targetInfo.targetId === created.targetId;
						} catch {
							return false;
						} finally {
							await probe.detach().catch(() => undefined);
						}
					}, { timeout: NAVIGATE_TIMEOUT_MS });
					// Register ownership with read-only setup BEFORE any later admission.
					this.#deferredOpenTargets.delete(target);
					const adopted = await this.#adopt(target, seat, false, false, true);
					if (!adopted) throw new Error("the created tab closed before it could be retained");
					tab = adopted;
					retained = true;
					this.#unregisteredOwnedTargets.delete(created.targetId);
					this.#releaseKeepAlive();
					await this.#activate(seat, tab, guard);
				}
				return tab;
			} catch (error) {
				// Before registration we still own the exact created target: reclaim
				// it as compensation. Afterwards retain it for state/explicit close.
				if (!retained && root !== undefined && createdTargetId !== undefined) {
					const reclaimed = await root.send("Target.closeTarget", { targetId: createdTargetId }).catch(() => null);
					if (reclaimed?.success) this.#unregisteredOwnedTargets.delete(createdTargetId);
				}
				if (effectsStarted && error instanceof ActionNotDispatched) throw new Error(`tab creation or activation may have occurred: ${describe(error)}`);
				if (!effectsStarted && !delegated && !(error instanceof ActionNotDispatched)) throw new ActionNotDispatched("input_not_admitted", describe(error));
				throw error;
			} finally {
				await root?.detach().catch(() => undefined);
				if (creating) await this.#endOpen();
			}
		}
		options.signal?.throwIfAborted();
		const fresh = options.reuseBlank === true && this.#fresh?.seat === seat ? this.#fresh : undefined;
		if (fresh !== undefined && !fresh.page.isClosed() && fresh.page.url() === "about:blank") {
			this.#fresh = undefined;
			await this.#activate(seat, fresh);
			return fresh;
		}
		const tab = await this.#opening(async () => {
			const page = await this.#browser.newPage(this.#newPageOptions());
			const adopted = await this.#adopt(page.target(), seat, true);
			if (!adopted) fail("tab_closed", "the new tab closed before it could be shown");
			return adopted;
		});
		this.#releaseKeepAlive();
		return tab;
	}

	async #tabRefs(seat: Seat): Promise<TabRef[]> {
		this.#assertOpen();
		return await Promise.all(this.#tabsOf(seat).map((tab) => this.#refOf(tab)));
	}

	async #navigateTab(seat: Seat, tabId: string, url: string, options: NavigateTabOptions, guard?: EffectGuard): Promise<TabRef> {
		this.#assertOpen();
		const tab = this.#ownTab(seat, tabId);
		await this.#goto(tab, url, options, guard);
		return await this.#refOf(tab);
	}

	#setDialogPolicy(seat: Seat, tabId: string, policy: DialogPolicy | undefined): void {
		this.#assertOpen();
		const dialogs = this.#ownTab(seat, tabId).dialogs;
		if (policy === undefined) delete dialogs.policy;
		else dialogs.policy = policy;
	}

	async #setFrozen(seat: Seat, tabId: string, frozen: boolean): Promise<void> {
		this.#assertOpen();
		const tab = this.#ownTab(seat, tabId);
		await withTimeout(tab.cdp.send("Page.setWebLifecycleState", { state: frozen ? "frozen" : "active" }), FREEZE_TIMEOUT_MS, frozen ? "freezing a tab" : "thawing a tab");
	}

	/**
	 * Load `url` in `tab` and wait for `options.waitUntil` (default domcontentloaded, the pack's own tab opens). A page that has not loaded when the
	 * budget ends or `options.signal` aborts is STOPPED rather than left loading, and the call rejects (the signal's reason when it was the signal).
	 */
	async #goto(tab: Tab, url: string, options: NavigateTabOptions, guard?: EffectGuard): Promise<void> {
		const { waitUntil = "domcontentloaded", timeoutMs = NAVIGATE_TIMEOUT_MS, signal } = options;
		if (guard !== undefined && signal?.aborted) throw new ActionNotDispatched("input_not_admitted", describe(signal.reason));
		const setupNeeded = this.#pendingNativeTabSetup.has(tab);
		if (setupNeeded) await this.#prepareOwnedTab(tab, guard);
		if (guard !== undefined) {
			let effectsStarted = setupNeeded;
			let navigation: Promise<unknown> | undefined;
			const abort = Promise.withResolvers<never>();
			const onAbort = (): void => abort.reject(signal?.reason);
			void abort.promise.catch(() => undefined);
			try {
				signal?.throwIfAborted();
				const admission = guard();
				if (admission !== undefined) await admission;
				signal?.throwIfAborted();
				guard.assertCurrent();
				effectsStarted = true;
				// Pinned CdpPage.goto -> CdpFrame.goto sends Page.navigate before
				// its first await; the public method preserves URL policy/waitUntil.
				navigation = navigating(tab, tab.page.goto(url, { waitUntil, timeout: timeoutMs }));
				if (signal === undefined) await navigation;
				else {
					signal.addEventListener("abort", onAbort, { once: true });
					if (signal.aborted) onAbort();
					await Promise.race([navigation, abort.promise]);
				}
				return;
			} catch (error) {
				if (navigation !== undefined) {
					void navigation.catch(() => undefined);
					// Compensate only our dispatched navigation, even after revocation.
					await tab.cdp.send("Page.stopLoading").catch(() => undefined);
				}
				if (effectsStarted && error instanceof ActionNotDispatched) throw new Error(`navigation may have occurred: ${describe(error)}`);
				if (!effectsStarted && !(error instanceof ActionNotDispatched)) throw new ActionNotDispatched("input_not_admitted", describe(error));
				throw error;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		}
		signal?.throwIfAborted();
		const navigation = navigating(tab, tab.page.goto(url, { waitUntil, timeout: timeoutMs }));
		if (signal === undefined) {
			await navigation;
			return;
		}
		const { promise: aborted, reject } = Promise.withResolvers<never>();
		const onAbort = (): void => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			await Promise.race([navigation, aborted]);
		} catch (error) {
			navigation.catch(() => undefined);
			await tab.cdp.send("Page.stopLoading").catch(() => undefined);
			throw error;
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	async #refOf(tab: Tab): Promise<TabRef> {
		const history = await tab.cdp.send("Page.getNavigationHistory").catch(() => null);
		const entry = history?.entries[history.currentIndex];
		return { tabId: tab.id, targetId: targetIdOf(tab), url: entry?.url ?? tab.page.url(), title: entry?.title ?? "", active: tab === tab.seat?.active };
	}

	async #activateTab(seat: Seat, tabId: string, guard?: EffectGuard): Promise<void> {
		this.#assertOpen();
		await this.#inTabStripOrder(() => this.#activate(seat, this.#ownTab(seat, tabId), guard));
	}

	#closeTab(seat: Seat, tabId: string, guard?: EffectGuard): Promise<void> {
		return this.#inTabStripOrder(() => this.#endTab(seat, tabId, guard));
	}

	async #endTab(seat: Seat, tabId: string, guard?: EffectGuard): Promise<void> {
		this.#assertOpen();
		const tab = this.#ownTab(seat, tabId);
		if (guard !== undefined) {
			let effectsStarted = false;
			let delegated = false;
			let root: CDPSession | undefined;
			try {
				if (!tab.foreign && this.#tabs.length === 1) {
					delegated = true;
					await this.#newTab(seat, {}, guard);
					effectsStarted = true;
				}
				const next = this.#neighbour(tab);
				if (seat.active === tab && next !== undefined) {
					delegated = true;
					await this.#activate(seat, next, guard);
					effectsStarted = true;
				}
				if (tab.foreign) {
					const admission = guard();
					if (admission !== undefined) await admission;
					guard.assertCurrent();
					this.#forget(tab);
					return;
				}
				root = await attachTo(this.#browser.target());
				const info = await tab.cdp.send("Target.getTargetInfo");
				const closed = Promise.withResolvers<void>();
				const onClose = (): void => closed.resolve();
				tab.page.on("close", onClose);
				try {
					const admission = guard();
					if (admission !== undefined) await admission;
					guard.assertCurrent();
					effectsStarted = true;
					const result = await root.send("Target.closeTarget", { targetId: info.targetInfo.targetId });
					if (!result.success) throw new Error("Chrome did not confirm the requested tab close");
					if (!tab.page.isClosed()) await withTimeout(closed.promise, CLOSE_TIMEOUT_MS, "closeTab");
					this.#forget(tab);
				} finally {
					tab.page.off("close", onClose);
				}
				return;
			} catch (error) {
				if (effectsStarted && error instanceof ActionNotDispatched) throw new Error(`tab effects may have occurred: ${describe(error)}`);
				if (!effectsStarted && !delegated && !(error instanceof ActionNotDispatched)) throw new ActionNotDispatched("input_not_admitted", describe(error));
				throw error;
			} finally {
				await root?.detach().catch(() => undefined);
			}
		}
		if (tab.foreign) {
			this.#forget(tab);
			return;
		}
		if (this.#tabs.length === 1) await this.#newTab(seat);
		await tab.page.close();
		this.#forget(tab);
	}

	async #adoptTab(seat: Seat, options: { match?: string; preferVisible?: boolean } = {}): Promise<TabRef> {
		this.#assertOpen();
		if (this.#ownsBrowser) throw new ToolError("adoptTab is for a browser this driver attached to; a browser it launched has no page it did not open");
		const page = await pickAttachedPage(this.#browser, { ...(options.match === undefined ? {} : { matcher: options.match }), preferVisible: options.preferVisible ?? options.match === undefined });
		const known = this.#tabs.find((candidate) => candidate.page === page);
		if (known !== undefined && known.seat !== undefined && known.seat !== seat) fail("not_your_tab", NOT_YOUR_TAB);
		if (known !== undefined) known.seat = seat;
		const tab = known ?? (await this.#adopt(page.target(), seat, true, true));
		if (!tab) fail("tab_closed", "the page closed before it could be adopted");
		if (known) await this.#activate(seat, known);
		const raw = tab.target as unknown as { _targetId?: string };
		return { tabId: tab.id, targetId: raw._targetId ?? tab.id, url: tab.page.url(), title: await tab.page.title().catch(() => ""), active: tab === seat.active };
	}

	cdpEndpoint(): string {
		return this.#browser.wsEndpoint();
	}

	// -----------------------------------------------------------------------
	// Shutdown
	// -----------------------------------------------------------------------

	/**
	 * Stop everything this driver owns, bounded, and release the profile lease
	 * only on a CONFIRMED stop. Owned browser: await `browser.close()` (resolves
	 * once the process is gone). Relay: close our own tabs, disconnect, release.
	 * A failed close is not memoized, so a caller may try again.
	 */
	close(): Promise<void> {
		if (this.#closing) return this.#closing;
		this.#closing = this.#shutdown().finally(() => {
			this.#closing = undefined;
		});
		return this.#closing;
	}

	async #shutdown(): Promise<void> {
		this.#closed = true;
		this.#browser.off("targetcreated", this.#onTargetCreated);
		this.#browser.off("disconnected", this.#onDisconnected);
		await Promise.all([...this.#seats.values()].map((seat) => this.#silence(seat)));
		const tabs = [...this.#tabs];
		await Promise.all(tabs.map((tab) => tab.cdp.detach().catch(() => undefined)));

		if (!this.#ownsBrowser) {
			await this.#closeUnregisteredTargets();
			await Promise.all(tabs.map((tab) => (tab.foreign || tab.page.isClosed() ? undefined : tab.page.close().catch(() => undefined))));
			await this.#browser.disconnect().catch(() => undefined);
			this.#release();
			return;
		}
		try {
			await withTimeout(this.#browser.close(), CLOSE_TIMEOUT_MS, "browser.close");
		} catch (err) {
			// A confirmed-dead process is still a confirmed release.
			if (hasExited(this.#browser)) {
				this.#release();
				return;
			}
			fail(
				"close_failed",
				`the browser did not shut down (${describe(err)}); its profile lease is deliberately NOT released while that process may still be alive`,
			);
		}
		this.#release();
	}
	/** Lifetime compensation only: never replay a create, and never drop an unconfirmed owned ID. */
	async #closeUnregisteredTargets(): Promise<void> {
		if (this.#unregisteredOwnedTargets.size === 0) return;
		const root = await attachTo(this.#browser.target());
		try {
			const { targetInfos } = await root.send("Target.getTargets");
			const live = new Set(targetInfos.map((target) => target.targetId));
			for (const targetId of this.#unregisteredOwnedTargets) {
				if (live.has(targetId)) {
					const result = await withTimeout(root.send("Target.closeTarget", { targetId }), CLOSE_TIMEOUT_MS, "closing an unregistered owned tab");
					if (!result.success) throw new Error(`Chrome did not confirm closure of owned target ${targetId}`);
				}
				this.#unregisteredOwnedTargets.delete(targetId);
			}
		} finally {
			await root.detach().catch(() => undefined);
		}
	}


	/**
	 * Hard stop, for a `close` that hung. puppeteer's own close waits for the browser to exit with no bound, so a Chrome that will
	 * not exit never lets it finish: this kills the whole process tree instead, and releases the lease only once the browser
	 * process is seen to have exited. Safe beside a pending `close`: that one ends when the process does, and releasing is idempotent.
	 */
	async kill(options: { application?: boolean } = {}): Promise<void> {
		// A browser the pack attached to is never killed, only let go - at once: the connection goes first, so a detach that waits on a page that does not answer is rejected instead of waited out. The application behind
		// a `spawned` target is ended only when the caller asked (`close({ kill: true })`), never because a plain close was slow.
		if (!this.#ownsBrowser) {
			this.#closed = true;
			this.#browser.off("targetcreated", this.#onTargetCreated);
			this.#browser.off("disconnected", this.#onDisconnected);
			for (const seat of this.#seats.values()) void this.#silence(seat);
			await this.#closeUnregisteredTargets();
			const own = this.#tabs.filter((tab) => !tab.foreign && !tab.page.isClosed());
			if (own.length > 0) await Promise.race([Promise.all(own.map((tab) => tab.page.close().catch(() => undefined))), sleep(KILL_TAB_CLOSE_MS)]);
			await this.#browser.disconnect().catch(() => undefined);
			this.#release();
			if (options.application === true) await this.#terminate?.();
			return;
		}
		this.#closed = true;
		this.#browser.off("targetcreated", this.#onTargetCreated);
		this.#browser.off("disconnected", this.#onDisconnected);
		for (const seat of this.#seats.values()) void this.#silence(seat);
		const proc = this.#browser.process();
		if (proc === null) fail("kill_failed", "this browser has no process of ours to kill");
		if (!hasExited(this.#browser)) {
			const exited = waitForExit(proc, KILL_CONFIRM_MS);
			await killTree(proc);
			if (!(await exited)) fail("kill_failed", `the browser process ${proc.pid} was killed but was not seen to exit within ${KILL_CONFIRM_MS} ms`);
		}
		await this.#browser.disconnect().catch(() => undefined);
		this.#release();
	}

	// -----------------------------------------------------------------------
	// Internals — tabs
	// -----------------------------------------------------------------------

	/**
	 * Whether a new page target is ours. Everything in a Chrome we launched is.
	 * In the human's Chrome only pages our tabs opened (popups, target=_blank —
	 * `opener` is set even for noopener links). Task agents never run there.
	 */
	#owns(target: Target): boolean {
		if (this.#ownsBrowser) return true;
		const opener = target.opener();
		return opener !== undefined && this.#tabs.some((tab) => tab.target === opener);
	}

	#adopt(target: Target, seat: Seat | undefined, activate: boolean, foreign = false, readOnlySetup = false): Promise<Tab | undefined> {
		const known = this.#adopting.get(target);
		if (known) return known;
		const work = (async (): Promise<Tab | undefined> => {
			// Guarded before `target.page()`: a popup that opens a dialog as it loads would block puppeteer's own setup of it forever.
			const early = await guardPage(await attachTo(target), foreign);
			// Public asPage initializes a new target without the default viewport:
			// page() would apply it after hidden awaits, before our native fence.
			const page = readOnlySetup ? await target.asPage() : await target.page();
			if (!page || this.#closed || page.isClosed()) {
				await early.cdp.detach().catch(() => undefined);
				return undefined;
			}
			const home = seat?.dropped ? undefined : seat;
			const size = home === undefined ? { viewport: this.#viewport, scale: 1 } : { viewport: home.viewport, scale: home.scale };
			const tab = await prepareTab(page, size.viewport, size.scale, early, foreign || readOnlySetup, this.#agent, this.#screen);
			if (foreign) tab.foreign = true;
			if (this.#closed || page.isClosed()) {
				await tab.cdp.detach().catch(() => undefined);
				return undefined;
			}
			tab.seat = home;
			this.#tabs.push(tab);
			if (readOnlySetup && !foreign) this.#pendingNativeTabSetup.add(tab);
			this.#wire(tab);
			if (activate && home !== undefined) await this.#activate(home, tab);
			return tab;
		})();
		this.#adopting.set(target, work);
		work.catch(() => this.#adopting.delete(target));
		return work;
	}

	/**
	 * Loading, favicon and close tracking for one tab. Chrome reports
	 * `frameStartedLoading` only once the new document commits, so a page
	 * waiting on a slow server would look idle: a navigation the page requests
	 * (link, form, script) marks the tab loading at once, as `perform` does for
	 * navigations it starts.
	 */
	#wire(tab: Tab): void {
		const start = (event: { frameId: string }): void => {
			if (event.frameId !== tab.id) return;
			tab.loading = true;
			tab.navSeq += 1;
		};
		tab.cdp.on("Page.frameStartedLoading", start);
		tab.cdp.on("Page.frameRequestedNavigation", start);
		tab.cdp.on("Page.navigatedWithinDocument", (event) => {
			// A fragment or history.pushState navigation replaces no document and never "stops loading".
			if (event.frameId !== tab.id) return;
			tab.loading = false;
			this.#pageLoaded(tab);
		});
		tab.cdp.on("Page.downloadWillBegin", (event) => {
			// A link that downloads never replaces the document or stops loading it.
			if (event.frameId === tab.id) tab.loading = false;
		});
		tab.cdp.on("Page.frameStoppedLoading", (event) => {
			if (event.frameId !== tab.id) return;
			tab.loading = false;
			this.#loadFavicon(tab);
			this.#pageLoaded(tab);
		});
		tab.page.once("close", () => this.#forget(tab));
		// An agent browser has no Runtime events: its console comes from the Console domain on the tab's own session.
		watchPageLog(tab.page, (type, text) => {
			tab.log.push({ n: ++this.#logSeq, type, text });
			if (tab.log.length > MAX_LOG_ENTRIES) tab.log.shift();
		}, this.#agent ? tab.cdp : undefined);
		this.#loadFavicon(tab);
	}

	#pageLoaded(tab: Tab): void {
		const seat = tab.seat;
		if (this.#closed || seat === undefined || seat.dropped || tab !== seat.active || this.#onPageLoaded === undefined) return;
		try {
			this.#onPageLoaded(seat.key);
		} catch (error) {
			console.error("Page-loaded listener failed:", describe(error));
		}
	}

	#loadFavicon(tab: Tab): void {
		if (this.#closed || tab.page.isClosed()) return;
		void FAVICONS.load(tab.page.url(), () =>
			withTimeout(tab.page.evaluate(FAVICON_HREF_SCRIPT), FAVICON_SCRIPT_TIMEOUT_MS, "favicon lookup"),
		).catch(() => undefined);
	}

	#forget(tab: Tab): void {
		const index = this.#tabs.indexOf(tab);
		if (index < 0) return;
		const seat = tab.seat;
		const next = this.#neighbour(tab);
		this.#tabs.splice(index, 1);
		this.#pendingNativeTabSetup.delete(tab);
		this.#adopting.delete(tab.target);
		void tab.cdp.detach().catch(() => undefined);
		if (this.#closed) return;
		if (seat !== undefined && seat.active === tab) {
			seat.active = undefined;
			if (next !== undefined) void this.#activate(seat, next).catch(() => undefined);
			else void this.#stopScreencast(seat).catch(() => undefined);
		}
		if (this.#tabs.length === 0 && (this.#ownsBrowser || !tab.foreign)) {
			const replacing = seat === undefined || seat.dropped ? this.#openKeepAlive() : this.#openTab(seat);
			void replacing.catch((err) => console.error("Could not replace the last closed tab:", err));
		}
	}

	#neighbour(tab: Tab): Tab | undefined {
		const siblings = this.#tabs.filter((candidate) => candidate.seat === tab.seat);
		const index = siblings.indexOf(tab);
		return siblings[index + 1] ?? siblings[index - 1];
	}

	async #prepareOwnedTab(tab: Tab, guard?: EffectGuard, viewport = this.#sizeOf(tab).viewport, scale = this.#sizeOf(tab).scale): Promise<void> {
		let effectsStarted = false;
		try {
			if (guard !== undefined) {
				const admission = guard();
				if (admission !== undefined) await admission;
				guard.assertCurrent();
			}
			effectsStarted = true;
			await this.#fit(tab, viewport, scale);
			if (guard !== undefined) {
				const admission = guard();
				if (admission !== undefined) await admission;
				guard.assertCurrent();
			}
			await tab.cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
			if (this.#agent && !this.#agent.early) await tab.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: LOOPBACK_EXCEPTIONS });
			this.#pendingNativeTabSetup.delete(tab);
		} catch (error) {
			if (effectsStarted && error instanceof ActionNotDispatched) throw new Error(`tab setup may have occurred: ${describe(error)}`);
			if (guard !== undefined && !effectsStarted && !(error instanceof ActionNotDispatched)) throw new ActionNotDispatched("input_not_admitted", describe(error));
			throw error;
		}
	}

	async #activate(seat: Seat, tab: Tab, guard?: EffectGuard): Promise<void> {
		const setupNeeded = this.#pendingNativeTabSetup.has(tab);
		if (setupNeeded) await this.#prepareOwnedTab(tab, guard);
		if (guard !== undefined) {
			let effectsStarted = setupNeeded;
			try {
				const admission = guard();
				if (admission !== undefined) await admission;
				guard.assertCurrent();
				effectsStarted = true;
				if (!tab.foreign) await tab.cdp.send("Page.bringToFront");
				seat.active = tab;
				if (seat.watchers.size > 0) await this.#restartScreencast(seat);
				for (const width of seat.cardWatchers.keys()) void this.#restartCard(seat, width);
				return;
			} catch (error) {
				if (!effectsStarted) throw error instanceof ActionNotDispatched ? error : new ActionNotDispatched("input_not_admitted", describe(error));
				if (error instanceof ActionNotDispatched) throw new Error(`tab activation may have occurred: ${describe(error)}`);
				throw error;
			}
		}
		seat.active = tab;
		if (!tab.foreign) await tab.page.bringToFront().catch(() => undefined);
		if (seat.watchers.size > 0) await this.#restartScreencast(seat);
		for (const width of seat.cardWatchers.keys()) void this.#restartCard(seat, width);
	}

	#ownTab(seat: Seat, tabId: string): Tab {
		const tab = this.#tabs.find((candidate) => candidate.id === tabId);
		if (!tab) throw new ActionNotDispatched("unknown_tab", `no tab ${JSON.stringify(tabId)} in this browser`);
		if (tab.seat !== seat) throw new ActionNotDispatched("not_your_tab", NOT_YOUR_TAB);
		return tab;
	}

	#activeTab(seat: Seat): Tab {
		this.#assertOpen();
		const active = seat.active;
		if (active === undefined) fail("no_tab_of_yours", NO_TAB_OF_YOURS);
		if (active.page.isClosed()) fail("tab_closed", "The active tab just closed; read the state again.");
		if (!this.#tabs.includes(active)) fail("no_tab", "This browser has no page adopted right now (the one it had was let go): adopt another with the tab's name or match.");
		return active;
	}

	#assertOpen(): void {
		if (this.#closed) fail("browser_closed", "The browser is closed.");
	}

	// -----------------------------------------------------------------------
	// Internals — live screencast
	// -----------------------------------------------------------------------

	async #resize(seat: Seat, viewport: Viewport, scale: number, guard?: EffectGuard): Promise<void> {
		this.#assertOpen();
		const owned = this.#tabsOf(seat).filter((tab) => !tab.foreign);
		if (viewport.width === seat.viewport.width && viewport.height === seat.viewport.height && scale === seat.scale && !owned.some((tab) => this.#pendingNativeTabSetup.has(tab))) return;
		if (guard !== undefined) {
			let effectsStarted = false;
			let delegated = false;
			try {
				for (const tab of owned) {
					if (tab.foreign) continue;
					if (this.#pendingNativeTabSetup.has(tab)) {
						delegated = true;
						await this.#prepareOwnedTab(tab, guard, viewport, scale);
						effectsStarted = true;
						continue;
					}
					const admission = guard();
					if (admission !== undefined) await admission;
					guard.assertCurrent();
					effectsStarted = true;
					await this.#fit(tab, viewport, scale);
				}
				const admission = guard();
				if (admission !== undefined) await admission;
				guard.assertCurrent();
				this.#setSize(seat, viewport, scale);
				if (seat.watchers.size > 0) {
					await this.#stopScreencast(seat);
					await this.#restartScreencast(seat);
				}
				for (const width of seat.cardWatchers.keys()) void this.#restartCard(seat, width);
				return;
			} catch (error) {
				if (!effectsStarted && !delegated) throw error instanceof ActionNotDispatched ? error : new ActionNotDispatched("input_not_admitted", describe(error));
				if (error instanceof ActionNotDispatched) throw new Error(`viewport changes may have occurred: ${describe(error)}`);
				throw error;
			}
		}
		this.#setSize(seat, viewport, scale);
		await Promise.all(owned.map((tab) => this.#pendingNativeTabSetup.has(tab)
			? this.#prepareOwnedTab(tab)
			: this.#fit(tab, viewport, scale).catch(() => undefined)));
		if (seat.watchers.size > 0) {
			await this.#stopScreencast(seat);
			await this.#restartScreencast(seat);
		}
		for (const width of seat.cardWatchers.keys()) void this.#restartCard(seat, width);
	}

	#setSize(seat: Seat, viewport: Viewport, scale: number): void {
		seat.viewport = viewport;
		seat.scale = scale;
		if (this.#screen) {
			this.#screen.viewport = viewport;
			this.#screen.scale = scale;
		}
	}

	/** One tab's viewport, and for a headless browser the screen and window around it (agent-browser.ts `fitScreen`). */
	#fit(tab: Tab, viewport: Viewport, scale: number): Promise<void> {
		return this.#inTurn(tab, async () => {
			await tab.page.setViewport({ ...viewport, deviceScaleFactor: scale });
			if (this.#screen) await fitScreen(tab.cdp, viewport, scale);
		});
	}

	/**
	 * One capture or resize of a tab at a time. When a capture ends Chrome puts back the page size it had when the capture began, so a
	 * resize in between was undone: the View then drew a desktop page squeezed into a phone. A capture that hangs is waited for this long.
	 */
	#inTurn<T>(tab: Tab, work: () => Promise<T>): Promise<T> {
		const turn = (tab.turn ?? Promise.resolve()).then(work);
		tab.turn = withTimeout(turn, STILL_CAPTURE_TIMEOUT_MS, "page capture").catch(() => undefined);
		return turn;
	}

	#restartCard(seat: Seat, width: 480 | 1280): Promise<void> {
		seat.cardRestartDirty.add(width);
		const pending = seat.cardChains.get(width);
		if (pending) return pending;
		const step: Promise<void> = Promise.resolve().then(async () => {
			while (seat.cardRestartDirty.delete(width)) {
				const old = seat.cardCasts.get(width);
				const watchers = seat.cardWatchers.get(width);
				const tab = seat.active;
				const viewport = seat.viewport;
				const wanted = !this.#closed && Boolean(watchers?.size) && tab !== undefined && !tab.page.isClosed();
				if (wanted && old?.tab === tab && old.viewport === viewport) continue;
				if (old) {
					seat.cardCasts.delete(width);
					old.cdp.off("Page.screencastFrame", old.onFrame);
					await old.cdp.send("Page.stopScreencast").catch(() => undefined);
					await old.cdp.detach().catch(() => undefined);
				}
				if (!wanted || tab === undefined) continue;
				const cdp = await attachTo(tab.page.target());
				if (this.#closed || seat.active !== tab || seat.viewport !== viewport || !seat.cardWatchers.get(width)?.size) {
					await cdp.detach().catch(() => undefined);
					continue;
				}
				const scale = Math.min(1, width / viewport.width);
				const maxHeight = Math.max(1, Math.ceil(viewport.height * scale));
				const current = (cast: CardCast): boolean => seat.cardCasts.get(width) === cast && seat.active === tab && seat.viewport === cast.viewport && !this.#closed;
				const cast: CardCast = {
					cdp, tab, width, viewport, frame: null,
					onFrame: event => {
						void cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => undefined);
						if (!current(cast)) return;
						const jpeg = Buffer.from(event.data, "base64");
						const frame: LiveFrame = { id: `card-${tab.id}-${++this.#frameSeq}`, jpeg, viewport: cast.viewport, capturedAt: Date.now() };
						cast.frame = frame;
						for (const watcher of seat.cardWatchers.get(width) ?? []) watcher(frame);
					},
				};
				seat.cardCasts.set(width, cast);
				cdp.on("Page.screencastFrame", cast.onFrame);
				await cdp.send("Page.startScreencast", { format: "jpeg", quality: width === 480 ? 50 : 60, maxWidth: width, maxHeight, everyNthFrame: 15 }).catch(() => undefined);
				void (async () => {
					await sleep(FIRST_FRAME_WAIT_MS);
					if (!current(cast) || cast.frame !== null) return;
					const shot = await this.#stillOf(tab, cdp, width === 480 ? 50 : 60, width);
					if (shot && current(cast) && cast.frame === null) {
						const frame: LiveFrame = { id: `card-${tab.id}-${++this.#frameSeq}`, jpeg: shot, viewport: cast.viewport, capturedAt: Date.now() };
						cast.frame = frame;
						for (const watcher of seat.cardWatchers.get(width) ?? []) watcher(frame);
					}
				})();
			}
		}).catch(() => undefined).finally(() => {
			if (seat.cardChains.get(width) !== step) return;
			seat.cardChains.delete(width);
			if (seat.cardRestartDirty.has(width)) return this.#restartCard(seat, width);
		});
		seat.cardChains.set(width, step);
		return step;
	}

	#restartScreencast(seat: Seat): Promise<void> {
		const step = seat.castChain.then(async () => {
			const tab = seat.active;
			if (seat.cast?.tab === tab || seat.watchers.size === 0) return;
			await this.#stopScreencastNow(seat);
			if (this.#closed || tab === undefined || tab.page.isClosed()) return;
			const measured = tab.foreign && !(tab.loading && tab.measured) ? await this.#measure(tab) : undefined;
			const fresh = !tab.foreign || measured !== undefined;
			const geometry = measured ?? tab.measured ?? this.#sizeOf(tab);
			if (this.#closed || tab.page.isClosed()) return;
			const bounds = { width: Math.round(geometry.viewport.width * geometry.scale), height: Math.round(geometry.viewport.height * geometry.scale) };
			const cast: Screencast = {
				tab,
				viewport: geometry.viewport,
				bounds,
				fresh,
				frame: null,
				onFrame: (event) => {
					void tab.cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => undefined);
					if (seat.cast !== cast) return;
					// A picture from the middle of a resize is not the page's size, and a page at rest sends no other: one is taken instead.
					const { deviceWidth, deviceHeight } = event.metadata;
					if (this.#screen !== undefined && (deviceWidth !== cast.viewport.width || deviceHeight !== cast.viewport.height)) return void this.#still(seat, cast);
					const jpeg = Buffer.from(event.data, "base64");
					if (tab.foreign) this.#emitFollowingWindow(seat, cast, event.metadata, jpeg);
					else this.#emit(seat, cast, jpeg);
				},
			};
			seat.cast = cast;
			tab.cdp.on("Page.screencastFrame", cast.onFrame);
			await this.#castAt(tab, bounds);
			void this.#stillIfNone(seat, cast);
		});
		seat.castChain = step.catch(() => undefined);
		return step;
	}

	#castAt(tab: Tab, bounds: { readonly width: number; readonly height: number }): Promise<void> {
		return tab.cdp
			.send("Page.startScreencast", { format: "jpeg", quality: SCREENCAST_QUALITY, maxWidth: bounds.width, maxHeight: bounds.height, everyNthFrame: 1 })
			.then(() => undefined, () => undefined);
	}

	#emit(seat: Seat, cast: Screencast, jpeg: Uint8Array): void {
		const frame: LiveFrame = { id: `live-${cast.tab.id}-${++this.#frameSeq}`, jpeg, viewport: cast.viewport, capturedAt: Date.now() };
		cast.frame = frame;
		for (const listener of [...seat.watchers]) {
			try {
				listener(frame);
			} catch (error) {
				console.error("A live frame listener failed:", error);
			}
		}
	}

	#emitFollowingWindow(seat: Seat, cast: Screencast, metadata: Protocol.Page.ScreencastFrameMetadata, jpeg: Uint8Array): void {
		this.#emit(seat, cast, jpeg);
		const windowKey = `${metadata.deviceWidth}x${metadata.deviceHeight}`;
		if (windowKey === cast.windowKey) return;
		const previous = cast.windowKey;
		cast.windowKey = windowKey;
		if (previous === undefined && cast.fresh) return;
		void this.#measure(cast.tab).then((geometry) => {
			if (seat.cast !== cast) return;
			if (geometry === undefined) {
				if (cast.windowKey === windowKey) cast.windowKey = previous;
				return;
			}
			const { viewport, scale } = geometry;
			const bounds = { width: Math.round(viewport.width * scale), height: Math.round(viewport.height * scale) };
			if (cast.bounds !== undefined && (bounds.width > cast.bounds.width || bounds.height > cast.bounds.height)) {
				cast.bounds = bounds;
				seat.castChain = seat.castChain
					.then(async () => {
						if (seat.cast !== cast) return;
						await cast.tab.cdp.send("Page.stopScreencast").catch(() => undefined);
						if (seat.cast === cast) await this.#castAt(cast.tab, bounds);
					})
					.catch(() => undefined);
			}
			if (viewport.width === cast.viewport.width && viewport.height === cast.viewport.height) return;
			cast.viewport = viewport;
			if (cast.frame !== null) this.#emit(seat, cast, cast.frame.jpeg);
		});
	}

	async #stillIfNone(seat: Seat, cast: Screencast): Promise<void> {
		await sleep(FIRST_FRAME_WAIT_MS);
		if (cast.frame === null) await this.#still(seat, cast);
	}

	/** The page as it is now, unless the stream brings a picture first. */
	async #still(seat: Seat, cast: Screencast): Promise<void> {
		if (cast.stilling || seat.cast !== cast) return;
		cast.stilling = true;
		const drawn = cast.frame;
		const wanted = () => seat.cast === cast && cast.frame === drawn;
		const shot = await this.#inTurn(cast.tab, async () =>
			wanted() ? await this.#read(() => cast.tab.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: SCREENCAST_QUALITY })) : null,
		).catch(() => null);
		cast.stilling = false;
		if (shot !== null && wanted()) this.#emit(seat, cast, Buffer.from(shot.data, "base64"));
	}

	#stopScreencast(seat: Seat): Promise<void> {
		const step = seat.castChain.then(() => this.#stopScreencastNow(seat));
		seat.castChain = step.catch(() => undefined);
		return step;
	}

	async #stopScreencastNow(seat: Seat): Promise<void> {
		const cast = seat.cast;
		if (!cast) return;
		seat.cast = undefined;
		cast.tab.cdp.off("Page.screencastFrame", cast.onFrame);
		if (!cast.tab.page.isClosed()) await cast.tab.cdp.send("Page.stopScreencast").catch(() => undefined);
	}

	// -----------------------------------------------------------------------
	// Internals — reads
	// -----------------------------------------------------------------------

	/**
	 * One read-only CDP call, retried with backoff across a navigation's
	 * detach window. Reads have no effect, so re-reading is safe; the last
	 * error is rethrown once the window is exhausted.
	 */
	async #read<T>(send: () => Promise<T>): Promise<T> {
		for (const delay of READ_RETRY_DELAYS_MS) {
			this.#assertOpen();
			try {
				return await send();
			} catch {
				await sleep(delay);
			}
		}
		this.#assertOpen();
		return await send();
	}

	/** Guarded field replacement: utility-world preparation, then native fences. */
	async #guardedFill(seat: Seat, selector: string, text: string, guard: EffectGuard, refusePassword = true): Promise<void> {
		const tab = this.#activeTab(seat);
		const { handle, frame } = await this.#resolve(tab.page, selector);
		// Pinned puppeteer-core 25.11: api/Frame.ts marks client @internal;
		// cdp/Frame.ts returns the frame's current renderer session (including OOPIF).
		// Like utilityWorld below, this is deliberate pinned interop, not a shim.
		let field: ElementHandle<Element> | undefined;
		let effectsStarted = false;
		try {
			const client = (frame as Frame & { readonly client: CDPSession }).client;
			// Reuse the pinned utility world: page scripts cannot replace our checks.
			field = await utilityWorld(frame).adoptHandle(handle);
			if ((frame as Frame & { readonly client: CDPSession }).client !== client) {
				throw new ActionNotDispatched("frame_changed", "the field changed renderer before typing");
			}
			const target = field.remoteObject().objectId;
			if (target === undefined) throw new ActionNotDispatched("no_element", "the field has no renderer object");
			const call = (fn: string) => client.send("Runtime.callFunctionOn", { objectId: target, functionDeclaration: fn, returnByValue: true });
			const check = await call(`function () {
				if (!this.isConnected) return "detached";
				if (this.tagName === "INPUT" && this.type.toLowerCase() === "password") return "password";
				if (this.readOnly || this.disabled) return "readonly";
				return "ok";
			}`);
			if (check.exceptionDetails) throw new ActionNotDispatched("field_unreadable", "the field could not be checked before typing");
			if (check.result.value !== "ok" && !(check.result.value === "password" && !refusePassword)) throw new ActionNotDispatched("not_editable", `the field is ${String(check.result.value)}; nothing was typed`);
			const admission = guard();
			if (admission !== undefined) await admission;
			guard.assertCurrent();
			effectsStarted = true;
			await client.send("DOM.focus", { objectId: target });
			const selectAdmission = guard();
			if (selectAdmission !== undefined) await selectAdmission;
			guard.assertCurrent();
			const selected = await call(`function () { return (${String(SELECT_ALL_SCRIPT)})(this); }`);
			if (selected.exceptionDetails) throw new Error("the field's selection failed after focus");
			if (!selected.result.value) {
				const modifier = process.platform === "darwin" ? "Meta" : "Control";
				const modifierAdmission = guard();
				if (modifierAdmission !== undefined) await modifierAdmission;
				guard.assertCurrent();
				try {
					await tab.page.keyboard.down(modifier);
					const keyAdmission = guard();
					if (keyAdmission !== undefined) await keyAdmission;
					guard.assertCurrent();
					try { await tab.page.keyboard.down("KeyA"); }
					finally { await this.#releaseKey(tab.page, "KeyA", guard); }
				} finally {
					// Always release our modifier, even if authority was withdrawn.
					await this.#releaseKey(tab.page, modifier, guard);
				}
			}
			const inputAdmission = guard();
			if (inputAdmission !== undefined) await inputAdmission;
			// Admission can await: re-check target safety afterwards, then make
			// the synchronous authority assertion at the actual native send.
			const focus = await call(`function () {
				if (this.readOnly || this.disabled) return "readonly";
				return (${String(TYPE_TARGET_SCRIPT)})(this);
			}`);
			if (focus.exceptionDetails || (focus.result.value !== "ok" && !(focus.result.value === "password" && !refusePassword))) throw new Error("the field lost its permitted editable focus after selection");
			guard.assertCurrent();
			if (text.length > 0) await tab.cdp.send("Input.insertText", { text });
			else {
				try { await tab.page.keyboard.down("Backspace"); }
				finally { await this.#releaseKey(tab.page, "Backspace", guard); }
			}
		} catch (error) {
			// Focus/selection/key effects make every later failure spent/unknown.
			if (!effectsStarted) throw error instanceof ActionNotDispatched ? error : new ActionNotDispatched("input_not_dispatched", describe(error));
			if (error instanceof ActionNotDispatched) throw new Error(`publication input may have reached the page: ${describe(error)}`);
			throw error;
		} finally {
			await field?.dispose().catch(() => undefined);
			await handle.dispose().catch(() => undefined);
		}
	}

	async #selectInCombobox(page: Page, selector: string, wanted: string, guard?: EffectGuard): Promise<boolean> {
		const { handle } = await this.#resolve(page, selector);
		let effectsStarted = false;
		try {
			if ((await handle.evaluate(SELECT_TARGET_SCRIPT)) !== "combobox") return false;
			await pickInCombobox(page, handle, wanted, {
				signal: AbortSignal.timeout(ACTION_TIMEOUT_MS),
				budgetMs: ACTION_TIMEOUT_MS,
				beforeEffect: async () => {
					if (guard !== undefined) {
						const admission = guard();
						if (admission !== undefined) await admission;
						guard.assertCurrent();
					}
					effectsStarted = true;
				},
				describe: `select ${JSON.stringify(selector)}`,
			});
			return true;
		} catch (error) {
			if (effectsStarted) throw error instanceof ActionNotDispatched ? new Error(`select may have changed the page: ${describe(error)}`) : error;
			throw error instanceof ActionNotDispatched ? error : new ActionNotDispatched("no_option", describe(error));
		} finally {
			await handle.dispose().catch(() => undefined);
		}
	}

	/** Select's read is prepared in the owned utility clone; only the fixed mutation is fenced. */
	async #guardedSelect(seat: Seat, selector: string, wanted: string, guard: EffectGuard): Promise<void> {
		const { handle, frame } = await this.#resolve(this.#activeTab(seat).page, selector);
		let field: ElementHandle<Element> | undefined;
		let effectsStarted = false;
		try {
			const client = (frame as Frame & { readonly client: CDPSession }).client;
			field = await utilityWorld(frame).adoptHandle(handle);
			if ((frame as Frame & { readonly client: CDPSession }).client !== client) throw new ActionNotDispatched("frame_changed", "the select changed renderer");
			const objectId = field.remoteObject().objectId;
			if (objectId === undefined) throw new ActionNotDispatched("no_element", "the select has no renderer object");
			const value = await field.evaluate((el, wanted) => {
				if (!(el instanceof HTMLSelectElement)) return null;
				const option = Array.from(el.options).find((candidate) => candidate.value === wanted || candidate.text.trim() === wanted);
				return option ? option.value : null;
			}, wanted);
			if (value === null) throw new ActionNotDispatched("no_option", `${JSON.stringify(selector)} has no option ${JSON.stringify(wanted)}`);
			const admission = guard();
			if (admission !== undefined) await admission;
			guard.assertCurrent();
			effectsStarted = true;
			const result = await client.send("Runtime.callFunctionOn", {
				objectId,
				functionDeclaration: `function (value) {
					if (!(this instanceof HTMLSelectElement)) throw new Error("Element is not a <select> element.");
					if (!this.multiple) {
						for (const option of this.options) option.selected = false;
						for (const option of this.options) {
							if (option.value === value) { option.selected = true; break; }
						}
					} else {
						for (const option of this.options) option.selected = option.value === value;
					}
					this.dispatchEvent(new Event("input", { bubbles: true }));
					this.dispatchEvent(new Event("change", { bubbles: true }));
				}`,
				arguments: [{ value }],
				returnByValue: true,
			});
			if (result.exceptionDetails) throw new Error("select failed after native mutation began");
		} catch (error) {
			if (!effectsStarted) throw error instanceof ActionNotDispatched ? error : new ActionNotDispatched("input_not_admitted", describe(error));
			if (error instanceof ActionNotDispatched) throw new Error(`select may have changed the page: ${describe(error)}`);
			throw error;
		} finally {
			await field?.dispose().catch(() => undefined);
			await handle.dispose().catch(() => undefined);
		}
	}

	/**
	 * Replace a field's content: focus, select all, and ONE native input
	 * operation — no transient empty value, and the text never appears in argv
	 * or a log. `refusePassword` refuses a password input before any input event.
	 */
	async #type(page: Page, selector: string, text: string, refusePassword: boolean): Promise<void> {
		const { handle } = await this.#resolve(page, selector);
		let effectsStarted = false;
		try {
			if (refusePassword && (await handle.evaluate(IS_PASSWORD_SCRIPT))) {
				throw new ActionNotDispatched("password_field", `${JSON.stringify(selector)} is a password field, which a publish never reads back; log in with browser_act or browser_task`);
			}
			effectsStarted = true;
			await handle.focus();
			if (!(await handle.evaluate(SELECT_ALL_SCRIPT))) {
				const modifier = process.platform === "darwin" ? "Meta" : "Control";
				await page.keyboard.down(modifier);
				try {
					await page.keyboard.press("KeyA");
				} finally {
					await page.keyboard.up(modifier);
				}
			}
			// The page may have moved focus since `focus()` (or swapped in a
			// password input): the text goes only where it was aimed.
			const focus = await handle.evaluate(TYPE_TARGET_SCRIPT);
			if (focus === "elsewhere") throw new ActionNotDispatched("focus_moved", `${JSON.stringify(selector)} lost focus before typing; nothing was typed`);
			if (refusePassword && focus === "password") {
				throw new ActionNotDispatched("password_field", `${JSON.stringify(selector)} has a password field focused, which a publish never reads back; nothing was typed`);
			}
			if (text.length > 0) await page.keyboard.sendCharacter(text);
			else await page.keyboard.press("Backspace");
		} catch (error) {
			if (effectsStarted && error instanceof ActionNotDispatched) throw new Error(`typing effects may have occurred: ${describe(error)}`);
			throw error;
		} finally {
			await handle.dispose().catch(() => undefined);
		}
	}

	/**
	 * `useSavedPassword` / `generatePassword`: REPLACE `field`'s content with
	 * the password `source` gives for the field's own frame origin. Every check
	 * runs in puppeteer's utility world, an isolated world page script cannot
	 * reach, so the page cannot fake its origin (`window.origin` is replaceable
	 * in its own world), a password type, or focus. The origin is the FRAME's,
	 * never the top page's, and a field that is not a password input is refused
	 * before `source` is asked, so nothing is minted for it. The final focus,
	 * the re-check of type, origin and focus, and the insert are ONE evaluate
	 * on the field (INSERT_PASSWORD_SCRIPT): the text is bound to that element's
	 * document, never page-wide input a page could redirect between a check and
	 * a keystroke. No password is an error, never a fallback. Once a generated
	 * secret may be stored, or focus/insert dispatched, rejection is uncertain.
	 */
	async #typePassword(
		target: { handle: ElementHandle<Element>; frame: Frame },
		action: BrowserAction,
		source: PasswordSource | undefined,
		guard?: EffectGuard,
	): Promise<PerformOutcome> {
		const { handle, frame } = target;
		const flag = action.generatePassword ? "generatePassword" : "useSavedPassword";
		let field: ElementHandle<Element> | null = null;
		let effectsStarted = false;
		try {
			if (!source) throw new ActionNotDispatched("bad_action", `${flag} needs the profile's password store`);
			const client = guard === undefined ? undefined : (frame as Frame & { readonly client: CDPSession }).client;
			field = await utilityWorld(frame).adoptHandle(handle);
			if (client !== undefined && (frame as Frame & { readonly client: CDPSession }).client !== client) throw new ActionNotDispatched("frame_changed", "the password field changed renderer");
			const objectId = field.remoteObject().objectId;
			if (guard !== undefined && objectId === undefined) throw new ActionNotDispatched("no_element", "the password field has no renderer object");
			const before = await field.evaluate(SAVED_PASSWORD_TARGET_SCRIPT);
			if (!before.password) {
				throw new ActionNotDispatched("not_password_field", `${flag} types only into a password field (input type=password), and this field is not one; nothing was typed or saved`);
			}
			let value: string | undefined;
			try {
				if (guard !== undefined) {
					const admission = guard();
					if (admission !== undefined) await admission;
					guard.assertCurrent();
					// Reading a saved secret is preparation, not a native/store effect.
				}
				if (action.generatePassword) effectsStarted = true;
				value = source(before.origin);
			} catch (error) {
				throw error instanceof BrowserRuntimeError
					? new ActionNotDispatched(error.code, error.message)
					: new ActionNotDispatched("credentials_unreadable", describe(error));
			}
			if (!value) {
				throw new ActionNotDispatched("no_saved_password", `no saved password for ${before.origin}; for a sign-up pass generatePassword: true, or pass text`);
			}
			let inserted: string;
			if (guard === undefined) {
				effectsStarted = true;
				inserted = await field.evaluate(INSERT_PASSWORD_SCRIPT, value, before.origin);
			}
			else {
				const admission = guard();
				if (admission !== undefined) await admission;
				guard.assertCurrent();
				effectsStarted = true;
				const result = await client!.send("Runtime.callFunctionOn", {
					objectId: objectId!,
					functionDeclaration: `function (value, origin) { return (${String(INSERT_PASSWORD_SCRIPT)})(this, value, origin); }`,
					arguments: [{ value }, { value: before.origin }],
					returnByValue: true,
				});
				if (result.exceptionDetails) throw new Error("password insertion failed after dispatch");
				inserted = String(result.result.value);
			}
			if (inserted === "inserted") return { passwordOrigin: before.origin };
			if (inserted === "rejected") throw new ActionNotDispatched("not_password_field", "the password field refused the text; nothing was typed");
			throw new ActionNotDispatched("focus_moved", `the password field lost ${inserted === "not_password" ? "its password type" : inserted === "origin" ? "its origin" : "focus"} before typing; nothing was typed`);
		} catch (error) {
			if (effectsStarted && error instanceof ActionNotDispatched) throw new Error(`password effects may have occurred: ${describe(error)}`);
			if (guard !== undefined && !effectsStarted && !(error instanceof ActionNotDispatched)) throw new ActionNotDispatched("input_not_admitted", describe(error));
			throw error;
		} finally {
			await field?.dispose().catch(() => undefined);
			await handle.dispose().catch(() => undefined);
		}
	}

	/**
	 * The element that has focus, in whichever frame holds it (cross-origin
	 * and out-of-process frames included), read in each frame's utility world.
	 * None, or an unreadable frame when none was found, is a certain non-event.
	 */
	async #focusedField(page: Page): Promise<{ handle: ElementHandle<Element>; frame: Frame }> {
		let unreadable: unknown = null;
		for (const frame of page.frames()) {
			if (frame.detached) continue;
			try {
				const found = await utilityWorld(frame).evaluateHandle(FOCUSED_LEAF_SCRIPT);
				const element = found.asElement();
				if (element) return { handle: element as ElementHandle<Element>, frame };
				await found.dispose();
			} catch (error) {
				unreadable ??= error;
			}
		}
		const why = unreadable === null ? "" : ` (${describe(unreadable)})`;
		throw new ActionNotDispatched("no_focus", `no field has focus; click the password field first, or type into it by selector${why}; nothing was typed`);
	}

	/**
	 * Resolve `selector` — plain, or `@<ref> <css>` for a child frame — to an
	 * element and the frame it is in. Element resolution is read-only, so a
	 * miss here is a certain non-event.
	 */
	async #resolve(page: Page, selector: string): Promise<{ handle: ElementHandle<Element>; frame: Frame }> {
		const { frame, css, tag } = aim(page, selector);
		const handle = await frame.waitForSelector(css, { timeout: ACTION_TIMEOUT_MS }).catch(() => null);
		if (!handle) throw new ActionNotDispatched("no_element", `selector ${JSON.stringify(selector)} did not resolve to an element`);
		// The wait can outlast a navigation of that frame to another site.
		if (tag !== null && (frame.detached || frameTag(frame) !== tag)) {
			await handle.dispose().catch(() => undefined);
			throw frameChanged(selector);
		}
		return { handle, frame };
	}
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/**
 * A navigation this driver started: the tab reads as loading from the moment
 * it is sent (Chrome's own loading events only begin at commit). A failed
 * navigation leaves the old document idle; a successful one clears on
 * `frameStoppedLoading`.
 */
async function navigating<T>(tab: Tab, navigation: Promise<T>): Promise<T> {
	tab.loading = true;
	try {
		return await navigation;
	} catch (err) {
		tab.loading = false;
		throw err;
	}
}

type DriverAction = BrowserAction | ({ kind: "upload" } & UploadRequest);

function uploadMismatch(page: Page, frame: Frame, request: UploadRequest): string | undefined {
	const tab = originOf(page.url()) ?? page.url();
	if (tab !== request.origin) return `upload_mismatch: the tab is on ${tab}, not ${request.origin}`;
	const expected = request.frameOrigin ?? request.origin;
	const holder = frame.detached ? "a frame that is gone" : (originOf(frame.url()) ?? frame.url());
	return holder === expected ? undefined : `upload_mismatch: the element is in ${holder}, not ${expected}`;
}

function requireField(value: unknown, name: string, allowEmpty = false): string {
	if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
		throw new ActionNotDispatched("bad_action", `${name} is required`);
	}
	return value;
}

function requireNumber(value: unknown, name: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new ActionNotDispatched("bad_action", `${name} is required`);
	}
	return value;
}

/** True only when the child process is provably gone. */
function hasExited(browser: Browser): boolean {
	const proc = browser.process();
	return proc !== null && (proc.exitCode !== null || proc.signalCode !== null);
}

/** Resolves true once `proc` has exited (at once when it already has), false if it has not within `ms`. */
function waitForExit(proc: ChildProcess, ms: number): Promise<boolean> {
	if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const onExit = (): void => {
		clearTimeout(timer);
		resolve(true);
	};
	const timer = setTimeout(() => {
		proc.off("exit", onExit);
		resolve(false);
	}, ms);
	proc.once("exit", onExit);
	return promise;
}

const execFileAsync = promisify(execFile);

/**
 * The `taskkill` arguments that end `proc` and everything it started, or undefined when there is nothing to end. A pid names a
 * process only while it is running: once `proc` has exited the number may already belong to an unrelated program, so an exited
 * process gets no command at all, and the image filter makes a number that was reused by a program of another name match nothing.
 * `/T` still takes the whole tree below a match, whatever the children are called (crashpad, GPU and renderer helpers).
 */
export function taskkillArgs(proc: Pick<ChildProcess, "pid" | "spawnfile" | "exitCode" | "signalCode">): string[] | undefined {
	if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return undefined;
	return ["/pid", String(proc.pid), "/T", "/F", "/FI", `IMAGENAME eq ${win32.basename(proc.spawnfile)}`];
}

/**
 * Kill `proc` and everything it started. Windows: `taskkill /T` (killing only the browser process leaves its helpers running).
 * Elsewhere: the process group, which puppeteer makes Chrome the leader of, then the process itself if the group could not be signalled.
 */
async function killTree(proc: ChildProcess): Promise<void> {
	const pid = proc.pid;
	if (pid === undefined) return;
	if (process.platform === "win32") {
		// Decided here, right before the command starts: the process may have exited since the caller looked.
		const args = taskkillArgs(proc);
		if (args !== undefined) await execFileAsync("taskkill", args, { windowsHide: true }).catch(() => proc.kill());
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		proc.kill("SIGKILL");
	}
}

/**
 * puppeteer's per-frame utility world: an isolated world, so page script can
 * reach neither its globals nor its prototypes. `isolatedRealm()` and
 * `adoptHandle()` are on every CDP frame of the pinned puppeteer-core but
 * marked internal, so they are typed here.
 */
interface UtilityWorld {
	adoptHandle<T extends ElementHandle<Element>>(handle: T): Promise<T>;
	evaluateHandle<R>(fn: () => R): Promise<JSHandle<R>>;
	evaluate<A extends unknown[], R>(fn: (...args: A) => R, ...args: A): Promise<Awaited<R>>;
}
function utilityWorld(frame: Frame): UtilityWorld {
	// Reason: internal API of the pinned puppeteer-core (see UtilityWorld).
	return (frame as unknown as { isolatedRealm(): UtilityWorld }).isolatedRealm();
}

/**
 * The active page's child frames, depth first, each with its `@<ref>`: the
 * 1-based child-index path, `~`, and the frame's tag. Bounded.
 */
function childFrames(page: Page): Array<{ frame: Frame; ref: string }> {
	const out: Array<{ frame: Frame; ref: string }> = [];
	const walk = (parent: Frame, prefix: string): void => {
		parent.childFrames().forEach((frame, i) => {
			if (out.length >= MAX_SNAPSHOT_FRAMES || frame.detached) return;
			const path = prefix ? `${prefix}.${i + 1}` : `${i + 1}`;
			out.push({ frame, ref: `${path}~${frameTag(frame)}` });
			walk(frame, path);
		});
	};
	walk(page.mainFrame(), "");
	return out;
}

/**
 * A short tag of a frame's identity (the browser's frame id) and its current
 * origin, both as the browser reports them, never as the page claims: the
 * same iframe navigated to another site gets a different tag.
 */
function frameTag(frame: Frame): string {
	let origin = "null";
	try {
		origin = new URL(frame.url()).origin;
	} catch {
		// No URL yet: the origin stays "null".
	}
	// `_id` (the CDP frame id) is on every frame of the pinned puppeteer-core, but stripped from its public types.
	if (!("_id" in frame) || typeof frame._id !== "string") throw new Error("puppeteer-core frames carry no _id; frame refs cannot be tagged");
	return createHash("sha256").update(`${frame._id}\n${origin}`).digest("hex").slice(0, 8);
}

function frameChanged(selector: string): ActionNotDispatched {
	const ref = selector.split(/\s/, 1)[0];
	return new ActionNotDispatched("no_frame", `frame changed (${ref} no longer names the frame the snapshot described); take a new browser_snapshot`);
}

/**
 * The frame a `@<path>~<tag>` names, only while it is still the frame the
 * snapshot tagged; anything else is a certain non-event.
 */
function frameAt(page: Page, path: string, tag: string): Frame {
	let frame = page.mainFrame();
	for (const step of path.split(".")) {
		const next = frame.childFrames()[Number(step) - 1];
		if (!next || next.detached) throw frameChanged(`@${path}~${tag}`);
		frame = next;
	}
	if (frameTag(frame) !== tag) throw frameChanged(`@${path}~${tag}`);
	return frame;
}

/**
 * The frame a selector aims at and the CSS to run there: the main frame for a
 * plain selector, a child frame for `@<ref> <css>` (`tag` is that ref's
 * identity tag, to re-check after any wait). A stale or hand-written ref is
 * refused before anything runs.
 */
function aim(page: Page, selector: string): { frame: Frame; css: string; tag: string | null } {
	const aimed = FRAME_SELECTOR.exec(selector);
	if (!aimed && FRAME_REF_LIKE.test(selector)) throw frameChanged(selector);
	if (!aimed) return { frame: page.mainFrame(), css: selector, tag: null };
	return { frame: frameAt(page, aimed[1] as string, aimed[2] as string), css: aimed[3] as string, tag: aimed[2] as string };
}

/** Where a child frame's content box starts in the main viewport, or null when it has no box (not rendered). */
async function frameOffset(frame: Frame): Promise<{ x: number; y: number } | null> {
	const element = await frame.frameElement();
	if (!element) return null;
	try {
		const box = await element.boundingBox();
		if (!box || box.width <= 0 || box.height <= 0) return null;
		const inset = await element.evaluate(FRAME_INSET_SCRIPT);
		return { x: box.x + inset.x, y: box.y + inset.y };
	} finally {
		await element.dispose().catch(() => undefined);
	}
}

function describe(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** puppeteer's TimeoutError, by name: an agent browser's errors come from its own copy of the library (agent-puppeteer.ts), not the class this file imports. */
function isTimeout(err: unknown): boolean {
	return err instanceof Error && err.name === "TimeoutError";
}
