import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { commitAndTag, git, initGitShelf, SHELF_SCRIPTS } from "./git-shelf";

type Json = Record<string, unknown>;

setDefaultTimeout(60_000);

const scriptsDir = resolve(import.meta.dir, "..");
const DIMENSION_NAMESPACE = "ai.insodimension.dimension";
const shelves: string[] = [];

afterAll(() => {
	for (const shelf of shelves) rmSync(shelf, { recursive: true, force: true });
});

function writeJson(root: string, path: string, value: unknown) {
	const file = join(root, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(value));
}

function run(root: string, script: string, ...args: string[]) {
	const result = spawnSync(process.execPath, [join(root, "scripts", script), ...args], { cwd: root, encoding: "utf8", windowsHide: true });
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

function shelfOnStable(version: string): string {
	const root = mkdtempSync(join(tmpdir(), "stable-listing-"));
	shelves.push(root);
	initGitShelf(root);
	for (const file of SHELF_SCRIPTS) cpSync(join(scriptsDir, file), join(root, "scripts", file));
	writeFileSync(join(root, ".gitignore"), "node_modules\n");
	writeJson(root, "scripts/stable-app.json", { version });
	writeJson(root, ".dimension-plugin/marketplace.json", { name: "test-shelf", owner: { name: "Tests" }, plugins: [] });
	return root;
}

function writeKnife(root: string, version: string, declares: { dimension: string; channel?: string; title?: string }) {
	const { dimension, channel, title = "Knife" } = declares;
	writeJson(root, "packs/knife/package.json", { name: "knife", version, description: "A pack that ships on two rings." });
	writeJson(root, "packs/knife/plugin.json", {
		name: "knife",
		version,
		extensions: { [DIMENSION_NAMESPACE]: { contractVersion: 1, title, requires: { dimension }, ...(channel ? { channel } : {}) } },
	});
}

function build(root: string) {
	const built = run(root, "build-index.ts");
	expect(built).toMatchObject({ status: 0 });
}

function publish(root: string, version: string, declares: { dimension: string; channel?: string; title?: string }) {
	writeKnife(root, version, declares);
	build(root);
	commitAndTag(root, `knife-v${version}`);
}

function knife(root: string): Json & { newer?: Json[] } {
	const catalog = JSON.parse(readFileSync(join(root, ".dimension-plugin/marketplace.json"), "utf8")) as { plugins: Json[] };
	return catalog.plugins[0] as Json;
}

const builds = (root: string) => [...(knife(root).newer ?? []), knife(root)].map(({ version, requires, channel }) => [version, (requires as Json).dimension, channel]);

describe("a pack whose newest build is not for stable", () => {
	test("keeps its published stable build at the top level and lists the canary build in newer", () => {
		const root = shelfOnStable("0.12.30");
		publish(root, "0.7.10", { dimension: ">=0.12.26", title: "Knife for everyone" });
		const published = knife(root);
		writeKnife(root, "0.8.3", { dimension: ">=0.12.37", channel: "canary", title: "Knife on canary" });
		build(root);

		const { newer, ...top } = knife(root);
		expect(top).toEqual(published);
		expect(newer).toEqual([
			{
				version: "0.8.3",
				release: {
					source: "release",
					url: "https://github.com/insodimension/dimension-community/releases/download/knife-v0.8.3/knife-0.8.3.tgz",
					sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
					size: expect.any(Number),
				},
				requires: { dimension: ">=0.12.37" },
				channel: "canary",
			},
		]);
		expect(run(root, "build-index.ts", "--check")).toMatchObject({ status: 0 });
		expect(run(root, "validate-marketplace.mjs")).toMatchObject({ status: 0 });
	});

	test("a build for everyone that needs a newer app than stable serves waits in newer until stable serves it", () => {
		const root = shelfOnStable("0.12.30");
		publish(root, "1.0.0", { dimension: ">=0.12.0" });
		publish(root, "1.1.0", { dimension: ">=0.12.37" });
		expect(builds(root)).toEqual([["1.1.0", ">=0.12.37", undefined], ["1.0.0", ">=0.12.0", undefined]]);

		writeJson(root, "scripts/stable-app.json", { version: "0.12.40" });
		build(root);
		expect(builds(root)).toEqual([["1.1.0", ">=0.12.37", undefined]]);
		expect(knife(root)).not.toHaveProperty("newer");
	});

	test("newer keeps a build only while some install would pick it over the later ones", () => {
		const root = shelfOnStable("0.12.30");
		publish(root, "1.0.0", { dimension: ">=0.12.0" });
		publish(root, "1.1.0", { dimension: ">=0.12.37", channel: "canary" });
		publish(root, "1.2.0", { dimension: ">=0.12.37", channel: "canary" });
		writeKnife(root, "1.3.0", { dimension: ">=0.12.41", channel: "canary" });
		build(root);
		expect(builds(root)).toEqual([
			["1.3.0", ">=0.12.41", "canary"],
			["1.2.0", ">=0.12.37", "canary"],
			["1.0.0", ">=0.12.0", undefined],
		]);
	});

	test("a pack that never left canary is listed as it is on disk", () => {
		const root = shelfOnStable("0.12.30");
		publish(root, "0.1.0", { dimension: ">=0.12.0", channel: "canary" });
		writeKnife(root, "0.1.1", { dimension: ">=0.12.0", channel: "canary" });
		build(root);
		expect(builds(root)).toEqual([["0.1.1", ">=0.12.0", "canary"]]);
	});

	test("a checkout without the stable build's tag is refused, never listed without that build", () => {
		const root = shelfOnStable("0.12.30");
		publish(root, "0.7.10", { dimension: ">=0.12.26" });
		git(root, "tag", "--delete", "knife-v0.7.10");
		writeKnife(root, "0.8.3", { dimension: ">=0.12.37", channel: "canary" });
		const refused = run(root, "build-index.ts");
		expect(refused.status).toBe(1);
		expect(refused.output).toContain("no tag knife-v0.7.10. Run `git fetch --tags`");
	});

	test("the validator refuses newer builds that are unpinned or out of order", () => {
		const root = shelfOnStable("0.12.30");
		publish(root, "0.7.10", { dimension: ">=0.12.26" });
		writeKnife(root, "0.8.3", { dimension: ">=0.12.37", channel: "canary" });
		build(root);
		const entry = knife(root);
		const [canary] = entry.newer as Json[];
		const listing = (newer: Json[]) => ({ name: "test-shelf", owner: { name: "Tests" }, plugins: [{ ...entry, newer }] });

		writeJson(root, ".dimension-plugin/marketplace.json", listing([{ ...canary, version: "0.7.9" }]));
		expect(run(root, "validate-marketplace.mjs").output).toContain("0.7.9 must be later than 0.7.10");
		writeJson(root, ".dimension-plugin/marketplace.json", listing([{ version: "0.8.3" }]));
		expect(run(root, "validate-marketplace.mjs").output).toContain("must pin its release build");
	});
});
