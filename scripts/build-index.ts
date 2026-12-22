// Build the marketplace INDEX from the packs on disk.
//
// WHY THIS EXISTS (owner ruling 2026-09-09): nobody clones the mall to browse
// it. Browse = this ONE file; install = the ONE pack that was chosen. So every
// fact a card needs — title, icon, version, the minimum Dimension it requires,
// its space listings — must ride the index, and the index must never be
// hand-authored: a catalog typed by hand drifts from the pack it describes, and
// the drift only ever shows up as a wrong card in a shipped store.
//
// The pack files are the source of truth, per pack directory `packs/<name>/`:
//   title / icon / requires / channel / spaces  ← the pack MANIFEST
//   generalAgents  ← `general-agents/<name>/agent.md` frontmatter
//   version / author / license / repository  ← `package.json`
//   description / category / tags  ← the merged metadata block
//
// Manifest and metadata block are both read through `scripts/pack-manifest.mjs`,
// which is also what the validator reads them through — one reader, so the
// gate and the generator can never disagree about what a pack declares. Since
// Agent Plugins specification 1.0.0 a pack declares itself in `plugin.json`
// (portable metadata at the top level, Dimension's own fields under
// `extensions["ai.insodimension.dimension"]`); a third-party pack published
// before the spec still ships only `dimension.plugin.json`, which that reader
// falls back to, exactly like the engine's one-release read fallback.
//
// Asset paths are rewritten CATALOG-ROOT-RELATIVE (`packs/x/assets/…`): the
// origin that serves the catalog serves its images, and a not-yet-installed
// pack has no local tree to resolve a pack-relative path against. A bare glyph
// name (`hammer`) and a data-URI are carried through untouched.
//
// The index is written TWICE: to `.dimension-plugin/marketplace.json` (the
// namespace this shelf publishes under since 2026-09) and, byte-identical, to
// the pre-rename `.omp-plugin/marketplace.json`. Every Dimension built before
// oh-my-pi #158 looks only at the second path, so dropping it now would make
// this shelf disappear for every already-installed client. `--check` covers
// BOTH files. Delete the copy (and this paragraph) when the `omp` read fallback
// is dropped — CHANGELOG `[Unreleased]`.
//
// TWO RINGS, ONE ENTRY. Every client that predates `newer` reads an entry's top
// level only, so the top level is the newest build a STABLE install can run:
// not canary-only, and satisfied by the version in `scripts/stable-app.json`.
// When the pack on disk is not that build, the top level is projected from the
// newest release tag (`<name>-v<version>`) that is, and the later builds go in
// `newer: [{ version, release, requires, channel }]`, newest first. A client
// that knows the field takes the newest build its ring and version allow.
//
// `--check` regenerates in memory and fails on any difference: CI refuses drift
// so the shelf a client fetches always describes the packs that are committed.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPackArchives, git } from "./pack-archive.mjs";
import { listedBuilds, packDirectories, packReleaseTag, packReleaseUrl, readStableApp, SHELF_REPOSITORY } from "./shelf-release.mjs";
import { projectCatalogProviders, readPackBlock, readPackManifest } from "./pack-manifest.mjs";
import { releaseSourceProblems } from "./space-showcase.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const catalogPath = join(root, ".dimension-plugin", "marketplace.json");
/** One-release compatibility copy for clients that only know `.omp-plugin`. */
const legacyCatalogPath = join(root, ".omp-plugin", "marketplace.json");
const packsDir = join(root, "packs");

const SHELF_LICENSE = "MIT";

type Json = Record<string, unknown>;

function readJson(path: string): Json | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf8"));
		return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
	} catch {
		return undefined;
	}
}

const asString = (value: unknown): string | undefined =>
	typeof value === "string" && value.length > 0 ? value : undefined;

const asStrings = (value: unknown): string[] | undefined =>
	Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string" && item.length > 0)
		? [...(value as string[])]
		: undefined;

const asObject = (value: unknown): Json | undefined =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;

/** A pack asset path made catalog-root-relative, or carried through when it is
 *  already a data-URI. Anything else — an absolute URL, an absolute path, a
 *  non-string — is refused BY NAME: it used to project to nonsense like
 *  `packs/x/https:/cdn…/a.png`, and a missing file used to ship green and paint
 *  a broken tile in the store. */
function catalogAsset(value: unknown, packDir: string, what: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`${what} must be a non-empty string, got ${typeof value}`);
	}
	if (value.startsWith("data:")) return value;
	if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//") || value.startsWith("/")) {
		throw new Error(`${what} "${value}" must be pack-relative, not an absolute URL or path`);
	}
	const catalogPathRel = posix.join(packDir, value);
	if (!existsSync(join(root, catalogPathRel))) {
		throw new Error(`${what} "${catalogPathRel}" does not exist`);
	}
	return catalogPathRel;
}

/** A manifest `icon` is EITHER a bare glyph name the host looks up in its own
 *  icon set (`hammer`, `layers`) or a pack-relative asset (`assets/icon.svg`).
 *  A glyph has no extension and no separator; only the asset form is rebased
 *  and existence-checked. */
function catalogIcon(icon: string, packDir: string, name: string): string {
	if (icon.startsWith("data:")) return icon;
	const looksLikePath = icon.includes("/") || icon.includes("\\") || icon.includes(".");
	return looksLikePath ? catalogAsset(icon, packDir, `${name}: icon`) : icon;
}

/** The listing projection of one manifest `spaces` declaration.
 *  Deliberately NOT the whole space: a listing answers "what is this and what
 *  does it look like", never "how does it mount". Field order is fixed (and is
 *  exactly what the engine's `readSpaceListings` parses) so a no-change run is
 *  a no-diff run. */
function spaceListing(space: Json, packDir: string): Json {
	const listing: Json = { id: space.id, label: space.label };
	const icon = asString(space.icon);
	if (icon) listing.icon = icon;
	const accent = asString(asObject(space.mark)?.accent);
	if (accent) listing.accent = accent;
	const requires = asStrings(asObject(space.requires)?.plugins);
	if (requires) listing.requires = requires;
	const showcase = showcaseListing(space, packDir);
	if (showcase) listing.showcase = showcase;
	return listing;
}

function showcaseListing(space: Json, packDir: string): Json | undefined {
	const declared = asObject(space.showcase);
	if (!declared) return undefined;
	const what = `${String(space.id)}: showcase`;
	const showcase: Json = {};
	const tagline = asString(declared.tagline);
	if (tagline) showcase.tagline = tagline;
	const summary = asString(declared.summary);
	if (summary) showcase.summary = summary;
	const screenshots = asStrings(declared.screenshots);
	if (screenshots) showcase.screenshots = screenshots.map(shot => catalogAsset(shot, packDir, `${what} screenshot`));
	const video = asObject(declared.video);
	if (video) {
		const poster = asString(video.poster);
		showcase.video = {
			src: catalogAsset(video.src, packDir, `${what} video`),
			...(poster ? { poster: catalogAsset(poster, packDir, `${what} video poster`) } : {}),
		};
	}
	const needs = asStrings(declared.needs);
	if (needs) showcase.needs = needs;
	const onboarding = asString(declared.onboarding);
	if (onboarding) showcase.onboarding = onboarding;
	return Object.keys(showcase).length > 0 ? showcase : undefined;
}

/** Every space listing a pack contributes, or undefined when it contributes none. */
function spaceListings(manifest: Json, packDir: string): Json[] | undefined {
	if (!Array.isArray(manifest.spaces) || manifest.spaces.length === 0) return undefined;
	const listings = manifest.spaces
		.filter((space): space is Json => !!asObject(space) && !!asString((space as Json).id) && !!asString((space as Json).label))
		.map(space => spaceListing(space, packDir));
	return listings.length > 0 ? listings : undefined;
}

/** Where a pack ships its General Agents — the conversational identities a
 *  session is opened AS. Deliberately NOT `agents/`: that directory is the open
 *  subagent standard (what a `task` tool spawns), and the two must never be
 *  confused by a reader walking the pack. */
const GENERAL_AGENTS_DIR = "general-agents";
const GENERAL_AGENT_FILE = "agent.md";

/** The YAML frontmatter of an `agent.md`, or undefined when it has none. */
function frontmatterOf(content: string): Json | undefined {
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
	if (!match) return undefined;
	return asObject(Bun.YAML.parse(match[1]));
}

/** The listing projection of every General Agent a pack ships, sorted by name,
 *  or undefined when it ships none. Applies the SAME classification the engine
 *  applies at load (directory form, manifest-bearing, no `autonomy.trigger`,
 *  name = directory, boolean `defaultEnabled`) — but where the engine skips a
 *  file that fails it, this THROWS: a skipped agent is a card that promises an
 *  identity the installed pack never delivers, and the only place that can
 *  still be loud about it is here. */
function generalAgentListings(packRoot: string, packDir: string): Json[] | undefined {
	const agentsRoot = join(packRoot, GENERAL_AGENTS_DIR);
	if (!existsSync(agentsRoot)) return undefined;
	const listings: Json[] = [];
	for (const dirName of readdirSync(agentsRoot).sort()) {
		const where = `${packDir}/${GENERAL_AGENTS_DIR}/${dirName}`;
		if (!statSync(join(agentsRoot, dirName)).isDirectory()) {
			throw new Error(`${where}: a General Agent is a directory \`<name>/${GENERAL_AGENT_FILE}\`, not a flat file`);
		}
		const file = join(agentsRoot, dirName, GENERAL_AGENT_FILE);
		if (!existsSync(file)) throw new Error(`${where}: ${GENERAL_AGENT_FILE} is missing`);
		const at = `${where}/${GENERAL_AGENT_FILE}`;
		let frontmatter: Json | undefined;
		try {
			frontmatter = frontmatterOf(readFileSync(file, "utf8"));
		} catch (error) {
			throw new Error(`${at}: frontmatter is not valid YAML (${error instanceof Error ? error.message : String(error)})`);
		}
		if (!frontmatter) throw new Error(`${at}: YAML frontmatter is required`);
		const name = frontmatter.name ?? dirName;
		if (name !== dirName) {
			throw new Error(`${at}: name ${JSON.stringify(name)} must equal its directory name "${dirName}"`);
		}
		if (frontmatter.specVersion === undefined) {
			throw new Error(`${at}: specVersion is required (specVersion: 1)`);
		}
		if (asObject(frontmatter.autonomy)?.trigger !== undefined) {
			throw new Error(`${at}: carries autonomy.trigger — a triggered agent is a Loop, not a General Agent`);
		}
		const description = asString(frontmatter.description);
		if (!description) throw new Error(`${at}: a description is required`);
		const defaultEnabled = frontmatter.defaultEnabled ?? true;
		if (typeof defaultEnabled !== "boolean") {
			throw new Error(`${at}: defaultEnabled must be a boolean`);
		}
		listings.push({ name: dirName, description, defaultEnabled });
	}
	return listings.length > 0 ? listings : undefined;
}

function requirements(manifest: Json): Json | undefined {
	const requires = asObject(manifest.requires);
	const dimension = asString(requires?.dimension);
	const plugins = asObject(requires?.plugins);
	if (!dimension && !plugins) return undefined;
	return { ...(dimension ? { dimension } : {}), ...(plugins ? { plugins } : {}) };
}

/** `package.json.author` in catalog shape. npm allows a string
 *  (`"Name <mail> (url)"`) or an object; the catalog carries `{ name }` and,
 *  when the pack states one, `{ url }`. */
function authorOf(pkg: Json): Json | undefined {
	const asAuthorString = asString(pkg.author);
	if (asAuthorString) return { name: asAuthorString };
	const object = asObject(pkg.author);
	const name = asString(object?.name);
	if (!name) return undefined;
	const url = asString(object?.url);
	return url ? { name, url } : { name };
}

/** One catalog entry, in the field order the shelf publishes. `packRoot` is the
 *  pack as committed here or as a release tag holds it; asset paths are always
 *  checked against THIS tree, because it is the one the shelf serves. */
function entryFor(packRoot: string, dir: string, release: Json | undefined): Json {
	const packDir = posix.join("packs", dir);
	const pkg = readJson(join(packRoot, "package.json"));
	if (!pkg) throw new Error(`packs/${dir}: package.json is missing or not parseable JSON`);
	const manifest = readPackManifest(packRoot) ?? {};
	// `description` / `category` / `keywords` are layered by the shared reader:
	// `package.json`'s `dimension` block (or the pre-rename `omp` spelling) is
	// the weakest layer, then `plugin.json`'s portable top-level metadata, then
	// its Dimension namespace — the engine's own order.
	const block = readPackBlock(packRoot, pkg);

	const description = asString(block.description) ?? asString(pkg.description);
	if (!description) throw new Error(`packs/${dir}: a description is required (plugin.json description)`);

	const version = asString(pkg.version);
	if (!version) throw new Error(`packs/${dir}: package.json version is required`);
	const entry: Json = {
		name: dir,
		source: `./${packDir}`,
		release,
	};
	const pluginId = asString(manifest.plugin);
	if (pluginId) entry.pluginId = pluginId;
	const title = asString(manifest.title);
	if (title) entry.title = title;
	const icon = asString(manifest.icon);
	if (icon) entry.icon = catalogIcon(icon, packDir, dir);
	entry.description = description;
	entry.version = version;
	const author = authorOf(pkg);
	if (author) entry.author = author;
	// npm allows `repository` as a string or `{ type, url }`; a pack that states
	// neither belongs to the shelf's own repo, which is the common case here.
	entry.repository = asString(pkg.repository) ?? asString(asObject(pkg.repository)?.url) ?? SHELF_REPOSITORY;
	entry.license = asString(pkg.license) ?? SHELF_LICENSE;
	const category = asString(block.category) ?? asString(pkg.category);
	if (category) entry.category = category;
	const tags = asStrings(block.keywords) ?? asStrings(pkg.keywords);
	if (tags) entry.tags = tags;
	const requires = requirements(manifest);
	if (requires) entry.requires = requires;
	// The RELEASE RING a pack restricts itself to. It must ride the INDEX, not
	// just the pack: a stable-ring client filters what it BROWSES, and it browses
	// this one file. Carried verbatim (the engine's `release-ring.ts` owns the
	// meaning, and treats anything but "canary" as unrestricted), so a pack that
	// declares nothing keeps a byte-identical entry.
	const channel = asString(manifest.channel);
	if (channel) entry.channel = channel;
	if (block.standalone === true) entry.standalone = true;
	const partOf = asString(block.partOf);
	if (partOf) entry.partOf = partOf;
	const spaces = spaceListings(manifest, packDir);
	if (spaces) entry.spaces = spaces;
	const generalAgents = generalAgentListings(packRoot, packDir);
	if (generalAgents) entry.generalAgents = generalAgents;
	const { providers, problems } = projectCatalogProviders(manifest.providers);
	if (problems.length > 0) throw new Error(`packs/${dir}: ${problems.join("; ")}`);
	if (providers) entry.providers = providers;
	return entry;
}

/** The release a listing pins for `version` of a pack, when it pins a usable one. */
function pinnedRelease(dir: string, version: unknown, listing: Json | undefined): Json | undefined {
	if (listing?.source !== `./packs/${dir}`) return undefined;
	const build = listedBuilds(listing).find((candidate: Json) => candidate.version === version);
	const release = asObject(build?.release);
	if (release?.source !== "release" || release.url !== packReleaseUrl(dir, version)) return undefined;
	if (releaseSourceProblems(dir, build, "release").length > 0) return undefined;
	return { source: "release", url: release.url, sha256: release.sha256, size: release.size };
}

const onStableRing = (build: Json): boolean => build.channel !== "canary";
const dimensionRange = (build: Json): string | undefined => asString(asObject(build.requires)?.dimension);

/** What `newer[]` carries of a build: the fields that decide who gets it, and its bytes. */
function newerBuild({ version, release, requires, channel }: Json): Json {
	return { version, release, ...(requires ? { requires } : {}), ...(channel ? { channel } : {}) };
}

/** The versions of a pack that have a release tag and are older than `version`, newest first. */
function taggedVersions(dir: string, version: string): string[] {
	const prefix = packReleaseTag(dir, "");
	return git(root, ["tag", "--list", `${prefix}*`])
		.toString("utf8")
		.split("\n")
		.map((tag: string) => tag.slice(prefix.length))
		.filter((tagged: string) => /^\d+\.\d+\.\d+/.test(tagged) && Bun.semver.order(tagged, version) < 0)
		.sort((a: string, b: string) => Bun.semver.order(b, a));
}

/** A pack's entry as its release tag describes it: the manifest from the tagged
 *  tree, the archive's hash and size from the catalog committed at that tag. */
function taggedEntry(dir: string, version: string): Json {
	const tag = packReleaseTag(dir, version);
	const catalog = JSON.parse(git(root, ["show", `${tag}:.dimension-plugin/marketplace.json`]).toString("utf8")) as { plugins: Json[] };
	const release = pinnedRelease(dir, version, catalog.plugins.find(entry => entry.name === dir));
	if (!release) throw new Error(`packs/${dir}: the catalog at tag ${tag} pins no release build of ${version}`);
	const work = mkdtempSync(join(tmpdir(), "tagged-pack-"));
	try {
		const env = { GIT_INDEX_FILE: join(work, "index") };
		const packRoot = join(work, "pack");
		git(root, ["read-tree", `${tag}:packs/${dir}`], { env });
		git(root, ["checkout-index", "--all", `--prefix=${packRoot.replaceAll("\\", "/")}/`], { env });
		return entryFor(packRoot, dir, release);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** `builds` (newest first) without the ones no client would ever pick: a later
 *  build with the same Dimension range reaches every ring this one reaches. */
function reachableBuilds(builds: readonly Json[]): Json[] {
	const kept: Json[] = [];
	for (const build of builds) {
		const shadowed = kept.some(
			later => dimensionRange(later) === dimensionRange(build) && (onStableRing(later) || !onStableRing(build)),
		);
		if (!shadowed) kept.push(build);
	}
	return kept;
}

/** A pack's entry: the newest build stable can run at the top, later ones in `newer`.
 *  With no such build the top level is the newest stable-ring one, and for a pack
 *  that never left canary it is the pack on disk. `disk` is the committed pack's
 *  own build, whose release the caller still has to pin when it is new. */
function shelfEntry(dir: string, prior: Json | undefined, stableApp: string): { entry: Json; disk: Json } {
	const packRoot = join(packsDir, dir);
	const onDisk = entryFor(packRoot, dir, pinnedRelease(dir, readJson(join(packRoot, "package.json"))?.version, prior));
	const reachesStable = (build: Json): boolean => {
		const range = dimensionRange(build);
		return onStableRing(build) && (range === undefined || Bun.semver.satisfies(stableApp, range));
	};
	if (reachesStable(onDisk)) return { entry: onDisk, disk: onDisk };

	const version = onDisk.version as string;
	const tagged = taggedVersions(dir, version);
	if (prior && onStableRing(prior) && prior.version !== version && !tagged.includes(prior.version as string)) {
		throw new Error(
			`packs/${dir}: the catalog lists ${prior.version} for stable, but this checkout has no tag ${packReleaseTag(dir, prior.version)}. Run \`git fetch --tags\`; if that build was never published, publish it first`,
		);
	}
	const builds = [onDisk];
	for (const older of tagged) {
		const build = taggedEntry(dir, older);
		builds.push(build);
		if (reachesStable(build)) break;
	}
	const last = builds.length - 1;
	const top = Math.max(0, reachesStable(builds[last]) ? last : builds.findIndex(onStableRing));
	if (top === 0) return { entry: onDisk, disk: onDisk };
	const newer = reachableBuilds(builds.slice(0, top)).map(newerBuild);
	return { entry: { ...builds[top], newer }, disk: newer[0] };
}

/** The index as it SHOULD be, given the packs on disk. `seed` carries the
 *  shelf's own identity (`name`, `owner`, `metadata`) — the only hand-authored
 *  part of this file — and every other top-level key it happens to hold. */
export function buildIndex(seed: Json, listed: readonly Json[] = []): Json {
	const packs = packDirectories(root);
	const priorByName = new Map(listed.map(entry => [entry.name, entry]));
	const stableApp = readStableApp(root);
	const entries: Json[] = [];
	const unpublished = new Map<string, Json>();
	for (const dir of packs) {
		const { entry, disk } = shelfEntry(dir, priorByName.get(dir), stableApp);
		entries.push(entry);
		if (disk.release === undefined) unpublished.set(dir, disk);
	}
	if (unpublished.size > 0) {
		const archives = buildPackArchives(root, [...unpublished.keys()]) as Map<string, { sha256: string; size: number }>;
		for (const [dir, disk] of unpublished) {
			const { sha256, size } = archives.get(dir) as { sha256: string; size: number };
			disk.release = { source: "release", url: packReleaseUrl(dir, disk.version), sha256, size };
		}
	}
	const listedWithoutCode = listed.filter(entry => asObject(entry.source)?.source === "release");
	const plugins = [...entries, ...listedWithoutCode].sort((a, b) => {
		const left = String(a.name);
		const right = String(b.name);
		return left < right ? -1 : left > right ? 1 : 0;
	});
	return { ...seed, plugins };
}

const serialize = (catalog: Json): string => `${JSON.stringify(catalog, null, "\t")}\n`;

/** A line-level summary of what regeneration would change. Not a real unified
 *  diff (no hunk headers, no context): a CI reader needs to see WHICH lines
 *  moved, and the file is one pretty-printed JSON object where a changed field
 *  is a changed line. Capped, because a reordering can rewrite every line. */
function diffSummary(current: string, next: string): string {
	const currentLines = current.split("\n");
	const nextLines = next.split("\n");
	const lines: string[] = [];
	const limit = 40;
	for (let i = 0; i < Math.max(currentLines.length, nextLines.length); i += 1) {
		if (currentLines[i] === nextLines[i]) continue;
		if (lines.length >= limit) {
			lines.push(`  … and more (${Math.abs(currentLines.length - nextLines.length)} line-count delta)`);
			break;
		}
		if (currentLines[i] !== undefined) lines.push(`  -${currentLines[i]}`);
		if (nextLines[i] !== undefined) lines.push(`  +${nextLines[i]}`);
	}
	return lines.join("\n");
}

const seed = readJson(catalogPath);
if (!seed) {
	console.error(`${catalogPath}: missing or not parseable JSON — the shelf identity (name/owner/metadata) is hand-authored and must exist`);
	process.exit(1);
}
const { plugins: listedPlugins, ...identity } = seed;

// A refused build is a CONTENT error a contributor must fix (a screenshot that
// is not there, a path that is not pack-relative, a pack with no description),
// so it is reported as one sentence and an exit code — not a stack trace CI
// readers have to decode.
let next: string;
try {
	next = serialize(buildIndex(identity, Array.isArray(listedPlugins) ? (listedPlugins as Json[]) : []));
} catch (error) {
	console.error(`marketplace.json: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}

const current = readFileSync(catalogPath, "utf8");
const legacyCurrent = existsSync(legacyCatalogPath) ? readFileSync(legacyCatalogPath, "utf8") : undefined;
const packCount = packDirectories(root).length;

if (process.argv.includes("--check")) {
	let drifted = false;
	if (next !== current) {
		console.error(
			".dimension-plugin/marketplace.json is STALE — the index does not match the packs on disk.\n" +
				"  Run `bun scripts/build-index.ts` and commit the result.",
		);
		console.error(diffSummary(current, next));
		drifted = true;
	}
	// The compatibility copy is load-bearing for pre-#158 clients, so a drifted
	// or missing copy is the same failure as a stale index, not a warning.
	if (legacyCurrent !== next) {
		console.error(
			`.omp-plugin/marketplace.json is ${legacyCurrent === undefined ? "MISSING" : "STALE"} — pre-#158 clients read only this path.\n` +
				"  Run `bun scripts/build-index.ts` and commit the result.",
		);
		if (legacyCurrent !== undefined && !drifted) console.error(diffSummary(legacyCurrent, next));
		drifted = true;
	}
	if (drifted) process.exit(1);
	console.log(`marketplace.json: index in sync — ${packCount} pack(s) (+ .omp-plugin compatibility copy)`);
} else if (next === current && legacyCurrent === next) {
	console.log(`marketplace.json: index already in sync — ${packCount} pack(s), no change`);
} else {
	writeFileSync(catalogPath, next);
	// mkdir first: --check's MISSING branch tells the reader to run this script,
	// and the copy is normally missing because the DIRECTORY is gone (a git
	// clean, a partial checkout, someone deleting the stale dir to "fix" the
	// drift error). A bare write would ENOENT — the one stated recovery from
	// that branch failing is worse than the drift it reports.
	mkdirSync(dirname(legacyCatalogPath), { recursive: true });
	writeFileSync(legacyCatalogPath, next);
	console.log(`marketplace.json: wrote ${packCount} pack(s) (+ .omp-plugin compatibility copy)`);
}
