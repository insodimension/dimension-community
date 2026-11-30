import { chmodSync } from "node:fs";

const EVERYONE = "*S-1-1-0";

export const canDenyRead = process.platform === "win32" || process.getuid?.() !== 0;

export function denyRead(path: string): void {
	if (process.platform !== "win32") {
		chmodSync(path, 0o000);
		return;
	}
	const result = Bun.spawnSync(["icacls", path, "/deny", `${EVERYONE}:(RD)`]);
	if (result.exitCode !== 0) {
		throw new Error(`icacls could not deny reading ${path}: ${result.stdout}${result.stderr}`);
	}
}

export function allowRead(path: string): void {
	if (process.platform !== "win32") {
		chmodSync(path, 0o644);
		return;
	}
	Bun.spawnSync(["icacls", path, "/remove:d", EVERYONE]);
}
