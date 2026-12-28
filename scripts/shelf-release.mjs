import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const SHELF_REPO = "insodimension/dimension-community";
export const SHELF_REPOSITORY = `https://github.com/${SHELF_REPO}`;
const SHELF_RELEASES_PREFIX = `${SHELF_REPOSITORY}/releases/download/`;

export const packReleaseTag = (name, version) => `${name}-v${version}`;
export const packArchiveName = (name, version) => `${name}-${version}.tgz`;
export const packReleaseUrl = (name, version) =>
	`${SHELF_RELEASES_PREFIX}${packReleaseTag(name, version)}/${packArchiveName(name, version)}`;

/** The Dimension version the STABLE ring serves (`desktop/stable/latest.json`), as this shelf last recorded it.
 *  Committed rather than fetched, so the index stays a pure function of the repository. */
export const readStableApp = root => JSON.parse(readFileSync(join(root, "scripts", "stable-app.json"), "utf8")).version;

/** Every build a catalog entry lists, newest first: `newer[]`, then the entry's own top level. */
export const listedBuilds = entry => [...(entry.newer ?? []), entry];

export function packDirectories(root) {
	const packsDir = join(root, "packs");
	if (!existsSync(packsDir)) return [];
	return readdirSync(packsDir)
		.filter(dir => statSync(join(packsDir, dir)).isDirectory() && existsSync(join(packsDir, dir, "package.json")))
		.sort();
}
