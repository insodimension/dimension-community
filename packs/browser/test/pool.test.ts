import { ARTIFACTORY_HOST_CONTEXT_META_KEY } from "@dimension/sdk/artifactory";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { totalmem } from "node:os";
import { join } from "node:path";
import { RuntimeCodeBrowsers } from "../src/code/host/runtime-port";
import type { BrowserOpener } from "../src/contracts";
import { HostSessions } from "../src/host-session";
import { ASSUMED_BYTES_PER_BROWSER, MAX_BROWSERS, type PoolOptions } from "../src/pool";
import type { BrowserRuntime, BrowserRuntimeOptions } from "../src/runtime";
import { createBrowserServer } from "../src/server";
import { BrowserRuntimeError } from "../src/store";
import { createRoot, newRuntime, teardown, within } from "./fixture";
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

async function rig(pool?: PoolOptions, options: Partial<BrowserRuntimeOptions> = {}, launched?: Promise<void>): Promise<Rig> {
	const drivers: StandInDriver[] = [];
	const rootDir = await createRoot();
	const runtime = newRuntime(rootDir, {
		...options,
		testLaunchers: {
			driver: async (_engine, options) => {
				const driver = new StandInDriver(options);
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

describe("a full pool of browsers nobody came back to", () => {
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
		expect(refused.message).toStartWith("at most 5 browsers may be open at once, and none can be closed to make room: each was used recently");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, false, false, false, false]);
		expect(await usable(r, atWork, "s5")).toBe(true);
		r.drivers[1]?.waits[0]?.finish(true);
		await call;
		unwatch();
	});

	test("the person's own Private browser goes only when no chat's can", async () => {
		const r = await rig({ limit: 2, waitMs: 300 }, { throwawayIdleMs: IDLE_MS });
		await r.open("human", "app");
		await r.open("s1");
		(r.drivers[1] as StandInDriver).unsent = TYPED;
		await pastIdle();
		await r.open("s2");
		expect(r.drivers.map((driver) => driver.closed)).toEqual([false, true, false]);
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
