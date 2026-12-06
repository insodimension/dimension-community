import { describe, expect, test } from "bun:test";
import { profileNav } from "../page/profile-nav";

const ids = (showContext: boolean) => profileNav(showContext).map(entry => entry.id);

describe("the profile's section strip", () => {
	test("a lent Context door puts Context right after Capabilities and moves nothing else", () => {
		const lent = ids(true);
		expect(lent.indexOf("context")).toBe(lent.indexOf("capabilities") + 1);
		expect(lent.filter(id => id !== "context")).toEqual(ids(false));
	});

	test("a host that lends nothing gets no Context entry", () => {
		expect(ids(false)).not.toContain("context");
	});

	test("every entry names its own section", () => {
		for (const showContext of [false, true]) {
			expect(new Set(ids(showContext)).size).toBe(ids(showContext).length);
		}
	});
});
