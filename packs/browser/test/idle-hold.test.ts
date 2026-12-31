import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	ARTIFACTORY_HOST_CONTEXT_EXTENSION_ID,
	ARTIFACTORY_HOST_CONTEXT_META_KEY,
	ARTIFACTORY_HOST_CONTEXT_READ_METHOD,
} from "@dimension/sdk/artifactory";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { z } from "zod";
import type { BrowserRuntime } from "../src/runtime";
import { createBrowserServer } from "../src/server";
import { BROWSER_TEST_TIMEOUT_MS, createRoot, describeWithChrome, newRuntime, teardown, waitUntil } from "./fixture";

const VIEWPORT = { width: 640, height: 480 };
const IDLE_MS = 2_000;
const OUTLASTING_MS = IDLE_MS * 3;

const FORM = `<!doctype html><title>sign in</title>
<form action="/sent" method="get">
  <label for="email">Email</label><input id="email" name="email" type="text">
  <label for="secret">Password</label><input id="secret" name="secret" type="password">
</form>`;
const WRITE_BACK = `${FORM}<script>
for (const field of document.querySelectorAll("input")) field.addEventListener("input", () => { field.defaultValue = field.value; });
</script>`;

let site: Bun.Server<undefined>;
const clients: Client[] = [];

beforeAll(() => {
	site = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) =>
			new Response(new URL(request.url).pathname === "/write-back" ? WRITE_BACK : FORM, { headers: { "content-type": "text/html" } }),
	});
});

afterAll(async () => {
	await site.stop(true);
});

afterEach(async () => {
	for (const client of clients.splice(0)) await client.close();
	await teardown();
}, BROWSER_TEST_TIMEOUT_MS);

const address = (path: string) => `http://127.0.0.1:${site.port}${path}`;

async function openOn(runtime: BrowserRuntime, session: string, path: string): Promise<string> {
	const { browserId } = await runtime.open({ viewport: VIEWPORT }, { caller: "model", session });
	const loaded = await runtime.act(browserId, { kind: "navigate", url: address(path) }, "model", session);
	expect(loaded).toMatchObject({ status: "completed" });
	return browserId;
}

async function held(runtime: BrowserRuntime, session: string): Promise<number> {
	return (await runtime.openBrowsers(session)).length;
}

async function closed(runtime: BrowserRuntime, session: string): Promise<void> {
	await waitUntil(`the browser of ${session} to be closed`, () => held(runtime, session), (count) => count === 0, 20_000);
}

async function fill(runtime: BrowserRuntime, browserId: string, session: string, selector: string, text: string): Promise<void> {
	const done = await runtime.act(browserId, { kind: "type", selector, text }, "model", session);
	expect(done).toMatchObject({ status: "completed" });
}

describeWithChrome("an idle browser that someone still has a use for", () => {
	test.each([
		{ name: "a plain form", path: "/plain", leaveTheField: false },
		{ name: "a form that writes the value back as its default, with the field left", path: "/write-back", leaveTheField: true },
	])(
		"holding typed input on $name outlives the idle clock that closes an untouched one",
		async ({ path, leaveTheField }) => {
			const runtime = newRuntime(await createRoot(), { throwawayIdleMs: IDLE_MS });
			const typed = await openOn(runtime, "typed", path);
			await fill(runtime, typed, "typed", "#email", "person@example.com");
			if (leaveTheField) await runtime.act(typed, { kind: "click", selector: "label[for=secret]" }, "model", "typed");
			await openOn(runtime, "untouched", path);

			await closed(runtime, "untouched");
			await Bun.sleep(OUTLASTING_MS);

			expect(await held(runtime, "typed")).toBe(1);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"is closed at the upper bound, and its chat is told which fields were lost without what they held",
		async () => {
			const runtime = newRuntime(await createRoot(), { throwawayIdleMs: IDLE_MS, heldIdleMs: OUTLASTING_MS });
			const browserId = await openOn(runtime, "typed", "/plain");
			await fill(runtime, browserId, "typed", "#email", "person@example.com");
			await fill(runtime, browserId, "typed", "#secret", "hunter2-very-secret");

			await closed(runtime, "typed");

			const told = await runtime.state(browserId).then(
				() => "",
				(error: Error) => error.message,
			);
			expect(told).toContain("Input that was not submitted is lost");
			expect(told).toContain('"Email"');
			expect(told).toContain('"Password"');
			expect(told).toContain(`127.0.0.1:${site.port}/plain`);
			expect(told).not.toContain("person@example.com");
			expect(told).not.toContain("hunter2");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"stays while the host says its chat is running or waiting on the person, and is closed once the chat is neither",
		async () => {
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir, { throwawayIdleMs: IDLE_MS });
			const viewDir = join(rootDir, "view");
			await mkdir(viewDir, { recursive: true });
			await writeFile(join(viewDir, "index.html"), "<!doctype html><title>view</title>");
			const server = await createBrowserServer({ runtime, viewDir, presets: [] });
			const client = new Client(
				{ name: "idle-hold-test", version: "0.0.0" },
				{ capabilities: { extensions: { [ARTIFACTORY_HOST_CONTEXT_EXTENSION_ID]: {} } } },
			);
			clients.push(client);
			const activity: Record<string, "running" | "waiting" | undefined> = { busy: "running", asked: "waiting", quiet: undefined };
			client.setRequestHandler(
				z.object({ method: z.literal(ARTIFACTORY_HOST_CONTEXT_READ_METHOD), params: z.object({ sessionId: z.string() }).passthrough() }),
				async ({ params }) => ({ active: true, sessionId: params.sessionId, activity: activity[params.sessionId] }),
			);
			const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
			await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
			for (const session of Object.keys(activity)) {
				const answer = await client.callTool({
					name: "browser_open",
					arguments: { url: address("/plain") },
					_meta: {
						"ai.insodimension/caller": "model",
						"ai.insodimension/session": { sessionId: session },
						[ARTIFACTORY_HOST_CONTEXT_META_KEY]: { sessionId: session, token: "a".repeat(64) },
					},
				});
				expect(answer.isError).toBeFalsy();
			}

			await closed(runtime, "quiet");
			await Bun.sleep(OUTLASTING_MS);
			expect(await held(runtime, "busy")).toBe(1);
			expect(await held(runtime, "asked")).toBe(1);

			activity.busy = undefined;
			await closed(runtime, "busy");
			expect(await held(runtime, "asked")).toBe(1);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
