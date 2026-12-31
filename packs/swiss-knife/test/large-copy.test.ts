import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ARTIFACTORY_GRANT_META_KEY } from "@dimension/sdk/artifactory";
import { type LargeCopies, type LargeCopyLimits, largeCopies } from "../src/large-copy";
import { MAX_SNAPSHOT_BYTES, type OpenFile, presentPaths } from "../src/present";
import { createFence } from "../viewer/src/fence";
import { startMediaServer } from "../viewer/src/media-server";
import { fakeBlobStore, loadTools, makeTempDir, noisePng, removeTree, toolContext } from "./fixtures";
import { palaceFixture } from "./palace-fixture";

const MIB = 1024 * 1024;
const HOUR = 60 * 60_000;
const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

let dir: string;
let folder: string;

beforeEach(async () => {
	dir = await makeTempDir();
	folder = join(dir, "presented", "blobs");
});

afterEach(() => removeTree(dir));

/** Bytes that repeat nowhere at a chunk's distance, so a copy with a chunk lost, doubled or out of place differs. */
function filmBytes(size: number, seed: number): Buffer {
	const bytes = Buffer.alloc(size, seed);
	for (let at = 0; at + 4 <= size; at += 4096) bytes.writeUInt32LE(at + seed, at);
	return bytes;
}

const LARGE = MAX_SNAPSHOT_BYTES + MIB + 7;

describe("a file above the blob store's cap", () => {
	const AFTERWARDS: { name: string; act: (file: string) => Promise<void> }[] = [
		{ name: "deleted", act: file => rm(file) },
		{
			name: "overwritten in place",
			act: async file => {
				const handle = await open(file, "r+");
				try {
					await handle.write(Buffer.alloc(4 * MIB, 0xee), 0, 4 * MIB, 0);
				} finally {
					await handle.close();
				}
			},
		},
	];
	for (const { name, act } of AFTERWARDS) {
		test(`is copied whole through the tool: once the source is ${name}, its card still opens the original bytes`, async () => {
			const film = join(dir, "finale.mp4");
			const original = sha256(await writeFilm(film));
			const fixture = await palaceFixture(join(dir, "home"));
			try {
				const { tools } = await loadTools(ENTRY, { library: () => fixture.library, palace: () => fixture.door, large: largeCopies({ folder, freeBytes: async () => Number.MAX_SAFE_INTEGER }) });
				const blobs = fakeBlobStore();
				const result = await tools.find(tool => tool.name === "present")?.execute("t1", { path: film }, undefined, undefined, toolContext(dir, blobs));
				await act(film);

				const snapshot = result?.details.presentation.items[0]?.snapshot;
				expect(snapshot).toStrictEqual({ path: join(folder, `${original}.mp4`), ref: `blob:sha256:${original}` });
				expect(sha256(await readFile(join(folder, `${original}.mp4`)))).toBe(original);
				expect(result?.content[0]?.text).toMatch(/^Presented finale\.mp4 \([^)]*\)\.$/);
				expect(blobs.stored).toEqual([]);
				expect((await fixture.palace.query({ q: "fileByPath", path: film }))?.file).toMatchObject({ storage: "linked", name: "finale.mp4" });
			} finally {
				await fixture.close();
			}
		}, 60_000);
	}

	async function writeFilm(file: string): Promise<Buffer> {
		const bytes = filmBytes(LARGE, 1);
		await writeFile(file, bytes);
		return bytes;
	}

	test("is never held whole in memory: every read of it goes through a buffer of at most 1 MiB", async () => {
		const film = join(dir, "finale.mp4");
		await writeFilm(film);
		const buffers = new Set<ArrayBufferLike>();
		let read = 0;
		const watched: OpenFile = async (path, flags) => {
			const handle = await open(path, flags);
			return new Proxy(handle, {
				get(target, property) {
					const member: unknown = Reflect.get(target, property);
					if (typeof member !== "function") return member;
					return (...args: unknown[]) => {
						const buffer = args[0];
						if (property === "read" && Buffer.isBuffer(buffer)) {
							buffers.add(buffer.buffer);
							read += Number(args[2]);
						}
						return Reflect.apply(member, target, args);
					};
				},
			});
		};

		const result = await presentPaths(film, { cwd: dir, open: watched, large: largeCopies({ folder, freeBytes: async () => Number.MAX_SAFE_INTEGER }) });

		expect(result.details.presentation.items[0]?.snapshot).toBeDefined();
		expect(read).toBeGreaterThanOrEqual(LARGE);
		expect([...buffers].reduce((total, buffer) => total + buffer.byteLength, 0)).toBeLessThan(2 * MIB);
	}, 60_000);

	test("above the limit it is only linked, and the model's line says so in one sentence", async () => {
		const film = join(dir, "finale.mp4");
		await writeFilm(film);
		const large = largeCopies({ folder, limits: { fileBytes: 26 * MIB, totalBytes: 100 * MIB, freeBytes: 0, settledMs: HOUR } });

		const result = await presentPaths(film, { cwd: dir, large });

		expect(result.details.presentation.items[0]?.snapshot).toBeUndefined();
		expect(result.text.split("\n")).toHaveLength(1);
		expect(result.text).toContain("it is only linked, no copy was kept (it is larger than 26 MB)");
		expect(result.text).toEndWith("stops working if the file is moved or deleted.");
	}, 60_000);

	test("a page is only linked: its card plays the recordings beside the original", async () => {
		const page = join(dir, "report.html");
		await writeFile(page, Buffer.concat([Buffer.from("<!doctype html>"), filmBytes(LARGE, 1)]));

		const result = await presentPaths(page, { cwd: dir, large: largeCopies({ folder }) });

		expect(result.details.presentation.items[0]?.snapshot).toBeUndefined();
		expect(result.text).toContain("it is only linked");
	}, 60_000);
});

test("the Viewer plays a kept film by byte ranges once a click lent it, and never without one", async () => {
	const kept = join(dir, ".inso", "presented", "blobs");
	const film = join(dir, "finale.mp4");
	const bytes = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("ftypisom"), Buffer.alloc(4), Buffer.from([0, 0, 0, 8]), Buffer.from("moov"), filmBytes(5000, 6)]);
	await writeFile(film, bytes);
	const handle = await open(film, "r");
	const { size, mtimeMs } = await handle.stat();
	const { snapshot } = await largeCopies({ folder: kept, freeBytes: async () => Number.MAX_SAFE_INTEGER }).keep({ handle, size, mtimeMs, extension: "mp4" }, undefined);
	await handle.close();
	await rm(film);
	if (snapshot === undefined) throw new Error("the film was not kept");

	const fence = createFence({ home: dir });
	const media = await startMediaServer(fence);
	try {
		const copy = await stat(snapshot.path);
		expect((await fence.check(snapshot.path)).ok).toBe(false);
		const { url } = await media.acquire(snapshot.path, copy.size, copy.mtimeMs, { [ARTIFACTORY_GRANT_META_KEY]: { read: [snapshot.path] } }, "a".repeat(48));
		const answer = await fetch(url, { headers: { Range: "bytes=4000-4099" } });
		expect(answer.status).toBe(206);
		expect(Buffer.from(await answer.arrayBuffer()).equals(bytes.subarray(4000, 4100))).toBe(true);
	} finally {
		await media.close();
	}
});

test("copies removed to make room are said in the result", async () => {
	const film = join(dir, "finale.mp4");
	const handle = await open(film, "w");
	await handle.truncate(LARGE);
	await handle.close();
	const large: LargeCopies = { folder, keep: async () => ({ snapshotFailure: "no space left on device", removed: 2 }) };

	const result = await presentPaths(film, { cwd: dir, large });

	expect(result.text.split("\n")[1]).toBe("To make room, the kept copies of 2 files presented earlier were removed; opening one of their cards says the file is gone.");
});

test("an image within the cap keeps going to the session's blob store", async () => {
	await writeFile(join(dir, "shot.png"), noisePng(64, 64, 3));
	const large: LargeCopies = {
		folder,
		keep: () => {
			throw new Error("a small file is not a large copy");
		},
	};
	const digest = "a".repeat(64);
	const result = await presentPaths(join(dir, "shot.png"), { cwd: dir, large, snapshot: async () => ({ path: join(dir, `${digest}.png`), ref: `blob:sha256:${digest}` }) });
	expect(result.details.presentation.items[0]?.snapshot?.ref).toBe(`blob:sha256:${digest}`);
});

describe("the folder of large copies", () => {
	const LIMITS: LargeCopyLimits = { fileBytes: 1000, totalBytes: 1000, freeBytes: 500, settledMs: HOUR };
	const roomy = async () => 1_000_000;

	async function keep(copies: LargeCopies, bytes: Buffer, options: { signal?: AbortSignal; duringRead?: (file: string) => Promise<void> } = {}) {
		const file = join(dir, "source.mp4");
		await writeFile(file, bytes);
		const handle = await open(file, "r");
		try {
			const { size, mtimeMs } = await handle.stat();
			await options.duringRead?.(file);
			return await copies.keep({ handle, size, mtimeMs, extension: "mp4" }, options.signal);
		} finally {
			await handle.close();
		}
	}

	/** A copy of `size` bytes, last shown `hours` ago; the name it has. */
	async function held(size: number, seed: number, hours: number): Promise<string> {
		const bytes = filmBytes(size, seed);
		const name = `${sha256(bytes)}.mp4`;
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, name), bytes);
		const at = Math.floor(Date.now() / 1000) - hours * 3600;
		await utimes(join(folder, name), at, at);
		return name;
	}

	const names = async () => (await readdir(folder)).sort();

	test("over the total, the copies shown longest ago go first, and only as many as it takes", async () => {
		const middle = await held(300, 2, 5);
		const oldest = await held(300, 3, 9);
		const newest = await held(300, 4, 2);

		const outcome = await keep(largeCopies({ folder, limits: LIMITS, freeBytes: roomy }), filmBytes(400, 5));

		expect(outcome.removed).toBe(1);
		expect(outcome.snapshot).toBeDefined();
		expect(await names()).toEqual([middle, newest, `${sha256(filmBytes(400, 5))}.mp4`].sort());
		expect(await names()).not.toContain(oldest);
	});

	test("a full disk makes room the same way", async () => {
		const older = await held(300, 2, 9);
		const newer = await held(300, 3, 2);

		const outcome = await keep(largeCopies({ folder, limits: LIMITS, freeBytes: async () => 700 }), filmBytes(300, 4));

		expect(outcome.removed).toBe(1);
		expect(await names()).not.toContain(older);
		expect(await names()).toContain(newer);
	});

	const NO_ROOM: { name: string; hours: number; free: number; size: number; reason: string }[] = [
		{ name: "copies shown within the hour are all there is", hours: 0, free: 1_000_000, size: 400, reason: "the space for copies is full of newer ones" },
		{ name: "removing every copy would still leave the disk too full", hours: 9, free: 100, size: 900, reason: "the disk is too full for a copy" },
	];
	for (const { name, hours, free, size, reason } of NO_ROOM) {
		test(`no copy is removed for a file that will not fit: ${name}`, async () => {
			const before = [await held(400, 2, hours), await held(400, 3, hours)].sort();

			const outcome = await keep(largeCopies({ folder, limits: LIMITS, freeBytes: async () => free }), filmBytes(size, 4));

			expect(outcome).toEqual({ snapshotFailure: reason, removed: 0 });
			expect(await names()).toEqual(before);
		});
	}

	test("a file presented again keeps its one copy, counts as just shown, and stays the revision an open player holds", async () => {
		const again = await held(600, 2, 9);
		const other = await held(300, 3, 5);
		const { mtimeMs } = await stat(join(folder, again));
		const copies = largeCopies({ folder, limits: LIMITS, freeBytes: roomy });

		const outcome = await keep(copies, filmBytes(600, 2));

		expect(outcome).toEqual({ snapshot: { path: join(folder, again), ref: `blob:sha256:${again.slice(0, 64)}` }, removed: 0 });
		expect((await stat(join(folder, again))).mtimeMs).toBe(mtimeMs);
		await keep(copies, filmBytes(200, 4));
		expect(await names()).toContain(again);
		expect(await names()).not.toContain(other);
	});

	test("a source that changes while it is copied gets no copy, and leaves nothing behind", async () => {
		const outcome = await keep(largeCopies({ folder, limits: LIMITS, freeBytes: roomy }), filmBytes(400, 2), {
			duringRead: file => writeFile(file, filmBytes(300, 3)),
		});
		expect(outcome).toEqual({ snapshotFailure: "it changed while it was being copied", removed: 0 });
		expect(await names()).toEqual([]);
	});

	test("an aborted call stops the copy and leaves nothing behind", async () => {
		const call = keep(largeCopies({ folder, limits: LIMITS, freeBytes: roomy }), filmBytes(400, 2), { signal: AbortSignal.abort() });
		await expect(call).rejects.toMatchObject({ name: "AbortError" });
		expect(await names()).toEqual([]);
	});

	test("what a crash left half written is removed; a copy being written now is not", async () => {
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, "crashed.partial"), "x");
		await utimes(join(folder, "crashed.partial"), new Date(Date.now() - 2 * HOUR), new Date(Date.now() - 2 * HOUR));
		await writeFile(join(folder, "running.partial"), "x");

		await keep(largeCopies({ folder, limits: LIMITS, freeBytes: roomy }), filmBytes(100, 2));

		expect(await names()).toEqual([`${sha256(filmBytes(100, 2))}.mp4`, "running.partial"].sort());
	});
});
