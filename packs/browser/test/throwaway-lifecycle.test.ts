import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { BrowserOpener, OpeningTool } from "../src/contracts";
import { taskkillArgs } from "../src/engines/puppeteer";
import type { BrowserRuntime } from "../src/runtime";
import { createBrowserServer } from "../src/server";
import { BrowserRuntimeError } from "../src/store";
import { LiveChannel } from "../src/stream";
import { chromePidsByThrowaway, isAlive, suspendProcess, waitUntilGone } from "./chrome-processes";
import { BROWSER_TEST_TIMEOUT_MS, chromePath, createRoot, describeWithChrome, newRuntime, startFixture, teardown, waitUntil, within } from "./fixture";

const VIEWPORT = { width: 640, height: 480 };
const FAKE_WORKER = fileURLToPath(new URL("./fake-worker/", import.meta.url));
const VENV_PYTHON = fileURLToPath(new URL(`../python/.venv/${process.platform === "win32" ? "Scripts/python.exe" : "bin/python"}`, import.meta.url));
/** The task tests' interpreter: the pack's venv when it is built, else DIM_BROWSER_PYTHON or a python on the PATH that can import `websockets` (the fake worker's one import). */
function workingPython(): string | undefined {
	for (const candidate of [VENV_PYTHON, process.env.DIM_BROWSER_PYTHON, Bun.which("python3"), Bun.which("python")]) {
		if (candidate === undefined || candidate === null) continue;
		try {
			if (Bun.spawnSync([candidate, "-c", "import websockets"]).exitCode === 0) return candidate;
		} catch {
			// Not runnable here: try the next.
		}
	}
	return undefined;
}

const PYTHON = workingPython();
if (PYTHON === undefined) console.warn("[browser tests] the throwaway-lifecycle task tests are SKIPPED, not passed: needs a Python that can import `websockets` (the pack's python/.venv, DIM_BROWSER_PYTHON, or python3/python on the PATH)");
const describeTasks = chromePath === undefined || PYTHON === undefined ? describe.skip : describe;

const asSession = (session: string, caller: "model" | "app" = "model"): BrowserOpener => ({ caller, session });

const clients: Client[] = [];
const channels: LiveChannel[] = [];
const leases: Array<() => void> = [];
const streams: AbortController[] = [];

afterEach(async () => {
	for (const stream of streams.splice(0)) stream.abort();
	for (const release of leases.splice(0)) release();
	for (const channel of channels.splice(0)) await channel.close().catch(() => undefined);
	for (const client of clients.splice(0)) await client.close().catch(() => undefined);
	await teardown();
}, BROWSER_TEST_TIMEOUT_MS);

const entries = async (dir: string): Promise<string[]> => (await readdir(dir).catch(() => [])).sort();

/** The refusal `work` raised; a call that resolves fails the test. */
async function refusal(work: () => Promise<unknown>): Promise<BrowserRuntimeError> {
	try {
		await work();
	} catch (error) {
		if (error instanceof BrowserRuntimeError) return error;
		throw error;
	}
	throw new Error("expected the call to be refused, but it resolved");
}

interface Throwaway {
	browserId: string;
	/** Its directory's name under `ephemeral/`, which is also what its Chrome's command line carries. */
	dir: string;
	session: string;
}

/** A throwaway browser's Chrome as the operating system sees it. */
interface RunningChrome {
	main: number;
	all: number[];
}

/** Open a throwaway for `session` and learn which directory under `ephemeral/` it runs in (opens here are one at a time). */
async function openThrowaway(runtime: BrowserRuntime, rootDir: string, session: string, caller: "model" | "app" = "model", tool?: OpeningTool): Promise<Throwaway> {
	const before = await entries(join(rootDir, "ephemeral"));
	const { browserId } = await runtime.open({ viewport: VIEWPORT }, { ...asSession(session, caller), ...(tool === undefined ? {} : { tool }) });
	const dir = (await entries(join(rootDir, "ephemeral"))).find((name) => !before.includes(name));
	if (dir === undefined) throw new Error("the throwaway browser made no directory");
	return { browserId, dir, session };
}

async function chromeOf(rootDir: string, throwaway: Throwaway): Promise<RunningChrome> {
	const found = (await chromePidsByThrowaway(rootDir)).get(throwaway.dir);
	if (found === undefined || found.main === undefined) throw new Error("no Chrome is running for this throwaway browser");
	return { main: found.main, all: found.all };
}

/** What the Browser View does to a browser it shows: it joins its live stream. Returns what ends the watching. */
function watching(runtime: BrowserRuntime, throwaway: Throwaway): () => void {
	const release = runtime.viewing(throwaway.browserId, throwaway.session);
	leases.push(release);
	return release;
}

interface ToolAnswer {
	isError?: true;
	text: string;
	structured?: Record<string, unknown>;
}

interface RawToolAnswer {
	isError?: boolean;
	content: Array<{ text?: string }>;
	structuredContent?: Record<string, unknown>;
}

/** The real MCP server over `runtime`, called the way the host calls it: every call stamped with its session. */
async function connect(runtime: BrowserRuntime, rootDir: string): Promise<(session: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolAnswer>> {
	const viewDir = join(rootDir, "view");
	await mkdir(viewDir, { recursive: true });
	await writeFile(join(viewDir, "index.html"), "<!doctype html><title>view</title>");
	const server = await createBrowserServer({ runtime, viewDir, presets: [] });
	const client = new Client({ name: "throwaway-lifecycle-test", version: "0.0.0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	clients.push(client);
	return async (session, name, args, signal) => {
		const answer = (await client.callTool({
			name,
			arguments: args,
			_meta: { "ai.insodimension/caller": "model", "ai.insodimension/session": { sessionId: session } },
		}, undefined, signal === undefined ? undefined : { signal })) as RawToolAnswer;
		return { ...(answer.isError ? { isError: true } : {}), text: answer.content[0]?.text ?? "", ...(answer.structuredContent === undefined ? {} : { structured: answer.structuredContent }) };
	};
}

/** The slice of a browser's engine driver a test replaces to make a real Chrome's shutdown fail: there is no other way to provoke it. */
interface DriverSeam {
	close(): Promise<void>;
	kill(): Promise<void>;
}

function driverOf(runtime: BrowserRuntime, browserId: string): DriverSeam {
	// Reason: test seam into the runtime's private map (as `driverOf` in publish.test.ts).
	const seam = runtime as unknown as { byId: Map<string, { driver: DriverSeam }> };
	const entry = seam.byId.get(browserId);
	if (entry === undefined) throw new Error("the browser is not listed");
	return entry.driver;
}

describeWithChrome("throwaway browsers a session leaves behind", () => {
	test(
		"six sessions that never close their browser do not lock out the seventh: it waits until the clock has closed one, and that Chrome is gone",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: 20_000, testPool: { limit: 6, waitMs: 60_000 } });
			const opened: Throwaway[] = [];
			for (let n = 1; n <= 6; n += 1) opened.push(await openThrowaway(runtime, rootDir, `session-${n}`));
			const first = opened[0] as Throwaway;
			const chrome = await chromeOf(rootDir, first);
			let calling = true;
			const keeper = (async () => {
				while (calling) {
					for (const kept of opened.slice(1)) await runtime.state(kept.browserId);
					// Real time: the idle clock under test runs on the platform clock, and a call only stamps it.
					await Bun.sleep(1_000);
				}
			})();
			try {
				const seventh = await runtime.open({ viewport: VIEWPORT }, asSession("session-7"));

				expect(await waitUntilGone(chrome.all, 3_000)).toEqual([]);
				const told = await refusal(() => runtime.state(first.browserId));
				expect(told.code).toBe("unknown_browser");
				// The View treats this phrase as "gone for good" and shows its start page; a different wording would leave it reconnecting forever.
				expect(told.message).toStartWith("unknown or already closed browserId");
				expect(told.message).toContain("browser_open");
				for (const kept of [...opened.slice(1), seventh]) expect((await runtime.state(kept.browserId)).browserId).toBe(kept.browserId);
			} finally {
				calling = false;
				await keeper;
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	// A model's tool list has not both `browser_open` and `browser_view`: a code or build model has browser_view only (doc 77 §7.5a). So the reason a given-up browser's owner reads names the tool that owner opened it with.
	test(
		"a throwaway closed on its idle clock says the same: the tool its owner opened it with",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: 1_500 });
			const byView = await openThrowaway(runtime, rootDir, "s1", "model", "browser_view");
			const byOpen = await openThrowaway(runtime, rootDir, "s2", "model", "browser_open");
			// Nothing is called meanwhile (a call would restart the idle clock): each is asked after its Chrome is gone, by pid.
			const chromes = new Map([byView, byOpen].map((browser) => [browser.browserId, chromeOf(rootDir, browser)] as const));
			const told = async (browser: Throwaway): Promise<string> => {
				expect(await waitUntilGone((await chromes.get(browser.browserId)!).all, 20_000)).toEqual([]);
				return (await refusal(() => runtime.state(browser.browserId))).message;
			};
			const viewMessage = await told(byView);
			expect(viewMessage).toContain("closed after 1.5 s with no calls; open a new one with browser_view");
			expect(viewMessage).not.toContain("browser_open");
			expect(await told(byOpen)).toContain("closed after 1.5 s with no calls; open a new one with browser_open");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"two sessions waiting at a full pool both get a browser as two close, and the live Chromes never pass the pool",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { testPool: { limit: 4, waitMs: 60_000 } });
			const [a, b, c, d] = [await openThrowaway(runtime, rootDir, "s1"), await openThrowaway(runtime, rootDir, "s2"), await openThrowaway(runtime, rootDir, "s3"), await openThrowaway(runtime, rootDir, "s4")] as const;
			let peak = 0;
			let sampling = true;
			const sampler = (async () => {
				while (sampling) peak = Math.max(peak, [...(await chromePidsByThrowaway(rootDir)).values()].filter((chrome) => chrome.main !== undefined).length);
			})();

			const waiting = Promise.all([runtime.open({ viewport: VIEWPORT }, asSession("s5")), runtime.open({ viewport: VIEWPORT }, asSession("s6"))]);
			await runtime.close(a.browserId);
			await runtime.close(b.browserId);
			const [fifth, sixth] = await waiting;
			sampling = false;
			await sampler;

			expect(fifth.browserId).not.toBe(sixth.browserId);
			expect(peak).toBeLessThanOrEqual(4);
			for (const kept of [c.browserId, d.browserId, fifth.browserId, sixth.browserId]) expect((await runtime.state(kept)).browserId).toBe(kept);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"browser_read at a full pool reads, and closes nobody's browser",
		async () => {
			const fixture = startFixture();
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { allowPrivateReadHosts: ["127.0.0.1"], testPool: { limit: 2, waitMs: 500 } });
			for (let n = 1; n <= 2; n += 1) await openThrowaway(runtime, rootDir, `session-${n}`);

			const read = await runtime.read({ url: fixture.url("/article") });

			expect(read.status).toBe("ok");
			expect(await entries(join(rootDir, "ephemeral"))).toHaveLength(2);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"close ends the Chrome too: by pid, and the directory goes with it",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir);
			const one = await openThrowaway(runtime, rootDir, "s1");
			const chrome = await chromeOf(rootDir, one);

			await runtime.close(one.browserId);

			expect(await waitUntilGone(chrome.all, 5_000)).toEqual([]);
			expect(await entries(join(rootDir, "ephemeral"))).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describeWithChrome("a full pool", () => {
	test(
		"closes a browser its chat has left only once no View streams it, however slowly the page answers",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { testPool: { limit: 1, waitMs: 500 } });
			const channel = new LiveChannel(runtime, { stateIntervalMs: 100 });
			channels.push(channel);
			const left = await openThrowaway(runtime, rootDir, "s1");
			const { origin, token } = await channel.mint(left.browserId, left.session);
			const abort = new AbortController();
			streams.push(abort);
			const response = await fetch(`${origin}/s/${token}?frames=0`, { signal: abort.signal });
			const reader = response.body?.getReader();
			if (reader === undefined) throw new Error("the stream has no body");
			// The first message is the stream's state: the View is joined.
			await reader.read();
			expect(await runtime.close(left.browserId, "model", undefined, asSession("s1"))).toBe(false);

			expect((await refusal(() => runtime.open({ viewport: VIEWPORT }, asSession("s5")))).code).toBe("too_many_browsers");
			expect((await runtime.state(left.browserId, undefined, "s1")).browserId).toBe(left.browserId);

			abort.abort();
			await waitUntil(
				"the pack to notice the View is gone and free the place",
				() => runtime.open({ viewport: VIEWPORT }, asSession("s5")).then(() => "opened", (error: unknown) => (error instanceof BrowserRuntimeError ? error.code : String(error))),
				(outcome) => outcome === "opened",
				15_000,
			);
			expect((await refusal(() => runtime.state(left.browserId))).code).toBe("unknown_browser");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	describeTasks("while it works", () => {
		const saved: Partial<Record<"DIM_BROWSER_PYTHON" | "PYTHONPATH" | "PYTHONDONTWRITEBYTECODE", string>> = {};
		beforeAll(() => {
			for (const key of ["DIM_BROWSER_PYTHON", "PYTHONPATH", "PYTHONDONTWRITEBYTECODE"] as const) saved[key] = process.env[key];
			if (PYTHON !== undefined) process.env.DIM_BROWSER_PYTHON = PYTHON;
			process.env.PYTHONPATH = FAKE_WORKER;
			process.env.PYTHONDONTWRITEBYTECODE = "1";
		});
		afterAll(() => {
			for (const key of ["DIM_BROWSER_PYTHON", "PYTHONPATH", "PYTHONDONTWRITEBYTECODE"] as const) {
				if (saved[key] === undefined) delete process.env[key];
				else process.env[key] = saved[key];
			}
		});

		test(
			"a browser running a task is not closed for being quiet",
			async () => {
				const rootDir = await createRoot();
				const runtime = newRuntime(rootDir, { throwawayIdleMs: 1_500 });
				const working = await openThrowaway(runtime, rootDir, "s1");
				await runtime.startTask(working.browserId, { task: JSON.stringify({ steps: [{ action: "thinking", url: "" }], hold: true }) });

				// Quiet for several idle timeouts, and still working. A real wait: the idle clock is real time over a live Chrome, which no fake timer advances.
				await Bun.sleep(5_000);

				expect((await runtime.state(working.browserId)).task?.status).toBe("running");
				await runtime.cancelTask(working.browserId);
			},
			BROWSER_TEST_TIMEOUT_MS,
		);
	});

	test(
		"the refusal names the browsers the asking chat holds, and only those",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { testPool: { limit: 4, waitMs: 500 } });
			const call = await connect(runtime, rootDir);
			const open = async (session: string, profile: string): Promise<string> => {
				const answer = await call(session, "browser_open", { profile, create: true });
				expect(answer.isError).toBeUndefined();
				return String(answer.structured?.browserId);
			};
			const mine = [await open("chat-a", "alpha"), await open("chat-a", "beta")];
			const theirs = [await open("chat-b", "gamma"), await open("chat-b", "delta")];

			const asked = await call("chat-a", "browser_open", { profile: "epsilon", create: true });
			const other = await call("chat-b", "browser_open", { profile: "zeta", create: true });
			const stranger = await call("chat-c", "browser_open", {});

			for (const answer of [asked, other, stranger]) expect(answer.isError).toBe(true);
			// Told what to close: the browsers it holds.
			for (const answer of [asked, other]) expect(answer.text).toContain("browser_close");
			for (const id of mine) expect(asked.text).toContain(id);
			for (const id of theirs) expect(asked.text).not.toContain(id);
			for (const id of theirs) expect(other.text).toContain(id);
			for (const id of mine) expect(other.text).not.toContain(id);
			// A chat that holds nothing is told so, and is shown nobody's capability.
			for (const id of [...mine, ...theirs]) expect(stranger.text).not.toContain(id);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"an open that finds the pool full while one browser is already closing on its idle clock waits for that one, and closes no second browser",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: 3_000, testPool: { limit: 4, waitMs: 60_000 } });
			const quiet = await openThrowaway(runtime, rootDir, "s1");
			const driver = driverOf(runtime, quiet.browserId);
			const close = driver.close;
			// Installed before anything slow, so the idle close finds the fault in place: its polite close stays pending until the test lets go.
			let letGo!: () => void;
			const held = new Promise<void>((resolve) => {
				letGo = resolve;
			});
			let closing = false;
			driver.close = async () => {
				closing = true;
				await held;
				return await close.call(driver);
			};
			// Every other browser is called often enough never to go quiet itself: only the first one's clock may run out.
			const others: string[] = [];
			let calling = true;
			const keeper = (async () => {
				while (calling) {
					for (const browserId of others) await runtime.state(browserId).catch(() => undefined);
					// Real time: the idle clock under test runs on the platform clock, and a call only stamps it.
					await Bun.sleep(300);
				}
			})();
			try {
				for (const session of ["s2", "s3", "s4"]) others.push((await openThrowaway(runtime, rootDir, session)).browserId);
				await waitUntil("the quiet browser's idle close to start", () => closing, (started) => started, 20_000);

				let opened = false;
				const opening = runtime.open({ viewport: VIEWPORT }, asSession("s5")).then((state) => {
					opened = true;
					return state;
				});
				// A negative over real time (while one browser is held closing, no open and no second close may happen); no signal exists to await.
				await Bun.sleep(1_000);
				expect(opened).toBe(false);
				for (const browserId of others) expect((await runtime.state(browserId)).browserId).toBe(browserId);

				letGo();
				const fifth = await within(60_000, "the open that waited for the closing browser", opening);
				expect(fifth.profile).toBeNull();
				expect((await refusal(() => runtime.state(quiet.browserId))).code).toBe("unknown_browser");
				for (const browserId of others) expect((await runtime.state(browserId)).browserId).toBe(browserId);
				expect((await runtime.state(fifth.browserId)).browserId).toBe(fifth.browserId);
			} finally {
				letGo();
				calling = false;
				await keeper;
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describeWithChrome("a throwaway whose page never answers", () => {
	test(
		"goes as soon as its caller cancels browser_open, not when the page load times out",
		async () => {
			const asked = Promise.withResolvers<void>();
			const never = Promise.withResolvers<Response>();
			const silent = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: () => (asked.resolve(), never.promise) });
			try {
				const rootDir = await createRoot();
				const call = await connect(newRuntime(rootDir), rootDir);
				const stop = new AbortController();
				const opening = call("s1", "browser_open", { url: silent.url.href }, stop.signal).then(() => "answered", () => "cancelled");
				await within(30_000, "the page to be asked for", asked.promise);
				expect(await entries(join(rootDir, "ephemeral"))).toHaveLength(1);
				stop.abort();
				expect(await opening).toBe("cancelled");
				await waitUntil("the cancelled browser's directory to be deleted", () => entries(join(rootDir, "ephemeral")), (left) => left.length === 0, 15_000);
			} finally {
				await silent.stop(true);
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describeWithChrome("a throwaway nobody calls", () => {
	test(
		"is closed after the idle timeout: its Chrome is gone by pid, its directory is gone, its owner is told, and close afterwards is not an error",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: 4_000 });
			const one = await openThrowaway(runtime, rootDir, "s1");
			const chrome = await chromeOf(rootDir, one);

			expect(await waitUntilGone(chrome.all, 20_000)).toEqual([]);

			// The directory is deleted right behind the process; nobody awaits an idle close, so it is watched for.
			await waitUntil("the idle browser's directory to be deleted", () => entries(join(rootDir, "ephemeral")), (left) => left.length === 0, 10_000);
			const told = await refusal(() => runtime.state(one.browserId));
			expect(told.code).toBe("unknown_browser");
			expect(told.message).toContain("browser_open");
			await runtime.close(one.browserId);
			// The slot is free again: nothing stands between this chat and a new browser.
			expect((await runtime.open({ viewport: VIEWPORT }, asSession("s1"))).profile).toBeNull();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is kept by calls, by a call still in flight and by a person watching it; silence alone ends it",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: 4_000 });
			// Each keeper's activity starts the moment it is open, so no keeper is ever quiet while the others are being opened.
			const called = await openThrowaway(runtime, rootDir, "s1");
			const calling = (async () => {
				for (let n = 0; n < 20; n += 1) {
					await runtime.state(called.browserId);
					// Real time: what is under test is a clock over live Chromes, not a function of an injected one.
					await Bun.sleep(400);
				}
			})();
			const waiting = await openThrowaway(runtime, rootDir, "s2");
			const wait = runtime.wait(waiting.browserId, { text: "__never_on_this_page__", timeoutMs: 8_000 }, "model", "s2");
			const shown = await openThrowaway(runtime, rootDir, "s3");
			watching(runtime, shown);
			const silent = await openThrowaway(runtime, rootDir, "s4");
			const silentChrome = await chromeOf(rootDir, silent);

			// Both the 8 s call and the 8 s of calls outlast two idle timeouts.
			await calling;
			expect((await wait).status).toBe("timeout");

			for (const browser of [called, waiting, shown]) expect((await runtime.state(browser.browserId)).browserId).toBe(browser.browserId);
			expect(await waitUntilGone(silentChrome.all, 10_000)).toEqual([]);
			expect((await refusal(() => runtime.state(silent.browserId))).code).toBe("unknown_browser");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a chat's browser the person has the wheel of is never closed for being quiet, with no View joined to it; the clock starts once the wheel is handed back",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: 2_000 });
			const taken = await openThrowaway(runtime, rootDir, "s1");
			// The person takes the wheel at once: finding a Chrome's pids and opening a second browser can outlast a 2 s idle clock on a slow machine, and a browser nobody holds for 2 s is rightly closed.
			await runtime.control(taken.browserId, "take", "app");
			const takenChrome = await chromeOf(rootDir, taken);
			const quiet = await openThrowaway(runtime, rootDir, "s2");
			const quietChrome = await chromeOf(rootDir, quiet);

			// The control first: the browser beside it, with the same silence, really is closed by the clock.
			expect(await waitUntilGone(quietChrome.all, 15_000)).toEqual([]);
			// A real wait: the idle clock reads performance.now over a live Chrome, which no fake timer moves. The person's browser outlasts several idle timeouts with no call and no stream (nothing here calls it: a call is use).
			await Bun.sleep(5_000);
			expect(isAlive(takenChrome.main)).toBe(true);

			// Handed back, it is any chat's throwaway again, and the same silence now closes it.
			await runtime.control(taken.browserId, "return", "app");
			expect(await waitUntilGone(takenChrome.all, 15_000)).toEqual([]);
			expect((await refusal(() => runtime.state(taken.browserId))).code).toBe("unknown_browser");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"the Private browser a person opened is never closed for being quiet, while a chat's browser opened beside it is",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: 2_000 });
			const private_ = await openThrowaway(runtime, rootDir, "human", "app");
			const chats = await openThrowaway(runtime, rootDir, "s2");
			const chatsChrome = await chromeOf(rootDir, chats);

			// The control first: the chat's browser really is closed by the same clock.
			expect(await waitUntilGone(chatsChrome.all, 15_000)).toEqual([]);
			// A real wait: the person's browser must outlast several idle timeouts, and no signal says "still there".
			await Bun.sleep(5_000);

			expect((await runtime.state(private_.browserId)).browserId).toBe(private_.browserId);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is not the case for a saved profile: the throwaway clock does not govern it, so its browser and lock stay past it (its own clock is profileIdleMs)",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: 500 });
			const { browserId } = await runtime.open({ profile: "stays", create: true, viewport: VIEWPORT }, asSession("s1", "app"));

			// A negative over real time (nothing may happen in six idle timeouts); no signal exists to await.
			await Bun.sleep(3_000);

			expect((await runtime.state(browserId)).profile).toBe("stays");
			expect((await runtime.open({ profile: "stays", create: true, viewport: VIEWPORT }, asSession("s2"))).browserId).toBe(browserId);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"an idle close that cannot finish is tried again until the Chrome is dead, so a stuck browser never keeps a slot for good",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: 3_000 });
			const one = await openThrowaway(runtime, rootDir, "s1");
			const driver = driverOf(runtime, one.browserId);
			const kill = driver.kill;
			// Installed before anything slow, so the fault is in place when the idle timeout first fires. The polite close always fails;
			// the first kill fails too, so the first attempt ends unconfirmed and only a retry can finish it.
			driver.close = async () => {
				throw new Error("the browser did not shut down");
			};
			driver.kill = async () => {
				driver.kill = kill;
				throw new Error("the process could not be killed yet");
			};
			const chrome = await chromeOf(rootDir, one);

			expect(await waitUntilGone(chrome.all, 25_000)).toEqual([]);

			await waitUntil("the retried browser's directory to be deleted", () => entries(join(rootDir, "ephemeral")), (left) => left.length === 0, 10_000);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describeWithChrome("a Chrome that will not shut down", () => {
	test(
		"a browser_close on a Chrome that never answers ends it by force: it returns, the process tree is gone by pid, and the directory is deleted",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir);
			const one = await openThrowaway(runtime, rootDir, "s1");
			const chrome = await chromeOf(rootDir, one);
			// A frozen browser process answers no one: the polite close can only hang.
			const thaw = suspendProcess(chrome.main);
			try {
				await within(60_000, "close of a Chrome that does not answer", runtime.close(one.browserId));

				expect(await waitUntilGone(chrome.all, 5_000)).toEqual([]);
				await waitUntil("the hung browser's directory to be deleted", () => entries(join(rootDir, "ephemeral")), (left) => left.length === 0, 10_000);
				expect((await refusal(() => runtime.state(one.browserId))).code).toBe("unknown_browser");
			} finally {
				thaw();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a browser_close that hangs and then fails to kill is tried again by the runtime, so a model that does not retry still does not lose the slot",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: 3_000 });
			const one = await openThrowaway(runtime, rootDir, "s1");
			const driver = driverOf(runtime, one.browserId);
			const kill = driver.kill;
			// The first kill fails without touching the process: only a retry by the runtime itself can end this Chrome.
			driver.kill = async () => {
				driver.kill = kill;
				throw new Error("the process could not be killed yet");
			};
			const chrome = await chromeOf(rootDir, one);
			// A frozen browser process answers no one: the polite close does not fail, it hangs past its bound.
			const thaw = suspendProcess(chrome.main);
			try {
				await expect(within(60_000, "close of a Chrome that does not answer", runtime.close(one.browserId))).rejects.toThrow(/could not be killed/);
				// The close call is over and nothing has killed the Chrome yet.
				expect(isAlive(chrome.main)).toBe(true);

				expect(await waitUntilGone(chrome.all, 25_000)).toEqual([]);
				await waitUntil("the retried browser's directory to be deleted", () => entries(join(rootDir, "ephemeral")), (left) => left.length === 0, 10_000);
			} finally {
				thaw();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describe("the idle timeout is a number a timer can hold", () => {
	test("a value above what setTimeout takes (it would become a 1 ms loop) or that is not a positive number is refused, and the largest the timer holds is accepted", async () => {
		const rootDir = await createRoot();
		for (const bad of [2_147_483_648, 3_000_000_000, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => newRuntime(rootDir, { throwawayIdleMs: bad })).toThrow(RangeError);
		}
		expect(() => newRuntime(rootDir, { throwawayIdleMs: 2_147_483_647 })).not.toThrow();
	});
});

describe("the Windows hard kill", () => {
	const chrome = { pid: 4242, spawnfile: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", exitCode: null, signalCode: null } as const;

	test("names the process by pid and by program, so a pid since reused by another program matches nothing, and takes the tree below it", () => {
		expect(taskkillArgs(chrome)).toEqual(["/pid", "4242", "/T", "/F", "/FI", "IMAGENAME eq chrome.exe"]);
		expect(taskkillArgs({ ...chrome, spawnfile: "D:/chrome-for-testing/chrome-win64/chrome.exe" })).toEqual(["/pid", "4242", "/T", "/F", "/FI", "IMAGENAME eq chrome.exe"]);
	});

	test("a process that has already exited, normally (code 0 included) or by a signal, gets no command: its pid may be someone else's now", () => {
		expect(taskkillArgs({ ...chrome, exitCode: 0 })).toBeUndefined();
		expect(taskkillArgs({ ...chrome, exitCode: 1 })).toBeUndefined();
		expect(taskkillArgs({ ...chrome, signalCode: "SIGKILL" })).toBeUndefined();
		expect(taskkillArgs({ ...chrome, pid: undefined })).toBeUndefined();
	});
});
