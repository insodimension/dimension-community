// Copies of the presented files too large for the session's blob store: a film, mostly.
//
// `<engine home>/presented/blobs/<sha256>.<ext>`, one file per copy and nothing beside it, so the folder
// is its own index. The bytes are streamed through one chunk of memory and hashed as they go. A real
// copy, never a hard link: a hard link shares its bytes with the source, so a render written over the
// source would change the card too.
//
// The blob store has no total and is only cleaned when a person runs `omp gc`; films would fill a disk
// that way, so this folder is bounded here, on every copy: a total, a reserve of free disk space, and
// the copies nobody has shown or played for longest go first (`large-copy-file.ts` records the use).

import { createHash, randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { mkdir, open, readdir, rename, rm, stat, statfs, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { formatByteSize, type PresentedSnapshot } from "@dimension/sdk/presentation";
import { COPY_NAME, markUsed } from "./large-copy-file";

const GIB = 1024 ** 3;

export interface LargeCopyLimits {
	/** The largest file that is copied. */
	readonly fileBytes: number;
	/** What every copy in the folder may take together. */
	readonly totalBytes: number;
	/** What a copy must leave free on the disk. */
	readonly freeBytes: number;
	/** A copy shown or played more recently than this is never removed to make room. */
	readonly settledMs: number;
}

/** Five minutes of 4K at 50 Mbit/s fit in 2 GiB, and five files of that size in the total. */
export const LARGE_COPY_LIMITS: LargeCopyLimits = {
	fileBytes: 2 * GIB,
	totalBytes: 10 * GIB,
	freeBytes: 10 * GIB,
	settledMs: 60 * 60_000,
};

const CHUNK_BYTES = 1024 * 1024;
const PARTIAL_SUFFIX = ".partial";
/** The unit of `Stats.blocks`, whatever the disk's own block size. */
const STAT_BLOCK_BYTES = 512;
const CHANGED = "it changed while it was being copied";

export interface LargeSource {
	readonly handle: FileHandle;
	readonly size: number;
	readonly mtimeMs: number;
	readonly extension: string;
}

export interface LargeCopyOutcome {
	readonly snapshot?: PresentedSnapshot;
	readonly snapshotFailure?: string;
	/** Older copies removed to make room. */
	readonly removed: number;
}

export interface LargeCopies {
	readonly folder: string;
	keep(source: LargeSource, signal: AbortSignal | undefined): Promise<LargeCopyOutcome>;
}

export interface LargeCopyOptions {
	readonly folder: string;
	readonly limits?: LargeCopyLimits;
	/** Free bytes on the folder's disk. A test seam. */
	readonly freeBytes?: (folder: string) => Promise<number>;
}

interface Held {
	readonly path: string;
	readonly size: number;
	readonly usedMs: number;
}

async function diskFree(folder: string): Promise<number> {
	const { bavail, bsize } = await statfs(folder);
	return bavail * bsize;
}

function codeOf(error: unknown): string | undefined {
	return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

/** The SHA-256 of an open source, its bytes also written to `sink` when there is one. */
async function readThrough(source: LargeSource, sink: FileHandle | undefined, signal: AbortSignal | undefined): Promise<string> {
	const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, source.size));
	const hash = createHash("sha256");
	for (let at = 0; at < source.size; ) {
		signal?.throwIfAborted();
		const { bytesRead } = await source.handle.read(chunk, 0, Math.min(chunk.length, source.size - at), at);
		if (bytesRead === 0) throw new Error(CHANGED);
		const bytes = chunk.subarray(0, bytesRead);
		hash.update(bytes);
		for (let written = 0; sink !== undefined && written < bytesRead; ) {
			written += (await sink.write(bytes, written, bytesRead - written, at + written)).bytesWritten;
		}
		at += bytesRead;
	}
	const after = await source.handle.stat();
	if (after.size !== source.size || after.mtimeMs !== source.mtimeMs) throw new Error(CHANGED);
	return hash.digest("hex");
}

export function largeCopies({ folder, limits = LARGE_COPY_LIMITS, freeBytes = diskFree }: LargeCopyOptions): LargeCopies {
	const settled = (usedMs: number) => Date.now() - usedMs > limits.settledMs;

	/**
	 * The copies in the folder, the bytes they and the copies still being written take, and how many of those bytes
	 * the disk has yet to give: it may count a claimed file only as it fills. A copy a crash left unfinished is removed.
	 */
	async function survey(): Promise<{ readonly copies: Held[]; readonly bytes: number; readonly unwritten: number }> {
		const copies: Held[] = [];
		let bytes = 0;
		let unwritten = 0;
		for (const name of await readdir(folder)) {
			const finished = COPY_NAME.test(name);
			if (!finished && !name.endsWith(PARTIAL_SUFFIX)) continue;
			const path = join(folder, name);
			const info = await stat(path).catch(() => undefined);
			if (info === undefined) continue;
			if (finished) copies.push({ path, size: info.size, usedMs: info.atimeMs });
			else if (settled(info.mtimeMs)) {
				await rm(path, { force: true });
				continue;
			} else unwritten += Math.max(0, info.size - info.blocks * STAT_BLOCK_BYTES);
			bytes += info.size;
		}
		return { copies, bytes, unwritten };
	}

	/** Remove the longest unused copies until `needed` bytes are free, or none when they cannot free that much. */
	async function makeRoom(copies: readonly Held[], needed: number): Promise<{ readonly enough: boolean; readonly removed: number }> {
		if (needed <= 0) return { enough: true, removed: 0 };
		const unused = copies.filter(copy => settled(copy.usedMs)).sort((a, b) => a.usedMs - b.usedMs);
		if (unused.reduce((total, copy) => total + copy.size, 0) < needed) return { enough: false, removed: 0 };
		let freed = 0;
		let removed = 0;
		for (const copy of unused) {
			if (freed >= needed) break;
			try {
				// Another session may have shown or played it since the survey.
				if (!settled((await stat(copy.path)).atimeMs)) continue;
				await unlink(copy.path);
				removed++;
			} catch (error) {
				if (codeOf(error) !== "ENOENT") continue;
			}
			freed += copy.size;
		}
		return { enough: freed >= needed, removed };
	}

	/** The copy of these bytes the folder holds by now, marked as used. */
	async function reuse(digest: string, source: LargeSource): Promise<PresentedSnapshot | undefined> {
		const path = join(folder, `${digest}.${source.extension}`);
		try {
			const { size, mtimeMs } = await stat(path);
			if (size !== source.size) return undefined;
			await markUsed(path, mtimeMs);
		} catch (error) {
			if (codeOf(error) === "ENOENT") return undefined;
			throw error;
		}
		return { path, ref: `blob:sha256:${digest}` };
	}

	async function write(source: LargeSource, signal: AbortSignal | undefined): Promise<PresentedSnapshot> {
		const partial = join(folder, `${randomUUID()}${PARTIAL_SUFFIX}`);
		try {
			const sink = await open(partial, "wx");
			let digest: string;
			try {
				// Claims the space before the first byte, so two copies made at once see each other.
				await sink.truncate(source.size);
				digest = await readThrough(source, sink, signal);
				await sink.sync();
			} finally {
				await sink.close();
			}
			// Another call may have finished the same copy meanwhile, and a player may hold it: it is not replaced.
			const twin = await reuse(digest, source);
			if (twin !== undefined) return twin;
			// A whole second, so that `markUsed` can write the same modification time back exactly.
			const now = Math.floor(Date.now() / 1000);
			await utimes(partial, now, now);
			const path = join(folder, `${digest}.${source.extension}`);
			try {
				await rename(partial, path);
			} catch (error) {
				const late = await reuse(digest, source);
				if (late === undefined) throw error;
				return late;
			}
			return { path, ref: `blob:sha256:${digest}` };
		} finally {
			await rm(partial, { force: true });
		}
	}

	/** The copy the folder already holds of these exact bytes, now marked as used. */
	async function alreadyHeld(copies: readonly Held[], source: LargeSource, signal: AbortSignal | undefined): Promise<PresentedSnapshot | undefined> {
		if (!copies.some(copy => copy.size === source.size && copy.path.endsWith(`.${source.extension}`))) return undefined;
		return reuse(await readThrough(source, undefined, signal), source);
	}

	async function keep(source: LargeSource, signal: AbortSignal | undefined): Promise<LargeCopyOutcome> {
		if (source.size > limits.fileBytes) return { snapshotFailure: `it is larger than ${formatByteSize(limits.fileBytes)}`, removed: 0 };
		let removed = 0;
		try {
			await mkdir(folder, { recursive: true });
			const held = await alreadyHeld((await survey()).copies, source, signal);
			if (held !== undefined) return { snapshot: held, removed };

			// Surveyed again: hashing a film takes seconds, and other sessions copy and remove meanwhile.
			const { copies, bytes, unwritten } = await survey();
			const overTotal = bytes + source.size - limits.totalBytes;
			const overDisk = source.size + limits.freeBytes + unwritten - (await freeBytes(folder));
			const room = await makeRoom(copies, Math.max(overTotal, overDisk));
			removed = room.removed;
			if (!room.enough) {
				const full = overDisk > overTotal ? "the disk is too full for a copy" : "the space for copies is full of newer ones";
				return { snapshotFailure: full, removed };
			}
			return { snapshot: await write(source, signal), removed };
		} catch (error) {
			signal?.throwIfAborted();
			return { snapshotFailure: error instanceof Error && error.message !== "" ? error.message : String(error), removed };
		}
	}

	return { folder, keep };
}
