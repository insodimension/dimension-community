import { describe, expect, test } from "bun:test";
import { freeBytesInVmStat, macFreeBytes } from "../src/free-memory";

const RECORDED_ON_A_32_GB_MAC = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                              454994.
Pages active:                            663277.
Pages inactive:                          654531.
Pages speculative:                        10933.
Pages throttled:                              0.
Pages wired down:                        149470.
Pages purgeable:                          14663.
"Translation faults":                1777508318.
Pages copy-on-write:                  366251359.
Pages zero filled:                    595854971.
Pages reactivated:                      1319005.
Pages purged:                           3506940.
File-backed pages:                       640284.
Anonymous pages:                         688457.
Pages stored in compressor:              306349.
Pages occupied by compressor:            111723.
Decompressions:                          326892.
Compressions:                            634370.
Pageins:                                8369955.
Pageouts:                                 10233.
Swapins:                                      0.
Swapouts:                                     0.
`;
const RECORDED_FREE_BYTES = (454_994 + 10_933 + 654_531 + 14_663) * 16_384;

describe("free memory on macOS", () => {
	test("counts free, speculative, inactive and purgeable pages of the size vm_stat names", () => {
		expect(freeBytesInVmStat(RECORDED_ON_A_32_GB_MAC)).toBe(RECORDED_FREE_BYTES);
		expect(freeBytesInVmStat(RECORDED_ON_A_32_GB_MAC.replace("16384", "4096"))).toBe(RECORDED_FREE_BYTES / 4);
	});

	test("an output that lacks the page size or one of the counts is not a reading", () => {
		for (const missing of [/page size of \d+ bytes/, /^Pages free:.*$/m, /^Pages inactive:.*$/m, /^Pages speculative:.*$/m, /^Pages purgeable:.*$/m]) {
			expect(freeBytesInVmStat(RECORDED_ON_A_32_GB_MAC.replace(missing, ""))).toBeUndefined();
		}
		expect(freeBytesInVmStat("")).toBeUndefined();
	});

	test("is what the process is told when vm_stat fails or answers something else", () => {
		expect(macFreeBytes(() => { throw new Error("spawn /usr/bin/vm_stat ENOENT"); }, () => 7)()).toBe(7);
		expect(macFreeBytes(() => "no statistics", () => 7)()).toBe(7);
	});

	test("one run serves the calls that follow it, until it is a second old or a browser closed", () => {
		let runs = 0;
		let now = 0;
		const freeBytes = macFreeBytes(() => { runs += 1; return RECORDED_ON_A_32_GB_MAC; }, () => 7, () => now);
		for (let n = 0; n < 50; n += 1) expect(freeBytes()).toBe(RECORDED_FREE_BYTES);
		expect(runs).toBe(1);
		freeBytes.readAgain?.();
		freeBytes();
		expect(runs).toBe(2);
		now = 1_000;
		freeBytes();
		freeBytes();
		expect(runs).toBe(3);
	});
});
