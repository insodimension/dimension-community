import { execFileSync } from "node:child_process";

const VM_STAT_KEPT_MS = 1_000;
const VM_STAT_TIMEOUT_MS = 1_000;
const PAGES_MACOS_GIVES_BACK_AT_ONCE = ["free", "speculative", "inactive", "purgeable"] as const;

export interface FreeBytes {
	(): number;
	readAgain?(): void;
}

export function freeBytesInVmStat(output: string): number | undefined {
	const pageBytes = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
	const pages = PAGES_MACOS_GIVES_BACK_AT_ONCE.reduce((sum, kind) => sum + Number(new RegExp(`^Pages ${kind}:\\s+(\\d+)\\.`, "m").exec(output)?.[1]), 0);
	const bytes = pages * pageBytes;
	return Number.isFinite(bytes) ? bytes : undefined;
}

export function macFreeBytes(
	vmStat = (): string => execFileSync("/usr/bin/vm_stat", { encoding: "utf8", timeout: VM_STAT_TIMEOUT_MS, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }),
	whenUnreadable = (): number => process.availableMemory(),
	clock = (): number => performance.now(),
): FreeBytes {
	let kept: { bytes: number; until: number } | undefined;
	const read = (): number => {
		try {
			return freeBytesInVmStat(vmStat()) ?? whenUnreadable();
		} catch {
			return whenUnreadable();
		}
	};
	const freeBytes = (): number => {
		const now = clock();
		if (kept === undefined || kept.until <= now) kept = { bytes: read(), until: now + VM_STAT_KEPT_MS };
		return kept.bytes;
	};
	return Object.assign(freeBytes, { readAgain: () => { kept = undefined; } });
}
