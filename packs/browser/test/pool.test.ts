import { ARTIFACTORY_HOST_CONTEXT_META_KEY } from "@dimension/sdk/artifactory";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { totalmem } from "node:os";
import { join } from "node:path";
import { RuntimeCodeBrowsers } from "../src/code/host/runtime-port";
import type { BrowserOpener } from "../src/contracts";
import { HostSessions } from "../src/host-session";
import { ASSUMED_BYTES_PER_BROWSER, MAX_BROWSERS, type PoolOptions } from "../src/pool";
import type { BrowserRuntime, BrowserRuntimeOptions } from "../src/runtime";
import { createBrowserServer } from "../src/server";
import { BrowserRuntimeError } from "../src/store";
import { createRoot, newRuntime, teardown, waitUntil, within } from "./fixture";
import { StandInDriver } from "./stand-in-driver";

afterEach(teardown);

const GB = 1024 ** 3;
const as = (session: string, caller: "model" | "app" = "model"): BrowserOpener => ({ caller, session });
const settle = (): Promise<void> => Bun.sleep(30);

interface Rig {
	runtime: BrowserRuntime;
	rootDir: string;
	drivers: StandInDriver[];
	open(session: string, caller?: "model" | "app", signal?: AbortSignal): Promise<string>;
}

async function rig(pool?: PoolOptions, options: Partial<BrowserRuntimeOptions> = {}, launched?: Promise<void>, prepare?: (driver: StandInDriver) => void): Promise<Rig> {
	const drivers: StandInDriver[] = [];
	const rootDir = await createRoot();
	const runtime = newRuntime(rootDir, {
		...options,
		testLaunchers: {
			driver: async (_engine, options) => {
				const driver = new StandInDriver(options);
				prepare?.(driver);
				drivers.push(driver);
				await launched;
				return driver;
			},
		},
		...(pool === undefined ? {} : { testPool: pool }),
	});
	return { runtime, rootDir, drivers, open: async (session, caller, signal) => (await runtime.open({}, as(session, caller), undefined, undefined, undefined, signal)).browserId };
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
		const launched = Promise.withResolvers<void>();
		const r = await rig({ freeBytes: () => spare + 6.5 * ASSUMED_BYTES_PER_BROWSER, waitMs: 60 }, {}, launched.promise);
		const opens = Promise.allSettled(Array.from({ length: 9 }, (_, n) => r.open(`s${n}`)));
		await Bun.sleep(200);
		expect(r.drivers).toHaveLength(6);
		launched.resolve();
		expect((await opens).filter((outcome) => outcome.status === "fulfilled")).toHaveLength(6);
	});

	test("many opens at once are admitted for the pages they are about to load, not for what their blank browsers take", async () => {
		const spare = Math.max(2 * GB, totalmem() / 10);
		const blankBytes = 130 * 1024 ** 2;
		const launched = Promise.withResolvers<void>();
		let blanksUp = (): number => 0;
		const r = await rig({ freeBytes: () => spare + 10.2 * ASSUMED_BYTES_PER_BROWSER - blanksUp() * blankBytes, waitMs: 2_500 }, {}, launched.promise);
		const opens = Promise.allSettled(Array.from({ length: 32 }, (_, n) => r.open(`s${n}`)));
		await waitUntil("the first browsers to start", () => r.drivers.length, (started) => started === 10, 1_000);
		blanksUp = () => r.drivers.length;
		launched.resolve();
		expect((await opens).filter((outcome) => outcome.status === "fulfilled")).toHaveLength(10);
		expect(r.drivers).toHaveLength(10);
	});

	test("once those that opened have warmed up, only the memory that is really gone counts", async () => {
		const spare = Math.max(2 * GB, totalmem() / 10);
		const r = await rig({ freeBytes: () => spare + 6.5 * ASSUMED_BYTES_PER_BROWSER, waitMs: 5_000, warmUpMs: 600 });
		const opens = Array.from({ length: 9 }, (_, n) => r.open(`s${n}`));
		await Promise.all(opens.slice(0, 6));
		expect(r.drivers).toHaveLength(6);
		await Promise.all(opens);
		expect(r.drivers).toHaveLength(9);
	});

	test("memory only held for browsers warming up costs nobody a page with typed text: the open waits instead", async () => {
		const spare = Math.max(2 * GB, totalmem() / 10);
		const warmUpMs = 800;
		const pastWarmUp = (): Promise<void> => Bun.sleep(warmUpMs);
		let free = 1_000 * GB;
		const r = await rig({ freeBytes: () => free, waitMs: 200, warmUpMs }, { throwawayIdleMs: IDLE_MS });
		for (let n = 1; n <= 4; n += 1) {
			await r.open(`quiet${n}`);
			(r.drivers.at(-1) as StandInDriver).unsent = TYPED;
		}
		await pastWarmUp();
		free = spare + 1.5 * ASSUMED_BYTES_PER_BROWSER;
		await r.open("s1");
		(r.drivers.at(-1) as StandInDriver).unsent = TYPED;
		expect((await refusal(r.open("s2"))).code).toBe("too_many_browsers");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, false, false, false, false]);
		await pastWarmUp();
		await r.open("s2");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, false, false, false, false, false]);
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
		expect(stranger.message).toContain("try again shortly");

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

const TYPED = [{ url: "https://shop.test/search", fields: ["Search"], more: 0 }];
const IDLE_MS = 100;
const pastIdle = (): Promise<void> => Bun.sleep(IDLE_MS * 2);

async function abandonedWithTypedText(limit: number, waitMs = 300): Promise<Rig & { held: string[] }> {
	const r = await rig({ limit, waitMs }, { throwawayIdleMs: IDLE_MS });
	const held: string[] = [];
	for (let n = 1; n <= limit; n += 1) {
		held.push(await r.open(`s${n}`));
		(r.drivers.at(-1) as StandInDriver).unsent = TYPED;
	}
	return { ...r, held };
}

/** A host that says of each chat in `sessions` what `activity` answers. */
function hostOf(sessions: readonly string[], activity: (session: string) => Promise<"running" | undefined>): HostSessions {
	const hosts = new HostSessions(({ sessionId }) => activity(sessionId));
	for (const session of sessions) hosts.note(session, { [ARTIFACTORY_HOST_CONTEXT_META_KEY]: { sessionId: session, token: "t" } });
	return hosts;
}

/** Repeatable uneven delays, up to `most` ms. */
function unevenDelays(seed: number): (most: number) => Promise<void> {
	let state = seed * 7_919 + 1;
	return (most) => {
		state = (state * 48_271) % 2_147_483_647;
		return Bun.sleep(state % (most + 1));
	};
}

const HOLDERS = 8;
type Meanwhile = "nothing" | "a chat closes its own" | "a chat has closed its own" | "the first caller cancels" | "the first chat ends";

/**
 * `HOLDERS` abandoned pages with typed text fill the pool and `asking` chats open at once. `meanwhile` happens while the host has answered none of them; then its answers, each Chrome's
 * exit and each new Chrome's first state arrive unevenly, and one that gave up is still waiting for its answer when the others are served. Returns how many of the abandoned browsers were closed.
 */
async function closedForACrowd(round: number, asking: number, meanwhile: Meanwhile): Promise<number> {
	const uneven = unevenDelays(round + 1);
	const r = await rig({ limit: HOLDERS, waitMs: 10_000 }, { throwawayIdleMs: IDLE_MS }, undefined, (driver) => {
		driver.unsent = TYPED;
		driver.close = async () => {
			await uneven(30);
			await StandInDriver.prototype.close.call(driver);
		};
		driver.seat = (key) => {
			const page = StandInDriver.prototype.seat.call(driver, key);
			const state = page.state;
			if (!Object.hasOwn(page, "slowed")) Object.assign(page, { slowed: true, state: async () => (await uneven(15), await state()) });
			return page;
		};
	});
	const holders = Array.from({ length: HOLDERS }, (_, n) => `holder${n}`);
	const askers = Array.from({ length: asking }, (_, n) => `asker${n}`);
	const held: string[] = [];
	for (const session of holders) held.push(await r.open(session));
	await pastIdle();
	const hostAnswers = Promise.withResolvers<void>();
	let asked = 0;
	r.runtime.hostSessions = hostOf([...holders, ...askers], async (session) => {
		asked += 1;
		const byTheFirst = asked <= HOLDERS;
		await hostAnswers.promise;
		await (byTheFirst && meanwhile.startsWith("the first") ? Bun.sleep(300) : uneven(12));
		return askers.includes(session) ? "running" : undefined;
	});
	const cancel = new AbortController();
	const opens = Promise.allSettled(askers.map((session, n) => r.open(session, "model", n === 0 ? cancel.signal : undefined)));
	await settle();
	expect(r.drivers.filter((driver) => driver.closed)).toHaveLength(0);
	const own = meanwhile.startsWith("a chat") ? r.runtime.close(held[HOLDERS - 1] as string, "model", undefined, as(holders[HOLDERS - 1] as string)) : undefined;
	if (meanwhile === "a chat has closed its own") await own;
	if (meanwhile === "the first caller cancels") cancel.abort(new Error("cancelled"));
	const ended = meanwhile === "the first chat ends" ? r.runtime.endProfileSession("asker0") : undefined;
	await Bun.sleep(2);
	hostAnswers.resolve();
	const served = (await opens).filter((outcome) => outcome.status === "fulfilled").length;
	await Promise.all([own, ended]);
	expect(served).toBe(meanwhile.startsWith("the first") ? asking - 1 : asking);
	expect(r.drivers.slice(HOLDERS).filter((driver) => driver.closed)).toHaveLength(0);
	const closed = r.drivers.slice(0, HOLDERS).filter((driver) => driver.closed).length;
	await r.runtime.dispose();
	await rm(r.rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	return closed;
}

describe("a full pool of browsers nobody came back to", () => {
	for (const meanwhile of ["nothing", "a chat closes its own", "a chat has closed its own", "the first caller cancels", "the first chat ends"] as const) {
		test(`chats asking at once cost exactly as many pages as they need, however unevenly the host answers (meanwhile: ${meanwhile})`, async () => {
			const rounds = Array.from({ length: 25 }, (_, round) => ({ round, asking: 1 + (round % 5) }));
			const closed = await Promise.all(rounds.map(({ round, asking }) => closedForACrowd(round, asking, meanwhile)));
			expect(closed).toEqual(rounds.map(({ asking }) => (meanwhile.startsWith("the first") ? asking - 1 : asking)));
		}, 30_000);
	}

	test("one its own chat is closing is waited for, and when that close fails the open takes another", async () => {
		// Longer than the open may take below: the idle clock wakes those in line too, and it is the close that has to.
		const idleMs = 1_000;
		for (const exits of [true, false]) {
			const r = await rig({ limit: 2, waitMs: 5_000 }, { throwawayIdleMs: idleMs });
			const mine = await r.open("s1");
			await r.open("s2");
			const [leaving, kept] = r.drivers as [StandInDriver, StandInDriver];
			leaving.unsent = kept.unsent = TYPED;
			const mayExit = Promise.withResolvers<void>();
			leaving.close = leaving.kill = async () => {
				await mayExit.promise;
				if (!exits) throw new Error("still running");
				await StandInDriver.prototype.close.call(leaving);
			};
			await Bun.sleep(idleMs * 1.2);
			const own = r.runtime.close(mine, "model", undefined, as("s1")).then(() => true, () => false);
			await settle();
			const third = r.open("s3");
			await settle();
			expect(kept.closed).toBe(false);
			mayExit.resolve();
			await within(400, "the open that waited for it", third);
			expect(await own).toBe(exits);
			expect(kept.closed).toBe(!exits);
			leaving.close = leaving.kill = StandInDriver.prototype.close;
		}
	});

	test("a host that fails to say whether a chat is at work costs that chat nothing: another's is taken, and it is not closed for being quiet", async () => {
		const r = await rig({ limit: 2, waitMs: 300 }, { throwawayIdleMs: IDLE_MS });
		let hostAnswers = false;
		r.runtime.hostSessions = hostOf(["s1", "s2", "s3"], async (session) => {
			if (session === "s1" && !hostAnswers) throw new Error("Request timed out");
			return session === "s3" ? "running" : undefined;
		});
		await r.open("s1");
		await r.open("s2");
		(r.drivers[1] as StandInDriver).unsent = TYPED;
		await pastIdle();
		await r.open("s3");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, true, false]);
		expect((await refusal(r.open("s4"))).code).toBe("too_many_browsers");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, true, false]);
		hostAnswers = true;
		await pastIdle();
		await settle();
		expect(r.drivers[0]?.closed).toBe(true);
	});

	test("gives a new agent the place of the one quiet longest, and its chat is told why, what was lost and how to open another", async () => {
		const r = await abandonedWithTypedText(4);
		await pastIdle();
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, false, false, false]);

		expect(await usable(r, await r.open("s5"), "s5")).toBe(true);

		expect(r.drivers.map((driver) => driver.closed)).toEqual([true, false, false, false, false]);
		const told = await refusal(r.runtime.state(r.held[0] as string, undefined, "s1"));
		expect(told.message).toContain("it was a throwaway browser, closed to make room for another chat's (at most 4 are open at once); open a new one with browser_open");
		expect(told.message).toContain('Input that was not submitted is lost: "Search" at shop.test/search');
	});

	test("two agents asking at once take one place each, not more", async () => {
		const r = await abandonedWithTypedText(4, 2_000);
		await pastIdle();
		await Promise.all([r.open("s5"), r.open("s6")]);
		expect(r.drivers.map((driver) => driver.closed)).toEqual([true, true, false, false, false, false]);
	});

	test("an agent already in line gets the place as soon as one passes its idle limit", async () => {
		const r = await rig({ limit: 1, waitMs: 5_000 }, { throwawayIdleMs: 400 });
		await r.open("s1");
		(r.drivers[0] as StandInDriver).unsent = TYPED;
		await within(2_000, "the open in line", r.open("s2"));
		expect(r.drivers[0]?.closed).toBe(true);
	});

	test("one already closing on its idle clock is waited for, and no second one is taken", async () => {
		const r = await rig({ limit: 2, waitMs: 5_000 }, { throwawayIdleMs: IDLE_MS });
		await r.open("s1");
		await r.open("s2");
		const [leaving, kept] = r.drivers as [StandInDriver, StandInDriver];
		kept.unsent = TYPED;
		const mayExit = Promise.withResolvers<void>();
		leaving.close = async () => {
			await mayExit.promise;
			await StandInDriver.prototype.close.call(leaving);
		};
		await pastIdle();
		const third = r.open("s3");
		await settle();
		expect(kept.closed).toBe(false);
		mayExit.resolve();
		await within(1_000, "the open that waited for it", third);
		expect(r.drivers.map((driver) => driver.closed)).toEqual([true, false, false]);
	});

	test("never takes one in use: called lately, a call running, watched, driven by the person, or its chat at work", async () => {
		const r = await abandonedWithTypedText(5);
		const [lately, calling, watched, driven, atWork] = r.held as [string, string, string, string, string];
		const hosts = new HostSessions(async ({ sessionId }) => (sessionId === "s5" ? "running" : undefined));
		hosts.note("s5", { [ARTIFACTORY_HOST_CONTEXT_META_KEY]: { sessionId: "s5", token: "t" } });
		r.runtime.hostSessions = hosts;
		const call = r.runtime.wait(calling, { text: "never here", timeoutMs: 15_000 }, "model", "s2");
		const unwatch = r.runtime.viewing(watched, "s3");
		await r.runtime.control(driven, "take", "app", "s4");
		expect(await hosts.busy("s5")).toBe(true);
		const keeper = setInterval(() => void r.runtime.state(lately, undefined, "s1").catch(() => undefined), IDLE_MS / 10);
		await pastIdle();

		const refused = await refusal(r.open("s6")).finally(() => clearInterval(keeper));
		expect(refused.message).toStartWith("at most 5 browsers may be open at once, and none can be closed to make room: each is running a task, has a call in progress, is open in a View, is one the person has taken over, is still shutting down, was used recently, belongs to a chat at work or waiting on the person, or is a saved profile's");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, false, false, false, false]);
		expect(await usable(r, atWork, "s5")).toBe(true);
		r.drivers[1]?.waits[0]?.finish(true);
		await call;
		unwatch();
	});

	test("the person's own Private browser goes only when no chat's can, and not before the time a person is given to come back", async () => {
		const r = await rig({ limit: 2, waitMs: 100 }, { throwawayIdleMs: IDLE_MS, viewGoneMs: 1_500 });
		r.runtime.hostSessions = hostOf(["s2"], async () => "running");
		await r.open("human", "app");
		await r.open("s1");
		for (const driver of r.drivers) driver.unsent = TYPED;
		await pastIdle();
		await r.open("s2");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, true, false]);
		expect((await refusal(r.open("s3"))).code).toBe("too_many_browsers");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, true, false]);
		await Bun.sleep(1_500);
		await r.open("s3");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([true, true, false, false]);
	});

	test("one that will not close is the only one touched, and the refusal says so", async () => {
		const r = await abandonedWithTypedText(2);
		const stuck = r.drivers[0] as StandInDriver;
		stuck.close = stuck.kill = async () => { throw new Error("still running"); };
		await pastIdle();
		const refused = await refusal(r.open("s3"));
		stuck.close = StandInDriver.prototype.close;
		stuck.kill = StandInDriver.prototype.kill;
		expect(refused.message).toContain("the one chosen to make room is still shutting down and no other was closed");
		expect(r.drivers[1]?.closed).toBe(false);
	});
});

async function overMcp(r: Rig): Promise<Client> {
	const viewDir = join(r.rootDir, "view");
	await mkdir(viewDir, { recursive: true });
	await writeFile(join(viewDir, "index.html"), "<!doctype html><title>view</title>");
	const server = await createBrowserServer({ runtime: r.runtime, viewDir, presets: [] });
	const client = new Client({ name: "pool-test", version: "0.0.0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	return client;
}

const stamped = (session: string) => ({ "ai.insodimension/caller": "model", "ai.insodimension/session": { sessionId: session } });

describe("an open waiting in line", () => {
	test("goes on with its chat into a new session: that one holds the browser, and the page opens in its tab", async () => {
		const r = await rig({ limit: 1, waitMs: 5_000 });
		const only = await r.open("s1");
		const client = await overMcp(r);
		const asked = client.callTool({ name: "browser_open", arguments: { url: "https://p.test/" }, _meta: stamped("old") });
		await settle();
		r.runtime.continueProfileSession("old", "new");
		await r.runtime.close(only);
		const { browserId } = (await within(1_000, "the open", asked)).structuredContent as { browserId: string };
		expect(r.drivers[1]?.calls).toEqual(["new:navigate"]);
		expect(await r.runtime.close(browserId, "model", undefined, { ...as("new"), tool: "browser_open" })).toBe(true);
		expect(r.drivers[1]?.closed).toBe(true);
		await client.close();
	});

	test("a cell's browser is the one the session its chat went on in is shown, throwaway or saved profile", async () => {
		for (const profile of [undefined, "work"]) {
			const r = await rig({ limit: 1, waitMs: 5_000 });
			if (profile !== undefined) await mkdir(join(r.rootDir, "profiles", profile), { recursive: true });
			const only = await r.open("s1");
			const port = new RuntimeCodeBrowsers(r.runtime.codeSeam());
			const asked = port.acquire("old", { kind: { kind: "headless", headless: true }, ...(profile === undefined ? {} : { profile }) }, new AbortController().signal);
			await settle();
			r.runtime.continueProfileSession("old", "new");
			await r.runtime.close(only);
			const { browserId } = await within(1_000, "the cell's browser", asked);
			expect(r.drivers[1]?.calls).toEqual(["new:resize"]);
			expect(r.runtime.viewOf("old")).toBeUndefined();
			expect(r.runtime.viewOf("new")).toBe(profile === undefined ? browserId : undefined);
		}
	});

	test("the place kept after a refusal goes on with the chat too", async () => {
		const r = await rig({ limit: 1, waitMs: 150 });
		const only = await r.open("s0");
		await refusal(r.open("old"));
		r.runtime.continueProfileSession("old", "new");
		const served: string[] = [];
		const other = r.open("other").then(() => served.push("other"), () => undefined);
		const again = r.open("new").then(() => served.push("new"));
		await r.runtime.close(only);
		await within(1_000, "the one who asked first", again);
		expect(served).toEqual(["new"]);
		await other;
	});

	test("ends with its session and leaves the place to the next", async () => {
		const r = await rig({ limit: 1, waitMs: 5_000 });
		const only = await r.open("s1");
		const ended = refusal(r.runtime.open({ profile: "work", create: true }, as("old")));
		const next = r.open("next");
		await settle();
		await r.runtime.endProfileSession("old");
		expect((await within(500, "the ended chat's open", ended)).code).toBe("cancelled");
		await r.runtime.close(only);
		expect(await usable(r, await within(1_000, "the next in line", next), "next")).toBe(true);
		expect(r.drivers).toHaveLength(2);
	});

	test("a caller that cancels browser_open or browser_view gets no browser when a place comes free", async () => {
		const r = await rig({ limit: 1, waitMs: 5_000 });
		const only = await r.open("s1");
		const client = await overMcp(r);
		for (const name of ["browser_open", "browser_view"]) {
			const stop = new AbortController();
			const asked = client.callTool({ name, arguments: {}, _meta: stamped(name) }, undefined, { signal: stop.signal });
			await settle();
			stop.abort();
			expect(asked).rejects.toThrow();
		}
		await settle();
		await r.runtime.close(only);
		await settle();
		expect(r.drivers).toHaveLength(1);
		await client.close();
	});

	test("a caller that cancels while a browser is closed to make room for it gets none", async () => {
		const r = await rig({ limit: 1, waitMs: 5_000 });
		await r.open("s1");
		await r.runtime.endProfileSession("s1");
		const stop = new AbortController();
		const asked = r.open("s2", "model", stop.signal);
		stop.abort(new Error("cancelled by its caller"));
		expect(await asked.then(() => "opened", (error: Error) => error.message)).toBe("cancelled by its caller");
		expect(r.drivers).toHaveLength(1);
	});

	test("a caller that cancels while its throwaway is coming up leaves no browser behind", async () => {
		const launched = Promise.withResolvers<void>();
		const r = await rig({ limit: 1, waitMs: 5_000 }, {}, launched.promise);
		const client = await overMcp(r);
		const stop = new AbortController();
		const asked = client.callTool({ name: "browser_open", arguments: {}, _meta: stamped("s1") }, undefined, { signal: stop.signal });
		await settle();
		expect(r.drivers).toHaveLength(1);
		stop.abort();
		expect(asked).rejects.toThrow();
		await settle();
		launched.resolve();
		await settle();
		expect(r.drivers.map((driver) => driver.closed)).toEqual([true]);
		await client.close();
	});

	test("a throwaway whose page does not load is closed again, the error says so, and the next open gets its place", async () => {
		const r = await rig({ limit: 1, waitMs: 300 }, {}, undefined, (driver) => {
			driver.loading = async () => { throw new Error("net::ERR_NAME_NOT_RESOLVED"); };
		});
		const client = await overMcp(r);
		for (const name of ["browser_open", "browser_view"]) {
			const answer = (await client.callTool({ name, arguments: { url: "https://typo.test/" }, _meta: stamped("s1") })) as { isError?: boolean; content: Array<{ text?: string }> };
			expect(answer.isError).toBe(true);
			expect(answer.content[0]?.text).toContain("navigating to https://typo.test/");
			expect(answer.content[0]?.text).toContain("net::ERR_NAME_NOT_RESOLVED");
			expect(answer.content[0]?.text).toEndWith("the throwaway browser was closed again");
		}
		await r.open("s2");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([true, true, false]);
		await client.close();
	});

	test("a page that does not load closes no saved profile's browser and no throwaway that was already open", async () => {
		const r = await rig({ limit: 2, waitMs: 300 }, {}, undefined, (driver) => {
			driver.loading = async () => { throw new Error("net::ERR_NAME_NOT_RESOLVED"); };
		});
		const client = await overMcp(r);
		const url = "https://typo.test/";
		await client.callTool({ name: "browser_open", arguments: { profile: "work", create: true, url }, _meta: stamped("s1") });
		await client.callTool({ name: "browser_view", arguments: {}, _meta: stamped("s2") });
		const answer = await client.callTool({ name: "browser_view", arguments: { url }, _meta: stamped("s2") });
		expect(answer.isError).toBe(true);
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, false]);
		await client.close();
	});

	test("a caller that cancels while its throwaway's page loads stops the page and leaves no browser behind", async () => {
		const r = await rig({ limit: 1, waitMs: 300 }, {}, undefined, (driver) => {
			driver.loading = (stopLoading) => {
				const { promise, reject } = Promise.withResolvers<void>();
				stopLoading?.addEventListener("abort", () => reject(stopLoading.reason), { once: true });
				return promise;
			};
		});
		const client = await overMcp(r);
		const stop = new AbortController();
		const asked = client.callTool({ name: "browser_open", arguments: { url: "https://slow.test/" }, _meta: stamped("s1") }, undefined, { signal: stop.signal });
		await waitUntil("the page to be loading", () => r.drivers[0]?.calls ?? [], (calls) => calls.includes("s1:navigate"), 1_000);
		stop.abort();
		expect(asked).rejects.toThrow();
		await r.open("s2");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([true, false]);
		await client.close();
	});

	test("a chat that ends while its browser is coming up does not keep the place: the next open gets it", async () => {
		const launched = Promise.withResolvers<void>();
		const r = await rig({ limit: 1, waitMs: 300 }, {}, launched.promise);
		const asked = r.open("s1");
		await settle();
		await r.runtime.endProfileSession("s1");
		launched.resolve();
		await asked;
		await within(1_000, "the next open", r.open("s2"));
		expect(r.drivers.map((driver) => driver.closed)).toEqual([true, false]);
	});

	test("a cell that is stopped gets no browser when a place comes free, throwaway or saved profile", async () => {
		const r = await rig({ limit: 1, waitMs: 5_000 });
		const only = await r.open("s1");
		const port = new RuntimeCodeBrowsers(r.runtime.codeSeam());
		for (const profile of [undefined, "work"]) {
			if (profile !== undefined) await mkdir(join(r.rootDir, "profiles", profile), { recursive: true });
			const stop = new AbortController();
			const asked = port.acquire(`cell ${profile}`, { kind: { kind: "headless", headless: true }, ...(profile === undefined ? {} : { profile }) }, stop.signal);
			await settle();
			stop.abort(new Error("the cell was stopped"));
			expect(asked).rejects.toThrow("the cell was stopped");
		}
		await settle();
		await r.runtime.close(only);
		await settle();
		expect(r.drivers).toHaveLength(1);
	});
});
