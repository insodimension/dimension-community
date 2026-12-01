import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type CallToolResult, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { EffectGuard } from "../src/contracts";
import { checkNewProfile } from "../src/profile-meta";
import type { BrowserRuntime } from "../src/runtime";
import { createBrowserServer } from "../src/server";
import { BrowserRuntimeError, ProfileStore } from "../src/store";
import { BROWSER_TEST_TIMEOUT_MS, createRoot, describeWithChrome, failureCode, newRuntime, teardown } from "./fixture";

const CALLER = "ai.insodimension/caller";
const clients: Client[] = [];
const HANDLE_PROFILE = "traction-x-gamer4life2k24";
const CHAT = { caller: "model", session: "chat" } as const;

afterEach(async () => {
	for (const client of clients.splice(0)) await client.close().catch(() => undefined);
	await teardown();
});

async function launchless(): Promise<{ runtime: BrowserRuntime; rootDir: string }> {
	const rootDir = await createRoot();
	return { runtime: newRuntime(rootDir, { executablePath: join(rootDir, "no-such-chrome") }), rootDir };
}

async function refusal(work: () => Promise<unknown>): Promise<{ code: string; message: string }> {
	try {
		await work();
	} catch (error) {
		return error instanceof BrowserRuntimeError ? { code: error.code, message: error.message } : { code: "launch_failed", message: String(error) };
	}
	throw new Error("expected the call to be refused, but it resolved");
}

async function folders(rootDir: string): Promise<string[]> {
	return (await readdir(join(rootDir, "profiles"))).sort();
}

async function connect(runtime: BrowserRuntime, rootDir: string): Promise<Client> {
	const viewDir = join(rootDir, "view");
	await mkdir(viewDir, { recursive: true });
	await writeFile(join(viewDir, "index.html"), "<!doctype html><title>view</title>");
	const server = await createBrowserServer({ runtime, viewDir, presets: [] });
	const client = new Client({ name: "profile-unknown-test", version: "0.0.0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	clients.push(client);
	return client;
}

const callAs = async (client: Client, caller: "model" | "app", name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
	CallToolResultSchema.parse(await client.callTool({ name, arguments: args, _meta: { [CALLER]: caller } }));

const textOf = (result: CallToolResult): string => result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

const ticks = async (count: number): Promise<void> => {
	for (let tick = 0; tick < count; tick += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

test("a name that is no saved profile is refused with the saved ones and creates nothing; create: true makes it, and create: false is the same as leaving it out", async () => {
	const { runtime, rootDir } = await launchless();
	await runtime.addProfile({ name: "Personal" }, "app");
	for (const create of [undefined, false]) {
		const refused = await refusal(() => runtime.open({ profile: "work", ...(create === undefined ? {} : { create }) }, CHAT));
		expect({ create, code: refused.code }).toEqual({ create, code: "profile_unknown" });
		expect(refused.message).toContain("personal");
		expect(refused.message).toContain("create: true");
	}
	expect(await folders(rootDir)).toEqual(["personal"]);
	expect((await refusal(() => runtime.open({ profile: "work", create: true }, CHAT))).code).toBe("launch_failed");
	expect(await folders(rootDir)).toEqual(["personal", "work"]);
});

test("create without a profile is refused, and the person's Default opens without create", async () => {
	const { runtime, rootDir } = await launchless();
	expect((await refusal(() => runtime.open({ create: true }, CHAT))).code).toBe("bad_profile");
	expect((await refusal(() => runtime.open({ profile: "default" }, { caller: "app", session: "chat" }))).code).toBe("launch_failed");
	expect(await folders(rootDir)).toEqual(["default"]);
});

test("a profile named after a handle that mixes letters and digits is made with create, and opens once it exists, from every door", async () => {
	const { runtime, rootDir } = await launchless();
	expect((await refusal(() => runtime.open({ profile: HANDLE_PROFILE, create: true }, CHAT))).code).toBe("launch_failed");
	expect(await folders(rootDir)).toEqual([HANDLE_PROFILE]);
	expect((await refusal(() => runtime.open({ profile: HANDLE_PROFILE }, CHAT))).code).toBe("launch_failed");
	expect(runtime.codeSeam().resolveProfile(HANDLE_PROFILE)).toBe(HANDLE_PROFILE);
	const client = await connect(runtime, rootDir);
	for (const name of ["browser_view", "browser_open"]) {
		const text = textOf(await callAs(client, "model", name, { profile: HANDLE_PROFILE }));
		expect({ name, refusedAsUnknown: text.includes("no saved profile"), refusedAsId: text.includes("looks like an id") }).toEqual({ name, refusedAsUnknown: false, refusedAsId: false });
	}
	expect(checkNewProfile("user123abc456def", [])).toEqual({ ok: true, slug: "user123abc456def", label: "user123abc456def" });
});

test("browser_view and browser_open refuse an unknown profile through the real server; browser_view takes create, and create: false never counts as one", async () => {
	const { runtime, rootDir } = await launchless();
	await runtime.addProfile({ name: "Personal" }, "app");
	const client = await connect(runtime, rootDir);
	for (const name of ["browser_view", "browser_open"]) {
		for (const create of [undefined, false]) {
			const unknown = await callAs(client, "model", name, { profile: "epic", ...(create === undefined ? {} : { create }) });
			expect(unknown.isError).toBe(true);
			expect(textOf(unknown)).toContain("no saved profile is named \"epic\"");
			expect(textOf(unknown)).toContain("personal");
		}
	}
	expect(await folders(rootDir)).toEqual(["personal"]);
	const created = await callAs(client, "model", "browser_view", { profile: "epic", create: true });
	expect(textOf(created)).not.toContain("no saved profile");
	expect(await folders(rootDir)).toEqual(["epic", "personal"]);
	expect(textOf(await callAs(client, "model", "browser_view", { browserId: "x".repeat(32), create: true }))).toContain("pass it alone, without profile, create");
	expect(textOf(await callAs(client, "model", "browser_view", { browserId: "x".repeat(32), create: false }))).not.toContain("pass it alone");
});

test("a browser_run cell's profile goes through the same resolver: an unknown name is refused, not created", async () => {
	const { runtime, rootDir } = await launchless();
	expect(await failureCode(async () => runtime.codeSeam().resolveProfile("epic"))).toBe("profile_unknown");
	expect(await folders(rootDir)).toEqual([]);
});

test("only the person removes a profile: a model is never offered browser_profile_remove and the runtime refuses it", async () => {
	const { runtime, rootDir } = await launchless();
	await runtime.addProfile({ name: "Stray" }, "app");
	const client = await connect(runtime, rootDir);
	const tool = (await client.listTools()).tools.find((listed) => listed.name === "browser_profile_remove");
	expect((tool?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility).toEqual(["app"]);
	for (const caller of ["model", undefined] as const) {
		expect(await failureCode(() => runtime.removeProfile("stray", caller))).toBe("human_only");
	}
	expect(textOf(await callAs(client, "model", "browser_profile_remove", { profile: "stray" }))).toContain("only the person in the View");
	expect(await folders(rootDir)).toEqual(["stray"]);
});

test("the person removes a stray, an id-shaped one and one seen signed in; Default, one in use and an unknown name are refused; nothing is left behind", async () => {
	const { runtime, rootDir } = await launchless();
	const client = await connect(runtime, rootDir);
	const store = new ProfileStore(rootDir);
	const idShaped = "ab3de5fg7hj9kl1mn3pq5rs7tu9vw1xy";
	await runtime.addProfile({ name: "Stray" }, "app");
	await mkdir(store.userDataDir(idShaped), { recursive: true });
	await runtime.addProfile({ name: "Work" }, "app");
	store.recordConnection("work", "mail.example.com", { signedIn: true, observedAt: Date.now() });
	await runtime.addProfile({ name: "Busy" }, "app");
	const busyLock = new ProfileStore(rootDir).acquireLock("busy");
	store.ensureProfile("default");

	expect((await callAs(client, "app", "browser_profile_remove", { profile: "Stray" })).structuredContent).toEqual({ removed: "stray" });
	expect(await runtime.removeProfile(idShaped, "app")).toEqual({ removed: idShaped });
	expect(await runtime.removeProfile("work", "app")).toEqual({ removed: "work" });
	expect(await failureCode(() => runtime.removeProfile("busy", "app"))).toBe("profile_in_use");
	expect(await failureCode(() => runtime.removeProfile("default", "app"))).toBe("profile_kept");
	expect(await failureCode(() => runtime.removeProfile("nothing-here", "app"))).toBe("profile_unknown");
	store.releaseLock(busyLock);
	expect(await folders(rootDir)).toEqual(["busy", "default"]);
	expect((await runtime.profileList()).map((profile) => profile.name)).toEqual(["busy", "default"]);
});

test("a removed profile's leftover folder is deleted at the next start, and never listed meanwhile", async () => {
	const rootDir = await createRoot();
	const store = new ProfileStore(rootDir);
	await mkdir(join(store.profilesRoot, ".removing-old-0a1b2c", "chrome"), { recursive: true });
	expect(store.list()).toEqual([]);
	newRuntime(rootDir, { executablePath: join(rootDir, "no-such-chrome") });
	expect(await folders(rootDir)).toEqual([]);
});

test("an open and a removal of one profile, run together again and again, never leave an empty profile in its place", async () => {
	const { runtime, rootDir } = await launchless();
	const store = new ProfileStore(rootDir);
	const outcomes = new Set<string>();
	for (let round = 0; round < 48; round += 1) {
		if (!store.exists("spare")) await runtime.addProfile({ name: "Spare" }, "app");
		const openDelay = round % 4;
		const removeDelay = Math.floor(round / 4) % 4;
		const guard: EffectGuard = Object.assign(async () => ticks(openDelay), { assertCurrent: () => undefined });
		const [opened, removed] = await Promise.allSettled([
			runtime.open({ profile: "spare" }, CHAT, undefined, undefined, guard),
			ticks(removeDelay).then(() => runtime.removeProfile("spare", "app")),
		]);
		const openCode = opened.status === "rejected" ? (opened.reason instanceof BrowserRuntimeError ? opened.reason.code : "launch_failed") : "opened";
		const removedUnderOpen = opened.status === "rejected" && String(opened.reason?.message).includes("no longer exists");
		const removeCode = removed.status === "fulfilled" ? "removed" : (removed.reason as BrowserRuntimeError).code;
		outcomes.add(`${openCode}${removedUnderOpen ? " after it resolved" : ""}/${removeCode}`);
		expect({ round, removeCode }).toEqual({ round, removeCode: removeCode === "removed" ? "removed" : "profile_in_use" });
		expect({ round, openCode }).toEqual({ round, openCode: openCode === "profile_unknown" ? "profile_unknown" : "launch_failed" });
		expect({ round, left: store.exists("spare") }).toEqual({ round, left: removeCode !== "removed" });
		expect({ round, tombstones: (await folders(rootDir)).filter((name) => name.startsWith(".")) }).toEqual({ round, tombstones: [] });
	}
	expect([...outcomes]).toEqual(expect.arrayContaining(["profile_unknown after it resolved/removed", "profile_unknown/removed", "launch_failed/removed"]));
});

describeWithChrome("a browserId passed as profile", () => {
	test("is refused in any case, even with create, while open and after the chat closed it, and never becomes a profile", async () => {
		const rootDir = await createRoot();
		const runtime = newRuntime(rootDir);
		const { browserId } = await runtime.open({}, CHAT);
		const asProfiles = [browserId, browserId.toLowerCase(), ` ${browserId} `];
		for (const asProfile of asProfiles) expect(await failureCode(() => runtime.open({ profile: asProfile, create: true }, CHAT))).toBe("profile_is_browser_id");
		await runtime.close(browserId, "model", undefined, CHAT);
		for (const asProfile of asProfiles) expect(await failureCode(() => runtime.open({ profile: asProfile, create: true }, CHAT))).toBe("profile_is_browser_id");
		expect(await folders(rootDir)).toEqual([]);
	}, BROWSER_TEST_TIMEOUT_MS);
});
