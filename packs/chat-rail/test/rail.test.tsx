/** WHAT BREAKS IN THE PRODUCT IF THIS GOES RED: the rail lists chats that are not this
 *  desk's, offers a control the host never gave it, or a filing does not move the chat.
 *  The kit's rail is stood in for by one that only lays out what it is handed. */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, type ReactNode, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";

// ── The granted parts, replaced by stand-ins ─────────────────────────────────

interface RawRow {
	readonly ref: { readonly workspaceId: string; readonly sessionId: string };
	readonly title: string;
	readonly updatedAt: string;
	readonly space?: string;
	readonly profile?: string;
	readonly archivedAt?: string;
}

/** The raw `sessions/list` rows the fake root fact serves. */
let rootRows: readonly RawRow[] = [];
/** Every list the (fake) kit was asked to fold — i.e. what survived the desk filter. */
let kitInputs: (readonly RawRow[])[] = [];

const button = ({ children, ...rest }: { readonly children?: ReactNode }) =>
	createElement("button", { type: "button", ...rest }, children);

mock.module("@fraym/ui", () => ({
	Icon: () => null,
	MiniButton: ({ icon: _icon, ...rest }: { readonly icon: string }) => button(rest),
	SessionBar: ({ scope, actions }: { readonly scope: ReactNode; readonly actions: ReactNode }) =>
		createElement("div", null, scope, actions),
	SessionRail: (rail: {
		readonly actions: ReactNode;
		readonly sessionBar: ReactNode;
		readonly notice: ReactNode;
		readonly footer: ReactNode;
		readonly groups: readonly { readonly repo: string; readonly branch: string; readonly image?: string; readonly mark?: { readonly accent: string }; readonly items: readonly { readonly id: string; readonly title: string; readonly active?: boolean }[] }[];
		readonly groupAction: (group: unknown) => ReactNode;
		readonly onSessionClick?: (item: unknown) => void;
		readonly onSessionContextMenu: (item: unknown, event: unknown) => void;
		readonly onSessionMultiContextMenu: (item: unknown, items: readonly unknown[], event: unknown) => void;
	}) =>
		createElement(
			"aside",
			null,
			rail.actions,
			rail.sessionBar,
			rail.notice,
			rail.groups.map(group =>
				createElement(
					"section",
					{ key: group.branch, "data-group": group.branch, "data-accent": group.mark?.accent, "data-image": group.image },
					createElement("h3", null, group.repo),
					rail.groupAction(group),
					group.items.map(item =>
						createElement(
							"button",
							{
								key: item.id,
								type: "button",
								"data-row": item.title,
								"data-active": item.active ? "" : undefined,
								onClick: () => rail.onSessionClick?.(item),
								onContextMenu: (event: unknown) => rail.onSessionContextMenu(item, event),
								onDoubleClick: (event: unknown) =>
									rail.onSessionMultiContextMenu(item, rail.groups.flatMap(each => each.items), event),
							},
							item.title,
						),
					),
				),
			),
			rail.footer,
		),
	useObservable: (source: { subscribe: (fn: () => void) => () => void; getSnapshot: () => unknown }) =>
		useSyncExternalStore(source.subscribe, source.getSnapshot),
	useStandardRootFacts: () => ({ sessions: rootRows }),
	useRailSessionPresence: () => () => null,
	// The kit's own pair: `useRailActionSet` resolves the ACTIVE space's declared actions,
	// `FraymRailActions` draws them. Stubbed to expose exactly which actions the pack hands over.
	useRailActionSet: (spaces: readonly { readonly id: string; readonly rail?: { readonly actions: readonly unknown[] } }[], id: string) =>
		spaces.find(space => space.id === id)?.rail?.actions ?? [],
	FraymRailActions: ({
		actions,
		onNewSession,
	}: {
		readonly actions: readonly { readonly id: string; readonly label: string; readonly target: string }[];
		readonly onNewSession?: () => void;
	}) =>
		actions.map(({ id, label, target }) =>
			createElement("button", { key: id, type: "button", "data-action": id, onClick: target === "new-session" ? onNewSession : undefined }, label),
		),
	FraymRailBrand: () => createElement("header", { "data-slot": "rail-brand" }),
	FraymRailFooter: () => createElement("footer", { "data-slot": "rail-footer" }),
	// Reshapes snapshots into the row fields the rail reads; decides nothing.
	sessionGroupsFromCatalog: (rows: readonly RawRow[], active: { sessionId: string } | null) => {
		kitInputs.push(rows);
		return [
			{
				items: rows.map(snapshot => ({
					id: `${snapshot.ref.workspaceId}/${snapshot.ref.sessionId}`,
					sessionRef: snapshot.ref,
					title: snapshot.title,
					updatedAt: snapshot.updatedAt,
					time: "1m",
					status: "idle",
					active: active?.sessionId === snapshot.ref.sessionId,
					archived: Boolean(snapshot.archivedAt),
					profile: snapshot.profile,
				})),
			},
		];
	},
}));

// Dynamic on purpose: `mock.module` must be registered before the pack's own
// imports resolve `@fraym/ui`, and static imports are hoisted above it.
const { default: ChatRail } = await import("../src/index");
// ── DOM harness ──────────────────────────────────────────────────────────────

const globalNames = [
	"window",
	"document",
	"navigator",
	"HTMLElement",
	"Element",
	"Event",
	"ResizeObserver",
	"IS_REACT_ACT_ENVIRONMENT",
] as const;
type DomGlobal = (typeof globalNames)[number];
let originalGlobals: Record<DomGlobal, PropertyDescriptor | undefined> | undefined;
let container: HTMLElement;
const roots: Root[] = [];

beforeEach(() => {
	rootRows = [];
	kitInputs = [];
	const { window } = parseHTML('<html><head></head><body><div id="root"></div></body></html>');
	// linkedom has no layout: the menu measures itself, so give it a box and a focus().
	const proto = window.HTMLElement.prototype as unknown as Record<string, unknown>;
	proto.getBoundingClientRect ??= () => ({ width: 200, height: 100, left: 0, top: 0, right: 200, bottom: 100 });
	proto.focus ??= () => {};
	Object.assign(window, { innerWidth: 1000, innerHeight: 800 });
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
		ResizeObserver: class {
			observe() {}
			disconnect() {}
		},
		IS_REACT_ACT_ENVIRONMENT: true,
	});
	container = window.document.getElementById("root") as unknown as HTMLElement;
});

afterEach(async () => {
	for (const root of roots.splice(0)) await act(async () => root.unmount());
	for (const name of globalNames) {
		const descriptor = originalGlobals?.[name];
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
	originalGlobals = undefined;
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

const MINUTE = 60_000;
const iso = (agoMinutes: number) => new Date(Date.now() - agoMinutes * MINUTE).toISOString();

function session(id: string, title: string, agoMinutes: number, over: Partial<RawRow> = {}): RawRow {
	return { ref: { workspaceId: "inso-personal", sessionId: id }, title, updatedAt: iso(agoMinutes), profile: "aether", ...over };
}

interface SessionRefShape {
	readonly workspaceId: string;
	readonly sessionId: string;
}

interface SpaceAction {
	readonly id: string;
	readonly label: string;
	readonly target: string;
}

function facts(query = "", spaceActions: readonly SpaceAction[] = [], activeSession?: SessionRefShape) {
	return {
		activeSession,
		identity: { version: "0.0.0", productLabel: "Dimension", userName: "Inso", planLabel: "local" },
		mode: { app: "chat", rail: "expanded" },
		sessions: [{ items: [] }],
		spaces: [{ id: "chat", rail: { actions: spaceActions }, workspace: { scope: { workspace: "inso-personal" } } }],
		search: { open: false, value: query },
		presence: {},
	};
}

function spy() {
	const calls: Record<string, unknown[][]> = {};
	const record =
		(name: string) =>
		(...args: unknown[]) => {
			(calls[name] ??= []).push(args);
		};
	return { calls, record };
}

const EVERY_VERB = ["newSession", "selectSession", "renameItem", "archiveSessions", "changeCollections"] as const;

/** Actions offering exactly `offered` of the optional verbs. */
function actionsOffering(offered: readonly (typeof EVERY_VERB)[number][] = EVERY_VERB) {
	const { calls, record } = spy();
	const actions: Record<string, unknown> = {
		toggleCompact: record("toggleCompact"),
		intent: record("intent"),
		setSearch: record("setSearch"),
		setSearchOpen: record("setSearchOpen"),
		sessionContextMenu: record("sessionContextMenu"),
	};
	for (const verb of offered)
		actions[verb] = (...args: unknown[]) => {
			record(verb)(...args);
			return verb === "changeCollections" ? Promise.resolve({}) : undefined;
		};
	return { calls, actions };
}

async function mount(
	actions: Record<string, unknown>,
	query = "",
	spaceActions: readonly SpaceAction[] = [],
	activeSession?: SessionRefShape,
) {
	const snapshot = facts(query, spaceActions, activeSession);
	const rail = { subscribe: () => () => {}, getSnapshot: () => snapshot };
	const root = createRoot(container);
	roots.push(root);
	await act(async () =>
		root.render(createElement(ChatRail, { rail, actions, capabilities: { agents: [{ name: "aether" }] } })),
	);
}

const click = async (el: Element | null | undefined) => {
	if (!el) throw new Error("nothing to click");
	await act(async () => {
		el.dispatchEvent(new (globalThis as unknown as { Event: typeof Event }).Event("click", { bubbles: true }));
	});
};

const contextMenu = async (el: Element | null | undefined) => {
	if (!el) throw new Error("nothing to right-click");
	const event = new (globalThis as unknown as { Event: typeof Event }).Event("contextmenu", {
		bubbles: true,
		cancelable: true,
	});
	// A pointer at (40, 60), as a browser's contextmenu event carries.
	Object.assign(event, { clientX: 40, clientY: 60 });
	await act(async () => {
		el.dispatchEvent(event);
	});
};

const titles = (root: ParentNode = container) => [...root.querySelectorAll("[data-row]")].map(el => el.textContent);
const row = (title: string) => container.querySelector(`[data-row="${title}"]`);
const group = (id: string) => container.querySelector(`[data-group="${id}"]`);
const menuItems = () => [...document.querySelectorAll('[role="menu"] [role^="menuitem"]')];
const menuItem = (label: string) => menuItems().find(el => el.textContent?.trim() === label);
const NEW_SESSION: SpaceAction = { id: "new-session", label: "New session", target: "new-session" };

describe("which chats the rail lists", () => {
	test("only this desk's, newest first, archived ones left out", async () => {
		rootRows = [
			session("old", "Old one", 90),
			session("new", "New one", 2),
			session("gone", "Archived", 1, { archivedAt: iso(0) }),
			session("code", "A coding session", 1, { space: "code", ref: { workspaceId: "some-repo", sessionId: "code" } }),
			session("bubble", "From the bubble", 4, { space: "code" }),
			session("mine", "Stamped for Chat", 5, { space: "chat", ref: { workspaceId: "elsewhere", sessionId: "mine" } }),
		];
		await mount(actionsOffering().actions);
		expect(titles()).toEqual(["New one", "From the bubble", "Stamped for Chat", "Old one"]);
	});

	test("the search filters them", async () => {
		rootRows = [session("a", "Plan the Lisbon trip", 2), session("b", "Quarterly taxes", 1)];
		await mount(actionsOffering().actions, "lisbon");
		expect(titles()).toEqual(["Plan the Lisbon trip"]);
	});

	test("the open chat is active even when the host's own list does not carry it", async () => {
		rootRows = [session("first", "First", 2), session("bubble", "From the bubble", 4, { space: "code" })];
		await mount(actionsOffering().actions, "", [], { workspaceId: "inso-personal", sessionId: "bubble" });
		expect(row("From the bubble")?.hasAttribute("data-active")).toBe(true);
		expect(row("First")?.hasAttribute("data-active")).toBe(false);
	});
});

describe("a verb the host does not offer is a control that does not exist", () => {
	test("New session is drawn only when the host can start one", async () => {
		await mount(actionsOffering([]).actions, "", [NEW_SESSION]);
		expect(container.querySelector('[data-action="new-session"]')).toBeNull();
		expect(container.querySelector('[aria-label="New collection"]')).toBeNull();
	});

	test("a host offering only the named form is asked for the space's agent", async () => {
		const { calls, record } = spy();
		await mount({ ...actionsOffering([]).actions, newSessionAs: record("newSessionAs") }, "", [NEW_SESSION]);
		await click(container.querySelector('[data-action="new-session"]'));
		expect(calls.newSessionAs).toEqual([["aether"]]);
	});

	test("the row menu offers only what the host does", async () => {
		rootRows = [session("a", "First", 2)];
		await mount(actionsOffering(["selectSession"]).actions);
		await contextMenu(row("First"));
		expect(menuItems().map(el => el.textContent?.trim())).toEqual(["More actions"]);
	});
});

describe("collections", () => {
	const saved = (assignments: Record<string, string>) => ({
		collections: [{ id: "trips", name: "Trips", color: "blue", icon: "globe", image: "data:image/webp;base64,AA", createdAt: 1 }],
		assignments,
	});

	async function mountLive(actions: Record<string, unknown>, collections?: ReturnType<typeof saved>) {
		let current = { ...facts(), collections };
		const listeners = new Set<() => void>();
		const rail = {
			subscribe: (fn: () => void) => (listeners.add(fn), () => listeners.delete(fn)),
			getSnapshot: () => current,
		};
		const root = createRoot(container);
		roots.push(root);
		await act(async () => root.render(createElement(ChatRail, { rail, actions, capabilities: { agents: [] } })));
		return (next: ReturnType<typeof saved> | undefined) =>
			act(async () => {
				current = { ...facts(), collections: next };
				for (const fn of listeners) fn();
			});
	}

	test("a filing made elsewhere moves the chat on the open rail, and deleting the collection returns it", async () => {
		rootRows = [session("a", "Lisbon plans", 2), session("b", "Taxes", 1)];
		const push = await mountLive(actionsOffering().actions);

		await push(saved({ a: "trips" }));
		expect(titles(group("trips") as ParentNode)).toEqual(["Lisbon plans"]);
		expect(group("trips")?.getAttribute("data-accent")).toBe("blue");
		expect(group("trips")?.getAttribute("data-image")).toBe("data:image/webp;base64,AA");
		expect(titles(group("unfiled") as ParentNode)).toEqual(["Taxes"]);

		await push(undefined);
		expect(group("trips")).toBeNull();
		expect(titles()).toEqual(["Taxes", "Lisbon plans"]);
	});

	async function openSelectionMenu(title: string) {
		await act(async () => {
			row(title)?.dispatchEvent(
				Object.assign(new (globalThis as unknown as { Event: typeof Event }).Event("dblclick", { bubbles: true }), { clientX: 40, clientY: 60 }),
			);
		});
	}

	test("several selected chats are filed in one change", async () => {
		rootRows = [session("a", "Lisbon plans", 2), session("b", "Porto plans", 1)];
		const { actions, calls } = actionsOffering();
		await mountLive(actions, saved({}));
		await openSelectionMenu("Porto plans");
		expect(menuItem("Rename")).toBeUndefined();
		await click(menuItem("Trips"));
		expect(calls.changeCollections).toEqual([[{ kind: "file", sessions: ["b", "a"], collection: "trips" }]]);
	});

	test("a selection with any filed chat can be taken out of its collections, all in one change", async () => {
		rootRows = [session("a", "Lisbon plans", 2), session("b", "Porto plans", 1)];
		const { actions, calls } = actionsOffering();
		await mountLive(actions, saved({ a: "trips" }));
		await openSelectionMenu("Porto plans");
		await click(menuItem("Remove from collection"));
		expect(calls.changeCollections).toEqual([[{ kind: "file", sessions: ["b", "a"], collection: null }]]);
	});

	test("picking an icon takes the picture off, or the choice would not show", async () => {
		const { actions, calls } = actionsOffering();
		await mountLive(actions, saved({}));
		await click(container.querySelector('[aria-label="Options for Trips"]'));
		await click(document.querySelector('[role="menu"] [aria-label="Moon"]'));
		expect(calls.changeCollections).toEqual([[{ kind: "update", id: "trips", icon: "moon", image: null }]]);
	});

	test("deleting asks first", async () => {
		const { actions, calls } = actionsOffering();
		await mountLive(actions, saved({}));
		await click(container.querySelector('[aria-label="Options for Trips"]'));
		await click(menuItem("Delete collection"));
		expect(calls.changeCollections).toBeUndefined();
		await click(menuItem("Delete collection"));
		expect(calls.changeCollections).toEqual([[{ kind: "remove", id: "trips" }]]);
	});

	test("a change the host refuses is said on the rail, not swallowed", async () => {
		rootRows = [session("a", "Lisbon plans", 2)];
		await mountLive(
			{ ...actionsOffering().actions, changeCollections: () => Promise.reject(new Error("the store is read-only")) },
			saved({}),
		);
		await contextMenu(row("Lisbon plans"));
		await click(menuItem("Trips"));
		expect(container.querySelector('[role="status"]')?.textContent).toContain("the store is read-only");
	});
});
