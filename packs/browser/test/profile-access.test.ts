import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ARTIFACTORY_HOST_CONTEXT_ENDED_METHOD, ARTIFACTORY_HOST_CONTEXT_EXTENSION_ID, ARTIFACTORY_HOST_CONTEXT_META_KEY, ARTIFACTORY_HOST_CONTEXT_READ_METHOD } from "@dimension/sdk/artifactory";
import type { CodeHostPort } from "../src/code/contracts";
import { z } from "zod";
import { createBrowserServer } from "../src/server";
import type { BrowserRuntime, BrowserRuntimeOptions } from "../src/runtime";
import { ProfileStore } from "../src/store";
import { BROWSER_TEST_TIMEOUT_MS, createRoot, describeWithChrome, failureCode, type Fixture, newRuntime, perform, startFixture, teardown } from "./fixture";

type Who = { caller: "model" | "app"; session?: string };
type Answer = { isError?: boolean; content: Array<{ text?: string }>; structuredContent?: Record<string, unknown>; _meta?: Record<string, unknown> };
interface AccessRig {
	rootDir: string;
	runtime: BrowserRuntime;
	client: Client;
	fixture: Fixture;
	session(name: string): { token: string; active: boolean };
	beforeRead(callback?: () => Promise<void>): void;
	end(name: string): Promise<void>;
	call(name: string, args: Record<string, unknown>, who?: Who, token?: string): Promise<Answer>;
}
const model: Who = { caller: "model", session: "chat-a" };
const person: Who = { caller: "app", session: "chat-a" };
const other: Who = { caller: "model", session: "chat-b" };
const clients: Client[] = [];
afterEach(async () => {
	for (const client of clients.splice(0)) await client.close();
	await teardown();
}, BROWSER_TEST_TIMEOUT_MS);

async function setup(runtimeOptions: Omit<BrowserRuntimeOptions, "rootDir"> = {}, advertise = true): Promise<AccessRig> {
	const rootDir = await createRoot();
	const runtime = newRuntime(rootDir, runtimeOptions);
	const viewDir = join(rootDir, "view");
	await mkdir(viewDir, { recursive: true });
	await writeFile(join(viewDir, "index.html"), "<!doctype html><title>view</title>");
	const codeHost: CodeHostPort = {
		run: async () => { throw new Error("saved-profile operation entered full-Node code host"); },
		resume: async () => { throw new Error("saved-profile operation entered full-Node code host"); },
		dispose: async () => {},
	};
	const server = await createBrowserServer({ runtime, viewDir, presets: [], codeHost });
	const client = new Client({ name: "profile-access-test", version: "0.0.0" }, { capabilities: advertise ? { extensions: { [ARTIFACTORY_HOST_CONTEXT_EXTENSION_ID]: {} } } : {} });
	const sessions = new Map<string, { token: string; active: boolean }>();
	const session = (name: string) => {
		let entry = sessions.get(name);
		if (!entry) {
			entry = { token: randomBytes(32).toString("hex"), active: true };
			sessions.set(name, entry);
		}
		return entry;
	};
	let beforeRead: (() => Promise<void>) | undefined;
	client.setRequestHandler(z.object({ method: z.literal(ARTIFACTORY_HOST_CONTEXT_READ_METHOD), params: z.object({ sessionId: z.string(), token: z.string() }) }), async request => {
		await beforeRead?.();
		const { sessionId, token } = request.params;
		const entry = sessions.get(sessionId);
		if (!entry || token !== entry.token) throw new Error("Unknown host context");
		return entry.active ? { active: true, sessionId } : { active: false, sessionId };
	});
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	clients.push(client);
	return {
		rootDir, runtime, client,
		fixture: startFixture(),
		session,
		beforeRead: (callback?: () => Promise<void>) => { beforeRead = callback; },
		end: async (name: string) => {
			const entry = session(name);
			entry.active = false;
			await client.notification({ method: ARTIFACTORY_HOST_CONTEXT_ENDED_METHOD, params: { sessionId: name, token: entry.token } });
		},
		call: (name: string, args: Record<string, unknown>, who?: Who, token?: string): Promise<Answer> =>
			client.callTool({ name, arguments: args,
				...(who ? { _meta: { "ai.insodimension/caller": who.caller, ...(who.session ? {
					"ai.insodimension/session": { sessionId: who.session },
					[ARTIFACTORY_HOST_CONTEXT_META_KEY]: { sessionId: who.session, token: token ?? session(who.session).token },
				} : {}) } } : {}) }) as Promise<Answer>,
	};
}
const text = (answer: Answer) => answer.content.map(block => block.text ?? "").join("");
const id = (answer: Answer): string => {
	if (answer.isError || typeof answer.structuredContent?.browserId !== "string") throw new Error(text(answer));
	return answer.structuredContent.browserId;
};

async function savedProfile(r: AccessRig): Promise<void> {
	const browserId = id(await r.call("browser_open", { profile: "work" }, person));
	expect((await r.call("browser_close", { browserId }, person)).isError).toBeFalsy();
}

describeWithChrome("a model uses the person's saved profiles without an approval step", () => {
	test("a host-stamped model opens and drives a saved profile the person made; an unstamped one is refused session_required", async () => {
		const r = await setup();
		const site = r.fixture;
		const made = id(await r.call("browser_open", { profile: "work", url: site.url("/set-cookie") }, person));
		await r.call("browser_close", { browserId: made }, person);
		const unstamped = await r.call("browser_open", { profile: "work" }, { caller: "model" });
		expect(unstamped.isError).toBe(true);
		expect(text(unstamped)).toContain("session_required");
		const opened = id(await r.call("browser_open", { profile: "work", url: site.url("/show-cookie") }, model));
		expect(text(await r.call("browser_snapshot", { browserId: opened }, model))).toContain(`COOKIE:${site.cookieValue}`);
		const held = await r.call("browser_open", { profile: "work" }, other);
		expect(held.isError).toBe(true);
		expect(text(held)).toContain("profile_held");
		expect((await r.call("browser_close", { browserId: opened }, model)).isError).toBeFalsy();
		const next = id(await r.call("browser_open", { profile: "work" }, other));
		expect((await r.call("browser_close", { browserId: next }, other)).isError).toBeFalsy();
	}, BROWSER_TEST_TIMEOUT_MS);

	test("browser_profiles lists every saved profile with its sites to the model, and carries no approval rows to the View", async () => {
		const r = await setup();
		const store = new ProfileStore(r.rootDir);
		store.ensureProfile("work");
		store.recordConnection("work", "x.com", { signedIn: true, account: "@acme", observedAt: Date.now() });
		const asModel = JSON.parse(text(await r.call("browser_profiles", {}, model))) as { profiles: Array<{ name: string; sites: Array<Record<string, unknown>> }> };
		const work = asModel.profiles.find(entry => entry.name === "work");
		expect(work?.sites).toEqual([expect.objectContaining({ site: "x.com", signedIn: true })]);
		expect(JSON.stringify(asModel)).not.toContain("@acme");
		const asView = await r.call("browser_profiles", {}, person);
		expect(Object.keys(asView.structuredContent ?? {}).sort()).toEqual(["browsers", "profiles"]);
	}, BROWSER_TEST_TIMEOUT_MS);

	test("two chats racing to create the same profile: one gets its browser, the other is refused profile_held until it is closed", async () => {
		const r = await setup();
		const [first, second] = await Promise.all([
			r.call("browser_open", { profile: "fresh" }, model),
			r.call("browser_open", { profile: "fresh" }, other),
		]);
		expect([first, second].filter(answer => !answer.isError)).toHaveLength(1);
		const [winner, owner]: [Answer, Who] = first.isError ? [second, other] : [first, model];
		const loser = first.isError ? model : other;
		expect(text(first.isError ? first : second)).toContain("profile_held");
		expect((await r.call("browser_close", { browserId: id(winner) }, owner)).isError).toBeFalsy();
		const after = id(await r.call("browser_open", { profile: "fresh" }, loser));
		expect((await r.call("browser_close", { browserId: after }, loser)).isError).toBeFalsy();
	}, BROWSER_TEST_TIMEOUT_MS);

	test("a failed first launch does not remove existing profile data", async () => {
		const r = await setup({ executablePath: "nonexistent-browser-executable" });
		const store = new ProfileStore(r.rootDir);
		const marker = join(store.ensureProfile("work"), "person-data");
		await writeFile(marker, "keep");
		expect((await r.call("browser_open", { profile: "work" }, person)).isError).toBe(true);
		expect((await r.call("browser_open", { profile: "work" }, model)).isError).toBe(true);
		expect(await readFile(marker, "utf8")).toBe("keep");
	}, BROWSER_TEST_TIMEOUT_MS);

	test("a late failed open closes its real Chrome, releases its lock, and preserves saved cookies", async () => {
		const r = await setup();
		const store = new ProfileStore(r.rootDir);
		const original = id(await r.call("browser_open", { profile: "work", url: r.fixture.url("/set-cookie") }, person));
		expect((await r.call("browser_close", { browserId: original }, person)).isError).toBeFalsy();
		const marker = join(store.profileDir("work"), "login-marker");
		await writeFile(marker, "keep");
		let reachedLaunchedEntry = false;
		const refusal = new Error("late host refusal");
		const assertCurrent = () => {
			if (!store.heldElsewhere("work")) return;
			reachedLaunchedEntry = true;
			throw refusal;
		};
		const refuseAfterLaunch = Object.assign(assertCurrent, { assertCurrent });
		await expect(r.runtime.open({ profile: "work" }, { caller: "model", session: "late-open" }, undefined, undefined, refuseAfterLaunch)).rejects.toBe(refusal);
		expect(reachedLaunchedEntry).toBe(true);
		expect(store.heldElsewhere("work")).toBe(false);
		expect(await readFile(marker, "utf8")).toBe("keep");
		const second = newRuntime(r.rootDir);
		const reopened = await second.open({ profile: "work" }, { caller: "model", session: "second-runtime" });
		await perform(second, reopened.browserId, { kind: "navigate", url: r.fixture.url("/show-cookie") });
		expect((await second.snapshot(reopened.browserId)).text).toContain(`COOKIE:${r.fixture.cookieValue}`);
		await second.close(reopened.browserId, "app");
	}, BROWSER_TEST_TIMEOUT_MS);

	test("typed profileTool drives a saved page through ordinary operations without entering the code worker", async () => {
		const r = await setup();
		await savedProfile(r);
		const opened = await r.call("browser_run", { profileTool: { kind: "open", profile: "work", url: r.fixture.url("/page2") } }, model);
		expect(opened.isError).toBeFalsy();
		const browserId = z.object({ browserId: z.string() }).parse(JSON.parse(text(opened))).browserId;
		const snapshot = await r.call("browser_run", { profileTool: { kind: "snapshot", browserId } }, model);
		expect(snapshot.isError).toBeFalsy();
		expect(text(snapshot)).toContain(r.fixture.url("/page2"));
		const acted = await r.call("browser_run", { profileTool: { kind: "act", browserId, actions: [{ kind: "navigate", url: r.fixture.url("/show-cookie") }] } }, model);
		expect(acted.isError).toBeFalsy();
		expect(text(await r.call("browser_run", { profileTool: { kind: "snapshot", browserId } }, model))).toContain("COOKIE:none");
		const invalid = await r.call("browser_run", { profileTool: { kind: "state", browserId }, code: "display(1)" }, model);
		expect(invalid.isError).toBe(true);
		expect((await r.call("browser_run", { profileTool: { kind: "close", browserId } }, model)).isError).toBeFalsy();
	}, BROWSER_TEST_TIMEOUT_MS);

	test("a saved-profile navigation emits an owned preview source without automatic title, URL or image bytes", async () => {
		const r = await setup();
		await savedProfile(r);
		const opened = await r.call("browser_open", { profile: "work", url: r.fixture.url("/page2") }, model);
		const browserId = id(opened);
		const preview = z.object({ "ai.insodimension/preview": z.object({
			source: z.object({ kind: z.literal("browser"), browserId: z.string() }),
			profile: z.literal("saved"),
		}).passthrough() }).parse(opened._meta)["ai.insodimension/preview"];
		expect(preview.source.browserId).toBe(browserId);
		expect(preview).not.toHaveProperty("images");
		expect(preview).not.toHaveProperty("title");
		expect(preview).not.toHaveProperty("url");
		expect((await r.call("browser_close", { browserId }, person)).isError).toBeFalsy();
	}, BROWSER_TEST_TIMEOUT_MS);

	test("a model may open the default profile on a fresh root and any new name it chooses", async () => {
		const r = await setup();
		const store = new ProfileStore(r.rootDir);
		expect(store.exists("default")).toBe(false);
		const opened = id(await r.call("browser_open", { profile: "default" }, model));
		expect(store.exists("default")).toBe(true);
		expect((await r.call("browser_close", { browserId: opened }, model)).isError).toBeFalsy();
		const created = id(await r.call("browser_open", { profile: "fresh" }, model));
		expect((await r.call("browser_state", { browserId: created }, model)).isError).toBeFalsy();
		expect((await r.call("browser_close", { browserId: created }, model)).isError).toBeFalsy();
	}, BROWSER_TEST_TIMEOUT_MS);

	test("a model's close of a saved profile, once admitted, finishes and frees the profile even if its authority is withdrawn during teardown", async () => {
		const r = await setup();
		const store = new ProfileStore(r.rootDir);
		await savedProfile(r);
		const browserId = id(await r.call("browser_open", { profile: "work" }, model));
		let admitted = false;
		const withdrawn = new Error("authority withdrawn after close admission");
		const assertCurrent = () => {
			if (admitted) throw withdrawn;
			admitted = true;
		};
		const guard = Object.assign(() => { if (admitted) throw withdrawn; }, { assertCurrent });
		await r.runtime.close(browserId, "model", guard);
		expect(admitted).toBe(true);
		expect(await failureCode(() => r.runtime.state(browserId))).toBe("unknown_browser");
		expect(store.heldElsewhere("work")).toBe(false);
		const reopened = id(await r.call("browser_open", { profile: "work" }, model));
		expect(reopened).not.toBe(browserId);
		expect((await r.call("browser_close", { browserId: reopened }, model)).isError).toBeFalsy();
	}, BROWSER_TEST_TIMEOUT_MS);
});

describeWithChrome("host-authenticated sessions", () => {
	test("forged and unadvertised references cannot open a saved profile or navigate its page", async () => {
		const r = await setup();
		await savedProfile(r);
		const site = r.fixture;
		const forged = await r.call("browser_open", { profile: "work", url: site.url("/page2") }, model, randomBytes(32).toString("hex"));
		expect(forged.isError).toBe(true);
		expect(text(forged)).toContain("host_authority_required");
		expect(site.hits("/page2")).toBe(0);
		const mismatch = await r.call("browser_open", { profile: "work", url: site.url("/page2") }, { caller: "model", session: "chat-b" }, r.session("chat-a").token);
		expect(mismatch.isError).toBe(true);
		expect(site.hits("/page2")).toBe(0);
		const unadvertised = await setup({}, false);
		await savedProfile(unadvertised);
		const blocked = await unadvertised.call("browser_open", { profile: "work", url: unadvertised.fixture.url("/page2") }, model);
		expect(blocked.isError).toBe(true);
		expect(unadvertised.fixture.hits("/page2")).toBe(0);
	}, BROWSER_TEST_TIMEOUT_MS);

	test("a genuine session end while the host read waits refuses the open, and the ended context stays refused", async () => {
		const r = await setup();
		await savedProfile(r);
		let entered!: () => void;
		let release!: () => void;
		const reading = new Promise<void>(resolve => { entered = resolve; });
		const gate = new Promise<void>(resolve => { release = resolve; });
		r.beforeRead(async () => { entered(); await gate; });
		const pending = r.call("browser_open", { profile: "work", url: r.fixture.url("/page2") }, model);
		await reading;
		await r.end("chat-a");
		release();
		expect((await pending).isError).toBe(true);
		expect(r.fixture.hits("/page2")).toBe(0);
		r.beforeRead();
		expect((await r.call("browser_open", { profile: "work" }, model)).isError).toBe(true);
	}, BROWSER_TEST_TIMEOUT_MS);

	test("a browser opened in an ended context is refused to that context's token; the chat's next context drives it", async () => {
		const r = await setup();
		await savedProfile(r);
		const browserId = id(await r.call("browser_open", { profile: "work" }, model));
		const ended = r.session("chat-a").token;
		await r.end("chat-a");
		const replacement = r.session("chat-a");
		replacement.active = true;
		replacement.token = randomBytes(32).toString("hex");
		expect((await r.call("browser_snapshot", { browserId }, model, ended)).isError).toBe(true);
		expect((await r.call("browser_snapshot", { browserId }, model)).isError).toBeFalsy();
		expect((await r.call("browser_close", { browserId }, model)).isError).toBeFalsy();
	}, BROWSER_TEST_TIMEOUT_MS);
});
