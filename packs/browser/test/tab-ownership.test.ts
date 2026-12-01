import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import type { PublishRecipe } from "../src/contracts";
import type { EngineDriver } from "../src/engines/types";
import type { BrowserRuntime } from "../src/runtime";
import { createBrowserServer } from "../src/server";
import { startPublishFixture } from "./publish-fixture";
import {
	BROWSER_TEST_TIMEOUT_MS,
	chromePath,
	createRoot,
	describeWithChrome,
	failureCode,
	type Fixture,
	newRuntime,
	startFixture,
	teardown,
	waitUntil,
} from "./fixture";

const CALLER = "ai.insodimension/caller";
const SESSION = "ai.insodimension/session";
const clients: Client[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) await client.close().catch(() => undefined);
	await teardown();
}, BROWSER_TEST_TIMEOUT_MS);

interface ToolResult {
	isError?: boolean;
	content: Array<{ type: string; text?: string }>;
	structuredContent?: Record<string, unknown>;
}
const textOf = (result: ToolResult): string => result.content.map((block) => block.text ?? "").join("");

interface Who {
	caller: "model" | "app";
	session?: string;
}
const CHAT_A: Who = { caller: "model", session: "chat-a" };
const CHAT_B: Who = { caller: "model", session: "chat-b" };
const CHAT_A2: Who = { caller: "model", session: "chat-a2" };
const PERSON_IN_A: Who = { caller: "app", session: "chat-a" };

const StateSchema = z
	.object({
		browserId: z.string(),
		url: z.string(),
		activeTabId: z.string(),
		tabs: z.array(z.object({ id: z.string(), title: z.string(), url: z.string(), active: z.boolean() })),
	})
	.passthrough();
type VState = z.infer<typeof StateSchema>;

function stateOf(result: ToolResult): VState {
	if (result.isError) throw new Error(`the call failed: ${textOf(result)}`);
	return StateSchema.parse(result.structuredContent);
}

function refusal(result: ToolResult): string {
	if (!result.isError) throw new Error(`expected a refusal, got: ${textOf(result).slice(0, 200)}`);
	return textOf(result);
}

const stateTab = (state: VState, tabId: string): { id: string; title: string; url: string; active: boolean } => {
	const tab = state.tabs.find((candidate) => candidate.id === tabId);
	if (tab === undefined) throw new Error(`tab ${tabId} is missing from state.tabs`);
	return tab;
};

interface Rig {
	call(name: string, args: Record<string, unknown>, who?: Who): Promise<ToolResult>;
	fixture: Fixture;
	runtime: BrowserRuntime;
}

async function rig(): Promise<Rig> {
	const rootDir = await createRoot();
	const runtime = newRuntime(rootDir);
	const viewDir = join(rootDir, "view");
	await mkdir(viewDir, { recursive: true });
	await writeFile(join(viewDir, "index.html"), "<!doctype html><title>view</title>");
	const server = await createBrowserServer({ runtime, viewDir, presets: [] });
	const client = new Client({ name: "tab-ownership-test", version: "0.0.0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	clients.push(client);
	const call: Rig["call"] = async (name, args, who) =>
		(await client.callTool({
			name,
			arguments: args,
			...(who === undefined
				? {}
				: { _meta: { [CALLER]: who.caller, ...(who.session === undefined ? {} : { [SESSION]: { sessionId: who.session } }) } }),
		})) as ToolResult;
	return { call, fixture: startFixture(), runtime };
}

const acting = async (r: Rig, who: Who, browserId: string, actions: Array<Record<string, unknown>>): Promise<void> => {
	const done = await r.call("browser_act", { browserId, actions }, who);
	if (done.isError) throw new Error(`a step every chat may run failed: ${textOf(done)}`);
};

const ownTab = async (r: Rig, who: Who, browserId: string, notThisId: string, url: string): Promise<string> => {
	const state = stateOf(await r.call("browser_state", { browserId }, who));
	const tab = state.tabs.find((candidate) => candidate.id !== notThisId && candidate.url === url);
	if (tab === undefined) throw new Error(`the tab at ${url} is missing from state.tabs`);
	return tab.id;
};

async function openShared(r: Rig, url: string): Promise<{ browserId: string; tabA: { id: string; title: string; url: string } }> {
	const opened = stateOf(await r.call("browser_open", { profile: "shared-a", create: true }, CHAT_A));
	expect(opened.tabs).toHaveLength(1);
	const launchTabId = opened.tabs[0]?.id;
	if (launchTabId === undefined) throw new Error("the browser opened with no tabs");
	await acting(r, CHAT_A, opened.browserId, [{ kind: "navigate", url }]);
	const after = stateOf(await r.call("browser_state", { browserId: opened.browserId }, CHAT_A));
	const tabA = stateTab(after, launchTabId);
	expect(tabA.url).toBe(url);
	return { browserId: opened.browserId, tabA };
}

async function joinShared(r: Rig, browserId: string, args: Record<string, unknown> = {}): Promise<VState> {
	const joined = stateOf(await r.call("browser_open", { profile: "shared-a", create: true, ...args }, CHAT_B));
	expect(joined.browserId).toBe(browserId);
	return joined;
}

function driverOf(r: Rig, browserId: string): EngineDriver {
	const seam = r.runtime as unknown as { byId: Map<string, { driver: EngineDriver }> };
	const found = seam.byId.get(browserId);
	if (found === undefined) throw new Error("no such browser");
	return found.driver;
}

interface BareTarget {
	width(): Promise<number>;
	close(): void;
}

async function createBareTarget(endpoint: string, url: string): Promise<BareTarget> {
	const socket = new WebSocket(endpoint);
	const opened = Promise.withResolvers<void>();
	socket.onopen = () => opened.resolve();
	socket.onerror = () => opened.reject(new Error("the browser's DevTools endpoint refused the connection"));
	await opened.promise;
	const waiting = new Map<number, PromiseWithResolvers<Record<string, unknown>>>();
	socket.onmessage = (event) => {
		const reply = JSON.parse(String(event.data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
		const asked = reply.id === undefined ? undefined : waiting.get(reply.id);
		if (asked === undefined || reply.id === undefined) return;
		waiting.delete(reply.id);
		if (reply.error === undefined) asked.resolve(reply.result ?? {});
		else asked.reject(new Error(reply.error.message));
	};
	let next = 0;
	const send = (method: string, params: Record<string, unknown>, sessionId?: string): Promise<Record<string, unknown>> => {
		next += 1;
		const asked = Promise.withResolvers<Record<string, unknown>>();
		waiting.set(next, asked);
		socket.send(JSON.stringify({ id: next, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
		return asked.promise;
	};
	const { targetId } = await send("Target.createTarget", { url });
	const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
	return {
		width: async () => {
			const answer = await send("Runtime.evaluate", { expression: "innerWidth", returnByValue: true }, String(sessionId));
			return Number((answer.result as { value?: unknown } | undefined)?.value);
		},
		close: () => socket.close(),
	};
}

const tabIds = (state: { tabs: Array<{ id: string }> }): string[] => state.tabs.map((tab) => tab.id);

describeWithChrome("per-tab ownership between two chats sharing one saved-profile browser", () => {
	test(
		"a chat cannot activate a tab another chat opened",
		async () => {
			const r = await rig();
			const { browserId, tabA } = await openShared(r, r.fixture.url("/page2"));
			await joinShared(r, browserId);
			await acting(r, CHAT_B, browserId, [{ kind: "tab", op: "new" }]);
			const held = stateOf(await r.call("browser_state", { browserId }, CHAT_B));
			expect(held.tabs).toHaveLength(1);
			const tabB = held.tabs[0]?.id;
			if (tabB === undefined || tabB === tabA.id) throw new Error("chat B's own tab is missing from state.tabs");
			expect(held.activeTabId).toBe(tabB);

			const refused = refusal(await r.call("browser_act", { browserId, actions: [{ kind: "tab", op: "activate", tabId: tabA.id }] }, CHAT_B));
			expect(refused).toContain("not_your_tab");
			expect(refused).toContain("each chat");
			expect(refused).not.toContain(tabA.url);
			if (tabA.title.length > 0) expect(refused).not.toContain(tabA.title);
			const after = stateOf(await r.call("browser_state", { browserId }, CHAT_B));
			expect(after.activeTabId).toBe(tabB);
			expect(stateTab(after, tabB).active).toBe(true);

			expect((await r.call("browser_act", { browserId, actions: [{ kind: "tab", op: "activate", tabId: tabB }] }, CHAT_B)).isError).toBeFalsy();
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a chat cannot close a tab another chat opened; the other chat's tab and its work survive",
		async () => {
			const r = await rig();
			const urlA = r.fixture.url("/page2");
			const urlA2 = r.fixture.url("/with-icon");
			const { browserId, tabA } = await openShared(r, urlA);
			await joinShared(r, browserId);
			await acting(r, CHAT_B, browserId, [{ kind: "tab", op: "new" }]);
			const tabB = await ownTab(r, CHAT_B, browserId, tabA.id, "about:blank");
			expect(tabB).toBeTruthy();

			const refused = refusal(await r.call("browser_act", { browserId, actions: [{ kind: "tab", op: "close", tabId: tabA.id }] }, CHAT_B));
			expect(refused).toContain("not_your_tab");
			expect(refused).not.toContain(tabA.url);
			if (tabA.title.length > 0) expect(refused).not.toContain(tabA.title);

			const after = stateOf(await r.call("browser_state", { browserId }, CHAT_A));
			expect(after.tabs.map((tab) => tab.id)).toContain(tabA.id);

			await acting(r, CHAT_A, browserId, [{ kind: "navigate", url: urlA2 }]);
			const settled = stateOf(await r.call("browser_state", { browserId }, CHAT_A));
			expect(stateTab(settled, tabA.id).url).toBe(urlA2);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a joiner's browser_open with a url never navigates another chat's tab",
		async () => {
			const r = await rig();
			const urlA = r.fixture.url("/page2");
			const urlB = r.fixture.url("/with-icon");
			const { browserId, tabA } = await openShared(r, urlA);

			const joined = await joinShared(r, browserId, { url: urlB });
			expect(joined.tabs.some((tab) => tab.id !== tabA.id && tab.url === urlB)).toBe(true);
			expect(joined.activeTabId).not.toBe(tabA.id);

			const asA = stateOf(await r.call("browser_state", { browserId }, CHAT_A));
			expect(stateTab(asA, tabA.id).url).toBe(urlA);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a chat's steps land on its own tab, never the tab another chat worked last",
		async () => {
			const r = await rig();
			const urlA = r.fixture.url("/page2");
			const urlB = r.fixture.url("/opener");
			const urlB2 = r.fixture.url("/signup");
			const urlA2 = r.fixture.url("/app");
			const { browserId, tabA } = await openShared(r, urlA);
			await joinShared(r, browserId);
			await acting(r, CHAT_B, browserId, [{ kind: "tab", op: "new", url: urlB }]);
			const tabB = await ownTab(r, CHAT_B, browserId, tabA.id, urlB);
			await acting(r, CHAT_B, browserId, [{ kind: "navigate", url: urlB2 }]);

			const held = stateOf(await r.call("browser_state", { browserId }, CHAT_B));
			expect(held.activeTabId).toBe(tabB);

			await acting(r, CHAT_A, browserId, [{ kind: "navigate", url: urlA2 }]);
			const after = stateOf(await r.call("browser_state", { browserId }, CHAT_A));
			expect(after.activeTabId).toBe(tabA.id);
			expect(stateTab(after, tabA.id).url).toBe(urlA2);
			const asB = stateOf(await r.call("browser_state", { browserId }, CHAT_B));
			expect(stateTab(asB, tabB).url).toBe(urlB2);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"each chat's View lists and focuses only that chat's tabs, whatever the other chat opens",
		async () => {
			const r = await rig();
			const urlA = r.fixture.url("/page2");
			const urlB = r.fixture.url("/opener");
			const { browserId, tabA } = await openShared(r, urlA);
			await joinShared(r, browserId);
			await acting(r, CHAT_B, browserId, [{ kind: "tab", op: "new", url: urlB }]);
			const tabB = await ownTab(r, CHAT_B, browserId, tabA.id, urlB);

			const viewA = stateOf(await r.call("browser_state", { browserId }, PERSON_IN_A));
			expect(viewA.tabs.map((tab) => tab.id)).toEqual([tabA.id]);
			expect(viewA.activeTabId).toBe(tabA.id);
			expect(viewA.url).toBe(urlA);
			const liveA = await r.runtime.liveState(browserId, CHAT_A.session);
			expect(liveA.activeTabId).toBe(tabA.id);
			expect(liveA.tabs.map((tab) => tab.id)).not.toContain(tabB);

			const refused = refusal(await r.call("browser_act", { browserId, actions: [{ kind: "tab", op: "activate", tabId: tabB }] }, PERSON_IN_A));
			expect(refused).toContain("not_your_tab");
			expect((await r.runtime.liveState(browserId, CHAT_B.session)).activeTabId).toBe(tabB);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"one chat's page size is its own: resizing chat B's View leaves chat A's page as it was",
		async () => {
			const r = await rig();
			const { browserId } = await openShared(r, r.fixture.url("/page2"));
			await joinShared(r, browserId, { url: r.fixture.url("/opener") });
			const before = stateOf(await r.call("browser_state", { browserId }, CHAT_A)).viewport;
			await r.runtime.resize(browserId, { width: 640, height: 480 }, 1, CHAT_B.session);
			expect(stateOf(await r.call("browser_state", { browserId }, CHAT_B)).viewport).toEqual({ width: 640, height: 480 });
			expect(stateOf(await r.call("browser_state", { browserId }, CHAT_A)).viewport).toEqual(before);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a chat that leaves closes its own tabs and nobody else's; the browser stays open for the other chat",
		async () => {
			const r = await rig();
			const urlA = r.fixture.url("/page2");
			const { browserId, tabA } = await openShared(r, urlA);
			await joinShared(r, browserId, { url: r.fixture.url("/opener") });
			await r.runtime.endProfileSession("chat-b");
			const after = stateOf(await r.call("browser_state", { browserId }, CHAT_A));
			expect(after.tabs.map((tab) => tab.id)).toEqual([tabA.id]);
			expect(stateTab(after, tabA.id).url).toBe(urlA);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a chat with no tab of its own is refused page steps until it opens one",
		async () => {
			const r = await rig();
			const { browserId } = await openShared(r, r.fixture.url("/"));
			await joinShared(r, browserId);

			const refused = refusal(await r.call("browser_act", { browserId, actions: [{ kind: "type", selector: "#user", text: "intruded" }] }, CHAT_B));
			expect(refused).toContain("no_tab_of_yours");
			expect(refused).toContain("tab new");

			await acting(r, CHAT_A, browserId, [{ kind: "click", selector: "#go" }]);
			const landed = await waitUntil("the form submission", () => r.fixture.submissions(), (list) => list.length > 0);
			expect(landed.some((entry) => Object.values(entry).includes("intruded"))).toBe(false);
			const last = landed.at(-1);
			if (last === undefined) throw new Error("the submission vanished");
			expect(last.user).toBe("");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a tab a chat's cell opens is that chat's even while the other chat's View is sending input",
		async () => {
			const r = await rig();
			const { browserId, tabA } = await openShared(r, r.fixture.url("/page2"));
			await joinShared(r, browserId);
			const opening = driverOf(r, browserId).seat("chat-b").openTab(r.fixture.url("/opener"));
			const typing = r.runtime.input(browserId, "chat-a", [{ kind: "mouse", type: "move", x: 10, y: 10 }]);
			const opened = await opening;
			await typing;

			const asA = await r.runtime.liveState(browserId, "chat-a");
			expect(tabIds(asA)).toEqual([tabA.id]);
			expect(asA.activeTabId).toBe(tabA.id);
			const asB = stateOf(await r.call("browser_state", { browserId }, CHAT_B));
			expect(tabIds(asB)).toEqual([opened.tabId]);
			expect(asB.activeTabId).toBe(opened.tabId);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a page nobody opened is nobody's: it joins no chat, and a chat that joins later is not handed it",
		async () => {
			const r = await rig();
			const opened = await r.runtime.open({ profile: "shared-a", create: true, viewport: { width: 1000, height: 700 } }, { caller: "model", session: "chat-a" });
			const browserId = opened.browserId;
			const tabA = opened.activeTabId;
			const bare = await createBareTarget(driverOf(r, browserId).cdpEndpoint(), r.fixture.url("/signup"));
			await waitUntil("the driver to take the bare page in", () => bare.width(), (width) => width === 1000);
			bare.close();
			expect(tabIds(stateOf(await r.call("browser_state", { browserId }, CHAT_A)))).toEqual([tabA]);
			const joined = await joinShared(r, browserId);
			expect(joined.tabs).toEqual([]);
			expect(tabIds(stateOf(await r.call("browser_state", { browserId }, CHAT_A)))).toEqual([tabA]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"the blank a browser keeps after the last chat leaves is nobody's: the next chat to join opens its own",
		async () => {
			const r = await rig();
			const { browserId } = await openShared(r, r.fixture.url("/page2"));
			await r.runtime.endProfileSession("chat-a");
			const joined = await joinShared(r, browserId);
			expect(joined.tabs).toEqual([]);
			await acting(r, CHAT_B, browserId, [{ kind: "tab", op: "new", url: r.fixture.url("/opener") }]);
			const own = stateOf(await r.call("browser_state", { browserId }, CHAT_B));
			expect(own.tabs.map((tab) => tab.url)).toEqual([r.fixture.url("/opener")]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a chat that closes while the person watches its View leaves its page to the person; the tabs close once the View goes",
		async () => {
			const r = await rig();
			const url = r.fixture.url("/page2");
			const { browserId, tabA } = await openShared(r, url);
			const leave = r.runtime.viewing(browserId, "chat-a");
			expect((await r.call("browser_close", { browserId }, CHAT_A)).isError).toBeFalsy();

			const watched = await r.runtime.liveState(browserId, "chat-a");
			expect(tabIds(watched)).toEqual([tabA.id]);
			expect(watched.url).toBe(url);

			leave();
			const seated = (): Promise<string> => r.runtime.liveState(browserId, "chat-a").then(() => "seated", (error: { code?: string }) => error.code ?? "failed");
			expect(await waitUntil("the seat to go with the View", seated, (code) => code !== "seated")).toBe("no_seat");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a chat's successor keeps its page, its View and its hold when the chat it continues ends",
		async () => {
			const r = await rig();
			const url = r.fixture.url("/page2");
			const { browserId, tabA } = await openShared(r, url);
			r.runtime.continueProfileSession("chat-a", "chat-a2");
			await r.runtime.endProfileSession("chat-a");

			const successor = stateOf(await r.call("browser_state", { browserId }, { caller: "model", session: "chat-a2" }));
			expect(tabIds(successor)).toEqual([tabA.id]);
			expect(successor.url).toBe(url);
			expect((await r.runtime.liveState(browserId, "chat-a")).activeTabId).toBe(tabA.id);
			expect((await r.runtime.profileList("chat-a2")).find((profile) => profile.name === "shared-a")?.heldBy).toBe("this chat");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a chat's successor owns the cell its chat ran: it reads the cell's tab and its close lets the browser go",
		async () => {
			const r = await rig();
			const url = r.fixture.url("/page2");
			const opened = await r.call("browser_run", { code: `await browser.open({ name: "c", url: ${JSON.stringify(url)} }); 0` }, CHAT_A);
			expect(opened.isError).toBeFalsy();
			const [cellBrowser] = r.runtime.codeSeam().browsersOf("chat-a");
			if (cellBrowser === undefined) throw new Error("the cell opened no browser");

			r.runtime.continueProfileSession("chat-a", "chat-a2");
			await r.runtime.endProfileSession("chat-a");
			expect([...cellBrowser.openers.values()].map((opener) => ({ session: opener.session, cell: opener.cell }))).toEqual([{ session: "chat-a2", cell: true }]);

			const read = await r.call("browser_run", { code: `await browser.tab("c").url()` }, CHAT_A2);
			expect(textOf(read)).toContain(url);
			const closed = await r.call("browser_run", { code: `await browser.close({ name: "c" }); 0` }, CHAT_A2);
			expect(closed.isError).toBeFalsy();
			expect(cellBrowser.closed).toBe(true);
			expect(r.runtime.codeSeam().browsersOf("chat-a2")).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a successor that already runs cells of its own leaves the continued chat's cell hold with that chat, and its end lets it go",
		async () => {
			const r = await rig();
			const url = r.fixture.url("/page2");
			expect((await r.call("browser_run", { code: `await browser.open({ name: "c", url: ${JSON.stringify(url)} }); 0` }, CHAT_A)).isError).toBeFalsy();
			expect((await r.call("browser_run", { code: `await browser.open({ name: "own", url: ${JSON.stringify(url)} }); 0` }, CHAT_A2)).isError).toBeFalsy();
			const [previousCell] = r.runtime.codeSeam().browsersOf("chat-a");
			if (previousCell === undefined) throw new Error("the cell opened no browser");

			r.runtime.continueProfileSession("chat-a", "chat-a2");
			expect([...previousCell.openers.values()].filter((opener) => opener.cell).map((opener) => opener.session)).toEqual(["chat-a"]);
			await r.runtime.endProfileSession("chat-a");
			expect([...previousCell.openers.values()].filter((opener) => opener.cell)).toEqual([]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a task's claim on new tabs ends where its seat went: after a merge the successor adopts no stray tab, and another chat's claim takes the next one",
		async () => {
			const r = await rig();
			const { browserId } = await openShared(r, r.fixture.url("/page2"));
			stateOf(await r.call("browser_open", { profile: "shared-a", create: true }, CHAT_A2));
			await joinShared(r, browserId);
			const driver = driverOf(r, browserId);
			const releaseA = driver.seat("chat-a").claimNewTabs();
			r.runtime.continueProfileSession("chat-a", "chat-a2");
			releaseA();

			const releaseB = driver.seat("chat-b").claimNewTabs();
			const strayUrl = r.fixture.url("/signup");
			const stray = await createBareTarget(driver.cdpEndpoint(), strayUrl);
			try {
				await waitUntil("the opener-less tab joins the one chat claiming new tabs", async () => stateOf(await r.call("browser_state", { browserId }, CHAT_B)), (state) => state.tabs.some((tab) => tab.url === strayUrl));
				const successor = stateOf(await r.call("browser_state", { browserId }, CHAT_A2));
				expect(successor.tabs.some((tab) => tab.url === strayUrl)).toBe(false);
			} finally {
				releaseB();
				stray.close();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a chat that left has no seat: its View is refused, a page loading in the browser does not bring one back",
		async () => {
			const r = await rig();
			const { browserId } = await openShared(r, r.fixture.url("/page2"));
			await joinShared(r, browserId, { url: r.fixture.url("/opener") });
			await r.runtime.endProfileSession("chat-b");

			expect(await failureCode(() => r.runtime.liveState(browserId, "chat-b"))).toBe("no_seat");
			expect(await failureCode(async () => r.runtime.watchFrames(browserId, "chat-b", () => undefined))).toBe("no_seat");
			await acting(r, CHAT_A, browserId, [{ kind: "navigate", url: r.fixture.url("/signup") }]);
			expect(await failureCode(() => r.runtime.liveState(browserId, "chat-b"))).toBe("no_seat");
			expect(await failureCode(() => r.runtime.input(browserId, "chat-b", [{ kind: "mouse", type: "move", x: 1, y: 1 }]))).toBe("no_seat");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a cell letting go of its last tab leaves the tabs its chat opened with browser_open",
		async () => {
			const r = await rig();
			const url = r.fixture.url("/page2");
			const { browserId, tabA } = await openShared(r, url);
			const cell = await r.call("browser_run", { code: `await browser.open({ name: "c", profile: "shared-a", url: ${JSON.stringify(r.fixture.url("/signup"))} }); await browser.close({ name: "c" }); 0` }, CHAT_A);
			expect(cell.isError).toBeFalsy();

			const after = stateOf(await r.call("browser_state", { browserId }, CHAT_A));
			expect(tabIds(after)).toEqual([tabA.id]);
			expect(after.url).toBe(url);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a post waiting for confirmation is cancelled when the chat that prepared it leaves",
		async () => {
			const r = await rig();
			const site = startPublishFixture();
			try {
				const { browserId } = await openShared(r, r.fixture.url("/page2"));
				await joinShared(r, browserId, { url: site.url("/login") });
				const recipe: PublishRecipe = { origin: site.origin, composeUrl: site.url("/compose?v=stay"), signedIn: "#me", fields: [{ selector: "#text", value: "hello" }], submit: "#post", receipt: { path: "/alice/status/{digits}" } };
				const parked = await r.runtime.publish(browserId, recipe, "post", undefined, undefined, undefined, "chat-b");
				if (!("publishId" in parked)) throw new Error("the post was not parked");
				expect(parked.status).toBe("awaiting-confirmation");

				await r.runtime.endProfileSession("chat-b");
				const settled = await r.runtime.waitPublish(browserId, parked.publishId, 1_000);
				expect(settled.status).toBe("cancelled");
			} finally {
				await site.stop();
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

const PYTHON_DIR = fileURLToPath(new URL("../python/", import.meta.url));
const FAKE_WORKER = fileURLToPath(new URL("./fake-worker/", import.meta.url));
const PYTHON = process.env.DIM_BROWSER_PYTHON?.trim() || join(PYTHON_DIR, ".venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
const describeTasks = chromePath === undefined || !existsSync(PYTHON) ? describe.skip : describe;

describeTasks("a task's tabs on a shared saved-profile browser", () => {
	const ENV_KEYS = ["DIM_BROWSER_PYTHON", "PYTHONPATH", "PYTHONDONTWRITEBYTECODE"] as const;
	const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
	beforeAll(() => {
		for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
		process.env.DIM_BROWSER_PYTHON = PYTHON;
		process.env.PYTHONPATH = FAKE_WORKER;
		process.env.PYTHONDONTWRITEBYTECODE = "1";
	});
	afterAll(() => {
		for (const key of ENV_KEYS) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
	});

	test(
		"a tab the task opens is its chat's, even while the other chat resizes its View",
		async () => {
			const r = await rig();
			const { browserId, tabA } = await openShared(r, r.fixture.url("/page2"));
			await joinShared(r, browserId, { url: r.fixture.url("/opener") });
			const tabsOfB = tabIds(stateOf(await r.call("browser_state", { browserId }, CHAT_B)));
			const taskUrl = r.fixture.url("/signup");
			await r.runtime.startTask(browserId, { task: JSON.stringify({ openTab: taskUrl, hold: true }) }, undefined, "chat-a");
			try {
				await r.runtime.resize(browserId, { width: 640, height: 480 }, 1, "chat-b");
				const asA = await waitUntil("the task's tab joins its chat", async () => stateOf(await r.call("browser_state", { browserId }, CHAT_A)), (state) => state.tabs.some((tab) => tab.url === taskUrl));
				expect(asA.tabs.map((tab) => tab.id)).toContain(tabA.id);
				expect(tabIds(stateOf(await r.call("browser_state", { browserId }, CHAT_B)))).toEqual(tabsOfB);
			} finally {
				await r.runtime.cancelTask(browserId);
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
