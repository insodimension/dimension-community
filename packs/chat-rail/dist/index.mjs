import { ActivityDot, FraymRailActions, FraymRailBrand, FraymRailFooter, Icon, IconButton, Input, Tooltip, TooltipContent, TooltipProvider, TooltipTrigger, VoicemailMark, sessionGroupsFromCatalog, useObservable, useRailActionSet, useRailSessionPresence, useStandardRootFacts } from "@fraym/ui";
import { isValidElement, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
//#region src/collections.ts
var COLLECTION_COLORS = [
	"amber",
	"coral",
	"violet",
	"blue",
	"green",
	"mono"
];
var COLLECTION_ICONS = [
	"folder",
	"globe",
	"card",
	"calendar",
	"book",
	"smile",
	"spark",
	"star",
	"camera",
	"play",
	"code",
	"hammer",
	"chart",
	"bolt",
	"sun",
	"moon",
	"chat",
	"tag",
	"compose",
	"memory"
];
var VIVID_COLORS = COLLECTION_COLORS.filter((color) => color !== "mono");
var ICON_FOR_NAME = [
	[/trip|travel|flight|holiday|vacation|visa/i, "globe"],
	[/money|bank|budget|tax|invoice|finance|bill|admin/i, "card"],
	[/read|book|study|learn|course|research/i, "book"],
	[/photo|picture|camera/i, "camera"],
	[/film|movie|video|show|watch|series/i, "play"],
	[/code|dev|app|build|software|dimension/i, "code"],
	[/home|house|repair|garden|diy/i, "hammer"],
	[/health|run|gym|fitness|sleep|food|meal/i, "sun"],
	[/friend|family|people|birthday/i, "smile"],
	[/write|blog|draft|newsletter|post/i, "compose"],
	[/plan|event|meeting|calendar/i, "calendar"],
	[/idea|creative|design/i, "spark"]
];
function iconForName(name) {
	return ICON_FOR_NAME.find(([pattern]) => pattern.test(name))?.[1] ?? "folder";
}
function leastUsedColor(collections) {
	const uses = (color) => collections.filter((collection) => styleOf(collection).color === color).length;
	return VIVID_COLORS.reduce((best, color) => uses(color) < uses(best) ? color : best);
}
function stableIndex(id, length) {
	let hash = 0;
	for (const char of id) hash = hash * 31 + char.charCodeAt(0) >>> 0;
	return hash % length;
}
function styleOf(collection) {
	return {
		color: COLLECTION_COLORS.find((color) => color === collection.color) ?? VIVID_COLORS[stableIndex(collection.id, VIVID_COLORS.length)] ?? "amber",
		icon: COLLECTION_ICONS.find((icon) => icon === collection.icon) ?? iconForName(collection.name)
	};
}
var LEGACY_COLLECTIONS_KEY = "chat.collections.v1";
var IMPORTED_COLLECTIONS_KEY = "chat.collections.v1.imported";
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function parseLegacy(raw) {
	let value;
	try {
		value = JSON.parse(raw);
	} catch {
		return;
	}
	if (!isRecord(value) || !Array.isArray(value.collections)) return void 0;
	const collections = value.collections.flatMap((entry) => {
		if (!isRecord(entry)) return [];
		const { id, name, createdAt } = entry;
		if (typeof id !== "string" || id === "" || typeof name !== "string" || name.trim() === "") return [];
		return [{
			id,
			name,
			createdAt: typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : 0
		}];
	});
	if (collections.length === 0) return void 0;
	return {
		kind: "import",
		collections,
		assignments: Object.fromEntries(Object.entries(isRecord(value.assignments) ? value.assignments : {}).filter((entry) => typeof entry[1] === "string"))
	};
}
async function importLegacyCollections(storage, change) {
	const raw = storage.getItem(LEGACY_COLLECTIONS_KEY);
	if (raw === null) return;
	const legacy = parseLegacy(raw);
	if (legacy === void 0) return;
	await change(legacy);
	storage.setItem(IMPORTED_COLLECTIONS_KEY, raw);
	storage.removeItem(LEGACY_COLLECTIONS_KEY);
}
function browserStorage() {
	try {
		return globalThis.localStorage;
	} catch {
		return;
	}
}
var NO_COLLECTIONS = {
	collections: [],
	assignments: {}
};
var PROBLEM_SHOWN_MS = 6e3;
function useCollectionBook(saved, changeCollections) {
	const { collections, assignments } = saved ?? NO_COLLECTIONS;
	const [problem, setProblem] = useState();
	useEffect(() => {
		if (problem === void 0) return;
		const timer = setTimeout(() => setProblem(void 0), PROBLEM_SHOWN_MS);
		return () => clearTimeout(timer);
	}, [problem]);
	useEffect(() => {
		const storage = browserStorage();
		if (!changeCollections || !storage) return;
		importLegacyCollections(storage, changeCollections).catch((error) => console.warn("[chat-rail] earlier collections were not imported yet; they are kept and tried again", error));
	}, [changeCollections]);
	const change = useCallback((request) => {
		changeCollections?.(request).catch((error) => setProblem(error instanceof Error ? error.message : String(error)));
	}, [changeCollections]);
	const collectionOf = useCallback((sessionKey) => assignments[sessionKey] ?? null, [assignments]);
	return useMemo(() => ({
		collections,
		collectionOf,
		change: changeCollections ? change : void 0,
		problem
	}), [
		collections,
		collectionOf,
		changeCollections,
		change,
		problem
	]);
}
//#endregion
//#region src/menu.tsx
/** Where a menu opens for a click or a keyboard-summoned context menu. A
*  keyboard `contextmenu` arrives with no pointer (`0, 0`); the element's own
*  corner is the honest anchor then. */
function anchorOf(event) {
	if (event.clientX === 0 && event.clientY === 0) {
		const rect = event.currentTarget.getBoundingClientRect();
		return {
			x: rect.left + 12,
			y: rect.bottom
		};
	}
	return {
		x: event.clientX,
		y: event.clientY
	};
}
var VIEWPORT_MARGIN = 8;
function clamp(value, min, max) {
	return Math.max(min, Math.min(value, Math.max(min, max)));
}
var ITEM_SELECTOR = "[role^=\"menuitem\"]:not(:disabled)";
function MenuShell({ anchor, label, onClose, children }) {
	const ref = useRef(null);
	const [place, setPlace] = useState(null);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const fit = () => {
			const { width, height } = el.getBoundingClientRect();
			const left = clamp(anchor.x, VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
			const top = clamp(anchor.y, VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);
			setPlace((current) => current && current.left === left && current.top === top ? current : {
				left,
				top
			});
		};
		fit();
		const observer = new ResizeObserver(fit);
		observer.observe(el);
		return () => observer.disconnect();
	}, [anchor]);
	const closeRef = useRef(onClose);
	useLayoutEffect(() => {
		closeRef.current = onClose;
	});
	useEffect(() => {
		const opener = document.activeElement;
		const menu = ref.current;
		menu?.querySelector(`${ITEM_SELECTOR}, input`)?.focus({ preventScroll: true });
		const close = () => closeRef.current();
		const insideMenu = (event) => event.target instanceof Node && menu?.contains(event.target) === true;
		const onPointerDown = (event) => {
			if (!insideMenu(event)) close();
		};
		const onKeyDown = (event) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			close();
		};
		const onScroll = (event) => {
			if (!insideMenu(event)) close();
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		document.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("scroll", onScroll, true);
		window.addEventListener("blur", close);
		window.addEventListener("resize", close);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown, true);
			document.removeEventListener("keydown", onKeyDown, true);
			document.removeEventListener("scroll", onScroll, true);
			window.removeEventListener("blur", close);
			window.removeEventListener("resize", close);
			const focused = document.activeElement;
			if ((focused === document.body || focused === null) && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
		};
	}, []);
	const onKeyDown = (event) => {
		if (event.key === "Tab") {
			onClose();
			return;
		}
		const move = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
		const edge = event.key === "Home" ? 0 : event.key === "End" ? -1 : void 0;
		if (move === 0 && edge === void 0) return;
		const items = [...event.currentTarget.querySelectorAll(ITEM_SELECTOR)];
		if (items.length === 0) return;
		event.preventDefault();
		const at = items.indexOf(document.activeElement);
		items[edge !== void 0 ? edge === 0 ? 0 : items.length - 1 : (at + move + items.length) % items.length]?.focus();
	};
	return createPortal(/* @__PURE__ */ jsx("div", {
		ref,
		role: "menu",
		"aria-label": label,
		"data-slot": "chat-rail-menu",
		"data-fr-enter": "pop",
		style: {
			left: place?.left ?? anchor.x,
			top: place?.top ?? anchor.y
		},
		onKeyDown,
		onContextMenu: (event) => event.preventDefault(),
		children
	}), document.body);
}
function MenuItem({ icon, checked, accent, tone, onSelect, children }) {
	return /* @__PURE__ */ jsxs("button", {
		type: "button",
		role: checked === void 0 ? "menuitem" : "menuitemradio",
		"aria-checked": checked,
		className: "erm-item",
		"data-tone": tone,
		"data-accent": accent,
		onClick: onSelect,
		children: [
			/* @__PURE__ */ jsx("span", {
				className: "erm-glyph",
				"aria-hidden": "true",
				children: icon ? /* @__PURE__ */ jsx(Icon, {
					name: icon,
					size: 13,
					strokeWidth: 1.8
				}) : null
			}),
			/* @__PURE__ */ jsx("span", {
				className: "erm-label",
				children
			}),
			checked ? /* @__PURE__ */ jsx(Icon, {
				name: "check",
				size: 13,
				strokeWidth: 2,
				"aria-hidden": "true"
			}) : null
		]
	});
}
function MenuHeading({ children }) {
	return /* @__PURE__ */ jsx("div", {
		className: "erm-heading",
		role: "presentation",
		children
	});
}
function MenuRule() {
	return /* @__PURE__ */ jsx("div", {
		className: "erm-rule",
		role: "separator"
	});
}
//#endregion
//#region src/collection-head.tsx
var GROWTH_SHOWN_MS = 700;
function useJustGrew(count) {
	const previous = useRef(count);
	const [grew, setGrew] = useState(false);
	useEffect(() => {
		const more = count > previous.current;
		previous.current = count;
		if (!more) return;
		setGrew(true);
		const timer = setTimeout(() => setGrew(false), GROWTH_SHOWN_MS);
		return () => clearTimeout(timer);
	}, [count]);
	return grew;
}
function CollectionHead({ collection, count, open, live, unread, menuOpen, onToggle, onOpenMenu }) {
	const { icon } = styleOf(collection);
	const grew = useJustGrew(count);
	return /* @__PURE__ */ jsxs("div", {
		className: "er-section-head",
		"data-manage": onOpenMenu ? "" : void 0,
		children: [/* @__PURE__ */ jsxs("button", {
			type: "button",
			className: "er-section-toggle",
			"aria-expanded": open,
			onClick: () => onToggle(collection.id),
			onContextMenu: (event) => {
				if (!onOpenMenu) return;
				event.preventDefault();
				onOpenMenu(collection, anchorOf(event));
			},
			children: [
				/* @__PURE__ */ jsx("span", {
					className: "er-tile",
					"data-grew": grew ? "" : void 0,
					children: /* @__PURE__ */ jsx(Icon, {
						name: icon,
						size: 12,
						strokeWidth: 2,
						"aria-hidden": "true"
					})
				}),
				/* @__PURE__ */ jsx("span", {
					className: "er-section-name",
					children: collection.name
				}),
				!open && live ? /* @__PURE__ */ jsx(ActivityDot, { state: live }) : null,
				!open && !live && unread ? /* @__PURE__ */ jsx("span", {
					className: "er-unread",
					role: "img",
					"aria-label": "Unread"
				}) : null,
				/* @__PURE__ */ jsx("span", {
					className: "er-count",
					children: count
				})
			]
		}), onOpenMenu ? /* @__PURE__ */ jsx("button", {
			type: "button",
			className: "er-options",
			"aria-label": `Options for ${collection.name}`,
			"aria-haspopup": "menu",
			"aria-expanded": menuOpen,
			onClick: (event) => {
				const rect = event.currentTarget.getBoundingClientRect();
				onOpenMenu(collection, {
					x: rect.right,
					y: rect.bottom + 4
				});
			},
			children: /* @__PURE__ */ jsx(Icon, {
				name: "dots",
				size: 16,
				strokeWidth: 3.2,
				"aria-hidden": "true"
			})
		}) : null]
	});
}
//#endregion
//#region src/collection-menu.tsx
var ICON_LABELS = {
	folder: "Folder",
	globe: "Globe",
	card: "Card",
	calendar: "Calendar",
	book: "Book",
	smile: "Smile",
	spark: "Spark",
	star: "Star",
	camera: "Camera",
	play: "Play",
	code: "Code",
	hammer: "Hammer",
	chart: "Chart",
	bolt: "Bolt",
	sun: "Sun",
	moon: "Moon",
	chat: "Chat",
	tag: "Tag",
	compose: "Pencil",
	memory: "Memory"
};
function CollectionMenu({ anchor, collection, collections, change, onClose, onRename, onDelete }) {
	const style = styleOf(collection);
	const ids = collections.map(({ id }) => id);
	const at = ids.indexOf(collection.id);
	const moveTo = (position) => () => {
		const order = ids.filter((id) => id !== collection.id);
		order.splice(position, 0, collection.id);
		change({
			kind: "reorder",
			ids: order
		});
		onClose();
	};
	return /* @__PURE__ */ jsxs(MenuShell, {
		anchor,
		label: `Options for ${collection.name}`,
		onClose,
		children: [
			/* @__PURE__ */ jsx(MenuItem, {
				icon: "edit",
				onSelect: () => {
					onClose();
					onRename(collection);
				},
				children: "Rename"
			}),
			at > 0 ? /* @__PURE__ */ jsx(MenuItem, {
				icon: "arrowU",
				onSelect: moveTo(at - 1),
				children: "Move up"
			}) : null,
			at < ids.length - 1 ? /* @__PURE__ */ jsx(MenuItem, {
				icon: "arrowD",
				onSelect: moveTo(at + 1),
				children: "Move down"
			}) : null,
			/* @__PURE__ */ jsx(MenuRule, {}),
			/* @__PURE__ */ jsx(MenuHeading, { children: "Color" }),
			/* @__PURE__ */ jsx("div", {
				className: "erm-swatches",
				children: COLLECTION_COLORS.map((color) => /* @__PURE__ */ jsx("button", {
					type: "button",
					role: "menuitemradio",
					"aria-checked": color === style.color,
					"aria-label": color === "mono" ? "Neutral" : color[0]?.toUpperCase() + color.slice(1),
					"data-accent": color,
					className: "erm-swatch",
					onClick: () => change({
						kind: "update",
						id: collection.id,
						color
					})
				}, color))
			}),
			/* @__PURE__ */ jsx(MenuHeading, { children: "Icon" }),
			/* @__PURE__ */ jsx("div", {
				className: "erm-icons",
				"data-accent": style.color,
				children: COLLECTION_ICONS.map((icon) => /* @__PURE__ */ jsx("button", {
					type: "button",
					role: "menuitemradio",
					"aria-checked": icon === style.icon,
					"aria-label": ICON_LABELS[icon],
					className: "erm-icon",
					onClick: () => change({
						kind: "update",
						id: collection.id,
						icon
					}),
					children: /* @__PURE__ */ jsx(Icon, {
						name: icon,
						size: 14,
						strokeWidth: 1.8,
						"aria-hidden": "true"
					})
				}, icon))
			}),
			/* @__PURE__ */ jsx(MenuRule, {}),
			/* @__PURE__ */ jsx(MenuItem, {
				icon: "trash",
				tone: "danger",
				onSelect: () => {
					onClose();
					onDelete(collection);
				},
				children: "Delete collection"
			})
		]
	});
}
//#endregion
//#region src/model.ts
/** Read the desk off the registered spaces, so the rail names no workspace of
*  its own: the space declares it (`workspace.scope`), the rail obeys. */
function resolveDesk(spaces, spaceId, agents) {
	return {
		spaceId,
		workspaceId: (spaces.find((space) => space.id === spaceId)?.workspace.scope)?.workspace,
		agents
	};
}
/**
* Narrow the raw session list to this desk. The host's `scopeSessionCatalog`
* (`packages/app/src/bench-catalog.ts`) matches a stamped row on the stamp alone,
* which is right for a space that owns its sessions but wrong for a desk shared
* with a bubble: an Aether conversation begun from the Code bubble is stamped
* `code` and runs in the same home workspace, and doc 72 §2 says Aether
* conversations from the main pane and from the bubble are ONE family. So:
*
*  - a row stamped for THIS space belongs, on the stamp alone (doc 72 §2);
*  - any other row belongs when it lives in the desk workspace and was made by
*    one of the space's agents (or the space names none), whatever space
*    stamped it — never a room.
*
* Returns the input array itself when nothing is filtered out, so a memo keyed
* on it does not see a new list per render.
*/
function narrowToDesk(rows, desk) {
	const belongs = (row) => {
		if (row.space === desk.spaceId) return true;
		if (row.kind === "room") return false;
		if (desk.workspaceId === void 0) return false;
		if (desk.agents.length > 0 && (row.profile === void 0 || !desk.agents.includes(row.profile))) return false;
		return row.ref.workspaceId === desk.workspaceId;
	};
	return rows.every(belongs) ? rows : rows.filter(belongs);
}
/** The rows a person would call "my sessions" out of the kit's grouped fold.
*  The kit keeps archived rows in the list (its own filter hides them), lists a
*  room's seat only to carry an ask, and parks unregistered-folder rows in a
*  search-only bucket — none of which belong on this rail. */
function railItemsOf(groups) {
	const out = [];
	for (const group of groups) {
		if (group.searchOnly) continue;
		for (const item of group.items) {
			if (item.archived || item.askOnly || item.kind === "room") continue;
			out.push(item);
		}
	}
	return out;
}
/** The open session, read off the host's grouped fold — the one place the rail
*  channel says which row is foreground. */
function activeSessionOf(groups) {
	for (const group of groups) for (const item of group.items) if (item.active && item.sessionRef) return item.sessionRef;
	return null;
}
/** What a collection is keyed by: the session's stable identity. A row that
*  stands for a handoff chain answers with the chain's ROOT, so a `/handoff`
*  (which changes the row's live session id) does not drop it out of its
*  collection. */
function collectionKey(item) {
	return item.lineage?.rootRef.sessionId ?? item.sessionRef?.sessionId ?? item.id;
}
var UNFILED_ID = "unfiled";
function itemTime(item) {
	const time = Date.parse(item.updatedAt ?? "");
	return Number.isFinite(time) ? time : 0;
}
/** A row matches a query on its title, preview, or — for a folded handoff chain —
*  any member's title, so a session the kit folded away is still findable by the
*  name it once had. */
function matches(item, needle) {
	if (needle === "") return true;
	return `${item.title} ${item.preview ?? ""} ${item.lineage?.text ?? ""}`.toLowerCase().includes(needle);
}
/**
* Newest first (`updatedAt`, descending — not live-first, not pinned-first: the
* rail is one honest recency list), partitioned into the user's collections.
*
* A session whose collection no longer exists falls to Unfiled: the store
* unassigns on delete, but a stale or hand-edited blob must degrade to "not
* filed", never to "not shown".
*
* Empty collections are drawn while browsing (a place to file into, and a thing
* to delete) and dropped while searching (a header over nothing is noise).
*/
function foldRail(items, input) {
	const needle = input.query.trim().toLowerCase();
	const ranked = items.filter((item) => matches(item, needle)).map((item) => ({
		item,
		time: itemTime(item)
	})).sort((a, b) => b.time - a.time || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0)).map((entry) => entry.item);
	const known = new Set(input.collections.map((collection) => collection.id));
	const byCollection = /* @__PURE__ */ new Map();
	const unfiled = [];
	for (const item of ranked) {
		const filed = input.collectionOf(collectionKey(item));
		if (filed !== null && known.has(filed)) {
			const bucket = byCollection.get(filed);
			if (bucket) bucket.push(item);
			else byCollection.set(filed, [item]);
		} else unfiled.push(item);
	}
	const sections = [];
	for (const collection of input.collections) {
		const rows = byCollection.get(collection.id) ?? [];
		if (needle !== "" && rows.length === 0) continue;
		sections.push({
			id: collection.id,
			collection,
			items: rows
		});
	}
	if (unfiled.length > 0) sections.push({
		id: UNFILED_ID,
		collection: null,
		items: unfiled
	});
	return {
		sections,
		grouped: input.collections.length > 0,
		total: ranked.length
	};
}
/** A section shows its first `limit` rows and folds the rest behind "Show more"
*  — but never folds away the open session, which would leave the user looking
*  at a conversation the rail claims not to have. `limit` of `Infinity` shows all. */
function clipRows(rows, limit) {
	if (rows.length <= limit) return rows;
	const head = rows.slice(0, limit);
	const active = rows.slice(limit).find((item) => item.active);
	return active ? [...head, active] : head;
}
var DAYS_IN_WEEK = 7;
function groupByAge(items, now) {
	const startOfDay = (daysAgo) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
	const today = startOfDay(0);
	const yesterday = startOfDay(1);
	const week = startOfDay(DAYS_IN_WEEK - 1);
	const between = (from, until) => items.filter((item) => itemTime(item) >= from && itemTime(item) < until);
	return [
		{
			id: "today",
			label: "Today",
			items: between(today, Number.POSITIVE_INFINITY)
		},
		{
			id: "yesterday",
			label: "Yesterday",
			items: between(yesterday, today)
		},
		{
			id: "week",
			label: "This week",
			items: between(week, yesterday)
		},
		{
			id: "earlier",
			label: "Earlier",
			items: between(Number.NEGATIVE_INFINITY, week)
		}
	].filter((group) => group.items.length > 0);
}
//#endregion
//#region src/styles.ts
var STYLE_SLOT = "chat-rail-styles";
var EMBER_RAIL_CSS = `
[data-slot="chat-rail"] {
	display: flex;
	flex-direction: column;
	min-height: 0;
	height: 100%;
	background: var(--fr-rail);
	border-right: 1px solid var(--fr-border-soft);
	color: var(--fr-text-2);
	font-family: var(--fr-font-rail);
	font-size: var(--fr-fs-base);
}
[data-slot="chat-rail"] button,
[data-slot="chat-rail"] input {
	font-family: inherit;
}
[data-slot="chat-rail"] .er-head {
	display: flex;
	align-items: center;
	gap: 6px;
	padding: 12px 10px 6px 12px;
}
[data-slot="chat-rail"] .er-search {
	position: relative;
	flex: 1;
	min-width: 0;
}
[data-slot="chat-rail"] .er-search > svg {
	position: absolute;
	left: 9px;
	top: 50%;
	transform: translateY(-50%);
	color: var(--fr-text-3);
	pointer-events: none;
}
[data-slot="chat-rail"] .er-search input {
	padding-left: 28px;
	background: transparent;
}
[data-slot="chat-rail"] .er-search input:focus-visible {
	background: var(--fr-surface);
}
[data-slot="chat-rail"] .er-list {
	flex: 1;
	min-height: 0;
	overflow-y: auto;
	padding: 2px 8px 12px;
}
[data-slot="chat-rail"] .er-rows {
	display: flex;
	flex-direction: column;
	gap: 1px;
}

/* A header row and a row share one skeleton: a 16px glyph slot, a 9px gap. */
[data-slot="chat-rail"] .er-section-toggle,
[data-slot="chat-rail"] .er-more {
	display: flex;
	width: 100%;
	align-items: center;
	gap: 9px;
	border: 0;
	border-radius: calc(var(--fr-r) - 2px);
	padding: 7px 10px 8px;
	background: transparent;
	text-align: left;
	font: inherit;
	line-height: var(--fr-rail-lh-base);
	color: var(--fr-text-3);
	cursor: pointer;
	transition: background-color var(--fr-motion-fast), color var(--fr-motion-fast);
}
[data-slot="chat-rail"] .er-section-toggle:hover,
[data-slot="chat-rail"] .er-section-toggle:focus-visible,
[data-slot="chat-rail"] .er-more:hover,
[data-slot="chat-rail"] .er-more:focus-visible {
	background: var(--fr-surface);
	color: var(--fr-text);
	outline: none;
}
[data-slot="chat-rail"] .er-glyph {
	display: flex;
	width: 16px;
	height: 16px;
	flex-shrink: 0;
	align-items: center;
	justify-content: center;
}
[data-slot="chat-rail"] .er-more {
	font-size: var(--fr-fs-xs);
	line-height: var(--fr-rail-lh-xs);
}

[data-slot="chat-rail"] .er-chats-head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	margin: 6px 10px 0;
	padding: 8px 0 2px 8px;
	border-top: 1px solid var(--fr-border-soft);
}
[data-slot="chat-rail"] .er-chats-head h2 {
	margin: 0;
	font-size: var(--fr-fs-sm);
	font-weight: 500;
	line-height: var(--fr-rail-lh-base);
	color: var(--fr-text-2);
}
[data-slot="chat-rail"] .er-age {
	border-radius: var(--fr-r);
	padding-bottom: 6px;
}
[data-slot="chat-rail"] .er-age-name {
	margin: 0;
	padding: 6px 10px 4px 35px;
	font-size: var(--fr-fs-xs);
	font-weight: 400;
	line-height: var(--fr-rail-lh-xs);
	color: var(--fr-text-3);
}
[data-slot="chat-rail"] .er-collections {
	display: flex;
	flex-direction: column;
	gap: 6px;
	padding: 4px 0 8px;
}
[data-slot="chat-rail"] [data-accent],
[data-slot="chat-rail-menu"] [data-accent] {
	--cr-wash: color-mix(in oklab, var(--fr-accent) 7%, transparent);
	--cr-lift: color-mix(in oklab, var(--fr-accent) 13%, transparent);
	--cr-open: color-mix(in oklab, var(--fr-accent) 17%, transparent);
	--cr-line: color-mix(in oklab, var(--fr-accent) 55%, transparent);
	--cr-ink: color-mix(in oklab, var(--fr-accent) 60%, var(--fr-text));
}
[data-theme="light"] [data-slot="chat-rail"] [data-accent="mono"],
[data-theme="light"] [data-slot="chat-rail-menu"] [data-accent="mono"] {
	--fr-accent: var(--fr-text);
	--fr-accent-ink: var(--fr-surface);
	--fr-accent-grad-on: linear-gradient(135deg, var(--fr-text-2), var(--fr-text));
}
[data-slot="chat-rail"] .er-section {
	border-radius: var(--fr-r);
	transition: background-color var(--fr-motion-fast), box-shadow var(--fr-motion-fast);
}
[data-slot="chat-rail"] .er-section[data-open] {
	padding-bottom: 4px;
	background: var(--cr-wash);
}
[data-slot="chat-rail"] .er-section[data-drop] {
	background: var(--cr-lift);
	box-shadow: inset 0 0 0 1px var(--cr-line);
}
[data-slot="chat-rail"] .er-age[data-drop] {
	background: var(--fr-surface);
	box-shadow: inset 0 0 0 1px var(--fr-border);
}
[data-slot="chat-rail"] .er-section-head {
	position: relative;
	display: flex;
	align-items: center;
}
[data-slot="chat-rail"] .er-section-toggle {
	border-radius: var(--fr-r);
	font-weight: 500;
	color: var(--fr-text);
}
[data-slot="chat-rail"] .er-section-toggle:hover {
	background: var(--cr-lift);
}
[data-slot="chat-rail"] .er-section-toggle:focus-visible {
	background: var(--cr-lift);
	box-shadow: inset 0 0 0 1px var(--cr-line);
}
[data-slot="chat-rail"] .er-tile {
	display: flex;
	width: 20px;
	height: 20px;
	margin: 0 -2px;
	flex-shrink: 0;
	align-items: center;
	justify-content: center;
	border-radius: calc(var(--fr-r) - 4px);
	background: var(--fr-accent-grad-on);
	color: var(--fr-accent-ink);
}
[data-slot="chat-rail"] .er-tile[data-grew] {
	animation: chat-rail-grew 700ms cubic-bezier(0.16, 1, 0.3, 1);
}
@keyframes chat-rail-grew {
	0% {
		box-shadow: 0 0 0 0 var(--cr-line);
	}
	100% {
		box-shadow: 0 0 0 8px transparent;
	}
}
[data-slot="chat-rail"] .er-unread {
	width: 6px;
	height: 6px;
	flex-shrink: 0;
	border-radius: 999px;
	background: var(--fr-accent);
}
[data-slot="chat-rail"] .er-section-name {
	overflow: hidden;
	min-width: 0;
	flex: 1;
	text-overflow: ellipsis;
	white-space: nowrap;
}
[data-slot="chat-rail"] .er-count {
	flex-shrink: 0;
	font-family: var(--fr-font-secondary);
	font-size: var(--fr-fs-2xs);
	font-weight: 400;
	font-variant-numeric: tabular-nums;
	color: var(--cr-ink);
	transition: opacity var(--fr-motion-fast);
}
[data-slot="chat-rail"] .er-section .er-row:hover,
[data-slot="chat-rail"] .er-section .er-row:focus-within {
	background: var(--cr-lift);
}
[data-slot="chat-rail"] .er-section .er-row[data-active] {
	background: var(--cr-open);
}
[data-slot="chat-rail"] .er-section .er-more:hover,
[data-slot="chat-rail"] .er-section .er-more:focus-visible {
	background: var(--cr-lift);
}
[data-slot="chat-rail"] .er-section .er-more {
	color: var(--cr-ink);
}
[data-slot="chat-rail"] .er-section-empty {
	padding: 4px 10px 6px 35px;
	font-size: var(--fr-fs-xs);
	line-height: var(--fr-rail-lh-xs);
	color: var(--fr-text-3);
}
[data-slot="chat-rail"] .er-problem {
	margin: 0 10px 8px;
	padding: 8px 10px;
	border: 1px solid var(--fr-del-line);
	border-radius: calc(var(--fr-r) - 2px);
	background: var(--fr-surface);
	font-size: var(--fr-fs-xs);
	line-height: var(--fr-rail-lh-xs);
	color: var(--fr-text);
}

/* Rows. The wrapper carries the chrome so the trailing "more" button can sit
   inside the highlight without nesting a button in a button. */
[data-slot="chat-rail"] .er-row {
	position: relative;
	display: flex;
	align-items: center;
	border-radius: calc(var(--fr-r) - 2px);
	transition: background-color var(--fr-motion-fast);
}
[data-slot="chat-rail"] .er-row:hover,
[data-slot="chat-rail"] .er-row:focus-within {
	background: var(--fr-surface);
}
[data-slot="chat-rail"] .er-row[data-active] {
	background: var(--fr-surface-2);
}
[data-slot="chat-rail"] .er-row[data-active]::before {
	content: "";
	position: absolute;
	left: 0;
	top: 8px;
	bottom: 8px;
	width: 2px;
	border-radius: 999px;
	background: var(--fr-accent);
}
[data-slot="chat-rail"] .er-row-main {
	display: flex;
	min-width: 0;
	flex: 1;
	align-items: center;
	gap: 9px;
	border: 0;
	border-radius: inherit;
	padding: 7px 10px 8px;
	background: transparent;
	text-align: left;
	font: inherit;
	line-height: var(--fr-rail-lh-base);
	color: var(--fr-text-2);
	cursor: pointer;
}
[data-slot="chat-rail"] .er-row-main:focus-visible {
	outline: none;
	box-shadow: inset 0 0 0 1px var(--fr-accent-line);
}
[data-slot="chat-rail"] .er-row-main:disabled {
	cursor: default;
}
[data-slot="chat-rail"] .er-row:hover .er-row-main,
[data-slot="chat-rail"] .er-row:focus-within .er-row-main,
[data-slot="chat-rail"] .er-row[data-active] .er-row-main {
	color: var(--fr-text);
}
[data-slot="chat-rail"] .er-row[data-frozen] .er-row-main {
	color: var(--fr-text-3);
}
[data-slot="chat-rail"] .er-title {
	overflow: hidden;
	min-width: 0;
	flex: 1;
	text-overflow: ellipsis;
	white-space: nowrap;
	color: var(--fr-rail-title);
}
/* The mail convention, and the whole of it: an unread answer promotes its own
   title to full ink and one weight step. No badge — the glyph already says
   whether the session is running. */
[data-slot="chat-rail"] .er-row[data-unread] .er-title {
	font-weight: 500;
	color: var(--fr-text);
}
[data-slot="chat-rail"] .er-row:hover .er-title,
[data-slot="chat-rail"] .er-row:focus-within .er-title,
[data-slot="chat-rail"] .er-row[data-active] .er-title {
	color: var(--fr-text);
}
[data-slot="chat-rail"] .er-row[data-frozen] .er-title {
	color: var(--fr-text-3);
}
[data-slot="chat-rail"] .er-time {
	flex-shrink: 0;
	font-family: var(--fr-font-secondary);
	font-size: var(--fr-fs-2xs);
	font-variant-numeric: tabular-nums;
	color: var(--fr-text-3);
	transition: opacity var(--fr-motion-fast);
}
[data-slot="chat-rail"] .er-options {
	position: absolute;
	right: 4px;
	top: 50%;
	transform: translateY(-50%);
	display: flex;
	width: 24px;
	height: 24px;
	align-items: center;
	justify-content: center;
	border: 0;
	border-radius: calc(var(--fr-r) - 4px);
	background: transparent;
	color: var(--fr-text-2);
	cursor: pointer;
	opacity: 0;
	transition: opacity var(--fr-motion-fast), background-color var(--fr-motion-fast), color var(--fr-motion-fast);
}
[data-slot="chat-rail"] .er-row:hover .er-options,
[data-slot="chat-rail"] .er-row:focus-within .er-options,
[data-slot="chat-rail"] .er-section-head:hover .er-options,
[data-slot="chat-rail"] .er-section-head:focus-within .er-options,
[data-slot="chat-rail"] .er-options[aria-expanded="true"] {
	opacity: 1;
}
[data-slot="chat-rail"] .er-row:hover .er-time,
[data-slot="chat-rail"] .er-row:focus-within .er-time,
[data-slot="chat-rail"] .er-section-head[data-manage]:hover .er-count,
[data-slot="chat-rail"] .er-section-head[data-manage]:focus-within .er-count {
	opacity: 0;
}
[data-slot="chat-rail"] .er-options:hover,
[data-slot="chat-rail"] .er-options:focus-visible {
	background: var(--fr-surface-3);
	color: var(--fr-text);
	outline: none;
}
/* The voice message mark (doc 91 §8): a sibling of the row button, in flow at the trailing edge. The row button gives
   up exactly its width, so the title and the time keep their own columns. The options button moves left of it, onto the
   time it already replaces on hover, so the mark never sits under it. Keyed on the mark actually being DRAWN (the kit's mark
   decides: it draws nothing with voice off, and stays up under its open popover after the last message is played), not on the
   summary. */
[data-slot="chat-rail"] .er-mail {
	margin-right: 8px;
}
[data-slot="chat-rail"] .er-row:has(> .er-mail) .er-options {
	right: 32px;
}
@media (hover: none) {
	[data-slot="chat-rail"] .er-options {
		opacity: 1;
	}
	[data-slot="chat-rail"] .er-row .er-time,
	[data-slot="chat-rail"] .er-section-head[data-manage] .er-count {
		opacity: 0;
	}
}

/* Inline editors: rename a session, name a collection. */
[data-slot="chat-rail"] .er-edit {
	display: flex;
	width: 100%;
	align-items: center;
	gap: 9px;
	padding: 5px 10px;
}
[data-slot="chat-rail"] .er-edit input {
	min-width: 0;
	flex: 1;
	border: 0;
	border-radius: calc(var(--fr-r) - 6px);
	padding: 2px 6px;
	background: var(--fr-surface-2);
	font-size: var(--fr-fs-base);
	line-height: var(--fr-rail-lh-base);
	color: var(--fr-text);
	outline: none;
	box-shadow: 0 0 0 1px var(--fr-accent-line);
}
[data-slot="chat-rail"] .er-confirm {
	display: flex;
	flex-direction: column;
	gap: 6px;
	margin: 2px 0 4px;
	padding: 9px 10px 8px;
	border-radius: calc(var(--fr-r) - 2px);
	border: 1px solid var(--fr-border);
	background: var(--fr-surface);
	font-size: var(--fr-fs-sm);
	line-height: var(--fr-rail-lh-xs);
	color: var(--fr-text-2);
}
[data-slot="chat-rail"] .er-confirm strong {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-weight: 500;
	color: var(--fr-text);
}
[data-slot="chat-rail"] .er-confirm-actions {
	display: flex;
	gap: 6px;
}
[data-slot="chat-rail"] .er-btn {
	border: 1px solid var(--fr-border);
	border-radius: calc(var(--fr-r) - 4px);
	padding: 3px 10px;
	background: var(--fr-surface-2);
	font: inherit;
	font-size: var(--fr-fs-xs);
	color: var(--fr-text);
	cursor: pointer;
	transition: background-color var(--fr-motion-fast), border-color var(--fr-motion-fast);
}
[data-slot="chat-rail"] .er-btn:hover,
[data-slot="chat-rail"] .er-btn:focus-visible {
	background: var(--fr-surface-3);
	outline: none;
}
[data-slot="chat-rail"] .er-btn[data-tone="danger"] {
	border-color: var(--fr-del-line);
	background: var(--fr-surface);
	color: var(--fr-del);
}
[data-slot="chat-rail"] .er-btn[data-tone="danger"]:hover,
[data-slot="chat-rail"] .er-btn[data-tone="danger"]:focus-visible {
	background: var(--fr-del-bg);
}

[data-slot="chat-rail"] .er-empty {
	padding: 28px 12px;
	text-align: center;
	font-size: var(--fr-fs-sm);
	color: var(--fr-text-3);
}
[data-slot="chat-rail"] .er-empty strong {
	display: block;
	margin-bottom: 4px;
	font-weight: 500;
	color: var(--fr-text-2);
}

/* Compact: the 56px icon rail. Same rows, one glyph each. */
[data-slot="chat-rail"][data-compact] .er-head {
	flex-direction: column;
	padding: 10px 0 6px;
}
[data-slot="chat-rail"][data-compact] {
	overflow: hidden;
}
[data-slot="chat-rail"][data-compact] .rail-label {
	display: none;
}
[data-slot="chat-rail"] .er-compact-list {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 2px;
	padding: 2px 0 10px;
}
[data-slot="chat-rail"] .er-compact-row {
	position: relative;
	display: flex;
	width: 32px;
	height: 32px;
	align-items: center;
	justify-content: center;
	border: 0;
	border-radius: calc(var(--fr-r) - 2px);
	background: transparent;
	cursor: pointer;
	transition: background-color var(--fr-motion-fast);
}
[data-slot="chat-rail"] .er-compact-row:hover,
[data-slot="chat-rail"] .er-compact-row:focus-visible {
	background: var(--fr-surface);
	outline: none;
}
[data-slot="chat-rail"] .er-compact-row[data-active] {
	background: var(--fr-surface-2);
}

/* The row menu — portalled, so it cannot lean on the rail's scope. */
[data-slot="chat-rail-menu"] {
	position: fixed;
	z-index: 50;
	display: flex;
	min-width: 200px;
	max-width: 280px;
	max-height: min(70vh, 480px);
	flex-direction: column;
	gap: 1px;
	overflow-y: auto;
	padding: 4px;
	border: 1px solid var(--fr-border);
	border-radius: var(--fr-r);
	background: var(--fr-surface);
	box-shadow: 0 6px 20px color-mix(in srgb, black 24%, transparent);
	font-family: var(--fr-font-primary);
	font-size: var(--fr-fs-sm);
	color: var(--fr-text-2);
}
[data-slot="chat-rail-menu"] .erm-item {
	display: flex;
	width: 100%;
	align-items: center;
	gap: 8px;
	border: 0;
	border-radius: calc(var(--fr-r) - 4px);
	padding: 6px 8px;
	background: transparent;
	text-align: left;
	font: inherit;
	color: var(--fr-text-2);
	cursor: pointer;
}
[data-slot="chat-rail-menu"] .erm-item:hover,
[data-slot="chat-rail-menu"] .erm-item:focus-visible {
	background: var(--fr-surface-2);
	color: var(--fr-text);
	outline: none;
}
[data-slot="chat-rail-menu"] .erm-item[data-tone="danger"] {
	color: var(--fr-del);
}
[data-slot="chat-rail-menu"] .erm-item[data-tone="danger"]:hover,
[data-slot="chat-rail-menu"] .erm-item[data-tone="danger"]:focus-visible {
	background: var(--fr-del-bg);
}
[data-slot="chat-rail-menu"] .erm-glyph {
	display: flex;
	width: 14px;
	height: 14px;
	flex-shrink: 0;
	align-items: center;
	justify-content: center;
}
[data-slot="chat-rail-menu"] .erm-label {
	overflow: hidden;
	min-width: 0;
	flex: 1;
	text-overflow: ellipsis;
	white-space: nowrap;
}
[data-slot="chat-rail-menu"] .erm-heading {
	padding: 6px 8px 3px;
	font-family: var(--fr-font-secondary);
	font-size: var(--fr-fs-2xs);
	color: var(--fr-text-3);
}
[data-slot="chat-rail-menu"] .erm-item[data-accent] .erm-glyph {
	color: var(--fr-accent);
}
[data-slot="chat-rail-menu"] .erm-swatches {
	display: flex;
	gap: 8px;
	padding: 4px 8px 6px;
}
[data-slot="chat-rail-menu"] .erm-swatch {
	width: 20px;
	height: 20px;
	border: 0;
	border-radius: calc(var(--fr-r) - 4px);
	background: var(--fr-accent-grad-on);
	cursor: pointer;
}
[data-slot="chat-rail-menu"] .erm-swatch:focus-visible,
[data-slot="chat-rail-menu"] .erm-swatch[aria-checked="true"] {
	outline: 2px solid var(--fr-accent);
	outline-offset: 2px;
}
[data-slot="chat-rail-menu"] .erm-icons {
	display: grid;
	grid-template-columns: repeat(7, 26px);
	gap: 1px;
	padding: 2px 5px 4px;
}
[data-slot="chat-rail-menu"] .erm-icon {
	display: flex;
	width: 26px;
	height: 26px;
	align-items: center;
	justify-content: center;
	border: 0;
	border-radius: calc(var(--fr-r) - 4px);
	background: transparent;
	color: var(--fr-text-2);
	cursor: pointer;
}
[data-slot="chat-rail-menu"] .erm-icon:hover,
[data-slot="chat-rail-menu"] .erm-icon:focus-visible {
	background: var(--fr-surface-3);
	color: var(--fr-text);
	outline: none;
}
[data-slot="chat-rail-menu"] .erm-icon[aria-checked="true"] {
	background: var(--cr-open);
	color: var(--fr-accent);
}
[data-slot="chat-rail-menu"] .erm-rule {
	height: 1px;
	margin: 3px 4px;
	background: var(--fr-border-soft);
}
[data-slot="chat-rail-menu"] .erm-new {
	display: flex;
	flex-direction: column;
	gap: 6px;
	padding: 6px 8px 4px;
}
[data-slot="chat-rail-menu"] .erm-actions {
	display: flex;
	gap: 6px;
}
[data-slot="chat-rail-menu"] .erm-btn {
	border: 1px solid var(--fr-border);
	border-radius: calc(var(--fr-r) - 4px);
	padding: 3px 10px;
	background: var(--fr-surface-2);
	font: inherit;
	font-size: var(--fr-fs-xs);
	color: var(--fr-text);
	cursor: pointer;
	transition: background-color var(--fr-motion-fast);
}
[data-slot="chat-rail-menu"] .erm-btn:hover,
[data-slot="chat-rail-menu"] .erm-btn:focus-visible {
	background: var(--fr-surface-3);
	outline: none;
}
[data-slot="chat-rail-menu"] .erm-new input {
	border: 0;
	border-radius: calc(var(--fr-r) - 6px);
	padding: 4px 6px;
	background: var(--fr-surface-2);
	font: inherit;
	color: var(--fr-text);
	outline: none;
	box-shadow: 0 0 0 1px var(--fr-accent-line);
}

@media (prefers-reduced-motion: reduce) {
	[data-slot="chat-rail"] .er-row,
	[data-slot="chat-rail"] .er-section-toggle,
	[data-slot="chat-rail"] .er-section,
	[data-slot="chat-rail"] .er-compact-row,
	[data-slot="chat-rail"] .er-options,
	[data-slot="chat-rail"] .er-time,
	[data-slot="chat-rail"] .er-count,
	[data-slot="chat-rail-menu"] .erm-btn {
		transition: none;
	}
	[data-slot="chat-rail"] .er-tile[data-grew] {
		animation: none;
	}
}
`;
function ensureStyles() {
	if (typeof document === "undefined") return;
	if (document.head.querySelector(`style[data-slot="chat-rail-styles"]`)) return;
	const style = document.createElement("style");
	style.dataset.slot = STYLE_SLOT;
	style.textContent = EMBER_RAIL_CSS;
	document.head.appendChild(style);
}
//#endregion
//#region src/index.tsx
var MINUTE_MS = 6e4;
/** Relative times ("5m", "2h") are computed when the kit builds a row, so they
*  go stale between facts. One tick a minute re-folds them — the cadence the
*  shipped rails use. */
function useMinute() {
	const [minute, setMinute] = useState(() => Math.floor(Date.now() / MINUTE_MS));
	useEffect(() => {
		const timer = setInterval(() => setMinute(Math.floor(Date.now() / MINUTE_MS)), MINUTE_MS);
		return () => clearInterval(timer);
	}, []);
	return minute;
}
/** One text field for every "name this" moment (rename a session, rename a
*  collection, create a collection): Enter commits, Escape cancels, and a blur
*  commits what was typed — the shipped rail's rename convention. `doneRef`
*  stops the blur an Escape-driven unmount fires from committing after all. */
function InlineInput({ initial, label, placeholder, maxLength = 120, onCommit, onCancel, lead }) {
	const [value, setValue] = useState(initial);
	const doneRef = useRef(false);
	const finish = (commit) => {
		if (doneRef.current) return;
		doneRef.current = true;
		if (commit && value.trim() !== "") onCommit(value);
		else onCancel();
	};
	return /* @__PURE__ */ jsxs("div", {
		className: "er-edit",
		children: [/* @__PURE__ */ jsx("span", {
			className: "er-glyph",
			children: lead
		}), /* @__PURE__ */ jsx("input", {
			autoFocus: true,
			"aria-label": label,
			placeholder,
			value,
			maxLength,
			onChange: (event) => setValue(event.target.value),
			onFocus: (event) => event.currentTarget.select(),
			onClick: (event) => event.stopPropagation(),
			onKeyDown: (event) => {
				event.stopPropagation();
				if (event.key === "Enter") {
					event.preventDefault();
					finish(true);
				} else if (event.key === "Escape") {
					event.preventDefault();
					finish(false);
				}
			},
			onBlur: () => finish(true)
		})]
	});
}
/** One level of `Object.is`, for a prop that is a flat bag the resolver rebuilds on every call (`signals`). */
function sameBag(a, b) {
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) || Array.isArray(b)) return false;
	const x = a;
	const y = b;
	const keys = Object.keys(x);
	return keys.length === Object.keys(y).length && keys.every((key) => Object.is(x[key], y[key]));
}
/** Two resolver answers draw the same thing: both absent, the same element, or elements of one type whose props are equal
*  (a flat prop bag compared by value). The resolver's own identity moves with the ACTIVE session's live state on every
*  streamed flush; comparing what a row would draw lets the other rows - all but one - keep their render. */
function samePresence(a, b) {
	if (a === b) return true;
	if (!isValidElement(a) || !isValidElement(b) || a.type !== b.type || a.key !== b.key) return false;
	const x = a.props;
	const y = b.props;
	const keys = Object.keys(x);
	return keys.length === Object.keys(y).length && keys.every((key) => sameBag(x[key], y[key]));
}
/** What the voicemail mark DRAWS from a row: nothing, a message, or a message that needs you. A catalog republish
*  rebuilds `voicemail` on every fold, so the row's memo compares this, not the object. */
function mailKey(item) {
	const mail = item.voicemail;
	return mail && mail.unplayed > 0 ? mail.needsYou ? 2 : 1 : 0;
}
/** Equal when nothing the row DRAWS or ACTS ON changed. A re-fold hands every
*  row a fresh object (the kit builds them per call), so identity would defeat
*  the memo on every minute tick and every catalog change; the fields below are
*  the ones a handler reads back out of `item` when it fires (`sessionRef` and
*  `lineage` are what `selectSession`/`renameItem`/`archiveSessions` address). */
function sameRow(a, b) {
	const x = a.item;
	const y = b.item;
	return (x === y || x.id === y.id && x.title === y.title && x.time === y.time && x.status === y.status && x.dotState === y.dotState && x.active === y.active && x.unread === y.unread && mailKey(x) === mailKey(y) && x.continuedInto?.toSessionId === y.continuedInto?.toSessionId && x.sessionRef?.sessionId === y.sessionRef?.sessionId && x.sessionRef?.workspaceId === y.sessionRef?.workspaceId && x.lineage?.rootRef.sessionId === y.lineage?.rootRef.sessionId && x.profile === y.profile) && a.actions === b.actions && samePresence(a.presence, b.presence) && a.renaming === b.renaming && a.menuOpen === b.menuOpen && a.draggable === b.draggable && a.onOpenMenu === b.onOpenMenu && a.onRenamed === b.onRenamed;
}
/** The dot slot: the handoff mark for a frozen row, else the host's presence
*  answer (`useRailSessionPresence`, the only route to the vibr avatar), else the
*  status dot — `null` from the resolver is how a row falls back to the dot. */
function Lead({ item, presence }) {
	if (item.continuedInto) return /* @__PURE__ */ jsx("span", {
		className: "er-glyph",
		children: /* @__PURE__ */ jsx(Icon, {
			name: "branch",
			size: 13,
			strokeWidth: 1.8,
			"aria-hidden": "true"
		})
	});
	const live = liveStateOf(item);
	return /* @__PURE__ */ jsx("span", {
		className: "er-glyph",
		children: presence ?? (live ? /* @__PURE__ */ jsx(ActivityDot, { state: live }) : item.unread ? /* @__PURE__ */ jsx("span", {
			className: "er-unread",
			role: "img",
			"aria-label": "Unread"
		}) : null)
	});
}
var LIVE_STATES = {
	working: true,
	background: true,
	"needs-you": true,
	failed: true
};
function liveStateOf(item) {
	const state = item.dotState ?? item.status;
	return !item.continuedInto && LIVE_STATES[state] === true ? state : void 0;
}
var SESSION_DRAG_TYPE = "application/x-dimension-chat-session";
var Row = memo(function Row({ item, actions, presence, renaming, menuOpen, draggable, onOpenMenu, onRenamed }) {
	const ref = item.sessionRef;
	const onClick = useCallback(() => actions.selectSession?.(item), [actions, item]);
	const onContextMenu = useCallback((event) => {
		event.preventDefault();
		onOpenMenu(item, anchorOf(event));
	}, [item, onOpenMenu]);
	const onOptions = useCallback((event) => {
		const rect = event.currentTarget.getBoundingClientRect();
		onOpenMenu(item, {
			x: rect.right,
			y: rect.bottom + 4
		});
	}, [item, onOpenMenu]);
	const intent = actions.sessionIntent;
	const arrive = useCallback(() => ref && intent?.(ref, true), [intent, ref]);
	const leave = useCallback(() => ref && intent?.(ref, false), [intent, ref]);
	if (renaming) return /* @__PURE__ */ jsx("div", {
		className: "er-row",
		"data-renaming": "",
		"data-active": item.active ? "" : void 0,
		children: /* @__PURE__ */ jsx(InlineInput, {
			initial: item.title,
			label: "Rename session",
			lead: /* @__PURE__ */ jsx(Lead, {
				item,
				presence
			}),
			onCommit: (value) => onRenamed(item, value),
			onCancel: () => onRenamed(item, null)
		})
	});
	return /* @__PURE__ */ jsxs("div", {
		className: "er-row",
		"data-slot": "chat-session",
		"data-session-id": ref?.sessionId ?? item.id,
		"data-active": item.active ? "" : void 0,
		"data-unread": item.unread ? "" : void 0,
		"data-frozen": item.continuedInto ? "" : void 0,
		draggable,
		onDragStart: (event) => {
			event.dataTransfer.setData(SESSION_DRAG_TYPE, collectionKey(item));
			event.dataTransfer.effectAllowed = "move";
		},
		children: [
			/* @__PURE__ */ jsxs("button", {
				type: "button",
				className: "er-row-main",
				disabled: actions.selectSession === void 0,
				"aria-current": item.active ? "true" : void 0,
				onClick,
				onContextMenu,
				onPointerEnter: arrive,
				onPointerLeave: leave,
				onFocus: arrive,
				onBlur: leave,
				children: [
					/* @__PURE__ */ jsx(Lead, {
						item,
						presence
					}),
					/* @__PURE__ */ jsx("span", {
						className: "er-title",
						children: item.title
					}),
					/* @__PURE__ */ jsx("span", {
						className: "er-time",
						children: item.time
					})
				]
			}),
			ref ? /* @__PURE__ */ jsx(VoicemailMark, {
				sessionId: ref.sessionId,
				voicemail: item.voicemail,
				title: item.title,
				agent: item.profile,
				className: "er-mail"
			}) : null,
			/* @__PURE__ */ jsx("button", {
				type: "button",
				className: "er-options",
				"aria-label": `Options for ${item.title}`,
				"aria-haspopup": "menu",
				"aria-expanded": menuOpen,
				onClick: onOptions,
				children: /* @__PURE__ */ jsx(Icon, {
					name: "dots",
					size: 16,
					strokeWidth: 3.2,
					"aria-hidden": "true"
				})
			})
		]
	});
}, sameRow);
function SessionMenu({ anchor, item, book, current, actions, onClose, onRename }) {
	const [naming, setNaming] = useState(false);
	const [name, setName] = useState("");
	const key = collectionKey(item);
	const { collections, change } = book;
	const file = (collectionId) => () => {
		change?.({
			kind: "file",
			sessions: [key],
			collection: collectionId
		});
		onClose();
	};
	const createAndFile = (event) => {
		event.preventDefault();
		if (name.trim() === "") return;
		change?.({
			kind: "create",
			name,
			color: leastUsedColor(collections),
			icon: iconForName(name),
			sessions: [key]
		});
		onClose();
	};
	return /* @__PURE__ */ jsx(MenuShell, {
		anchor,
		label: `Options for ${item.title}`,
		onClose,
		children: naming ? /* @__PURE__ */ jsxs("form", {
			className: "erm-new",
			onSubmit: createAndFile,
			children: [/* @__PURE__ */ jsx("input", {
				autoFocus: true,
				"aria-label": "Collection name",
				placeholder: "Collection name",
				value: name,
				maxLength: 60,
				onChange: (event) => setName(event.target.value)
			}), /* @__PURE__ */ jsxs("div", {
				className: "erm-actions",
				children: [/* @__PURE__ */ jsx("button", {
					type: "submit",
					className: "erm-btn",
					disabled: name.trim() === "",
					children: "Create and add"
				}), /* @__PURE__ */ jsx("button", {
					type: "button",
					className: "erm-btn",
					onClick: () => setNaming(false),
					children: "Back"
				})]
			})]
		}) : /* @__PURE__ */ jsxs(Fragment, { children: [
			actions.renameItem ? /* @__PURE__ */ jsx(MenuItem, {
				icon: "edit",
				onSelect: () => {
					onClose();
					onRename(item);
				},
				children: "Rename"
			}) : null,
			actions.archiveSessions ? /* @__PURE__ */ jsx(MenuItem, {
				icon: "archive",
				onSelect: () => {
					onClose();
					actions.archiveSessions?.([item]);
				},
				children: "Archive"
			}) : null,
			actions.renameItem || actions.archiveSessions ? /* @__PURE__ */ jsx(MenuRule, {}) : null,
			change ? /* @__PURE__ */ jsxs(Fragment, { children: [
				/* @__PURE__ */ jsx(MenuHeading, { children: "Move to collection" }),
				collections.map((collection) => /* @__PURE__ */ jsx(MenuItem, {
					accent: styleOf(collection).color,
					icon: styleOf(collection).icon,
					checked: collection.id === current,
					onSelect: file(collection.id),
					children: collection.name
				}, collection.id)),
				current !== null ? /* @__PURE__ */ jsx(MenuItem, {
					onSelect: file(null),
					children: "Remove from collection"
				}) : null,
				/* @__PURE__ */ jsx(MenuItem, {
					icon: "plus",
					onSelect: () => setNaming(true),
					children: "New collection…"
				}),
				/* @__PURE__ */ jsx(MenuRule, {})
			] }) : null,
			/* @__PURE__ */ jsx(MenuItem, {
				onSelect: (event) => {
					onClose();
					const atOrigin = event.clientX === 0 && event.clientY === 0;
					actions.sessionContextMenu(item, atOrigin ? Object.create(event, {
						clientX: { value: anchor.x },
						clientY: { value: anchor.y }
					}) : event);
				},
				children: "More actions"
			})
		] })
	});
}
/** Rows a section shows before its "Show more" row. Searching lifts the fold: a
*  search that stops at a limit is indistinguishable from one that found nothing
*  more. */
var COLLECTION_FOLD = 6;
var AGE_FOLD = 12;
function SectionRows({ rows, sectionId, fold, searching, expanded, onToggleExpanded, ctx }) {
	const shown = clipRows(rows, searching || expanded ? Number.POSITIVE_INFINITY : fold);
	const hidden = rows.length - shown.length;
	return /* @__PURE__ */ jsxs("div", {
		className: "er-rows",
		children: [shown.map((item) => /* @__PURE__ */ jsx(Row, {
			item,
			actions: ctx.actions,
			presence: item.continuedInto ? null : ctx.sessionPresence(item),
			renaming: ctx.renamingId === item.id,
			menuOpen: ctx.menuItemId === item.id,
			draggable: ctx.draggable,
			onOpenMenu: ctx.onOpenMenu,
			onRenamed: ctx.onRenamed
		}, item.id)), hidden > 0 || expanded && rows.length > fold && !searching ? /* @__PURE__ */ jsxs("button", {
			type: "button",
			className: "er-more",
			onClick: () => onToggleExpanded(sectionId),
			children: [/* @__PURE__ */ jsx("span", {
				className: "er-glyph",
				"aria-hidden": "true"
			}), expanded ? "Show less" : `Show ${hidden} more`]
		}) : null]
	});
}
/** Rows the compact (56px) rail draws: one glyph each, so a long list is a
*  column of dots, not a rail. */
var COMPACT_ROWS = 30;
/** A copy of `set` with `id` flipped in or out. */
function toggled(set, id) {
	const next = new Set(set);
	if (!next.delete(id)) next.add(id);
	return next;
}
var NO_RAW = [];
var NO_ITEMS = [];
var COLLAPSED_KEY = "chat.rail.collapsed.v1";
function savedCollapsed() {
	try {
		const saved = JSON.parse(browserStorage()?.getItem(COLLAPSED_KEY) ?? "[]");
		return new Set(Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : []);
	} catch {
		return /* @__PURE__ */ new Set();
	}
}
function saveCollapsed(collapsed) {
	try {
		browserStorage()?.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]));
	} catch (error) {
		console.warn("[chat-rail] which collections are closed was not saved", error);
	}
}
var NO_COLLECTED = {
	collections: [],
	collectionOf: () => null,
	query: ""
};
var ChatRailSection = memo(function ChatRailSection({ rail, actions, capabilities, switcher }) {
	const facts = useObservable(rail);
	const root = useStandardRootFacts();
	const book = useCollectionBook(facts.collections, actions.changeCollections);
	const { collections, collectionOf, change } = book;
	const compact = facts.mode.rail === "compact";
	const query = facts.search.value;
	const searching = query.trim() !== "";
	useEffect(ensureStyles, []);
	const agentKey = (capabilities.agents ?? []).map((agent) => agent.name).join("\0");
	const desk = useMemo(() => resolveDesk(facts.spaces, facts.mode.app, agentKey === "" ? [] : agentKey.split("\0")), [
		facts.spaces,
		facts.mode.app,
		agentKey
	]);
	const scoped = useMemo(() => narrowToDesk(root.sessions ?? NO_RAW, desk), [root.sessions, desk]);
	const activeRef = facts.activeSession ?? activeSessionOf(facts.sessions);
	const activeId = activeRef ? `${activeRef.workspaceId}\u0000${activeRef.sessionId}` : "";
	const minute = useMinute();
	const items = useMemo(() => railItemsOf(sessionGroupsFromCatalog(scoped, activeRef)), [
		scoped,
		activeId,
		minute
	]);
	const fold = useMemo(() => foldRail(items, {
		collections,
		collectionOf,
		query
	}), [
		items,
		collections,
		collectionOf,
		query
	]);
	const filed = fold.sections.filter((section) => section.collection !== null);
	const unfiled = fold.sections.find((section) => section.collection === null)?.items ?? NO_ITEMS;
	const ages = useMemo(() => groupByAge(unfiled, /* @__PURE__ */ new Date()), [unfiled, minute]);
	const flat = useMemo(() => compact ? foldRail(items, NO_COLLECTED).sections[0]?.items ?? [] : [], [compact, items]);
	const sessionPresence = useRailSessionPresence(facts.presence);
	const spaceActions = useRailActionSet(facts.spaces, facts.mode.app);
	const contributed = facts.contributedActions;
	const extraActions = useMemo(() => [...spaceActions.filter((action) => action.target !== "new-session"), ...contributed ?? []], [spaceActions, contributed]);
	const { identity } = facts;
	const brand = useMemo(() => /* @__PURE__ */ jsx(FraymRailBrand, {
		version: identity.version,
		compact,
		onToggle: actions.toggleCompact
	}), [
		identity.version,
		compact,
		actions.toggleCompact
	]);
	const footer = useMemo(() => /* @__PURE__ */ jsx(FraymRailFooter, {
		userName: identity.userName,
		userAvatarUrl: identity.userAvatarUrl,
		planLabel: identity.planLabel,
		productLabel: identity.productLabel,
		compact,
		onOpenUserMenu: actions.openUserMenu
	}), [
		identity.userName,
		identity.userAvatarUrl,
		identity.planLabel,
		identity.productLabel,
		compact,
		actions.openUserMenu
	]);
	const [menu, setMenu] = useState(null);
	const closeMenu = useCallback(() => setMenu(null), []);
	const [renamingId, setRenamingId] = useState(null);
	const [renamingCollection, setRenamingCollection] = useState(null);
	const [creating, setCreating] = useState(false);
	const [confirmDelete, setConfirmDelete] = useState(null);
	const [collapsed, setCollapsed] = useState(savedCollapsed);
	useEffect(() => saveCollapsed(collapsed), [collapsed]);
	const [dropTarget, setDropTarget] = useState(null);
	const [expanded, setExpanded] = useState(() => /* @__PURE__ */ new Set());
	const toggleCollapsed = useCallback((id) => setCollapsed((current) => toggled(current, id)), []);
	const toggleExpanded = useCallback((id) => setExpanded((current) => toggled(current, id)), []);
	const openSessionMenu = useCallback((item, anchor) => setMenu({
		anchor,
		target: {
			kind: "session",
			item
		}
	}), []);
	const openCollectionMenu = useCallback((collection, anchor) => setMenu({
		anchor,
		target: {
			kind: "collection",
			collection
		}
	}), []);
	const startRename = useCallback((item) => setRenamingId(item.id), []);
	const onSessionRenamed = useCallback((item, value) => {
		setRenamingId(null);
		const title = value?.trim();
		if (title && title !== item.title) actions.renameItem?.(item, title);
	}, [actions]);
	const onCollectionRenamed = useCallback((collection, name) => {
		setRenamingCollection(null);
		if (name !== null) change?.({
			kind: "update",
			id: collection.id,
			name
		});
	}, [change]);
	const onCollectionCreated = useCallback((name) => {
		setCreating(false);
		if (name !== null) change?.({
			kind: "create",
			name,
			color: leastUsedColor(collections),
			icon: iconForName(name)
		});
	}, [change, collections]);
	const deleteCollection = useCallback((collection) => {
		setConfirmDelete(null);
		change?.({
			kind: "remove",
			id: collection.id
		});
	}, [change]);
	const onSearchChange = useCallback((event) => actions.setSearch(event.currentTarget.value), [actions]);
	const onSearchFocus = useCallback(() => actions.setSearchOpen(true), [actions]);
	const onSearchKey = useCallback((event) => {
		if (event.key !== "Escape") return;
		actions.setSearch("");
		actions.setSearchOpen(false);
		event.currentTarget.blur();
	}, [actions]);
	const agent = capabilities.agents?.[0]?.name;
	const canCreate = actions.newSession !== void 0 || actions.newSessionAs !== void 0 && agent !== void 0;
	const onNewSession = useCallback(() => {
		actions.intent({ t: "create" });
		if (actions.newSession) actions.newSession();
		else if (agent !== void 0) actions.newSessionAs?.(agent);
	}, [actions, agent]);
	const ctx = useMemo(() => ({
		actions,
		sessionPresence,
		renamingId,
		menuItemId: menu?.target.kind === "session" ? menu.target.item.id : null,
		draggable: change !== void 0 && collections.length > 0,
		onOpenMenu: openSessionMenu,
		onRenamed: onSessionRenamed
	}), [
		actions,
		sessionPresence,
		renamingId,
		menu,
		change,
		collections.length,
		openSessionMenu,
		onSessionRenamed
	]);
	const target = menu?.target;
	const styledCollection = target?.kind === "collection" ? collections.find(({ id }) => id === target.collection.id) : void 0;
	const menuNode = !menu ? null : menu.target.kind === "session" ? /* @__PURE__ */ jsx(SessionMenu, {
		anchor: menu.anchor,
		item: menu.target.item,
		book,
		current: collectionOf(collectionKey(menu.target.item)),
		actions,
		onClose: closeMenu,
		onRename: startRename
	}) : change && styledCollection ? /* @__PURE__ */ jsx(CollectionMenu, {
		anchor: menu.anchor,
		collection: styledCollection,
		collections,
		change,
		onClose: closeMenu,
		onRename: (collection) => setRenamingCollection(collection.id),
		onDelete: (collection) => setConfirmDelete(collection.id)
	}) : null;
	const dropZone = (zone, collection) => ctx.draggable && change ? {
		"data-drop": dropTarget === zone ? "" : void 0,
		onDragOver: (event) => {
			if (!event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "move";
			setDropTarget(zone);
		},
		onDragLeave: (event) => {
			if (!event.currentTarget.contains(event.relatedTarget)) setDropTarget(null);
		},
		onDrop: (event) => {
			event.preventDefault();
			setDropTarget(null);
			const key = event.dataTransfer.getData(SESSION_DRAG_TYPE);
			if (key !== "" && collectionOf(key) !== collection) change({
				kind: "file",
				sessions: [key],
				collection
			});
		}
	} : {};
	if (compact) return /* @__PURE__ */ jsx(TooltipProvider, {
		delayDuration: 350,
		children: /* @__PURE__ */ jsxs("aside", {
			"data-slot": "chat-rail",
			"data-compact": "",
			className: "er-rail",
			children: [
				brand,
				canCreate ? /* @__PURE__ */ jsx("div", {
					className: "er-head",
					children: /* @__PURE__ */ jsx(IconButton, {
						"aria-label": "New session",
						onClick: onNewSession,
						children: /* @__PURE__ */ jsx(Icon, {
							name: "plus",
							size: 15,
							strokeWidth: 2,
							"aria-hidden": "true"
						})
					})
				}) : null,
				switcher,
				/* @__PURE__ */ jsx("div", {
					className: "er-list er-compact-list",
					children: clipRows(flat, COMPACT_ROWS).map((item) => /* @__PURE__ */ jsxs(Tooltip, { children: [/* @__PURE__ */ jsx(TooltipTrigger, {
						asChild: true,
						children: /* @__PURE__ */ jsx("button", {
							type: "button",
							className: "er-compact-row",
							"data-active": item.active ? "" : void 0,
							"aria-label": item.title,
							disabled: actions.selectSession === void 0,
							onClick: () => actions.selectSession?.(item),
							onContextMenu: (event) => {
								event.preventDefault();
								actions.sessionContextMenu(item, event);
							},
							children: /* @__PURE__ */ jsx(Lead, {
								item,
								presence: item.continuedInto ? null : ctx.sessionPresence(item)
							})
						})
					}), /* @__PURE__ */ jsx(TooltipContent, {
						side: "right",
						children: item.title
					})] }, item.id))
				}),
				footer
			]
		})
	});
	const renderRows = (rows, sectionId, foldAt) => /* @__PURE__ */ jsx(SectionRows, {
		rows,
		sectionId,
		fold: foldAt,
		searching,
		expanded: expanded.has(sectionId),
		onToggleExpanded: toggleExpanded,
		ctx
	});
	const renderCollection = ({ id, collection, items: rows }) => {
		if (collection === null) return null;
		const open = searching || !collapsed.has(id);
		const style = styleOf(collection);
		return /* @__PURE__ */ jsxs("section", {
			className: "er-section",
			"aria-label": collection.name,
			"data-slot": "chat-collection",
			"data-collection": id,
			"data-accent": style.color,
			"data-open": open ? "" : void 0,
			...dropZone(id, id),
			children: [
				renamingCollection === id ? /* @__PURE__ */ jsx(InlineInput, {
					initial: collection.name,
					label: "Rename collection",
					maxLength: 60,
					lead: /* @__PURE__ */ jsx(Icon, {
						name: style.icon,
						size: 14,
						strokeWidth: 1.8,
						"aria-hidden": "true"
					}),
					onCommit: (value) => onCollectionRenamed(collection, value),
					onCancel: () => onCollectionRenamed(collection, null)
				}) : /* @__PURE__ */ jsx(CollectionHead, {
					collection,
					count: rows.length,
					open,
					live: rows.map(liveStateOf).find((state) => state !== void 0),
					unread: rows.some((row) => row.unread),
					menuOpen: target?.kind === "collection" && target.collection.id === id,
					onToggle: toggleCollapsed,
					onOpenMenu: change ? openCollectionMenu : void 0
				}),
				confirmDelete === id ? /* @__PURE__ */ jsxs("div", {
					className: "er-confirm",
					role: "alertdialog",
					"aria-label": `Delete ${collection.name}`,
					children: [/* @__PURE__ */ jsxs("span", { children: [
						"Delete ",
						/* @__PURE__ */ jsx("strong", { children: collection.name }),
						"? Its chats stay in your list."
					] }), /* @__PURE__ */ jsxs("span", {
						className: "er-confirm-actions",
						children: [/* @__PURE__ */ jsx("button", {
							type: "button",
							className: "er-btn",
							"data-tone": "danger",
							onClick: () => deleteCollection(collection),
							children: "Delete"
						}), /* @__PURE__ */ jsx("button", {
							type: "button",
							className: "er-btn",
							onClick: () => setConfirmDelete(null),
							children: "Cancel"
						})]
					})]
				}) : null,
				open ? rows.length === 0 ? /* @__PURE__ */ jsx("div", {
					className: "er-section-empty",
					children: "Drag a chat here"
				}) : renderRows(rows, id, COLLECTION_FOLD) : null
			]
		}, id);
	};
	const renderAge = ({ id, label, items: rows }) => /* @__PURE__ */ jsxs("section", {
		className: "er-age",
		"aria-label": label,
		"data-slot": "chat-age",
		...dropZone(id, null),
		children: [/* @__PURE__ */ jsx("h3", {
			className: "er-age-name",
			children: label
		}), renderRows(rows, id, AGE_FOLD)]
	}, id);
	const fresh = ages.filter(({ id }) => id === "today" || id === "yesterday");
	const older = ages.filter(({ id }) => id === "week" || id === "earlier");
	return /* @__PURE__ */ jsx(TooltipProvider, {
		delayDuration: 700,
		children: /* @__PURE__ */ jsxs("aside", {
			"data-slot": "chat-rail",
			className: "er-rail",
			children: [
				brand,
				switcher,
				/* @__PURE__ */ jsxs("div", {
					className: "er-head",
					children: [/* @__PURE__ */ jsxs("div", {
						className: "er-search",
						children: [/* @__PURE__ */ jsx(Icon, {
							name: "search",
							size: 13,
							strokeWidth: 1.8,
							"aria-hidden": "true"
						}), /* @__PURE__ */ jsx(Input, {
							size: "sm",
							variant: "ghost",
							type: "search",
							placeholder: "Search",
							"aria-label": "Search sessions",
							value: query,
							onChange: onSearchChange,
							onFocus: onSearchFocus,
							onKeyDown: onSearchKey
						})]
					}), canCreate ? /* @__PURE__ */ jsxs(Tooltip, { children: [/* @__PURE__ */ jsx(TooltipTrigger, {
						asChild: true,
						children: /* @__PURE__ */ jsx(IconButton, {
							"aria-label": "New session",
							onClick: onNewSession,
							children: /* @__PURE__ */ jsx(Icon, {
								name: "plus",
								size: 15,
								strokeWidth: 2,
								"aria-hidden": "true"
							})
						})
					}), /* @__PURE__ */ jsx(TooltipContent, {
						side: "bottom",
						children: "New session"
					})] }) : null]
				}),
				extraActions.length > 0 ? /* @__PURE__ */ jsx(FraymRailActions, {
					actions: extraActions,
					onIntent: actions.intent,
					onOpenRailSession: actions.openRailSession,
					activeSurface: facts.mode.activeSurface ?? "session",
					pageEntry: facts.mode.pageEntry,
					space: facts.mode.app
				}) : null,
				/* @__PURE__ */ jsxs("div", {
					className: "er-chats-head",
					children: [/* @__PURE__ */ jsx("h2", { children: "Chats" }), change ? /* @__PURE__ */ jsxs(Tooltip, { children: [/* @__PURE__ */ jsx(TooltipTrigger, {
						asChild: true,
						children: /* @__PURE__ */ jsx(IconButton, {
							"aria-label": "New collection",
							onClick: () => setCreating(true),
							children: /* @__PURE__ */ jsx(Icon, {
								name: "folder",
								size: 14,
								strokeWidth: 1.8,
								"aria-hidden": "true"
							})
						})
					}), /* @__PURE__ */ jsx(TooltipContent, {
						side: "bottom",
						children: "New collection"
					})] }) : null]
				}),
				/* @__PURE__ */ jsxs("div", {
					className: "er-list",
					"data-slot": "chat-list",
					children: [
						creating && !searching ? /* @__PURE__ */ jsx("div", {
							className: "er-section",
							"data-open": "",
							"data-accent": leastUsedColor(collections),
							children: /* @__PURE__ */ jsx(InlineInput, {
								initial: "",
								label: "New collection",
								maxLength: 60,
								placeholder: "Name this collection",
								lead: /* @__PURE__ */ jsx(Icon, {
									name: "folder",
									size: 14,
									strokeWidth: 1.8,
									"aria-hidden": "true"
								}),
								onCommit: (name) => onCollectionCreated(name),
								onCancel: () => onCollectionCreated(null)
							})
						}) : null,
						fold.total === 0 && (searching || filed.length === 0) ? /* @__PURE__ */ jsxs("div", {
							className: "er-empty",
							children: [/* @__PURE__ */ jsx("strong", { children: searching ? "No chats match" : "No chats yet" }), searching ? "Try a shorter search." : "Start one and it will land here."]
						}) : null,
						fresh.map(renderAge),
						filed.length > 0 ? /* @__PURE__ */ jsx("div", {
							className: "er-collections",
							children: filed.map(renderCollection)
						}) : null,
						older.map(renderAge)
					]
				}),
				book.problem !== void 0 ? /* @__PURE__ */ jsxs("div", {
					className: "er-problem",
					role: "status",
					children: ["That change was not saved. ", book.problem]
				}) : null,
				footer,
				menuNode
			]
		})
	});
});
/** The declarative half — the host validates id/contract against its own
*  manifest record; what matters here is the contract version it speaks. */
var implementation = {
	specVersion: 2,
	id: "chat-rail",
	slot: "rail",
	component: ChatRailSection
};
//#endregion
export { ChatRailSection, ChatRailSection as default, implementation };
