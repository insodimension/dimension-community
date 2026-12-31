import { afterEach, expect, test } from "bun:test";
import type { BrowserOpener, BrowserState } from "../src/contracts";
import type { BrowserRuntime } from "../src/runtime";
import { BROWSER_TEST_TIMEOUT_MS, createRoot, describeWithChrome, newRuntime, teardown } from "./fixture";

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
				return html(`<body style="margin:0;background:${colour}"><input id="field"><p id="who">${name}</p><script>
					window.frames_ = 0; window.blurs = 0;
					addEventListener("blur", () => { window.blurs += 1; });
					const draw = () => { window.frames_ += 1; requestAnimationFrame(draw); }; draw();
				</script>`);
			}
			if (kind === "set") return html(`<script>localStorage.setItem("who", "${name}"); sessionStorage.setItem("who", "${name}");</script>stored ${name}`, { "set-cookie": `who=${name}; Path=/` });
			if (kind === "shown") return html(`<p id="seen"></p><script>document.getElementById("seen").textContent = "cookie:" + ${JSON.stringify(request.headers.get("cookie") ?? "none")} + " local:" + (localStorage.getItem("who") ?? "none") + " session:" + (sessionStorage.getItem("who") ?? "none");</script>`);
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

describeWithChrome("agents side by side in a real Chrome", () => {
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
			working = false;
			expect(await strip).toBeGreaterThan(0);

			for (const chat of ["a", "b"] as const) {
				const seen = await runtime.snapshot(browserId, undefined, chat);
				expect(seen.state.tabs).toHaveLength(1);
				expect(seen.text).toContain(typed[chat]);
			}
			expect(a.colours.filter((picture) => b.colours.includes(picture))).toEqual([]);
			expect(new Set([...a.colours, ...b.colours]).size).toBeGreaterThan(2);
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
});
