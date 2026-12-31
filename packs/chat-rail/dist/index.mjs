import { FraymRailActions, FraymRailBrand, FraymRailFooter, Icon, MiniButton, SessionBar, SessionRail, sessionGroupsFromCatalog, useObservable, useRailActionSet, useRailSessionPresence, useStandardRootFacts } from "@fraym/ui";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
function newCollection(collections, name) {
	return {
		kind: "create",
		name,
		color: leastUsedColor(collections),
		icon: iconForName(name)
	};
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
	storage.removeItem(LEGACY_COLLECTIONS_KEY);
	storage.setItem(IMPORTED_COLLECTIONS_KEY, raw);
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
		problem,
		report: setProblem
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
var ARROW_STEPS = {
	ArrowDown: 1,
	ArrowRight: 1,
	ArrowUp: -1,
	ArrowLeft: -1
};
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
	const openerRef = useRef(null);
	useEffect(() => {
		openerRef.current ??= document.activeElement;
		const opener = openerRef.current;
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
		if (event.target instanceof HTMLInputElement && event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		const move = ARROW_STEPS[event.key] ?? 0;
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
/** The one-field form a menu names a collection with. The draft stays with the
*  menu, so it survives "Back". */
function CollectionNameForm({ name, placeholder, selectOnFocus, submitLabel, onChange, onSubmit, onBack }) {
	const blank = name.trim() === "";
	const submit = (event) => {
		event.preventDefault();
		if (!blank) onSubmit();
	};
	return /* @__PURE__ */ jsxs("form", {
		className: "erm-new",
		onSubmit: submit,
		children: [/* @__PURE__ */ jsx("input", {
			autoFocus: true,
			"aria-label": "Collection name",
			placeholder,
			value: name,
			maxLength: 60,
			onFocus: selectOnFocus ? (event) => event.currentTarget.select() : void 0,
			onChange: (event) => onChange(event.target.value)
		}), /* @__PURE__ */ jsxs("div", {
			className: "erm-actions",
			children: [/* @__PURE__ */ jsx("button", {
				type: "submit",
				className: "erm-btn",
				disabled: blank,
				children: submitLabel
			}), /* @__PURE__ */ jsx("button", {
				type: "button",
				className: "erm-btn",
				onClick: onBack,
				children: "Back"
			})]
		})]
	});
}
function CollectionMenu({ anchor, collection, collections, change, onClose, onChoosePicture }) {
	const [step, setStep] = useState("options");
	const [name, setName] = useState(collection.name);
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
	const label = `Options for ${collection.name}`;
	if (step === "rename") return /* @__PURE__ */ jsx(MenuShell, {
		anchor,
		label,
		onClose,
		children: /* @__PURE__ */ jsx(CollectionNameForm, {
			name,
			selectOnFocus: true,
			submitLabel: "Save",
			onChange: setName,
			onSubmit: () => {
				change({
					kind: "update",
					id: collection.id,
					name
				});
				onClose();
			},
			onBack: () => setStep("options")
		})
	});
	if (step === "delete") return /* @__PURE__ */ jsxs(MenuShell, {
		anchor,
		label,
		onClose,
		children: [
			/* @__PURE__ */ jsxs("p", {
				className: "erm-ask",
				children: [
					"Delete ",
					/* @__PURE__ */ jsx("strong", { children: collection.name }),
					"? Its chats stay in your list."
				]
			}),
			/* @__PURE__ */ jsx(MenuItem, {
				icon: "trash",
				tone: "danger",
				onSelect: () => {
					change({
						kind: "remove",
						id: collection.id
					});
					onClose();
				},
				children: "Delete collection"
			}),
			/* @__PURE__ */ jsx(MenuItem, {
				onSelect: () => setStep("options"),
				children: "Keep it"
			})
		]
	});
	return /* @__PURE__ */ jsxs(MenuShell, {
		anchor,
		label,
		onClose,
		children: [
			/* @__PURE__ */ jsx(MenuItem, {
				icon: "edit",
				onSelect: () => setStep("rename"),
				children: "Rename"
			}),
			/* @__PURE__ */ jsx(MenuItem, {
				icon: "image",
				onSelect: onChoosePicture,
				children: collection.image ? "Change picture" : "Add a picture"
			}),
			collection.image ? /* @__PURE__ */ jsx(MenuItem, {
				icon: "x",
				onSelect: () => change({
					kind: "update",
					id: collection.id,
					image: null
				}),
				children: "Remove picture"
			}) : null,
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
					"aria-checked": !collection.image && icon === style.icon,
					"aria-label": ICON_LABELS[icon],
					className: "erm-icon",
					onClick: () => change({
						kind: "update",
						id: collection.id,
						icon,
						image: null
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
				onSelect: () => setStep("delete"),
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
var PLAIN = {
	plain: true,
	tag: void 0,
	project: void 0,
	placedFor: void 0,
	harnessLabel: void 0,
	harnessIcon: void 0,
	metadata: void 0
};
/** Every session of a handoff chain, keyed by each member's session id, root first. The kit folds
*  only the sessions out of the archive; a chat keeps its collection while part of it is archived,
*  so its root is read from all of them. */
function chainsOf(rows) {
	const byId = new Map(rows.map((row) => [row.ref.sessionId, row]));
	const successorOf = /* @__PURE__ */ new Map();
	for (const row of rows) {
		const from = row.continuedFrom === void 0 ? void 0 : byId.get(row.continuedFrom);
		if (from?.continuedInto?.toSessionId === row.ref.sessionId && from.ref.workspaceId === row.ref.workspaceId) successorOf.set(from, row);
	}
	const continued = new Set(successorOf.values());
	const chains = /* @__PURE__ */ new Map();
	for (const root of successorOf.keys()) {
		if (continued.has(root)) continue;
		const chain = [root];
		for (let next = successorOf.get(root); next; next = successorOf.get(next)) chain.push(next);
		for (const { ref } of chain) chains.set(ref.sessionId, chain);
	}
	return chains;
}
/** An archived chain as the one row it was before: its newest session, under the name of its first.
*  Undefined for the members that row stands for. */
function archivedChainRow(item, chain) {
	const archived = chain.filter((row) => row.archivedAt);
	const [first] = archived;
	if (!first || archived.at(-1)?.ref.sessionId !== item.sessionRef?.sessionId) return void 0;
	const refs = archived.map(({ ref }) => ref);
	const lineage = {
		count: refs.length,
		text: archived.map(({ title }) => title).join(" "),
		rootRef: first.ref,
		refs
	};
	return {
		...item,
		title: first.title,
		lineage
	};
}
/** The rows a person would call "my sessions" out of the kit's grouped fold.
*  The kit lists a room's seat only to carry an ask, and parks unregistered-folder rows in a
*  search-only bucket — neither belongs on this rail. A chat's row is its title and
*  time: the tag, project and engine badges a coding row wears are taken off. */
function railItemsOf(groups, chains = /* @__PURE__ */ new Map()) {
	const out = [];
	for (const group of groups) {
		if (group.searchOnly) continue;
		for (const item of group.items) {
			if (item.askOnly || item.kind === "room") continue;
			const chain = chains.get(item.sessionRef?.sessionId ?? "");
			const row = chain && item.archived ? archivedChainRow(item, chain) : item;
			if (row) out.push({
				...row,
				...PLAIN,
				chainRoot: chain?.[0]?.ref.sessionId
			});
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
	return item.chainRoot ?? item.lineage?.rootRef.sessionId ?? item.sessionRef?.sessionId ?? item.id;
}
var UNFILED_ID = "unfiled";
var TITLES = new Intl.Collator(void 0, { numeric: true });
function itemTime(item) {
	const time = Date.parse(item.updatedAt ?? "");
	return Number.isFinite(time) ? time : 0;
}
function compareIds(a, b) {
	if (a === b) return 0;
	return a < b ? -1 : 1;
}
/** A row matches a query on its title, preview, or — for a folded handoff chain —
*  any member's title, so a session the kit folded away is still findable by the
*  name it once had. */
function matches(item, needle) {
	if (needle === "") return true;
	return `${item.title} ${item.preview ?? ""} ${item.lineage?.text ?? ""}`.toLowerCase().includes(needle);
}
/**
* Newest first, or by name, partitioned into the user's collections.
*
* A session whose collection no longer exists falls to Unfiled: the store
* unassigns on delete, but a stale or hand-edited blob must degrade to "not
* filed", never to "not shown".
*
* Empty collections are drawn while browsing (a place to file into, and a thing
* to delete) and dropped while searching or in the archive (a header over nothing
* is noise).
*/
function foldRail(items, input) {
	const needle = input.query.trim().toLowerCase();
	const ranked = items.filter((item) => Boolean(item.archived) === (input.show === "archived") && matches(item, needle)).map((item) => ({
		item,
		time: itemTime(item)
	})).sort((a, b) => {
		return (input.sort === "name" ? TITLES.compare(a.item.title, b.item.title) : 0) || b.time - a.time || compareIds(a.item.id, b.item.id);
	}).map((entry) => entry.item);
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
	if (unfiled.length > 0) sections.push({
		id: UNFILED_ID,
		collection: null,
		items: unfiled
	});
	for (const collection of input.collections) {
		const rows = byCollection.get(collection.id) ?? [];
		if ((needle !== "" || input.show === "archived") && rows.length === 0) continue;
		sections.push({
			id: collection.id,
			collection,
			items: rows
		});
	}
	return {
		sections,
		grouped: input.collections.length > 0,
		total: ranked.length
	};
}
//#endregion
//#region src/picture.ts
var PICTURE_TYPES = "image/png,image/jpeg,image/webp";
var PICTURE_SIDE = 128;
/** The middle square of a picture, small enough to keep with the collection. */
async function pictureOf(file) {
	const bitmap = await createImageBitmap(file);
	const side = Math.min(bitmap.width, bitmap.height);
	const canvas = document.createElement("canvas");
	canvas.width = PICTURE_SIDE;
	canvas.height = PICTURE_SIDE;
	const context = canvas.getContext("2d");
	if (!context) throw new Error("no 2d canvas");
	context.imageSmoothingQuality = "high";
	context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, PICTURE_SIDE, PICTURE_SIDE);
	bitmap.close();
	return canvas.toDataURL("image/webp", .88);
}
//#endregion
//#region src/styles.ts
var STYLE_SLOT = "chat-rail-styles";
var CHAT_RAIL_CSS = `
[data-slot="chat-rail"] {
	display: flex;
	min-height: 0;
	height: 100%;
	flex-direction: column;
}
[data-slot="chat-rail"] > aside {
	flex: 1;
}
[data-slot="chat-rail"] .er-search {
	width: 100%;
	border: 0;
	background: transparent;
	font-size: var(--fr-fs-xs);
	color: var(--fr-text);
	outline: none;
}
[data-slot="chat-rail"] .er-search::placeholder {
	color: var(--fr-text-2);
}
[data-slot="chat-rail"] .fr-rail-head[data-drop] button {
	background: var(--fr-surface-2);
	box-shadow: inset 0 0 0 1px var(--fr-accent-line);
}
[data-slot="chat-rail"] .er-glyph {
	display: flex;
	width: 16px;
	height: 16px;
	flex-shrink: 0;
	align-items: center;
	justify-content: center;
}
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
/* Over the list's lower edge, so a message that comes and goes moves nothing. */
[data-slot="chat-rail"] .er-problem-anchor {
	position: relative;
	z-index: 1;
}
[data-slot="chat-rail"] .er-problem {
	position: absolute;
	inset: auto 10px 8px;
	padding: 8px 10px;
	border: 1px solid var(--fr-del-line);
	border-radius: calc(var(--fr-r) - 2px);
	background: var(--fr-surface);
	font-size: var(--fr-fs-xs);
	line-height: var(--fr-rail-lh-xs);
	color: var(--fr-text);
}

[data-theme="light"] [data-slot="chat-rail-menu"] [data-accent="mono"] {
	--fr-accent: var(--fr-text);
	--fr-accent-ink: var(--fr-surface);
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
	background: var(--fr-accent);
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
	background: color-mix(in oklab, var(--fr-accent) 17%, transparent);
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

[data-slot="chat-rail-menu"] .erm-line {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 20px;
	padding: 3px 3px 3px 8px;
	white-space: nowrap;
}
[data-slot="chat-rail-menu"] .erm-choices {
	display: flex;
	gap: 1px;
}
[data-slot="chat-rail-menu"] .erm-choice {
	border: 0;
	border-radius: calc(var(--fr-r) - 4px);
	padding: 4px 8px;
	background: transparent;
	font: inherit;
	color: var(--fr-text-2);
	cursor: pointer;
}
[data-slot="chat-rail-menu"] .erm-choice:hover,
[data-slot="chat-rail-menu"] .erm-choice:focus-visible {
	color: var(--fr-text);
	background: var(--fr-surface-2);
	outline: none;
}
[data-slot="chat-rail-menu"] .erm-choice:focus-visible {
	box-shadow: 0 0 0 1px var(--fr-accent-line);
}
[data-slot="chat-rail-menu"] .erm-choice[aria-checked="true"] {
	color: var(--fr-text);
	background: var(--fr-surface-3);
}
[data-slot="chat-rail-menu"] .erm-ask {
	max-width: 240px;
	margin: 0;
	padding: 6px 8px;
	text-wrap: pretty;
}
[data-slot="chat-rail-menu"] .erm-ask strong {
	font-weight: 500;
	color: var(--fr-text);
}

@media (prefers-reduced-motion: reduce) {
	[data-slot="chat-rail-menu"] .erm-btn {
		transition: none;
	}
}
`;
function ensureStyles() {
	if (typeof document === "undefined") return;
	if (document.head.querySelector(`style[data-slot="chat-rail-styles"]`)) return;
	const style = document.createElement("style");
	style.dataset.slot = STYLE_SLOT;
	style.textContent = CHAT_RAIL_CSS;
	document.head.appendChild(style);
}
//#endregion
//#region src/view.ts
var CHOICES = {
	show: [["active", "Active"], ["archived", "Archived"]],
	sort: [["recent", "Recent"], ["name", "Name"]],
	rows: [
		["5", "5"],
		["10", "10"],
		["all", "All"]
	]
};
var DEFAULT_VIEW = {
	show: "active",
	sort: "recent",
	rows: "5"
};
var VIEW_KEY = "chat.rail.view.v1";
/** Anything unreadable falls back to the default, field by field. Archived is never
*  restored: a rail that opens without today's chats looks as if they were lost. */
function readView(raw) {
	let saved;
	try {
		saved = JSON.parse(raw ?? "null");
	} catch {
		saved = null;
	}
	return {
		show: DEFAULT_VIEW.show,
		sort: CHOICES.sort.find(([value]) => value === saved?.sort)?.[0] ?? DEFAULT_VIEW.sort,
		rows: CHOICES.rows.find(([value]) => value === saved?.rows)?.[0] ?? DEFAULT_VIEW.rows
	};
}
function savedView() {
	try {
		return readView(browserStorage()?.getItem(VIEW_KEY) ?? null);
	} catch {
		return DEFAULT_VIEW;
	}
}
function useRailView() {
	const [view, setView] = useState(savedView);
	return [view, useCallback((next) => {
		setView(next);
		try {
			browserStorage()?.setItem(VIEW_KEY, JSON.stringify(next));
		} catch (error) {
			console.warn("[chat-rail] the view was not saved", error);
		}
	}, [])];
}
//#endregion
//#region src/view-menu.tsx
function ViewMenu({ anchor, view, grouped, onChange, onClose }) {
	const line = (key, label) => /* @__PURE__ */ jsxs("div", {
		className: "erm-line",
		role: "group",
		"aria-label": label,
		children: [/* @__PURE__ */ jsx("span", { children: label }), /* @__PURE__ */ jsx("span", {
			className: "erm-choices",
			children: CHOICES[key].map(([value, text]) => /* @__PURE__ */ jsx("button", {
				type: "button",
				role: "menuitemradio",
				"aria-checked": view[key] === value,
				className: "erm-choice",
				onClick: () => onChange({
					...view,
					[key]: value
				}),
				children: text
			}, value))
		})]
	});
	return /* @__PURE__ */ jsxs(MenuShell, {
		anchor,
		label: "View",
		onClose,
		children: [
			line("show", "Show"),
			line("sort", "Sort by"),
			grouped ? line("rows", "Per collection") : null
		]
	});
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
function InlineInput({ label, placeholder, maxLength, onCommit, onCancel, lead }) {
	const [value, setValue] = useState("");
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
function SessionMenu({ anchor, items, book, current, anyFiled, actions, onClose, onRename }) {
	const [naming, setNaming] = useState(false);
	const [name, setName] = useState("");
	const [item] = items;
	const single = items.length === 1;
	const sessions = items.map(collectionKey);
	const { collections, change } = book;
	const file = (collectionId) => () => {
		change?.({
			kind: "file",
			sessions,
			collection: collectionId
		});
		onClose();
	};
	const createAndFile = () => {
		change?.({
			...newCollection(collections, name),
			sessions
		});
		onClose();
	};
	const canRename = single && actions.renameItem !== void 0;
	const canArchive = actions.archiveSessions !== void 0 && !item.archived;
	return /* @__PURE__ */ jsx(MenuShell, {
		anchor,
		label: single ? `Options for ${item.title}` : `Options for ${items.length} chats`,
		onClose,
		children: naming ? /* @__PURE__ */ jsx(CollectionNameForm, {
			name,
			placeholder: "Collection name",
			submitLabel: "Create and add",
			onChange: setName,
			onSubmit: createAndFile,
			onBack: () => setNaming(false)
		}) : /* @__PURE__ */ jsxs(Fragment, { children: [
			canRename ? /* @__PURE__ */ jsx(MenuItem, {
				icon: "edit",
				onSelect: () => {
					onClose();
					onRename(item);
				},
				children: "Rename"
			}) : null,
			canArchive ? /* @__PURE__ */ jsx(MenuItem, {
				icon: "archive",
				onSelect: () => {
					onClose();
					actions.archiveSessions?.(items);
				},
				children: "Archive"
			}) : null,
			canRename || canArchive ? /* @__PURE__ */ jsx(MenuRule, {}) : null,
			change ? /* @__PURE__ */ jsxs(Fragment, { children: [
				/* @__PURE__ */ jsx(MenuHeading, { children: "Move to collection" }),
				collections.map((collection) => /* @__PURE__ */ jsx(MenuItem, {
					accent: styleOf(collection).color,
					icon: styleOf(collection).icon,
					checked: collection.id === current,
					onSelect: file(collection.id),
					children: collection.name
				}, collection.id)),
				anyFiled ? /* @__PURE__ */ jsx(MenuItem, {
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
			single ? /* @__PURE__ */ jsx(MenuItem, {
				onSelect: (event) => {
					onClose();
					const atOrigin = event.clientX === 0 && event.clientY === 0;
					actions.sessionContextMenu(item, atOrigin ? Object.create(event, {
						clientX: { value: anchor.x },
						clientY: { value: anchor.y }
					}) : event);
				},
				children: "More actions"
			}) : null
		] })
	});
}
/** Why the list is empty, as a heading and what to do about it. */
function emptyCopy(searching, archive) {
	if (searching) return ["No chats match", "Try a shorter search."];
	if (archive) return ["Nothing archived", "Chats you archive are kept here."];
	return ["No chats yet", "Start one and it will land here."];
}
var ROWS_SHOWN_UNGROUPED = 30;
var SESSION_DRAG_TYPE = "application/x-fraym-session";
var NO_RAW = [];
function draggedSessionId(transfer) {
	try {
		const id = JSON.parse(transfer.getData(SESSION_DRAG_TYPE)).sessionRef?.sessionId;
		return typeof id === "string" ? id : void 0;
	} catch {
		return;
	}
}
/** The kit's rows are already draggable; a collection's header is where they land. */
function useCollectionDrop({ change, items, filed, collectionOf }) {
	const dropHead = useRef(null);
	const markDrop = (head) => {
		if (dropHead.current === head) return;
		dropHead.current?.removeAttribute("data-drop");
		head?.setAttribute("data-drop", "");
		dropHead.current = head;
	};
	const headUnder = (event) => change && event.dataTransfer.types.includes(SESSION_DRAG_TYPE) && event.target instanceof Element ? event.target.closest(".fr-rail-head") : null;
	const onDragOver = (event) => {
		const head = headUnder(event);
		markDrop(head);
		if (!head) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "move";
	};
	const onDrop = (event) => {
		const head = headUnder(event);
		markDrop(null);
		if (!head) return;
		event.preventDefault();
		const sessionId = draggedSessionId(event.dataTransfer);
		if (sessionId === void 0) return;
		const item = items.find((row) => row.sessionRef?.sessionId === sessionId);
		if (!item) return;
		const at = [...event.currentTarget.querySelectorAll(".fr-rail-head [data-slot=\"rail-group-mark\"]")].findIndex((mark) => head.contains(mark));
		const collection = at === -1 ? null : filed[at]?.id ?? null;
		if (collectionOf(collectionKey(item)) !== collection) change?.({
			kind: "file",
			sessions: [collectionKey(item)],
			collection
		});
	};
	const onDragLeave = (event) => {
		if (!event.currentTarget.contains(event.relatedTarget)) markDrop(null);
	};
	return {
		onDragOver,
		onDragLeave,
		onDrop
	};
}
var ChatRailSection = memo(function ChatRailSection({ rail, actions, capabilities, switcher }) {
	const facts = useObservable(rail);
	const root = useStandardRootFacts();
	const book = useCollectionBook(facts.collections, actions.changeCollections);
	const { collections, collectionOf, change, report } = book;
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
	const items = useMemo(() => railItemsOf(sessionGroupsFromCatalog(scoped, activeRef), chainsOf(scoped)), [
		scoped,
		activeRef ? `${activeRef.workspaceId}\u0000${activeRef.sessionId}` : "",
		useMinute()
	]);
	const [view, setView] = useRailView();
	const { show, sort, rows: rowsShown } = view;
	const archive = show === "archived";
	const fold = useMemo(() => foldRail(items, {
		collections,
		collectionOf,
		query,
		show,
		sort
	}), [
		items,
		collections,
		collectionOf,
		query,
		show,
		sort
	]);
	const filed = useMemo(() => fold.sections.flatMap(({ collection }) => collection ? [collection] : []), [fold]);
	const groups = useMemo(() => {
		const page = rowsShown === "all" ? Number.POSITIVE_INFINITY : Number(rowsShown);
		const browsing = fold.grouped ? page : ROWS_SHOWN_UNGROUPED;
		const limit = searching ? Number.POSITIVE_INFINITY : browsing;
		return fold.sections.map(({ id, collection, items: rows }) => {
			const base = {
				branch: id,
				dot: "",
				items: rows,
				collapseAfter: limit
			};
			if (!collection) return {
				...base,
				repo: archive ? "Archived" : "Recents",
				icon: archive ? "archive" : "chat"
			};
			const { color, icon } = styleOf(collection);
			return {
				...base,
				repo: collection.name,
				icon,
				image: collection.image,
				mark: {
					size: "large",
					accent: color
				},
				listed: true
			};
		});
	}, [
		fold,
		searching,
		rowsShown,
		archive
	]);
	const sessionPresence = useRailSessionPresence(facts.presence);
	const spaceActions = useRailActionSet(facts.spaces, facts.mode.app);
	const [menu, setMenu] = useState(null);
	const closeMenu = useCallback(() => setMenu(null), []);
	const [renamingId, setRenamingId] = useState(null);
	const [creating, setCreating] = useState(false);
	const railRef = useRef(null);
	const createdFrom = useRef(null);
	useEffect(() => {
		if (createdFrom.current === null || filed.length <= createdFrom.current) return;
		createdFrom.current = null;
		[...railRef.current?.querySelectorAll("[data-slot=\"rail-group-mark\"]") ?? []].at(-1)?.scrollIntoView({ block: "center" });
	}, [filed.length]);
	const searchInput = useRef(null);
	const pictureInput = useRef(null);
	const pictureFor = useRef(null);
	const agent = capabilities.agents?.[0]?.name;
	const canCreate = actions.newSession !== void 0 || actions.newSessionAs !== void 0 && agent !== void 0;
	const onNewSession = useCallback(() => {
		actions.intent({ t: "create" });
		if (actions.newSession) actions.newSession();
		else if (agent !== void 0) actions.newSessionAs?.(agent);
	}, [actions, agent]);
	const onSessionMenu = useCallback((item, event) => {
		event.preventDefault();
		setMenu({
			anchor: anchorOf(event),
			kind: "sessions",
			items: [item]
		});
	}, []);
	const onSessionsMenu = useCallback((item, selected, event) => {
		event.preventDefault();
		const [first = item, ...rest] = selected;
		setMenu({
			anchor: anchorOf(event),
			kind: "sessions",
			items: [first, ...rest]
		});
	}, []);
	const onGroupMenu = useCallback((group, event) => {
		event.preventDefault();
		if (change && group.mark) setMenu({
			anchor: anchorOf(event),
			kind: "collection",
			id: group.branch
		});
	}, [change]);
	const groupAction = useCallback((group) => change && group.mark ? /* @__PURE__ */ jsx(MiniButton, {
		icon: "dots",
		"aria-label": `Options for ${group.repo}`,
		"aria-haspopup": "menu",
		onClick: (event) => {
			event.stopPropagation();
			const rect = event.currentTarget.getBoundingClientRect();
			setMenu({
				anchor: {
					x: rect.right,
					y: rect.bottom + 4
				},
				kind: "collection",
				id: group.branch
			});
		}
	}) : null, [change]);
	const onRenamed = useCallback((item, value) => {
		setRenamingId(null);
		const title = value?.trim();
		if (title && title !== item.title) actions.renameItem?.(item, title);
	}, [actions]);
	const onPicture = useCallback(async (event) => {
		const input = event.currentTarget;
		const file = input.files?.[0];
		const id = pictureFor.current;
		input.value = "";
		if (!file || id === null) return;
		try {
			change?.({
				kind: "update",
				id,
				image: await pictureOf(file)
			});
		} catch {
			report("That file could not be read as a picture.");
		}
	}, [change, report]);
	const toggleSearch = useCallback(() => {
		if (facts.search.open) actions.setSearch("");
		actions.setSearchOpen(!facts.search.open);
		if (!facts.search.open) requestAnimationFrame(() => searchInput.current?.focus());
	}, [actions, facts.search.open]);
	const onSearchKey = useCallback((event) => {
		if (event.key === "Escape") toggleSearch();
	}, [toggleSearch]);
	const dropHandlers = useCollectionDrop({
		change,
		items,
		filed,
		collectionOf
	});
	const { identity } = facts;
	const [emptyTitle, emptyHint] = emptyCopy(searching, archive);
	const shown = menu?.kind === "collection" ? collections.find(({ id }) => id === menu.id) : void 0;
	return /* @__PURE__ */ jsxs("div", {
		ref: railRef,
		"data-slot": "chat-rail",
		...dropHandlers,
		children: [
			/* @__PURE__ */ jsx(SessionRail, {
				compact,
				brand: /* @__PURE__ */ jsx(FraymRailBrand, {
					version: identity.version,
					compact,
					onToggle: actions.toggleCompact
				}),
				tabs: switcher,
				actions: /* @__PURE__ */ jsx(FraymRailActions, {
					actions: canCreate ? spaceActions : spaceActions.filter((action) => action.target !== "new-session"),
					contributedActions: facts.contributedActions,
					onNewSession: canCreate ? onNewSession : void 0,
					onIntent: actions.intent,
					onOpenRailSession: actions.openRailSession,
					activeSurface: facts.mode.activeSurface ?? "session",
					pageEntry: facts.mode.pageEntry,
					space: facts.mode.app
				}),
				sessionBar: /* @__PURE__ */ jsx(SessionBar, {
					icon: null,
					scope: facts.search.open ? /* @__PURE__ */ jsx("input", {
						ref: searchInput,
						className: "er-search",
						"aria-label": "Search chats",
						placeholder: "Search chats",
						value: query,
						onChange: (event) => actions.setSearch(event.target.value),
						onKeyDown: onSearchKey
					}) : "Chats",
					actions: compact ? null : /* @__PURE__ */ jsxs(Fragment, { children: [
						/* @__PURE__ */ jsx(MiniButton, {
							icon: facts.search.open ? "x" : "search",
							"aria-label": facts.search.open ? "Close search" : "Search chats",
							title: facts.search.open ? "Close search" : "Search chats",
							onClick: toggleSearch
						}),
						/* @__PURE__ */ jsx(MiniButton, {
							icon: "sliders",
							"aria-label": "View",
							title: "View",
							"aria-haspopup": "menu",
							active: show !== DEFAULT_VIEW.show || sort !== DEFAULT_VIEW.sort || rowsShown !== DEFAULT_VIEW.rows,
							onClick: (event) => {
								const rect = event.currentTarget.getBoundingClientRect();
								setMenu({
									anchor: {
										x: rect.left,
										y: rect.bottom + 4
									},
									kind: "view"
								});
							}
						}),
						change ? /* @__PURE__ */ jsx(MiniButton, {
							icon: "plus",
							"aria-label": "New collection",
							title: "New collection",
							onClick: () => setCreating(true)
						}) : null
					] })
				}),
				notice: /* @__PURE__ */ jsxs(Fragment, { children: [creating ? /* @__PURE__ */ jsx(InlineInput, {
					label: "New collection",
					maxLength: 60,
					placeholder: "Name this collection",
					lead: /* @__PURE__ */ jsx(Icon, {
						name: "folder",
						size: 15,
						strokeWidth: 1.7,
						"aria-hidden": "true"
					}),
					onCommit: (name) => {
						setCreating(false);
						createdFrom.current = filed.length;
						change?.(newCollection(collections, name));
					},
					onCancel: () => setCreating(false)
				}) : null, fold.total === 0 && (searching || archive || filed.length === 0) && !compact ? /* @__PURE__ */ jsxs("div", {
					className: "er-empty",
					children: [/* @__PURE__ */ jsx("strong", { children: emptyTitle }), emptyHint]
				}) : null] }),
				groups,
				onSessionClick: actions.selectSession,
				onSessionIntent: actions.sessionIntent,
				onSessionContextMenu: onSessionMenu,
				onSessionMultiContextMenu: onSessionsMenu,
				onGroupContextMenu: onGroupMenu,
				groupAction,
				sessionPresence,
				renamingItemId: renamingId,
				onRenameItem: onRenamed,
				footer: /* @__PURE__ */ jsxs(Fragment, { children: [book.problem !== void 0 ? /* @__PURE__ */ jsx("div", {
					className: "er-problem-anchor",
					children: /* @__PURE__ */ jsxs("div", {
						className: "er-problem",
						role: "status",
						children: ["That change was not saved. ", book.problem]
					})
				}) : null, /* @__PURE__ */ jsx(FraymRailFooter, {
					userName: identity.userName,
					userAvatarUrl: identity.userAvatarUrl,
					planLabel: identity.planLabel,
					productLabel: identity.productLabel,
					compact,
					onOpenUserMenu: actions.openUserMenu
				})] })
			}),
			/* @__PURE__ */ jsx("input", {
				ref: pictureInput,
				type: "file",
				accept: PICTURE_TYPES,
				hidden: true,
				"aria-label": "Collection picture",
				onChange: onPicture
			}),
			menu?.kind === "sessions" ? /* @__PURE__ */ jsx(SessionMenu, {
				anchor: menu.anchor,
				items: menu.items,
				book,
				current: menu.items.length === 1 ? collectionOf(collectionKey(menu.items[0])) : null,
				anyFiled: menu.items.some((item) => collectionOf(collectionKey(item)) !== null),
				actions,
				onClose: closeMenu,
				onRename: (item) => setRenamingId(item.id)
			}) : null,
			menu?.kind === "view" ? /* @__PURE__ */ jsx(ViewMenu, {
				anchor: menu.anchor,
				view,
				grouped: collections.length > 0,
				onChange: setView,
				onClose: closeMenu
			}) : null,
			menu && change && shown ? /* @__PURE__ */ jsx(CollectionMenu, {
				anchor: menu.anchor,
				collection: shown,
				collections,
				change,
				onClose: closeMenu,
				onChoosePicture: () => {
					pictureFor.current = shown.id;
					closeMenu();
					pictureInput.current?.click();
				}
			}) : null
		]
	});
});
var implementation = {
	specVersion: 2,
	id: "chat-rail",
	slot: "rail",
	component: ChatRailSection
};
//#endregion
export { ChatRailSection, ChatRailSection as default, implementation };
