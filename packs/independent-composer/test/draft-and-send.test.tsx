/** WHAT BREAKS IN THE PRODUCT IF THIS GOES RED: you send a message and its words stay in the
 *  field until the whole reply has finished, so you delete them by hand every time (owner
 *  report 2026-12-22); or a send is refused and the words are gone for good; or another
 *  session's words sit in the field after a switch.
 *
 *  `actions.sendMessage` resolves when the TURN settles, never at delivery, so the field
 *  empties at the gesture and only a refusal puts the words back.
 *
 *  HARNESS NOTE: `@fraym/ui` is a HOST-RESOLVED external, never a pack
 *  dependency (see vite.config.ts `rollupOptions.external`), so it is replaced
 *  here by the smallest honest stand-ins: a `Composer` that records the props it
 *  is handed, and a `useObservable` that is the real `useSyncExternalStore`.
 *  What is under test is this pack's OWN section wiring — the send mapping, the
 *  draft persistence, and the acknowledgement. The one part that is NOT a
 *  stand-in is the View-context binding (`useSectionViewContext`): it is the
 *  kit's real hook, mounted under the kit's real `HostStoreProvider` over a
 *  store that answers `seat/scope` for the session under test, exactly as the
 *  host's seat boundary does for a pack. `react`, `react-dom` and
 *  `linkedom` come from the Dimension monorepo this repo is mounted into, which
 *  is where pack tests run (marketplace CI validates only what is standalone).
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { type HostStore, SEAT_SCOPE_KEY } from "@fraym/driver";
import type { ViewContextEntry } from "../../../../fraym/packages/ui/src/features/composer/composer-view-context";
import * as composerDraft from "../../../../fraym/packages/ui/src/features/composer/session-composer-draft";
import {
	stageSessionViewContext,
	takeSessionViewContexts,
} from "../../../../fraym/packages/ui/src/features/composer/session-composer-draft";
import { sessionRefKey } from "../../../../fraym/packages/ui/src/shell/session-groups";
import { HostStoreProvider } from "../../../../fraym/packages/ui/src/shell/space/store-binding";

// ── The published parts, replaced by stand-ins ───────────────────────────────

interface ComposerCapture {
	readonly value: string;
	readonly onChange: (text: string) => void;
	readonly onSubmit: (text: string, attachments?: readonly unknown[]) => void;
	readonly onStashSend?: (text: string, attachments?: readonly unknown[]) => void;
	readonly viewContexts?: readonly { readonly callId: string }[];
	readonly onRemoveViewContext?: (callId: string) => void;
	readonly disabled: boolean;
}

let composer: ComposerCapture | null = null;

mock.module("@fraym/ui", () => ({
	Composer: (props: ComposerCapture) => {
		composer = props;
		return null;
	},
	GoalComposerSurface: () => null,
	UsageLimitComposerSurface: () => null,
	// The real one is a useSyncExternalStore wrapper; use the real hook so the
	// component's NO_SESSION stability contract is exercised, not faked.
	useObservable: (source: { subscribe: (fn: () => void) => () => void; getSnapshot: () => unknown }) =>
		useSyncExternalStore(source.subscribe, source.getSnapshot),
	useSlashCommands: () => undefined,
	useFileCompletions: () => undefined,
	useArgumentCompletions: () => undefined,
	// The kit's own binding, not a stand-in: see the last describe block.
	useSectionViewContext: composerDraft.useSectionViewContext,
}));

/** The session keys this file staged View context under, emptied after each test: the store is
 *  a module global. */
const stagedKeys: string[] = [];

/** A View declares context for the session a `mount(sessionId, …)` below will compose into. */
function stage(sessionId: string, entry: ViewContextEntry): void {
	const key = sessionRefKey({ workspaceId: "ws1", sessionId });
	stagedKeys.push(key);
	stageSessionViewContext(key, entry);
}

// Static imports are hoisted above `mock.module`, so the module under test must
// be pulled in after the stand-ins are registered.
const IndependentComposer = (await import("../src/index")).default;

// ── DOM harness ──────────────────────────────────────────────────────────────

const globalNames = ["window", "document", "navigator", "HTMLElement", "Element", "Event", "IS_REACT_ACT_ENVIRONMENT"] as const;
type DomGlobal = (typeof globalNames)[number];

let originalGlobals: Record<DomGlobal, PropertyDescriptor | undefined> | undefined;
let container: HTMLElement;
const roots: Root[] = [];

beforeEach(() => {
	const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
	originalGlobals ??= Object.fromEntries(
		globalNames.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
	) as Record<DomGlobal, PropertyDescriptor | undefined>;
	Object.assign(globalThis, {
		window,
		document: window.document,
		navigator: window.navigator,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Event: window.Event,
		IS_REACT_ACT_ENVIRONMENT: true,
	});
	container = window.document.getElementById("root") as unknown as HTMLElement;
	composer = null;
});

afterEach(async () => {
	for (const root of roots.splice(0)) await act(async () => root.unmount());
	for (const name of globalNames) {
		const descriptor = originalGlobals?.[name];
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	originalGlobals = undefined;
	composer = null;
	for (const key of stagedKeys.splice(0)) takeSessionViewContexts(key);
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

const SENT = "roll the deploy back, the p99 just tripled";
const NEWER = "actually hold on, page the on-call first";

/** A stable snapshot source: `useObservable` is useSyncExternalStore, so an
 *  unstable getSnapshot would loop rather than fail. */
const SESSION = { subscribe: () => () => {}, getSnapshot: () => null };

function deferred<T>() {
	let settle!: (value: T) => void;
	const promise = new Promise<T>(resolve => {
		settle = resolve;
	});
	return { promise, settle };
}

/** The store the host's seat boundary hands a pack: it answers ONE key, `seat/scope`, the
 *  session the seat is bound to. `follow` is the host re-binding the seat when the human
 *  switches session — the scope moves with the section's `sessionRef` prop. The snapshot is
 *  the same object until it moves (an unstable one would loop `useSyncExternalStore`). */
function seatStore(initialSessionId: string) {
	const scopeFor = (sessionId: string) => ({ sessionId, workspaceId: "ws1", agent: null });
	let scope = scopeFor(initialSessionId);
	const listeners = new Set<() => void>();
	const store: HostStore = {
		read: <T,>(key: string) => (key === SEAT_SCOPE_KEY ? (scope as T) : undefined),
		watch: <T,>(key: string) => ({
			getSnapshot: () => (key === SEAT_SCOPE_KEY ? (scope as T) : undefined),
			subscribe: (listener: () => void) => {
				if (key !== SEAT_SCOPE_KEY) return () => {};
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
		}),
		act: () => {},
	};
	const follow = (sessionId: string) => {
		scope = scopeFor(sessionId);
		for (const listener of [...listeners]) listener();
	};
	return { store, follow };
}

interface Mounted {
	readonly sent: unknown[];
	/** Re-render the SAME instance against a different session. */
	rerender(sessionId: string): Promise<void>;
	unmount(): Promise<void>;
}

function propsFor(sessionId: string, sendMessage: (input: unknown) => Promise<boolean | void>) {
	return {
		sessionRef: { workspaceId: "ws1", sessionId },
		placeholder: "Ask anything",
		actions: { sendMessage, interruptRunForQueuedMessage: async () => {} },
		session: SESSION,
		disabled: false,
		opening: false,
		continuation: { continued: false },
	} as const;
}

async function mount(sessionId: string, reply: (input: unknown) => Promise<boolean | void>): Promise<Mounted> {
	const sent: unknown[] = [];
	const sendMessage = (input: unknown) => {
		sent.push(input);
		return reply(input);
	};
	const seat = seatStore(sessionId);
	const tree = (id: string) =>
		createElement(HostStoreProvider, { store: seat.store }, createElement(IndependentComposer, propsFor(id, sendMessage)));
	const root = createRoot(container);
	roots.push(root);
	await act(async () => root.render(tree(sessionId)));
	return {
		sent,
		rerender: async (nextId: string) => {
			await act(async () => {
				seat.follow(nextId);
				root.render(tree(nextId));
			});
		},
		unmount: async () => {
			await act(async () => root.unmount());
		},
	};
}

/** What a fresh mount of the same session shows — i.e. what survived in the
 *  module-level per-session `drafts` map after the component went away. This is
 *  the product behaviour that map exists for: switch away mid-sentence, come
 *  back, the words are still there. */
async function reopen(sessionId: string): Promise<string> {
	const again = await mount(sessionId, async () => true);
	const value = value_();
	await again.unmount();
	return value;
}

function value_(): string {
	if (!composer) throw new Error("Composer was never rendered");
	return composer.value;
}

async function type(text: string): Promise<void> {
	const onChange = composer?.onChange;
	if (!onChange) throw new Error("Composer was never rendered");
	await act(async () => onChange(text));
}

async function submit(text: string): Promise<void> {
	const onSubmit = composer?.onSubmit;
	if (!onSubmit) throw new Error("Composer was never rendered");
	// Not awaited: the send answers when the turn settles, which a test may never let happen.
	await act(async () => void onSubmit(text, []));
}

/** Let every already-queued microtask in the submit chain run. Nothing here
 *  waits on the clock — an unsettled send stays unsettled forever, which is
 *  precisely the device condition. */
async function flush(): Promise<void> {
	await act(async () => {
		for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
	});
}

// ── Contracts ────────────────────────────────────────────────────────────────

describe("a send empties the field at once", () => {
	test("while the reply is still running the field is empty, and stays empty on a reopen", async () => {
		const view = await mount("reply-running", () => new Promise<boolean>(() => {}));
		await type(SENT);
		await submit(SENT);

		expect(view.sent).toEqual([SENT]);
		expect(value_()).toBe("");

		await view.unmount();
		expect(await reopen("reply-running")).toBe("");
	});

	test("the same words can be sent again while the first reply is running", async () => {
		const view = await mount("same-words", () => new Promise<boolean>(() => {}));
		await type("yes");
		await submit("yes");
		await type("yes");
		await submit("yes");

		expect(view.sent).toEqual(["yes", "yes"]);
		expect(value_()).toBe("");
	});
});

describe("a refused send gives the words back", () => {
	test("a send the host REFUSES (false) puts the text back on screen and in the draft map", async () => {
		const view = await mount("refused", async () => false);
		await type(SENT);
		await submit(SENT);
		await flush();

		expect(view.sent).toEqual([SENT]);
		expect(value_()).toBe(SENT);

		await view.unmount();
		expect(await reopen("refused")).toBe(SENT);
	});

	test("a host older than the verdict contract (undefined) counts as UNDELIVERED, never a silent success", async () => {
		const view = await mount("legacy-host", async () => undefined);
		await type(SENT);
		await submit(SENT);
		await flush();

		expect(view.sent).toEqual([SENT]);
		expect(value_()).toBe(SENT);

		await view.unmount();
		expect(await reopen("legacy-host")).toBe(SENT);
	});

	test("a refusal that arrives after newer words were typed keeps both, the refused ones first", async () => {
		const answer = deferred<boolean>();
		await mount("refused-late", () => answer.promise);
		await type(SENT);
		await submit(SENT);
		await type(NEWER);

		await act(async () => answer.settle(false));
		await flush();

		expect(value_()).toBe(`${SENT}\n\n${NEWER}`);
	});
});

describe("an acknowledged send drops the copy", () => {
	test("a delivered send (true) empties the field and removes the session's draft-map entry", async () => {
		const view = await mount("delivered", async () => true);
		await type(SENT);
		await submit(SENT);
		await flush();

		expect(view.sent).toEqual([SENT]);
		expect(value_()).toBe("");

		await view.unmount();
		expect(await reopen("delivered")).toBe("");
	});

	test("attachments travel with the text, and delivery still clears", async () => {
		// The wire shape the reference's sendComposed produces; a delivered send
		// must clear regardless of which shape went out.
		const view = await mount("delivered-with-image", async () => true);
		await type(SENT);
		const onSubmit = composer?.onSubmit;
		if (!onSubmit) throw new Error("Composer was never rendered");
		await act(async () => onSubmit(SENT, [{ data: "AAAA", mimeType: "image/png", name: "shot.png" }]));
		await flush();

		expect(view.sent).toEqual([
			{ text: SENT, attachments: [{ kind: "image", mimeType: "image/png", data: "AAAA", name: "shot.png" }] },
		]);
		expect(value_()).toBe("");
	});
});

describe("a late acknowledgement cannot overwrite what came after it", () => {
	test("words typed while the send is in flight survive a delivered acknowledgement", async () => {
		const answer = deferred<boolean>();
		const view = await mount("typed-newer", () => answer.promise);
		await type(SENT);
		await submit(SENT);
		await type(NEWER);

		await act(async () => answer.settle(true));
		await flush();

		expect(value_()).toBe(NEWER);
		await view.unmount();
		expect(await reopen("typed-newer")).toBe(NEWER);
	});

	test("a refusal for a session the user has LEFT goes back to that session, not the one on screen", async () => {
		const answer = deferred<boolean>();
		const view = await mount("left-session-a", () => answer.promise);
		await type(SENT);
		await submit(SENT);
		await view.rerender("left-session-b");

		await act(async () => answer.settle(false));
		await flush();

		expect(value_()).toBe("");
		await view.unmount();
		expect(await reopen("left-session-a")).toBe(SENT);
	});
});

describe("the field follows the session", () => {
	test("a refusal that arrives after the composer was remounted shows in the new one", async () => {
		const answer = deferred<boolean>();
		const view = await mount("remounted", () => answer.promise);
		await type(SENT);
		await submit(SENT);
		await view.unmount();
		await mount("remounted", async () => true);

		await act(async () => answer.settle(false));
		await flush();

		expect(value_()).toBe(SENT);
	});

	test("unsent words stay with their own session across a switch and back", async () => {
		const view = await mount("switch-a", async () => true);
		await type(SENT);
		await view.rerender("switch-b");
		expect(value_()).toBe("");
		await type(NEWER);
		await view.rerender("switch-a");
		expect(value_()).toBe(SENT);
		await view.rerender("switch-b");
		expect(value_()).toBe(NEWER);
	});
});

// ── a View's staged context ──────────────────────────────────────────────────
//
// WHAT BREAKS IN THE PRODUCT IF THESE GO RED: a phone (or any space that binds THIS
// composer instead of the classic one) stops showing what a View told the agent on the human's
// behalf, or stops carrying it. The hook is the kit's REAL `useSectionViewContext` — the same
// store the classic composer and a View's `ui/message` use, bound to the seat's session through
// the `seat/scope` store `mount` provides — not a stand-in, because "spent by the send, back on
// a failure" is the store's behaviour and a stand-in could only echo the pack's wiring.

const ANNOTATION = {
	callId: "browser/view#1",
	serverId: "browser",
	tool: "browser_view",
	label: "Browser · example.com",
	text: "browserId: b-7\nThe human circled the checkout button.",
	images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }],
};

const chipIds = () => (composer?.viewContexts ?? []).map(chip => chip.callId);

describe("a View's staged context in the independent composer", () => {
	test("it shows as chips, and the ✕ withdraws one", async () => {
		stage("chips", ANNOTATION);
		await mount("chips", async () => true);
		expect(chipIds()).toEqual(["browser/view#1"]);

		await act(async () => composer?.onRemoveViewContext?.("browser/view#1"));

		expect(chipIds()).toEqual([]);
	});

	test("the composer's own send carries it once: words as typed, the fence for the model, the image attached", async () => {
		stage("carry", ANNOTATION);
		const view = await mount("carry", async () => true);
		await type(SENT);

		await submit(SENT);
		await flush();
		await type("and one more thing");
		await submit("and one more thing");
		await flush();

		expect(view.sent).toHaveLength(2);
		const [first, second] = view.sent as [{ text: string; expansion: string; attachments: unknown[] }, unknown];
		// The human's words stay what they typed; the model-facing text carries the View's body
		// inside ONE open/close pair that names the same nonce. The fence's exact wording is the
		// kit's, pinned in the kit's own tests, not here.
		expect(first.text).toBe(SENT);
		expect(first.expansion.startsWith(SENT)).toBe(true);
		expect(first.expansion).toContain(ANNOTATION.text);
		expect(first.expansion).toMatch(/<artifact-context id="([0-9a-f]+)"[^>]*>[\s\S]*<\/artifact-context id="\1">$/);
		expect(first.attachments).toEqual([
			{ kind: "image", mimeType: "image/png", data: "iVBORw0KGgo=", name: "Browser · example.com" },
		]);
		// ...and it rode ONE message: the next goes out as typed.
		expect(second).toBe("and one more thing");
		expect(chipIds()).toEqual([]);
	});

	test("a chip the human removed is not sent", async () => {
		stage("removed", ANNOTATION);
		const view = await mount("removed", async () => true);
		// Guard: the chip really was there to remove.
		expect(chipIds()).toEqual(["browser/view#1"]);
		await act(async () => composer?.onRemoveViewContext?.("browser/view#1"));
		await type(SENT);

		await submit(SENT);
		await flush();

		expect(view.sent).toEqual([SENT]);
	});

	test("a send the host refuses puts the chip back beside the words that came back", async () => {
		stage("refused-chip", ANNOTATION);
		const view = await mount("refused-chip", async () => false);
		await type(SENT);

		await submit(SENT);
		await flush();

		expect(view.sent).toHaveLength(1);
		expect(value_()).toBe(SENT);
		expect(chipIds()).toEqual(["browser/view#1"]);
	});

	test("a stash send never lived in this field, so it spends nothing", async () => {
		stage("stash", ANNOTATION);
		const view = await mount("stash", async () => true);

		await act(async () => composer?.onStashSend?.("parked words", []));
		await flush();

		expect(view.sent).toEqual(["parked words"]);
		expect(chipIds()).toEqual(["browser/view#1"]);
	});
});
