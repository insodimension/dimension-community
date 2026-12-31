import { afterEach, expect, test } from "bun:test";
import { BROWSER_TEST_TIMEOUT_MS, createRuntime, describeWithChrome, startFixture, teardown } from "./fixture";

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 412, height: 915 };
const SESSION = "phone";

afterEach(async () => {
	await teardown();
}, BROWSER_TEST_TIMEOUT_MS);

describeWithChrome("a page resized while its picture is being taken", () => {
	test(
		"stays at the new size",
		async () => {
			const { runtime } = await createRuntime();
			const { browserId } = await runtime.open({ viewport: DESKTOP }, { caller: "model", session: SESSION });
			const loaded = await runtime.act(browserId, { kind: "navigate", url: startFixture().url("/") }, "model", SESSION);
			expect(loaded).toMatchObject({ status: "completed" });

			const picture = runtime.previewStill(SESSION, browserId);
			await runtime.resize(browserId, PHONE, 2, SESSION);
			expect(await picture).toBeDefined();

			const read = await runtime.actMany(browserId, [{ kind: "eval", expression: "[innerWidth, innerHeight]" }], "app", SESSION);
			expect(JSON.parse(read.steps[0]?.value ?? "null")).toEqual([PHONE.width, PHONE.height]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
