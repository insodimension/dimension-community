import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type CallToolResult, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { looksLikeId } from "../src/profile-name";
import type { BrowserRuntime } from "../src/runtime";
import { createBrowserServer } from "../src/server";
import { BrowserRuntimeError, ProfileStore } from "../src/store";
import { BROWSER_TEST_TIMEOUT_MS, createRoot, describeWithChrome, failureCode, newRuntime, teardown } from "./fixture";

const CALLER = "ai.insodimension/caller";
const clients: Client[] = [];
const BROWSER_ID_SHAPED = "Ab3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY";
const SESSION_ID_SHAPED = "01m1y4p5hz5asbhbyjds9ec0bm";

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

const asModel = async (client: Client, name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
	CallToolResultSchema.parse(await client.callTool({ name, arguments: args, _meta: { [CALLER]: "model" } }));

const textOf = (result: CallToolResult): string => result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

test("ids are told from names: a browserId, a session id and a hex token look like ids; names people pick do not", () => {
	for (const id of [BROWSER_ID_SHAPED, BROWSER_ID_SHAPED.toLowerCase(), SESSION_ID_SHAPED, "9f86d081884c7d659a2feaa0c55ad015", "123e4567-e89b-12d3-a456-426614174000"]) expect({ id, looksLikeId: looksLikeId(id) }).toEqual({ id, looksLikeId: true });
	for (const name of ["work", "default", "traction-x-acme", "bench-codex", "client-acme-2026-marketing-team1", "reddit-1", "a".repeat(48), "Work Account"]) expect({ name, looksLikeId: looksLikeId(name) }).toEqual({ name, looksLikeId: false });
});

test("a name that is no saved profile is refused with the saved ones and creates nothing; create: true makes it", async () => {
	const { runtime, rootDir } = await launchless();
	await runtime.addProfile({ name: "Personal" }, "app");
	const refused = await refusal(() => runtime.open({ profile: "work" }, { caller: "model", session: "chat" }));
	expect(refused.code).toBe("profile_unknown");
	expect(refused.message).toContain("personal");
	expect(refused.message).toContain("create: true");
	expect(await folders(rootDir)).toEqual(["personal"]);
	expect((await refusal(() => runtime.open({ profile: "work", create: true }, { caller: "model", session: "chat" }))).code).toBe("launch_failed");
	expect(await folders(rootDir)).toEqual(["personal", "work"]);
});

test("create without a profile is refused, and the person's Default opens without create", async () => {
	const { runtime, rootDir } = await launchless();
	expect((await refusal(() => runtime.open({ create: true }, { caller: "model", session: "chat" }))).code).toBe("bad_profile");
	expect((await refusal(() => runtime.open({ profile: "default" }, { caller: "app", session: "chat" }))).code).toBe("launch_failed");
	expect(await folders(rootDir)).toEqual(["default"]);
});

test("an id-shaped name is refused even with create, pointing to browserId, and leaves no folder", async () => {
	const { runtime, rootDir } = await launchless();
	for (const id of [BROWSER_ID_SHAPED, BROWSER_ID_SHAPED.toLowerCase(), SESSION_ID_SHAPED]) {
		for (const create of [false, true]) {
			const refused = await refusal(() => runtime.open({ profile: id, create }, { caller: "model", session: "chat" }));
			expect({ id, create, code: refused.code }).toEqual({ id, create, code: "profile_is_id" });
			expect(refused.message).toContain("browserId");
		}
	}
	expect(await folders(rootDir)).toEqual([]);
});

test("browser_view and browser_open refuse an unknown profile through the real server; browser_view takes create", async () => {
	const { runtime, rootDir } = await launchless();
	await runtime.addProfile({ name: "Personal" }, "app");
	const client = await connect(runtime, rootDir);
	for (const name of ["browser_view", "browser_open"]) {
		const unknown = await asModel(client, name, { profile: "epic" });
		expect(unknown.isError).toBe(true);
		expect(textOf(unknown)).toContain("no saved profile is named \"epic\"");
		expect(textOf(unknown)).toContain("personal");
		const id = await asModel(client, name, { profile: BROWSER_ID_SHAPED, create: true });
		expect(textOf(id)).toContain("looks like an id");
	}
	expect(await folders(rootDir)).toEqual(["personal"]);
	const created = await asModel(client, "browser_view", { profile: "epic", create: true });
	expect(textOf(created)).not.toContain("no saved profile");
	expect(await folders(rootDir)).toEqual(["epic", "personal"]);
	const withId = await asModel(client, "browser_view", { browserId: "x".repeat(32), create: true });
	expect(textOf(withId)).toContain("pass it alone, without profile, create");
});

test("a browser_run cell's profile goes through the same resolver: an unknown name is refused, not created", async () => {
	const { runtime, rootDir } = await launchless();
	const seam = runtime.codeSeam();
	expect(await failureCode(async () => seam.resolveProfile("epic"))).toBe("profile_unknown");
	expect(await failureCode(async () => seam.resolveProfile(SESSION_ID_SHAPED))).toBe("profile_is_id");
	expect(await folders(rootDir)).toEqual([]);
});

test("browser_profile_remove deletes a stray profile, the id-shaped one the old bug made included, and nothing it should keep", async () => {
	const { runtime, rootDir } = await launchless();
	const client = await connect(runtime, rootDir);
	const store = new ProfileStore(rootDir);
	await runtime.addProfile({ name: "Stray" }, "app");
	await mkdir(store.userDataDir(BROWSER_ID_SHAPED.toLowerCase()), { recursive: true });
	await runtime.addProfile({ name: "Work" }, "app");
	store.recordConnection("work", "mail.example.com", { signedIn: true, observedAt: Date.now() });
	await runtime.addProfile({ name: "Busy" }, "app");
	const busyLock = new ProfileStore(rootDir).acquireLock("busy");
	store.ensureProfile("default");

	const removed = await asModel(client, "browser_profile_remove", { profile: "Stray" });
	expect(removed.structuredContent).toEqual({ removed: "stray" });
	expect(await runtime.removeProfile(BROWSER_ID_SHAPED)).toEqual({ removed: BROWSER_ID_SHAPED.toLowerCase() });
	expect(existsSync(store.profileDir("stray"))).toBe(false);

	expect(await failureCode(() => runtime.removeProfile("work"))).toBe("profile_signed_in");
	expect(await failureCode(() => runtime.removeProfile("busy"))).toBe("profile_in_use");
	expect(await failureCode(() => runtime.removeProfile("default"))).toBe("profile_kept");
	expect(await failureCode(() => runtime.removeProfile("nothing-here"))).toBe("profile_unknown");
	store.releaseLock(busyLock);
	expect(await folders(rootDir)).toEqual(["busy", "default", "work"]);
	expect((await runtime.profileList()).map((profile) => profile.name)).toEqual(["busy", "default", "work"]);
});

describeWithChrome("a browserId passed as profile", () => {
	test("is refused in any case, even with create, and never becomes a profile", async () => {
		const rootDir = await createRoot();
		const runtime = newRuntime(rootDir);
		const { browserId } = await runtime.open({}, { caller: "model", session: "chat" });
		for (const asProfile of [browserId, browserId.toLowerCase(), ` ${browserId} `]) {
			expect(await failureCode(() => runtime.open({ profile: asProfile, create: true }, { caller: "model", session: "chat" }))).toBe("profile_is_browser_id");
		}
		expect(await folders(rootDir)).toEqual([]);
	}, BROWSER_TEST_TIMEOUT_MS);
});
