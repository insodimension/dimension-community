// A large copy as a file: where it lies, what it is called and when it was last used. `large-copy.ts` makes
// and removes the copies; the viewer's media server plays them, and has to say so for clean-up to know.

import { utimes } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";

/** Relative to the engine home. */
export const LARGE_COPY_FOLDER = join("presented", "blobs");
export const COPY_NAME = /^[a-f0-9]{64}\.[a-z0-9][a-z0-9._-]{0,31}$/;

/** Told by its path alone: the viewer is not given the engine home. */
export function isLargeCopyFile(path: string): boolean {
	return COPY_NAME.test(basename(path)) && dirname(path).endsWith(`${sep}${LARGE_COPY_FOLDER}`);
}

/**
 * The time a copy was last used is its access time, written here because many systems do not record a read. Its
 * modification time is the revision an open player holds, so it stays.
 */
export async function markUsed(path: string, mtimeMs: number): Promise<void> {
	await utimes(path, Date.now() / 1000, mtimeMs / 1000);
}
