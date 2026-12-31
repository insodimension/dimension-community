import { afterEach, describe, expect, test } from "bun:test";
import { totalmem } from "node:os";
import type { BrowserOpener } from "../src/contracts";
import { ASSUMED_BYTES_PER_BROWSER, MAX_BROWSERS, type PoolOptions } from "../src/pool";
import type { BrowserRuntime } from "../src/runtime";
import { BrowserRuntimeError } from "../src/store";
import { createRoot, newRuntime, teardown, within } from "./fixture";
import { StandInDriver } from "./stand-in-driver";

afterEach(teardown);

const GB = 1024 ** 3;
const as = (session: string, caller: "model" | "app" = "model"): BrowserOpener => ({ caller, session });
const settle = (): Promise<void> => Bun.sleep(30);

interface Rig {
	runtime: BrowserRuntime;
	drivers: StandInDriver[];
	open(session: string, caller?: "model" | "app", signal?: AbortSignal): Promise<string>;
}

async function rig(pool?: PoolOptions): Promise<Rig> {
	const drivers: StandInDriver[] = [];
	const runtime = newRuntime(await createRoot(), {
		testLaunchers: {
			driver: async (_engine, options) => {
				const driver = new StandInDriver(options);
				drivers.push(driver);
				return driver;
			},
		},
		...(pool === undefined ? {} : { testPool: pool }),
	});
	return { runtime, drivers, open: async (session, caller, signal) => (await runtime.open({}, as(session, caller), undefined, undefined, undefined, signal)).browserId };
}

async function refusal(work: Promise<unknown>): Promise<BrowserRuntimeError> {
	const outcome = await work.then(() => undefined, (error: unknown) => error);
	if (outcome instanceof BrowserRuntimeError) return outcome;
	throw outcome ?? new Error("expected a refusal, but the call resolved");
}

const usable = async (r: Rig, browserId: string, session: string): Promise<boolean> => (await r.runtime.state(browserId, undefined, session)).browserId === browserId;

describe("how many browsers fit", () => {
	test("six agents each hold a throwaway at once on a machine with room, and every one stays usable", async () => {
		const r = await rig({ freeBytes: () => 1_000 * GB });
		const held: string[] = [];
		for (let n = 1; n <= 6; n += 1) held.push(await r.open(`s${n}`));
		expect(new Set(held).size).toBe(6);
		for (const [n, id] of held.entries()) expect(await usable(r, id, `s${n + 1}`)).toBe(true);
		expect(r.drivers.filter((driver) => driver.closed)).toEqual([]);
		expect(new Set(r.drivers.map((driver) => driver.options.profileDirectory)).size).toBe(6);
	});

	test("the limit follows free memory: four when nothing is free, more as it frees up, never past the ceiling", async () => {
		let free = 0;
		const r = await rig({ freeBytes: () => free, waitMs: 60 });
		for (let n = 1; n <= 4; n += 1) await r.open(`s${n}`);
		expect((await refusal(r.open("s5"))).code).toBe("too_many_browsers");
		free = 1_000 * GB;
		for (let n = 5; n <= MAX_BROWSERS; n += 1) await r.open(`s${n}`);
		expect((await refusal(r.open("one too many"))).message).toContain(`at most ${MAX_BROWSERS} browsers`);
	});

	test("browsers still starting count for the memory they are about to take", async () => {
		const spare = Math.max(2 * GB, totalmem() / 10);
		const r = await rig({ freeBytes: () => spare + 6.5 * ASSUMED_BYTES_PER_BROWSER, waitMs: 60 });
		const outcomes = await Promise.allSettled(Array.from({ length: 9 }, (_, n) => r.open(`s${n}`)));
		expect(outcomes.filter((outcome) => outcome.status === "fulfilled").length).toBeGreaterThanOrEqual(6);
		expect(r.drivers.length).toBeLessThan(MAX_BROWSERS);
	});
});

describe("a full pool", () => {
	test("closes nobody's page: the next open waits and gets the place that comes free", async () => {
		const r = await rig({ limit: 2, waitMs: 5_000 });
		const one = await r.open("s1");
		const two = await r.open("s2");
		let opened = false;
		const third = r.open("s3").finally(() => (opened = true));
		await settle();
		expect(opened).toBe(false);
		expect(await usable(r, one, "s1")).toBe(true);
		expect(await usable(r, two, "s2")).toBe(true);

		await r.runtime.close(one, "model", undefined, as("s1"));
		const id = await within(1_000, "the open that waited", third);
		expect(await usable(r, id, "s3")).toBe(true);
		expect(await usable(r, two, "s2")).toBe(true);
	});

	test("is served in the order it was asked, and one who gives up lets the next go", async () => {
		const r = await rig({ limit: 1, waitMs: 5_000 });
		let current = await r.open("s0");
		const served: string[] = [];
		const wait = (session: string, signal?: AbortSignal) => r.open(session, "model", signal).then((id) => { served.push(session); return id; });
		const gaveUp = new AbortController();
		const first = wait("s1");
		const second = wait("s2", gaveUp.signal);
		const third = wait("s3");
		await settle();
		gaveUp.abort(new Error("cancelled in line"));
		expect(second).rejects.toThrow("cancelled in line");
		await r.runtime.close(current);
		current = await within(1_000, "the first in line", first);
		await settle();
		expect(served).toEqual(["s1"]);
		await r.runtime.close(current);
		await within(1_000, "the next in line", third);
		expect(served).toEqual(["s1", "s3"]);
	});

	test("a chat refused after waiting is told why and what it holds, and keeps its place when it asks again", async () => {
		const r = await rig({ limit: 2, waitMs: 150 });
		const mine = await r.open("s1");
		const theirs = await r.open("s2");
		const refused = await refusal(r.open("s1"));
		expect(refused.code).toBe("too_many_browsers");
		expect(refused.message).toContain("at most 2 browsers");
		expect(refused.message).toContain(mine);
		expect(refused.message).toContain("browser_close");
		expect(refused.message).not.toContain(theirs);
		const stranger = await refusal(r.open("early"));
		expect(stranger.message).toContain("None is yours");
		expect(stranger.message).toContain("keep your place");

		const served: string[] = [];
		const late = r.open("late").then((id) => { served.push("late"); return id; }, () => undefined);
		const early = r.open("early").then((id) => { served.push("early"); return id; });
		await r.runtime.close(theirs);
		await within(1_000, "the one who asked first", early);
		expect(served).toEqual(["early"]);
		await late;
	});

	test("a kept place is good for one more try, not for every open that follows", async () => {
		const r = await rig({ limit: 1, waitMs: 150 });
		let current = await r.open("s0");
		await refusal(r.open("early"));
		const early = r.open("early");
		await r.runtime.close(current);
		current = await within(1_000, "the retry", early);

		const served: string[] = [];
		const other = r.open("other").then((id) => { served.push("other"); return id; });
		const again = r.open("early").then((id) => { served.push("early"); return id; }, () => undefined);
		await r.runtime.close(current);
		await within(1_000, "the one who asked first this time", other);
		expect(served).toEqual(["other"]);
		await again;
	});

	test("the person goes before waiting agents, and agents cannot keep the person out", async () => {
		const r = await rig({ limit: 2, waitMs: 2_000 });
		const one = await r.open("s1");
		await r.open("s2");
		const agent = r.open("s3").catch(() => undefined);
		await settle();
		const persons = await within(500, "the person's open", r.open("s1", "app"));
		expect(await usable(r, persons, "s1")).toBe(true);
		expect(await usable(r, one, "s1")).toBe(true);
		await r.runtime.dispose();
		await agent;
	});

	test("a waiting open joins a profile that another chat opened meanwhile, and stopping the server ends the wait", async () => {
		const r = await rig({ limit: 1, waitMs: 5_000 });
		const only = await r.open("s1");
		const work = { profile: "work", create: true } as const;
		const first = r.runtime.open(work, as("s2"));
		const second = r.runtime.open(work, as("s3"));
		const never = r.open("s4").then(() => "opened", (error: BrowserRuntimeError) => error.code);
		await settle();
		await r.runtime.close(only);
		const [a, b] = await within(1_000, "both opens of one profile", Promise.all([first, second]));
		expect(a.browserId).toBe(b.browserId);
		await r.runtime.dispose();
		expect(await never).toBe("disposed");
	});

	test("does not keep an agent from reading the web", async () => {
		const drivers: StandInDriver[] = [];
		const runtime = newRuntime(await createRoot(), {
			allowPrivateReadHosts: ["p.test"],
			testPool: { limit: 1, waitMs: 100 },
			testLaunchers: {
				driver: async (_engine, options) => {
					drivers.push(new StandInDriver(options));
					return drivers.at(-1) as StandInDriver;
				},
				reader: async () => ({
					usable: true,
					read: async (url) => ({ kind: "read", page: { httpStatus: 200, url, title: "t", text: "read", truncated: false, bodyChars: 5_000, passwordShare: null, frames: [] } }),
					close: async () => undefined,
				}),
			},
		});
		const { browserId } = await runtime.open({}, as("s1"));
		expect((await runtime.read({ url: "https://p.test/" })).status).toBe("ok");
		expect((await runtime.state(browserId, undefined, "s1")).browserId).toBe(browserId);
	});
});
