import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join, resolve } from "node:path";

export const SHELF_SCRIPTS = [
	"build-index.ts",
	"pack-archive.mjs",
	"pack-manifest.mjs",
	"pack-skills.mjs",
	"publish-pack-releases.mjs",
	"shelf-release.mjs",
	"space-showcase.mjs",
	"stable-app.json",
	"validate-marketplace.mjs",
];

const shelfDependencies = resolve(import.meta.dir, "..", "..", "node_modules");

export function git(root: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
}

export function commitAndTag(root: string, tag: string): void {
	git(root, "add", "--all");
	git(root, "-c", "user.name=Tests", "-c", "user.email=tests@example.com", "commit", "--quiet", "--no-gpg-sign", "-m", tag);
	git(root, "tag", tag);
}

export function initGitShelf(root: string): void {
	git(root, "init", "--quiet");
	git(root, "config", "core.autocrlf", "false");
	symlinkSync(shelfDependencies, join(root, "node_modules"), "junction");
}
