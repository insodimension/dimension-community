import { afterEach, describe, expect, test } from "bun:test";
import type { BrowserOpener } from "../src/contracts";
import { BrowserLanes } from "../src/lanes";
import type { BrowserRuntime, BrowserRuntimeOptions } from "../src/runtime";
import { createRoot, newRuntime, teardown, waitUntil, within } from "./fixture";
import { StandInDriver } from "./stand-in-driver";

const drivers: StandInDriver[] = [];
afterEach(async () => {
	for (const driver of drivers.splice(0)) for (const wait of driver.waits) wait.finish(false);
	await teardown();
});

const as = (session: string): BrowserOpener => ({ caller: "model", session });
const settle = (): Promise<void> => Bun.sleep(30);
const soon = <T>(what: string, work: Promise<T>): Promise<T> => within(500, what, work);

interface Shared {
	runtime: BrowserRuntime;
	browserId: string;
	driver: StandInDriver;
}

async function shared(options: Partial<BrowserRuntimeOptions> = {}): Promise<Shared> {
	const runtime = newRuntime(await createRoot(), {
		testLaunchers: {
			driver: async (_engine, engineOptions) => {
				const driver = new StandInDriver(engineOptions);
				drivers.push(driver);
				return driver;
			},
		},
		...options,
	});
	const { browserId } = await runtime.open({ profile: "work", create: true }, as("a"));
	for (const chat of ["b", "c"]) expect((await runtime.open({ profile: "work" }, as(chat))).browserId).toBe(browserId);
	return { runtime, browserId, driver: drivers.at(-1) as StandInDriver };
}

const waiting = (driver: StandInDriver, count: number): Promise<number> => waitUntil(`${count} waits`, () => driver.waits.length, (seen) => seen === count, 1_000);
const forText = (s: Shared, chat: string, text = "never here") => s.runtime.wait(s.browserId, { text, timeoutMs: 15_000 }, "model", chat);

describe("chats on one browser", () => {
	test("one chat's wait holds nobody else: another reads, acts and waits on its own tab meanwhile", async () => {
		const s = await shared();
		const slow = forText(s, "a");
		await waiting(s.driver, 1);

		expect((await soon("b's state", s.runtime.state(s.browserId, undefined, "b"))).title).toBe("b");
		expect((await soon("b's step", s.runtime.act(s.browserId, { kind: "navigate", url: "https://b.test/" }, "model", "b"))).status).toBe("completed");
		const third = forText(s, "c");
		await waiting(s.driver, 2);

		const batch = s.runtime.actMany(s.browserId, [{ kind: "wait", text: "never here" }, { kind: "press", key: "Enter" }], "model", "b");
		await waiting(s.driver, 3);
		expect((await soon("a second look at c's tab from nobody", s.runtime.state(s.browserId, undefined, "d"))).title).toBe("d");

		for (const wait of s.driver.waits) wait.finish(true);
		expect([(await slow).status, (await third).status, (await batch).status]).toEqual(["completed", "completed", "completed"]);
	});

	test("inside one chat's tab the order asked for is the order done, a wait included", async () => {
		const s = await shared();
		const wait = forText(s, "a");
		const typed = s.runtime.act(s.browserId, { kind: "press", key: "Enter" }, "model", "a");
		const read = s.runtime.snapshot(s.browserId, undefined, "a");
		await waiting(s.driver, 1);
		await settle();
		expect(s.driver.calls.filter((call) => call.startsWith("a:"))).toEqual(["a:wait"]);
		s.driver.waits[0]?.finish(true);
		await Promise.all([wait, typed, read]);
		expect(s.driver.calls.filter((call) => call.startsWith("a:"))).toEqual(["a:wait", "a:press", "a:snapshot"]);
	});

	test("ending the browser waits for every chat's step, and nothing starts beside it", async () => {
		const s = await shared();
		const waits = [forText(s, "a"), forText(s, "b")];
		await waiting(s.driver, 2);
		const closed = s.runtime.close(s.browserId);
		const late = s.runtime.state(s.browserId, undefined, "c").then(() => "answered", (error: Error) => error.message);
		s.driver.waits[0]?.finish(true);
		await waits[0];
		await settle();
		expect(s.driver.closed).toBe(false);
		s.driver.waits[1]?.finish(true);
		await Promise.all([waits[1], closed]);
		expect(s.driver.closed).toBe(true);
		expect(await late).toContain("unknown or already closed browserId");
	});

	test("a chat that leaves goes at once, though another is waiting; the last one out ends the browser", async () => {
		const s = await shared();
		const slow = forText(s, "a");
		await waiting(s.driver, 1);
		expect(await soon("b's close", s.runtime.close(s.browserId, "model", undefined, as("b")))).toBe(false);
		expect(await soon("c's close", s.runtime.close(s.browserId, "model", undefined, as("c")))).toBe(false);
		expect(s.driver.calls.filter((call) => call.endsWith(":left"))).toEqual(["b:left", "c:left"]);
		s.driver.waits[0]?.finish(true);
		await slow;
		expect(await s.runtime.close(s.browserId, "model", undefined, as("a"))).toBe(true);
		expect(s.driver.closed).toBe(true);
	});

	test("two chats that close at the same moment: the last one ends the browser, only after the other's tabs are gone", async () => {
		const s = await shared();
		await s.runtime.close(s.browserId, "model", undefined, as("c"));
		const tabsGone = Promise.withResolvers<void>();
		s.driver.leavingHeldBy = tabsGone.promise;
		const both = Promise.all(["a", "b"].map((chat) => s.runtime.close(s.browserId, "model", undefined, as(chat))));
		await settle();
		expect(s.driver.closed).toBe(false);
		tabsGone.resolve();
		expect(await soon("both closes", both)).toEqual([false, true]);
		expect(s.driver.calls.slice(-2)).toEqual(["a:left", "browser:closed"]);
	});

	test("what the last chat asks for after its close finds the browser gone, asked in the same breath or not", async () => {
		const s = await shared();
		for (const chat of ["b", "c"]) await s.runtime.close(s.browserId, "model", undefined, as(chat));
		const closed = s.runtime.close(s.browserId, "model", undefined, as("a"));
		const after = s.runtime.act(s.browserId, { kind: "press", key: "Enter" }, "model", "a").then(() => "done", (error: Error) => error.message);
		expect(await closed).toBe(true);
		expect(await after).toContain("unknown or already closed browserId");
		expect(s.driver.calls).not.toContain("a:press");
	});

	test("a chat that goes on in a new session keeps its place: its next step waits for the one under way", async () => {
		const s = await shared();
		const slow = forText(s, "a");
		await waiting(s.driver, 1);
		s.runtime.continueProfileSession("a", "a2");
		const next = s.runtime.act(s.browserId, { kind: "press", key: "Enter" }, "model", "a2");
		await settle();
		expect(s.driver.calls).not.toContain("a:press");
		s.driver.waits[0]?.finish(true);
		await Promise.all([slow, next]);
		expect(s.driver.calls).toContain("a:press");
	});

	test("a browser with a real window keeps one line: its tabs share one front", async () => {
		const s = await shared({ headless: false });
		const slow = forText(s, "a");
		await waiting(s.driver, 1);
		const step = s.runtime.act(s.browserId, { kind: "press", key: "Enter" }, "model", "b");
		await settle();
		expect(s.driver.calls).not.toContain("b:press");
		s.driver.waits[0]?.finish(true);
		await Promise.all([slow, step]);
	});

	test("the person taking over stops every chat's next step at once, one inside a batch included", async () => {
		const s = await shared();
		const batch = s.runtime.actMany(s.browserId, [{ kind: "wait", text: "never here" }, { kind: "press", key: "Enter" }], "model", "a");
		await waiting(s.driver, 1);
		expect((await soon("the take-over", s.runtime.control(s.browserId, "take", "app", "a"))).takenOver).toBe(true);
		expect(s.runtime.act(s.browserId, { kind: "press", key: "Enter" }, "model", "b")).rejects.toMatchObject({ code: "human_driving" });
		s.driver.waits[0]?.finish(true);
		expect((await batch).status).toBe("failed");
		expect(s.driver.calls.filter((call) => call.endsWith(":press"))).toEqual([]);
	});
});

describe("the lanes", () => {
	const step = (log: string[], name: string) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		return { finish: resolve, work: async () => { log.push(`+${name}`); await promise; log.push(`-${name}`); } };
	};

	test("a whole-browser step runs alone and in its turn: after all that came before, before all that came after", async () => {
		const lanes = new BrowserLanes();
		const log: string[] = [];
		const [a, b, all, later, other] = [step(log, "a"), step(log, "b"), step(log, "all"), step(log, "later"), step(log, "other")] as const;
		const done = [lanes.tab("a", a.work), lanes.tab("b", b.work), lanes.alone(all.work), lanes.tab("a", later.work), lanes.tab("c", other.work)];
		await settle();
		expect(log).toEqual(["+a", "+b"]);
		b.finish();
		await settle();
		expect(log).toEqual(["+a", "+b", "-b"]);
		a.finish();
		await settle();
		expect(log).toEqual(["+a", "+b", "-b", "-a", "+all"]);
		all.finish();
		await settle();
		expect(log.slice(5)).toEqual(["-all", "+later", "+other"]);
		later.finish();
		other.finish();
		await Promise.all(done);
	});

	test("a step that fails holds nobody up", async () => {
		const lanes = new BrowserLanes();
		const boom = async (): Promise<never> => { throw new Error("boom"); };
		const failed = [lanes.tab("a", boom), lanes.alone(boom)];
		for (const one of failed) expect(one).rejects.toThrow("boom");
		expect(await lanes.tab("a", async () => "next")).toBe("next");
	});
});
