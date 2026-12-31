import { expect, mock, test } from "bun:test";

mock.module("@fraym/ui", () => ({}));

const { importLegacyCollections, LEGACY_COLLECTIONS_KEY, leastUsedColor, styleOf } = await import("../src/collections");
const { DEFAULT_VIEW, readView } = await import("../src/view");

function storageHolding(raw: string) {
	const held: Record<string, string> = { [LEGACY_COLLECTIONS_KEY]: raw };
	return {
		held,
		getItem: (key: string) => held[key] ?? null,
		setItem: (key: string, value: string) => {
			held[key] = value;
		},
		removeItem: (key: string) => {
			delete held[key];
		},
	};
}

const EARLIER = JSON.stringify({
	v: 1,
	collections: [{ id: "col_1", name: "Dubai trip", createdAt: 7 }],
	assignments: { s1: "col_1" },
});

test("collections kept by the earlier rail are handed over once, and a copy is kept", async () => {
	const storage = storageHolding(EARLIER);
	const change = mock(async () => ({}));

	await importLegacyCollections(storage, change);
	await importLegacyCollections(storage, change);

	expect(change.mock.calls).toEqual([
		[
			{
				kind: "import",
				collections: [{ id: "col_1", name: "Dubai trip", createdAt: 7 }],
				assignments: { s1: "col_1" },
			},
		],
	] as never);
	expect(Object.values(storage.held)).toEqual([EARLIER]);
});

test("a failed hand-over leaves the earlier collections in place for the next try", async () => {
	const storage = storageHolding(EARLIER);

	await expect(
		importLegacyCollections(storage, async () => {
			throw new Error("offline");
		}),
	).rejects.toThrow("offline");

	expect(storage.held).toEqual({ [LEGACY_COLLECTIONS_KEY]: EARLIER });
});

test("an unreadable earlier blob is left alone and asks for nothing", async () => {
	const storage = storageHolding("{not json");
	const change = mock(async () => ({}));

	await importLegacyCollections(storage, change);

	expect(change).not.toHaveBeenCalled();
	expect(storage.held[LEGACY_COLLECTIONS_KEY]).toBe("{not json");
});

test("a collection nobody styled still gets a color and an icon that fits its name", () => {
	expect(styleOf({ id: "col_1", name: "Dubai trip", createdAt: 7 }).icon).toBe("globe");
	const unknown = { id: "col_2", name: "Misc", color: "chartreuse", icon: "nope", createdAt: 7 };
	expect(styleOf(unknown)).toEqual(styleOf({ id: "col_2", name: "Misc", createdAt: 7 }));
});

test("a new collection takes a color no other one wears while any is free", () => {
	const worn = ["amber", "coral", "violet", "blue"].map((color, at) => ({ id: `${at}`, name: "x", color, createdAt: 0 }));
	expect(leastUsedColor(worn)).toBe("green");
});

test("a saved view comes back field by field, and never opens on the archive", () => {
	expect(readView(JSON.stringify({ show: "archived", sort: "name", rows: "10" }))).toEqual({ show: "active", sort: "name", rows: "10" });
	expect(readView(JSON.stringify({ sort: "size", rows: "all" }))).toEqual({ show: "active", sort: "recent", rows: "all" });
	for (const raw of [null, "{", "null"]) expect(readView(raw)).toEqual(DEFAULT_VIEW);
});
