// CHAT RAIL — the Code rail's own component, grouped by the person's collections.
//
// The rows, headers, compact mode, multi-select and reorder motion are the kit's
// `SessionRail`; this pack decides only which chats are listed and how they are
// grouped. A collection takes the place a project has in Code, with a large mark:
// its picture, or its icon on its color.
//
// It reads the raw `sessions/list` rows rather than `facts.sessions`: that fold is
// grouped by project and windowed by Code's activity filter.
import {
	FraymRailActions,
	FraymRailBrand,
	FraymRailFooter,
	Icon,
	MiniButton,
	SessionBar,
	SessionRail,
	sessionGroupsFromCatalog,
	useObservable,
	useRailActionSet,
	useRailSessionPresence,
	useStandardRootFacts,
} from "@fraym/ui";
import {
	type ComponentProps,
	type DragEvent,
	type FormEvent,
	type KeyboardEvent,
	memo,
	type MouseEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { CollectionMenu, CollectionNameForm } from "./collection-menu";
import {
	type ChangeCollections,
	type Collection,
	type CollectionBook,
	MAX_COLLECTION_NAME_LENGTH,
	newCollection,
	type SpaceCollections,
	styleOf,
	useCollectionBook,
} from "./collections";
import { anchorOf, type MenuAnchor, MenuHeading, MenuItem, MenuRule, MenuShell } from "./menu";
import {
	activeSessionOf,
	collectionKey,
	type DeskRow,
	type DeskSpace,
	foldRail,
	narrowToDesk,
	type RailItem,
	railItemsOf,
	resolveDesk,
	UNFILED_ID,
} from "./model";
import { PICTURE_TYPES, pictureOf } from "./picture";
import { ensureStyles } from "./styles";
import { DEFAULT_VIEW, useRailView } from "./view";
import { ViewMenu } from "./view-menu";

// ── The channels, restated structurally ─────────────────────────────────────
//
// No tsconfig and no ambient types, for the reason `independent-rail` records:
// a hand-written `@fraym/ui` declaration would be a second source of truth. Each
// member below is one the rail actually reads.

interface SessionRefLike {
	readonly workspaceId: string;
	readonly sessionId: string;
}

/** The kit's `SessionItem`, narrowed to what a row draws. */
interface RailRow extends RailItem {
	readonly sessionRef?: SessionRefLike;
	readonly time: string;
	readonly status: string;
	readonly dotState?: string;
	readonly profile?: string;
	readonly unread?: true;
	/** The voice desk's summary for this session (doc 91 §8): present only while a message is unplayed. */
	readonly voicemail?: { readonly unplayed: number; readonly needsYou?: true };
	readonly continuedInto?: { readonly toSessionId: string };
}

/** What the host's presence resolver answers for a row: the vibr avatar, or
 *  `null` to fall back to the status dot. The hook is typed against the kit's
 *  `SessionItem`, of which `RailRow` is a structural subset. */
type Presence = (item: RailRow) => ReactNode;

type PresenceFacts = Parameters<typeof useRailSessionPresence>[0];

interface RailIdentity {
	readonly version: string;
	readonly productLabel: string;
	readonly userName: string;
	readonly userAvatarUrl?: string;
	readonly planLabel: string;
}

interface RailFacts {
	readonly identity: RailIdentity;
	readonly mode: {
		readonly app: string;
		readonly rail: "expanded" | "compact" | "hidden";
		readonly activeSurface?: string;
		readonly pageEntry?: string;
	};
	/** The session the shell has open, independent of the host's fold (`sessions`
	 *  drops rows another space stamped, or a query's ranked search omitted). Read
	 *  first for which row is foreground; a host older than this fact omits it. */
	readonly activeSession?: SessionRefLike | null;
	/** Fallback source of the foreground row (`item.active`) for a host that
	 *  publishes no `activeSession`. */
	readonly sessions: readonly { readonly items: readonly RailRow[] }[];
	readonly spaces: readonly DeskSpace[];
	readonly search: { readonly open: boolean; readonly value: string };
	readonly presence: PresenceFacts;
	readonly collections?: SpaceCollections;
	readonly contributedActions?: ComponentProps<typeof FraymRailActions>["actions"];
}

type Verb<A extends unknown[]> = (...args: A) => void;

interface RailActions {
	readonly toggleCompact: Verb<[]>;
	// A `ShellIntent` is the kit's own union; this rail sends `create` itself and
	// hands the rest to the kit's `FraymRailActions`, which types what it emits.
	readonly intent: Verb<[intent: never]>;
	readonly setSearch: Verb<[value: string]>;
	readonly setSearchOpen: Verb<[open: boolean]>;
	readonly sessionContextMenu: Verb<[item: RailRow, event: MouseEvent<HTMLButtonElement>]>;
	readonly openUserMenu: Verb<[event: MouseEvent<HTMLButtonElement>]>;
	readonly newSession?: Verb<[]>;
	readonly newSessionAs?: Verb<[agentName: string]>;
	readonly selectSession?: Verb<[item: RailRow]>;
	readonly sessionIntent?: Verb<[ref: SessionRefLike, present: boolean]>;
	readonly renameItem?: Verb<[item: RailRow, value: string | null]>;
	readonly archiveSessions?: Verb<[items: readonly RailRow[]]>;
	readonly changeCollections?: ChangeCollections;
	readonly openRailSession?: ComponentProps<typeof FraymRailActions>["onOpenRailSession"];
}

interface RailSectionProps {
	readonly rail: { subscribe: (fn: () => void) => () => void; getSnapshot: () => RailFacts };
	readonly actions: RailActions;
	readonly capabilities: { readonly agents?: readonly { readonly name: string }[] };
	readonly switcher?: ReactNode;
}

/** The raw `sessions/list` row: what the desk filter reads, plus whatever the kit
 *  reads to build a row from it (opaque here — it goes straight back to the kit). */
type RawRow = DeskRow & Parameters<typeof sessionGroupsFromCatalog>[0][number];

// ── Small hooks ─────────────────────────────────────────────────────────────

const MINUTE_MS = 60_000;

/** Relative times ("5m", "2h") are computed when the kit builds a row, so they
 *  go stale between facts. One tick a minute re-folds them — the cadence the
 *  shipped rails use. */
function useMinute(): number {
	const [minute, setMinute] = useState(() => Math.floor(Date.now() / MINUTE_MS));
	useEffect(() => {
		const timer = setInterval(() => setMinute(Math.floor(Date.now() / MINUTE_MS)), MINUTE_MS);
		return () => clearInterval(timer);
	}, []);
	return minute;
}

// ── Inline editor ───────────────────────────────────────────────────────────

function InlineInput({
	initial,
	label,
	placeholder,
	maxLength = 120,
	onCommit,
	onCancel,
	lead,
}: {
	readonly initial: string;
	readonly label: string;
	readonly placeholder?: string;
	readonly maxLength?: number;
	readonly onCommit: (value: string) => void;
	readonly onCancel: () => void;
	readonly lead: ReactNode;
}) {
	const [value, setValue] = useState(initial);
	const doneRef = useRef(false);
	const finish = (commit: boolean): void => {
		if (doneRef.current) return;
		doneRef.current = true;
		if (commit && value.trim() !== "") onCommit(value);
		else onCancel();
	};
	return (
		<div className="er-edit">
			<span className="er-glyph">{lead}</span>
			<input
				// biome-ignore lint/a11y/noAutofocus: the field exists only because the user just asked to type in it
				autoFocus
				aria-label={label}
				placeholder={placeholder}
				value={value}
				maxLength={maxLength}
				onChange={event => setValue(event.target.value)}
				onFocus={event => event.currentTarget.select()}
				onClick={event => event.stopPropagation()}
				onKeyDown={event => {
					event.stopPropagation();
					if (event.key === "Enter") {
						event.preventDefault();
						finish(true);
					} else if (event.key === "Escape") {
						event.preventDefault();
						finish(false);
					}
				}}
				onBlur={() => finish(true)}
			/>
		</div>
	);
}

// ── Menus ───────────────────────────────────────────────────────────────────

function SessionMenu({
	anchor,
	items,
	book,
	current,
	actions,
	onClose,
	onRename,
}: {
	readonly anchor: MenuAnchor;
	readonly items: readonly [RailRow, ...RailRow[]];
	readonly book: CollectionBook;
	/** The collection this row is filed in, or null. */
	readonly current: string | null;
	readonly actions: RailActions;
	readonly onClose: () => void;
	readonly onRename: (item: RailRow) => void;
}) {
	const [naming, setNaming] = useState(false);
	const [name, setName] = useState("");
	const [item] = items;
	const single = items.length === 1;
	const sessions = items.map(collectionKey);
	const { collections, change } = book;
	const file = (collectionId: string | null) => () => {
		change?.({ kind: "file", sessions, collection: collectionId });
		onClose();
	};
	const createAndFile = () => {
		change?.({ ...newCollection(collections, name), sessions });
		onClose();
	};
	const canRename = single && actions.renameItem !== undefined;
	const canArchive = actions.archiveSessions !== undefined && !item.archived;
	return (
		<MenuShell anchor={anchor} label={single ? `Options for ${item.title}` : `Options for ${items.length} chats`} onClose={onClose}>
			{naming ? (
				<CollectionNameForm
					name={name}
					placeholder="Collection name"
					submitLabel="Create and add"
					onChange={setName}
					onSubmit={createAndFile}
					onBack={() => setNaming(false)}
				/>
			) : (
				<>
					{canRename ? (
						<MenuItem
							icon="edit"
							onSelect={() => {
								onClose();
								onRename(item);
							}}
						>
							Rename
						</MenuItem>
					) : null}
					{canArchive ? (
						<MenuItem
							icon="archive"
							onSelect={() => {
								onClose();
								actions.archiveSessions?.(items);
							}}
						>
							Archive
						</MenuItem>
					) : null}
					{canRename || canArchive ? <MenuRule /> : null}
					{change ? (
						<>
					<MenuHeading>Move to collection</MenuHeading>
					{collections.map(collection => (
						<MenuItem
							key={collection.id}
							accent={styleOf(collection).color}
							icon={styleOf(collection).icon}
							checked={collection.id === current}
							onSelect={file(collection.id)}
						>
							{collection.name}
						</MenuItem>
					))}
					{current !== null ? <MenuItem onSelect={file(null)}>Remove from collection</MenuItem> : null}
					<MenuItem icon="plus" onSelect={() => setNaming(true)}>
						New collection…
					</MenuItem>
					<MenuRule />
						</>
					) : null}
					{single ? (
						/* Everything the host's own row menu carries (pin, delete, reveal…) stays one
					    click away: the pack adds to that menu's job, it does not replace it. */
					<MenuItem
						onSelect={(event: MouseEvent<HTMLButtonElement>) => {
							onClose();
							// A keyboard activation dispatches its click at (0, 0) and the host places its
							// menu from the event's pointer: hand it the point this menu was anchored at.
							const atOrigin = event.clientX === 0 && event.clientY === 0;
							actions.sessionContextMenu(
								item,
								atOrigin ? Object.create(event, { clientX: { value: anchor.x }, clientY: { value: anchor.y } }) : event,
							);
						}}
					>
						More actions
					</MenuItem>
					) : null}
				</>
			)}
		</MenuShell>
	);
}

/** Why the list is empty, as a heading and what to do about it. */
function emptyCopy(searching: boolean, archive: boolean): readonly [string, string] {
	if (searching) return ["No chats match", "Try a shorter search."];
	if (archive) return ["Nothing archived", "Chats you archive are kept here."];
	return ["No chats yet", "Start one and it will land here."];
}

// ── The rail ────────────────────────────────────────────────────────────────

const ROWS_SHOWN_UNGROUPED = 30;
const SESSION_DRAG_TYPE = "application/x-fraym-session";

type RailGroup = ComponentProps<typeof SessionRail>["groups"][number];

type MenuState =
	| { readonly anchor: MenuAnchor; readonly kind: "sessions"; readonly items: readonly [RailRow, ...RailRow[]] }
	| { readonly anchor: MenuAnchor; readonly kind: "collection"; readonly id: string }
	| { readonly anchor: MenuAnchor; readonly kind: "view" };

const NO_RAW: readonly RawRow[] = [];

function draggedSessionId(transfer: DataTransfer): string | undefined {
	try {
		const dragged = JSON.parse(transfer.getData(SESSION_DRAG_TYPE)) as { sessionRef?: { sessionId?: unknown } };
		const id = dragged.sessionRef?.sessionId;
		return typeof id === "string" ? id : undefined;
	} catch {
		return undefined;
	}
}

/** The kit's rows are already draggable; a collection's header is where they land. */
function useCollectionDrop({
	change,
	items,
	filed,
	collectionOf,
}: {
	readonly change: CollectionBook["change"];
	readonly items: readonly RailRow[];
	/** The collections drawn on the rail, in the order of their headers. */
	readonly filed: readonly Collection[];
	readonly collectionOf: CollectionBook["collectionOf"];
}) {
	const dropHead = useRef<Element | null>(null);
	const markDrop = (head: Element | null) => {
		if (dropHead.current === head) return;
		dropHead.current?.removeAttribute("data-drop");
		head?.setAttribute("data-drop", "");
		dropHead.current = head;
	};
	const headUnder = (event: DragEvent<HTMLElement>): Element | null =>
		change && event.dataTransfer.types.includes(SESSION_DRAG_TYPE) && event.target instanceof Element
			? event.target.closest(".fr-rail-head")
			: null;
	const onDragOver = (event: DragEvent<HTMLElement>) => {
		const head = headUnder(event);
		markDrop(head);
		if (!head) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "move";
	};
	const onDrop = (event: DragEvent<HTMLElement>) => {
		const head = headUnder(event);
		markDrop(null);
		if (!head) return;
		event.preventDefault();
		const sessionId = draggedSessionId(event.dataTransfer);
		if (sessionId === undefined) return;
		const item = items.find(row => row.sessionRef?.sessionId === sessionId);
		if (!item) return;
		const marks = [...event.currentTarget.querySelectorAll('.fr-rail-head [data-slot="rail-group-mark"]')];
		const at = marks.findIndex(mark => head.contains(mark));
		const collection = at === -1 ? null : (filed[at]?.id ?? null);
		if (collectionOf(collectionKey(item)) !== collection)
			change?.({ kind: "file", sessions: [collectionKey(item)], collection });
	};
	const onDragLeave = (event: DragEvent<HTMLElement>) => {
		if (!event.currentTarget.contains(event.relatedTarget as Node | null)) markDrop(null);
	};
	return { onDragOver, onDragLeave, onDrop };
}

export const ChatRailSection = memo(function ChatRailSection({ rail, actions, capabilities, switcher }: RailSectionProps) {
	const facts = useObservable(rail) as RailFacts;
	const root = useStandardRootFacts() as { readonly sessions?: readonly RawRow[] };
	const book = useCollectionBook(facts.collections, actions.changeCollections);
	const { collections, collectionOf, change, report } = book;
	const compact = facts.mode.rail === "compact";
	const query = facts.search.value;
	const searching = query.trim() !== "";
	useEffect(ensureStyles, []);

	// The space declares its desk and its agents; the rail reads both and names neither.
	const agentKey = (capabilities.agents ?? []).map(agent => agent.name).join("\u0000");
	const desk = useMemo(
		() => resolveDesk(facts.spaces, facts.mode.app, agentKey === "" ? [] : agentKey.split("\u0000")),
		[facts.spaces, facts.mode.app, agentKey],
	);
	const scoped = useMemo(() => narrowToDesk(root.sessions ?? NO_RAW, desk), [root.sessions, desk]);
	// `facts.sessions` drops rows this rail lists, so the open one comes from its own fact first.
	const activeRef = facts.activeSession ?? activeSessionOf(facts.sessions);
	const activeId = activeRef ? `${activeRef.workspaceId}\u0000${activeRef.sessionId}` : "";
	const minute = useMinute();
	// biome-ignore lint/correctness/useExhaustiveDependencies: `activeId` is the ref's value; `minute` refreshes the relative times
	const items = useMemo(() => railItemsOf<RailRow>(sessionGroupsFromCatalog(scoped, activeRef)), [scoped, activeId, minute]);
	const [view, setView] = useRailView();
	const { show, sort, rows: rowsShown } = view;
	const archive = show === "archived";
	const fold = useMemo(
		() => foldRail(items, { collections, collectionOf, query, show, sort }),
		[items, collections, collectionOf, query, show, sort],
	);
	const filed = useMemo(() => fold.sections.flatMap(({ collection }) => (collection ? [collection] : [])), [fold]);
	const groups = useMemo((): RailGroup[] => {
		const page = rowsShown === "all" ? Number.POSITIVE_INFINITY : Number(rowsShown);
		const browsing = fold.grouped ? page : ROWS_SHOWN_UNGROUPED;
		const limit = searching ? Number.POSITIVE_INFINITY : browsing;
		const drawn = fold.sections.map(({ id, collection, items: rows }) => {
			const base = { branch: id, dot: "", items: rows, collapseAfter: limit };
			if (!collection) return { ...base, repo: archive ? "Archived" : "Recents", icon: archive ? "archive" : "chat" };
			const { color, icon } = styleOf(collection);
			return {
				...base,
				repo: collection.name,
				icon,
				image: collection.image,
				mark: { size: "large", accent: color },
				listed: true,
			};
		}) as RailGroup[];
		// A new chat starts unfiled, so what is unfiled leads.
		return [...drawn.filter(({ branch }) => branch === UNFILED_ID), ...drawn.filter(({ branch }) => branch !== UNFILED_ID)];
	}, [fold, searching, rowsShown, archive]);

	const sessionPresence = useRailSessionPresence(facts.presence);
	const spaceActions = useRailActionSet(
		facts.spaces as Parameters<typeof useRailActionSet>[0],
		facts.mode.app as Parameters<typeof useRailActionSet>[1],
	);

	const [menu, setMenu] = useState<MenuState | null>(null);
	const closeMenu = useCallback(() => setMenu(null), []);
	const [renamingId, setRenamingId] = useState<string | null>(null);
	const [creating, setCreating] = useState(false);
	const railRef = useRef<HTMLDivElement>(null);
	const createdFrom = useRef<number | null>(null);
	// A new collection goes last, which can be below what the rail shows.
	useEffect(() => {
		if (createdFrom.current === null || filed.length <= createdFrom.current) return;
		createdFrom.current = null;
		[...(railRef.current?.querySelectorAll('[data-slot="rail-group-mark"]') ?? [])]
			.at(-1)
			?.scrollIntoView({ block: "center" });
	}, [filed.length]);
	const searchInput = useRef<HTMLInputElement>(null);
	const pictureInput = useRef<HTMLInputElement>(null);
	const pictureFor = useRef<string | null>(null);

	const agent = capabilities.agents?.[0]?.name;
	const canCreate = actions.newSession !== undefined || (actions.newSessionAs !== undefined && agent !== undefined);
	const onNewSession = useCallback(() => {
		actions.intent({ t: "create" } as never);
		if (actions.newSession) actions.newSession();
		else if (agent !== undefined) actions.newSessionAs?.(agent);
	}, [actions, agent]);

	const onSessionMenu = useCallback((item: RailRow, event: MouseEvent<HTMLButtonElement>) => {
		event.preventDefault();
		setMenu({ anchor: anchorOf(event), kind: "sessions", items: [item] });
	}, []);
	const onSessionsMenu = useCallback(
		(item: RailRow, selected: readonly RailRow[], event: MouseEvent<HTMLButtonElement>) => {
			event.preventDefault();
			const [first = item, ...rest] = selected;
			setMenu({ anchor: anchorOf(event), kind: "sessions", items: [first, ...rest] });
		},
		[],
	);
	const onGroupMenu = useCallback(
		(group: RailGroup, event: MouseEvent<HTMLButtonElement>) => {
			event.preventDefault();
			if (change && group.mark) setMenu({ anchor: anchorOf(event), kind: "collection", id: group.branch });
		},
		[change],
	);
	const groupAction = useCallback(
		(group: RailGroup) =>
			change && group.mark ? (
				<MiniButton
					icon="dots"
					aria-label={`Options for ${group.repo}`}
					aria-haspopup="menu"
					onClick={event => {
						event.stopPropagation();
						const rect = event.currentTarget.getBoundingClientRect();
						setMenu({ anchor: { x: rect.right, y: rect.bottom + 4 }, kind: "collection", id: group.branch });
					}}
				/>
			) : null,
		[change],
	);
	const onRenamed = useCallback(
		(item: RailRow, value: string | null) => {
			setRenamingId(null);
			const title = value?.trim();
			if (title && title !== item.title) actions.renameItem?.(item, title);
		},
		[actions],
	);
	const onPicture = useCallback(
		async (event: FormEvent<HTMLInputElement>) => {
			const input = event.currentTarget;
			const file = input.files?.[0];
			const id = pictureFor.current;
			input.value = "";
			if (!file || id === null) return;
			try {
				change?.({ kind: "update", id, image: await pictureOf(file) });
			} catch {
				report("That file could not be read as a picture.");
			}
		},
		[change, report],
	);
	const toggleSearch = useCallback(() => {
		if (facts.search.open) actions.setSearch("");
		actions.setSearchOpen(!facts.search.open);
		if (!facts.search.open) requestAnimationFrame(() => searchInput.current?.focus());
	}, [actions, facts.search.open]);
	const onSearchKey = useCallback(
		(event: KeyboardEvent<HTMLInputElement>) => {
			if (event.key === "Escape") toggleSearch();
		},
		[toggleSearch],
	);

	const dropHandlers = useCollectionDrop({ change, items, filed, collectionOf });

	const { identity } = facts;
	const [emptyTitle, emptyHint] = emptyCopy(searching, archive);
	const shown = menu?.kind === "collection" ? collections.find(({ id }) => id === menu.id) : undefined;
	return (
		<div
			ref={railRef}
			data-slot="chat-rail"
			{...dropHandlers}
		>
			<SessionRail
				compact={compact}
				brand={<FraymRailBrand version={identity.version} compact={compact} onToggle={actions.toggleCompact} />}
				tabs={switcher}
				actions={
					<FraymRailActions
						actions={canCreate ? spaceActions : spaceActions.filter(action => action.target !== "new-session")}
						contributedActions={facts.contributedActions}
						onNewSession={canCreate ? onNewSession : undefined}
						onIntent={actions.intent as ComponentProps<typeof FraymRailActions>["onIntent"]}
						onOpenRailSession={actions.openRailSession}
						activeSurface={
							(facts.mode.activeSurface ?? "session") as ComponentProps<typeof FraymRailActions>["activeSurface"]
						}
						pageEntry={facts.mode.pageEntry}
						space={facts.mode.app}
					/>
				}
				sessionBar={
					<SessionBar
						icon={null}
						scope={
							facts.search.open ? (
								<input
									ref={searchInput}
									className="er-search"
									aria-label="Search chats"
									placeholder="Search chats"
									value={query}
									onChange={event => actions.setSearch(event.target.value)}
									onKeyDown={onSearchKey}
								/>
							) : (
								"Chats"
							)
						}
						actions={
							compact ? null : (
								<>
									<MiniButton
										icon={facts.search.open ? "x" : "search"}
										aria-label={facts.search.open ? "Close search" : "Search chats"}
										title={facts.search.open ? "Close search" : "Search chats"}
										onClick={toggleSearch}
									/>
									<MiniButton
										icon="sliders"
										aria-label="View"
										title="View"
										aria-haspopup="menu"
										active={show !== DEFAULT_VIEW.show || sort !== DEFAULT_VIEW.sort || rowsShown !== DEFAULT_VIEW.rows}
										onClick={event => {
											const rect = event.currentTarget.getBoundingClientRect();
											setMenu({ anchor: { x: rect.left, y: rect.bottom + 4 }, kind: "view" });
										}}
									/>
									{change ? (
										<MiniButton
											icon="plus"
											aria-label="New collection"
											title="New collection"
											onClick={() => setCreating(true)}
										/>
									) : null}
								</>
							)
						}
					/>
				}
				notice={
					<>
						{creating ? (
							<InlineInput
								initial=""
								label="New collection"
								maxLength={MAX_COLLECTION_NAME_LENGTH}
								placeholder="Name this collection"
								lead={<Icon name="folder" size={15} strokeWidth={1.7} aria-hidden="true" />}
								onCommit={name => {
									setCreating(false);
									createdFrom.current = filed.length;
									change?.(newCollection(collections, name));
								}}
								onCancel={() => setCreating(false)}
							/>
						) : null}
						{fold.total === 0 && (searching || archive || filed.length === 0) && !compact ? (
							<div className="er-empty">
								<strong>{emptyTitle}</strong>
								{emptyHint}
							</div>
						) : null}
					</>
				}
				groups={groups}
				onSessionClick={actions.selectSession as ComponentProps<typeof SessionRail>["onSessionClick"]}
				onSessionIntent={actions.sessionIntent}
				onSessionContextMenu={onSessionMenu as never}
				onSessionMultiContextMenu={onSessionsMenu as never}
				onGroupContextMenu={onGroupMenu}
				groupAction={groupAction}
				sessionPresence={sessionPresence}
				renamingItemId={renamingId}
				onRenameItem={onRenamed as never}
				footer={
					<>
						{book.problem !== undefined ? (
							<div className="er-problem" role="status">
								That change was not saved. {book.problem}
							</div>
						) : null}
						<FraymRailFooter
							userName={identity.userName}
							userAvatarUrl={identity.userAvatarUrl}
							planLabel={identity.planLabel}
							productLabel={identity.productLabel}
							compact={compact}
							onOpenUserMenu={actions.openUserMenu}
						/>
					</>
				}
			/>
			<input ref={pictureInput} type="file" accept={PICTURE_TYPES} hidden aria-label="Collection picture" onChange={onPicture} />
			{menu?.kind === "sessions" ? (
				<SessionMenu
					anchor={menu.anchor}
					items={menu.items}
					book={book}
					current={menu.items.length === 1 ? collectionOf(collectionKey(menu.items[0])) : null}
					actions={actions}
					onClose={closeMenu}
					onRename={item => setRenamingId(item.id)}
				/>
			) : null}
			{menu?.kind === "view" ? (
				<ViewMenu anchor={menu.anchor} view={view} grouped={collections.length > 0} onChange={setView} onClose={closeMenu} />
			) : null}
			{menu && change && shown ? (
				<CollectionMenu
					anchor={menu.anchor}
					collection={shown}
					collections={collections}
					change={change}
					onClose={closeMenu}
					onChoosePicture={() => {
						pictureFor.current = shown.id;
						closeMenu();
						pictureInput.current?.click();
					}}
				/>
			) : null}
		</div>
	);
});

export const implementation = {
	specVersion: 2,
	id: "chat-rail",
	slot: "rail",
	component: ChatRailSection,
} as const;

/** The bundle contract (doc 68 §16.2): the host takes the default export. */
export default ChatRailSection;
