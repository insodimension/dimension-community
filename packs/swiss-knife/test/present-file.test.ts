import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PalaceHostDoor } from "@inso/palace-store/host-door";
import type { FilePutInput, PalaceWrite } from "@inso/palace-store/ports";
import { fakeBlobStore, loadTools, makeTempDir, removeTree, TINY_PNG, toolContext } from "./fixtures";

const ENTRY = resolve(import.meta.dir, "../src/index.ts");

let dir: string;

beforeEach(async () => {
	dir = await makeTempDir();
});

afterEach(async () => {
	await removeTree(dir);
});

function recordingDoor(): { door: PalaceHostDoor; calls: { sessionId: string; org: string; batch: readonly PalaceWrite[]; cause?: string }[] } {
	const calls: { sessionId: string; org: string; batch: readonly PalaceWrite[]; cause?: string }[] = [];
	const door: PalaceHostDoor = {
		query: () => Promise.reject(new Error("present never reads the Palace")),
		write: async (sessionId, org, batch, cause) => {
			calls.push({ sessionId, org, batch, ...(cause !== undefined ? { cause } : {}) });
			return { ids: batch.map((_, i) => `r${i}`), firstSeq: 1, lastSeq: batch.length, hlc: "1" };
		},
	};
	return { door, calls };
}

test("present files what it showed through the host's palace/file.put, a kept copy adopted from the session blob", async () => {
	const picture = join(dir, "hero.png");
	const notes = join(dir, "notes.md");
	await writeFile(picture, TINY_PNG);
	await writeFile(notes, "# notes\n");
	const blobs = fakeBlobStore(join(dir, "agent", "blobs"));
	const { door, calls } = recordingDoor();
	const { tools } = await loadTools(ENTRY, { library: () => Promise.reject(new Error("no Library in this test")), palace: () => door });
	const present = tools.find(tool => tool.name === "present");
	if (!present) throw new Error("present is not registered");
	await present.execute("call-1", { path: [picture, notes] }, undefined, undefined, toolContext(dir, blobs));

	expect(calls.map(call => [call.sessionId, call.org, call.cause])).toEqual([["session-under-test", "personal", "present"]]);
	const inputs = (calls[0]?.batch ?? []).map(write => (write as Extract<PalaceWrite, { w: "file.put" }>).input as FilePutInput);
	expect(calls[0]?.batch.every(write => write.w === "file.put")).toBe(true);
	const [shown, note] = inputs;
	const blob = blobs.stored.find(stored => stored.bytes.equals(TINY_PNG));
	expect(shown).toMatchObject({
		place: { session: "session-under-test" },
		kind: "image",
		name: "hero.png",
		storage: "kept",
		source: "present",
		adopt: blob?.displayPath,
		version: { sha256: blob?.hash, size: TINY_PNG.length, mime: "image/png" },
		local: { originPath: picture },
	});
	expect(shown?.local?.pathKey).toBe(process.platform === "win32" ? picture.replaceAll("\\", "/").toLowerCase() : picture);
	const noteBlob = blobs.stored.find(stored => stored.bytes.toString() === "# notes\n");
	expect(note).toMatchObject({ storage: "kept", adopt: noteBlob?.displayPath, version: { sha256: noteBlob?.hash } });
});

test("present still answers when no Palace door is installed", async () => {
	const picture = join(dir, "hero.png");
	await writeFile(picture, TINY_PNG);
	const { tools } = await loadTools(ENTRY, { library: () => Promise.reject(new Error("no Library in this test")), palace: () => null });
	const present = tools.find(tool => tool.name === "present");
	const result = await present?.execute("call-1", { path: picture }, undefined, undefined, toolContext(dir));
	expect(result?.details.presentation.items.map(item => item.name)).toEqual(["hero.png"]);
});
