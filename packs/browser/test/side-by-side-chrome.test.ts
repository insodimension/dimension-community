import { afterEach, expect, test } from "bun:test";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserOpener, BrowserState } from "../src/contracts";
import type { LiveFrame } from "../src/engines/types";
import { launchReader } from "../src/engines/puppeteer";
import { readPolicy } from "../src/read";
import type { BrowserRuntime } from "../src/runtime";
import { BROWSER_TEST_TIMEOUT_MS, chromePath, createRoot, describeWithChrome, newRuntime, teardown, waitUntil } from "./fixture";

const servers: Array<{ stop(force?: boolean): unknown }> = [];
afterEach(async () => {
	await teardown();
	for (const server of servers.splice(0)) await server.stop(true);
}, BROWSER_TEST_TIMEOUT_MS);

const QUIET = { launchArgs: ["--mute-audio"] };
const as = (session: string): BrowserOpener => ({ caller: "model", session });

function site(): { url(path: string): string; asked: string[] } {
	const asked: string[] = [];
	const both = Promise.withResolvers<void>();
	const html = (body: string, headers: Record<string, string> = {}): Response => new Response(`<!doctype html><title>page</title>${body}`, { headers: { "content-type": "text/html", ...headers } });
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 60,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			asked.push(pathname);
			const [, kind, name = ""] = pathname.split("/");
			if (kind === "tab") {
				const colour = name === "a" ? "rgb(255,0,0)" : "rgb(0,0,255)";
				return html(`<body style="margin:0;background:${colour}"><input id="field"><p id="who">${name}</p><p id="drawn" style="color:transparent"></p><script>
					window.frames_ = 0; window.blurs = 0;
					addEventListener("blur", () => { window.blurs += 1; });
					const drawn = document.getElementById("drawn");
					const draw = () => { window.frames_ += 1; drawn.textContent = "frames:" + window.frames_ + " blurs:" + window.blurs + " focus:" + document.hasFocus(); requestAnimationFrame(draw); }; draw();
				</script>`);
			}
			if (kind === "set") return html(`<script>localStorage.setItem("who", "${name}"); sessionStorage.setItem("who", "${name}");</script>stored ${name}`, { "set-cookie": `who=${name}; Path=/` });
			if (kind === "shown") return html(`<p id="seen"></p><script>document.getElementById("seen").textContent = "cookie:" + ${JSON.stringify(request.headers.get("cookie") ?? "none")} + " local:" + (localStorage.getItem("who") ?? "none") + " session:" + (sessionStorage.getItem("who") ?? "none");</script>`);
			if (kind === "links") return html(`<a id="popup" href="/tab/${name}" target="_blank" style="display:block;padding:40px">popup</a><a id="file" href="/file/${name}" style="display:block;padding:40px">file</a>`);
			if (kind === "file") return new Response(`file of ${name}`, { headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${name}.bin"` } });
			if (kind === "both") {
				if (asked.filter((path) => path.startsWith("/both/")).length >= 2) both.resolve();
				await both.promise;
				return html(`<p>cookie:${request.headers.get("cookie") ?? "none"}</p>`, { "set-cookie": `both=${name}; Path=/` });
			}
			return new Response("", { status: 404 });
		},
	});
	servers.push(server);
	return { url: (path) => `http://127.0.0.1:${server.port}${path}`, asked };
}

const go = async (runtime: BrowserRuntime, browserId: string, chat: string, url: string): Promise<BrowserState> => {
	const done = await runtime.act(browserId, { kind: "navigate", url }, "model", chat);
	if (done.status !== "completed") throw new Error(`${chat} could not open ${url}: ${done.error}`);
	return done.state;
};

async function browserCommand(runtime: BrowserRuntime, browserId: string, method: string, params: Record<string, unknown>): Promise<() => void> {
	const socket = new WebSocket(runtime.codeSeam().require(browserId).driver.cdpEndpoint());
	const answer = Promise.withResolvers<{ error?: { message: string } }>();
	socket.onmessage = (event) => answer.resolve(JSON.parse(String(event.data)) as { error?: { message: string } });
	socket.onerror = () => answer.reject(new Error("the browser's DevTools socket failed"));
	socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
	const { error } = await answer.promise;
	if (error !== undefined) throw new Error(`${method}: ${error.message}`);
	return () => socket.close();
}

async function fewestPages(runtime: BrowserRuntime, browserId: string): Promise<() => number> {
	const socket = new WebSocket(runtime.codeSeam().require(browserId).driver.cdpEndpoint());
	const pages = new Set<string>();
	const listed = Promise.withResolvers<void>();
	let fewest = Number.POSITIVE_INFINITY;
	socket.onmessage = (event) => {
		const { id, method, params } = JSON.parse(String(event.data)) as { id?: number; method?: string; params?: { targetId?: string; targetInfo?: { targetId: string; type: string } } };
		if (id === 1) listed.resolve();
		if (method === "Target.targetCreated" && params?.targetInfo?.type === "page") pages.add(params.targetInfo.targetId);
		if (method === "Target.targetDestroyed" && pages.delete(params?.targetId ?? "")) fewest = Math.min(fewest, pages.size);
	};
	socket.onerror = () => listed.reject(new Error("the browser's DevTools socket failed"));
	socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Target.setDiscoverTargets", params: { discover: true } }));
	await listed.promise;
	return () => {
		socket.close();
		return fewest;
	};
}

const evaluated = async (runtime: BrowserRuntime, browserId: string, chat: string, expression: string): Promise<string | undefined> => {
	const [step] = (await runtime.actMany(browserId, [{ kind: "eval", expression }], "model", chat)).steps;
	if (step?.status !== "completed") throw new Error(`${chat}: ${step?.error}`);
	return step.value;
};

describeWithChrome("agents side by side in a real Chrome", () => {
	test(
		"a read cancelled before its page was asked for ends then, not when the page times out",
		async () => {
			const { url, asked } = site();
			const reader = await launchReader({ ...(chromePath ? { executablePath: chromePath } : {}), launchArgs: QUIET.launchArgs });
			try {
				const stop = new AbortController();
				const read = reader.read(url("/both/a"), 1_000, 8_000, readPolicy(["127.0.0.1"]), stop.signal);
				stop.abort(new Error("cancelled by its caller"));
				expect(await read.then((outcome) => outcome.kind, (error: Error) => error.message)).toBe("cancelled by its caller");
				expect(asked).toEqual([]);
			} finally {
				await reader.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"one chat waits 5 s on its tab of a shared profile and another's state read answers in under a second",
		async () => {
			const runtime = newRuntime(await createRoot(), QUIET);
			const { url } = site();
			const { browserId } = await runtime.open({ profile: "work", create: true }, as("a"));
			await runtime.open({ profile: "work" }, as("b"));
			await go(runtime, browserId, "a", url("/tab/a"));
			await go(runtime, browserId, "b", url("/tab/b"));

			const wait = runtime.wait(browserId, { text: "never on this page", timeoutMs: 5_000 }, "model", "a");
			const began = performance.now();
			const state = await runtime.state(browserId, undefined, "b");
			const took = performance.now() - began;
			console.log(`state beside a 5 s wait: ${took.toFixed(0)} ms`);
			expect(took).toBeLessThan(1_000);
			expect(state.tabs.map((tab) => new URL(tab.url).pathname)).toEqual(["/tab/b"]);
			expect((await wait).status).toBe("timeout");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"two tabs of one Chrome take keys, draw and are pictured at once while a third chat keeps opening, raising and closing tabs",
		async () => {
			const runtime = newRuntime(await createRoot(), QUIET);
			const { url } = site();
			const { browserId } = await runtime.open({ profile: "work", create: true }, as("a"));
			for (const chat of ["b", "c"]) await runtime.open({ profile: "work" }, as(chat));
			for (const chat of ["a", "b"]) {
				await go(runtime, browserId, chat, url(`/tab/${chat}`));
				await runtime.act(browserId, { kind: "click", selector: "#field" }, "model", chat);
			}
			await go(runtime, browserId, "c", url("/tab/c"));
			const page = async (chat: string): Promise<{ frames: number; blurs: number; focus: boolean }> => {
				const { text } = await runtime.snapshot(browserId, undefined, chat);
				const seen = /frames:(\d+) blurs:(\d+) focus:(true|false)/.exec(text);
				if (seen === null) throw new Error(`${chat}'s page does not say what it drew: ${text}`);
				return { frames: Number(seen[1]), blurs: Number(seen[2]), focus: seen[3] === "true" };
			};
			const before = { a: await page("a"), b: await page("b") };

			let working = true;
			const strip = (async () => {
				let turns = 0;
				while (working) {
					const opened = await runtime.tab(browserId, { op: "new" }, "model", "c");
					const first = opened.tabs.find((tab) => tab.id !== opened.activeTabId);
					if (first === undefined) throw new Error("c lost its first tab");
					await runtime.tab(browserId, { op: "activate", tabId: first.id }, "model", "c");
					await runtime.tab(browserId, { op: "close", tabId: opened.activeTabId }, "model", "c");
					turns += 1;
				}
				return turns;
			})();
			const typed = { a: "abcdefghijklmnopqrstuvwxyz", b: "ZYXWVUTSRQPONMLKJIHGFEDCBA" } as const;
			const type = async (chat: "a" | "b"): Promise<{ colours: string[] }> => {
				const colours: string[] = [];
				for (const [n, key] of [...typed[chat]].entries()) {
					const pressed = await runtime.act(browserId, { kind: "press", key }, "model", chat);
					if (pressed.status !== "completed") throw new Error(`${chat}: ${pressed.error}`);
					if (n % 5 === 0) colours.push((await runtime.shot(browserId, {}, undefined, chat)).data);
				}
				return { colours };
			};
			const [a, b] = await Promise.all([type("a"), type("b")]);
			const after = { a: await page("a"), b: await page("b") };
			working = false;
			expect(await strip).toBeGreaterThan(0);
			console.log("two tabs of one Chrome while both typed:", JSON.stringify({ before, after }));

			for (const chat of ["a", "b"] as const) {
				const seen = await runtime.snapshot(browserId, undefined, chat);
				expect(seen.state.tabs).toHaveLength(1);
				expect(seen.text).toContain(typed[chat]);
				expect(after[chat].frames).toBeGreaterThan(before[chat].frames);
				expect(after[chat]).toMatchObject({ blurs: before[chat].blurs, focus: true });
			}
			expect(a.colours.filter((picture) => b.colours.includes(picture))).toEqual([]);
			expect(new Set([...a.colours, ...b.colours]).size).toBeGreaterThan(2);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"two chats that close their only tabs, then leave, at the same moment never leave Chrome without a page",
		async () => {
			const runtime = newRuntime(await createRoot(), { launchArgs: [...QUIET.launchArgs, "--disable-gpu"] });
			const { browserId } = await runtime.open({ profile: "work", create: true }, as("a"));
			await runtime.open({ profile: "work" }, as("b"));
			const { url } = site();
			for (const chat of ["a", "b"]) await go(runtime, browserId, chat, url(`/tab/${chat}`));
			const only = await Promise.all(["a", "b"].map(async (chat) => ({ chat, tabId: (await runtime.state(browserId, undefined, chat)).activeTabId })));
			const whileClosing = await fewestPages(runtime, browserId);
			await Promise.all(only.map(({ chat, tabId }) => runtime.tab(browserId, { op: "close", tabId }, "model", chat)));
			await Bun.sleep(300);
			expect(whileClosing()).toBe(1);
			for (const { chat, tabId } of only) {
				const { tabs } = await go(runtime, browserId, chat, url(`/tab/${chat}`));
				expect(tabs.map((tab) => tab.id)).not.toContain(tabId);
				expect(tabs.map((tab) => new URL(tab.url).pathname)).toEqual([`/tab/${chat}`]);
			}

			const whileLeaving = await fewestPages(runtime, browserId);
			await Promise.all(["a", "b"].map((chat) => runtime.endProfileSession(chat)));
			await Bun.sleep(300);
			expect(whileLeaving()).toBe(1);
			const next = await runtime.open({ profile: "work" }, as("c"));
			expect(next.browserId).toBe(browserId);
			const { tabs } = await go(runtime, browserId, "c", url("/tab/c"));
			expect(tabs.map((tab) => new URL(tab.url).pathname)).toEqual(["/tab/c"]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a page keeps drawing and keeps its focus while other chats raise tabs of their own",
		async () => {
			const runtime = newRuntime(await createRoot(), QUIET);
			const { url } = site();
			const { browserId } = await runtime.open({}, as("a"));
			await go(runtime, browserId, "a", url("/tab/a"));
			const ask = async (expression: string): Promise<string | undefined> => (await runtime.actMany(browserId, [{ kind: "eval", expression }], "model", "a")).steps[0]?.value;
			const before = Number(await ask("window.frames_"));
			for (let n = 0; n < 5; n += 1) await runtime.tab(browserId, { op: "new", url: url("/tab/b") }, "model", "b");
			const shown = JSON.parse((await ask("({ frames: window.frames_, blurs: window.blurs, focus: document.hasFocus(), visible: document.visibilityState })")) ?? "{}") as { frames: number; blurs: number; focus: boolean; visible: string };
			console.log("page a behind five raised tabs:", JSON.stringify({ before, ...shown }));
			expect(shown.frames).toBeGreaterThan(before);
			expect(shown).toMatchObject({ focus: true, visible: "visible" });
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"six throwaways are held at once, and none is sent or finds what another stored on the same site",
		async () => {
			const runtime = newRuntime(await createRoot(), { ...QUIET, testPool: { limit: 6, waitMs: 500 } });
			const { url } = site();
			const chats = ["s1", "s2", "s3", "s4", "s5", "s6"];
			const held = await Promise.all(chats.map(async (chat) => ({ chat, browserId: (await runtime.open({}, as(chat))).browserId })));
			for (const { chat, browserId } of held.slice(0, 5)) await go(runtime, browserId, chat, url(`/set/${chat}`));
			for (const { chat, browserId } of held) {
				const state = await go(runtime, browserId, chat, url("/shown"));
				const { text } = await runtime.snapshot(browserId, undefined, chat);
				expect(text).toContain(chat === "s6" ? "cookie:none local:none session:none" : `cookie:who=${chat} local:${chat} session:${chat}`);
				expect(state.tabs).toHaveLength(1);
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"two reads of one site at the same time share no cookie, and neither does a later one",
		async () => {
			const { url, asked } = site();
			const runtime = newRuntime(await createRoot(), { ...QUIET, allowPrivateReadHosts: ["127.0.0.1"] });
			const reads = await Promise.all([runtime.read({ url: url("/both/1") }), runtime.read({ url: url("/both/2") })]);
			expect(reads.map((read) => (read.status === "ok" ? read.text : read.reason))).toEqual(["cookie:none", "cookie:none"]);
			expect(await runtime.read({ url: url("/both/3") })).toMatchObject({ status: "ok", text: "cookie:none" });
			expect(asked.filter((path) => path.startsWith("/both/"))).toHaveLength(3);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"what one throwaway stores, is allowed or downloads is nowhere in the other",
		async () => {
			const root = await createRoot();
			const runtime = newRuntime(root, QUIET);
			const { url } = site();
			const allowed: Array<() => void> = [];
			const chats = ["s1", "s2"] as const;
			const open = await Promise.all(chats.map(async (chat) => ({ chat, browserId: (await runtime.open({}, as(chat))).browserId, folder: join(root, `files-${chat}`) })));
			for (const { chat, browserId, folder } of open) {
				await mkdir(folder);
				allowed.push(await browserCommand(runtime, browserId, "Browser.setDownloadBehavior", { behavior: "allow", downloadPath: folder }));
				await go(runtime, browserId, chat, url(`/links/${chat}`));
			}
			const [first, second] = open as [(typeof open)[number], (typeof open)[number]];
			allowed.push(await browserCommand(runtime, first.browserId, "Browser.grantPermissions", { origin: new URL(url("/")).origin, permissions: ["geolocation", "notifications"] }));
			await evaluated(runtime, first.browserId, "s1", `(async () => { await new Promise((done, failed) => { const ask = indexedDB.open("s1"); ask.onsuccess = () => { ask.result.close(); done(); }; ask.onerror = failed; }); await (await caches.open("s1")).put("/kept", new Response("s1")); })()`);
			await Promise.all(open.map(({ chat, browserId }) => runtime.act(browserId, { kind: "click", selector: "#file" }, "model", chat)));
			for (const { chat, folder } of open) await waitUntil(`${chat}'s download`, () => readdir(folder), (names) => names.length === 1 && names[0] === `${chat}.bin`);

			const holds = `(async () => ({ geolocation: (await navigator.permissions.query({ name: "geolocation" })).state, notifications: (await navigator.permissions.query({ name: "notifications" })).state, databases: (await indexedDB.databases()).map((one) => one.name), caches: await caches.keys() }))()`;
			expect(JSON.parse((await evaluated(runtime, first.browserId, "s1", holds)) ?? "")).toEqual({ geolocation: "granted", notifications: "granted", databases: ["s1"], caches: ["s1"] });
			const other = JSON.parse((await evaluated(runtime, second.browserId, "s2", holds)) ?? "") as Record<string, unknown>;
			console.log("the other throwaway:", JSON.stringify(other));
			expect(other).toMatchObject({ databases: [], caches: [] });
			expect([other.geolocation, other.notifications]).not.toContain("granted");
			for (const end of allowed) end();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a page a link opens goes to the chat that clicked it, while both chats' pictures are watched and both open tabs",
		async () => {
			const runtime = newRuntime(await createRoot(), QUIET);
			const { url } = site();
			const { browserId } = await runtime.open({ profile: "work", create: true }, as("a"));
			await runtime.open({ profile: "work" }, as("b"));
			const watching: Array<() => void> = [];
			for (const chat of ["a", "b"]) {
				await go(runtime, browserId, chat, url(`/links/${chat}`));
				for (const maxWidth of [480, 1280] as const) {
					const drawn = Promise.withResolvers<LiveFrame>();
					watching.push(runtime.watchFrames(browserId, chat, drawn.resolve, { maxWidth }));
					await Promise.race([drawn.promise, Bun.sleep(1_000)]);
				}
			}
			for (let round = 1; round <= 3; round += 1) {
				await Promise.all(["a", "b"].map(async (chat) => {
					const links = (await runtime.state(browserId, undefined, chat)).tabs[0];
					if (links === undefined) throw new Error(`${chat} lost its tab`);
					await runtime.actMany(browserId, [{ kind: "tab", op: "new" }, { kind: "tab", op: "activate", tabId: links.id }, { kind: "click", selector: "#popup" }], "model", chat);
				}));
				for (const [chat, other] of [["a", "b"], ["b", "a"]] as const) {
					const { tabs } = await waitUntil(`${chat}'s popup ${round}`, () => runtime.state(browserId, undefined, chat), (state) => state.tabs.filter((tab) => tab.url.endsWith(`/tab/${chat}`)).length === round, 5_000);
					expect(tabs).toHaveLength(1 + 2 * round);
					expect(tabs.some((tab) => tab.url.endsWith(`/${other}`))).toBe(false);
				}
			}
			for (const stop of watching) stop();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
