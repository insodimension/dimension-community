import type { Icon } from "@fraym/ui";
import { type ComponentProps, useCallback, useEffect, useMemo, useState } from "react";

export type IconName = ComponentProps<typeof Icon>["name"];

export interface Collection {
	readonly id: string;
	readonly name: string;
	readonly color?: string;
	readonly icon?: string;
	readonly image?: string;
	readonly createdAt: number;
}

export interface SpaceCollections {
	readonly collections: readonly Collection[];
	readonly assignments: Readonly<Record<string, string>>;
}

export type CollectionChange =
	| {
			readonly kind: "create";
			readonly name: string;
			readonly color?: string;
			readonly icon?: string;
			readonly sessions?: readonly string[];
	  }
	| {
			readonly kind: "update";
			readonly id: string;
			readonly name?: string;
			readonly color?: string;
			readonly icon?: string;
			readonly image?: string | null;
	  }
	| { readonly kind: "remove"; readonly id: string }
	| { readonly kind: "reorder"; readonly ids: readonly string[] }
	| { readonly kind: "file"; readonly sessions: readonly string[]; readonly collection: string | null }
	| {
			readonly kind: "import";
			readonly collections: readonly Pick<Collection, "id" | "name" | "createdAt">[];
			readonly assignments: Readonly<Record<string, string>>;
	  };

export type ChangeCollections = (change: CollectionChange) => Promise<unknown>;

export const MAX_COLLECTION_NAME_LENGTH = 60;

export const COLLECTION_COLORS = ["amber", "coral", "violet", "blue", "green", "mono"] as const;
export type CollectionColor = (typeof COLLECTION_COLORS)[number];

export const COLLECTION_ICONS = [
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
	"memory",
] as const satisfies readonly IconName[];
export type CollectionIcon = (typeof COLLECTION_ICONS)[number];

const VIVID_COLORS = COLLECTION_COLORS.filter(color => color !== "mono");

const ICON_FOR_NAME: readonly (readonly [RegExp, CollectionIcon])[] = [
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
	[/idea|creative|design/i, "spark"],
];

function iconForName(name: string): CollectionIcon {
	return ICON_FOR_NAME.find(([pattern]) => pattern.test(name))?.[1] ?? "folder";
}

export function leastUsedColor(collections: readonly Collection[]): CollectionColor {
	const uses = (color: CollectionColor) => collections.filter(collection => styleOf(collection).color === color).length;
	return VIVID_COLORS.reduce((best, color) => (uses(color) < uses(best) ? color : best));
}

export function newCollection(collections: readonly Collection[], name: string): Extract<CollectionChange, { kind: "create" }> {
	return { kind: "create", name, color: leastUsedColor(collections), icon: iconForName(name) };
}

function stableIndex(id: string, length: number): number {
	let hash = 0;
	for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return hash % length;
}

export function styleOf(collection: Collection): { readonly color: CollectionColor; readonly icon: CollectionIcon } {
	return {
		color:
			COLLECTION_COLORS.find(color => color === collection.color) ??
			VIVID_COLORS[stableIndex(collection.id, VIVID_COLORS.length)] ??
			"amber",
		icon: COLLECTION_ICONS.find(icon => icon === collection.icon) ?? iconForName(collection.name),
	};
}

export const LEGACY_COLLECTIONS_KEY = "chat.collections.v1";
const IMPORTED_COLLECTIONS_KEY = "chat.collections.v1.imported";

export type BrowserStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

type LegacyImport = Extract<CollectionChange, { kind: "import" }>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLegacy(raw: string): LegacyImport | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(value) || !Array.isArray(value.collections)) return undefined;
	const collections = value.collections.flatMap((entry: unknown) => {
		if (!isRecord(entry)) return [];
		const { id, name, createdAt } = entry;
		if (typeof id !== "string" || id === "" || typeof name !== "string" || name.trim() === "") return [];
		return [{ id, name, createdAt: typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : 0 }];
	});
	if (collections.length === 0) return undefined;
	const assignments = Object.fromEntries(
		Object.entries(isRecord(value.assignments) ? value.assignments : {}).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
	return { kind: "import", collections, assignments };
}

export async function importLegacyCollections(storage: BrowserStorage, change: ChangeCollections): Promise<void> {
	const raw = storage.getItem(LEGACY_COLLECTIONS_KEY);
	if (raw === null) return;
	const legacy = parseLegacy(raw);
	if (legacy === undefined) return;
	await change(legacy);
	// Removed first: a full storage may refuse the copy, and an import that runs again brings back deleted collections.
	storage.removeItem(LEGACY_COLLECTIONS_KEY);
	storage.setItem(IMPORTED_COLLECTIONS_KEY, raw);
}

export function browserStorage(): BrowserStorage | undefined {
	try {
		return globalThis.localStorage;
	} catch {
		return undefined;
	}
}

const NO_COLLECTIONS: SpaceCollections = { collections: [], assignments: {} };
const PROBLEM_SHOWN_MS = 6_000;

export interface CollectionBook {
	readonly collections: readonly Collection[];
	readonly collectionOf: (sessionKey: string) => string | null;
	readonly change: ((change: CollectionChange) => void) | undefined;
	readonly problem: string | undefined;
	readonly report: (problem: string) => void;
}

export function useCollectionBook(
	saved: SpaceCollections | undefined,
	changeCollections: ChangeCollections | undefined,
): CollectionBook {
	const { collections, assignments } = saved ?? NO_COLLECTIONS;
	const [problem, setProblem] = useState<string>();

	useEffect(() => {
		if (problem === undefined) return;
		const timer = setTimeout(() => setProblem(undefined), PROBLEM_SHOWN_MS);
		return () => clearTimeout(timer);
	}, [problem]);

	useEffect(() => {
		const storage = browserStorage();
		if (!changeCollections || !storage) return;
		importLegacyCollections(storage, changeCollections).catch((error: unknown) =>
			console.warn("[chat-rail] earlier collections were not imported yet; they are kept and tried again", error),
		);
	}, [changeCollections]);

	const change = useCallback(
		(request: CollectionChange): void => {
			changeCollections?.(request).catch((error: unknown) =>
				setProblem(error instanceof Error ? error.message : String(error)),
			);
		},
		[changeCollections],
	);
	const collectionOf = useCallback((sessionKey: string) => assignments[sessionKey] ?? null, [assignments]);
	return useMemo(
		() => ({ collections, collectionOf, change: changeCollections ? change : undefined, problem, report: setProblem }),
		[collections, collectionOf, changeCollections, change, problem],
	);
}
