import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, test } from "bun:test";
import { regionOf } from "../src/host-session";
import { createBrowserServer } from "../src/server";
import { BROWSER_TEST_TIMEOUT_MS, createRoot, describeWithChrome, newRuntime, teardown } from "./fixture";

describe("what the host says about where the person is", () => {
	test.each([
		{ name: "a zone and a language", stamp: { clientTimeZone: "Asia/Kolkata", clientLocale: "en-IN" }, region: { timeZone: "Asia/Kolkata", locale: "en-IN" } },
		{ name: "a language in the wrong case", stamp: { clientLocale: "en-in" }, region: { locale: "en-IN" } },
		{ name: "a zone nobody knows", stamp: { clientTimeZone: "Mars/Olympus", clientLocale: "fr-FR" }, region: { locale: "fr-FR" } },
		{ name: "a language tag that is not one", stamp: { clientTimeZone: "Europe/Paris", clientLocale: "not a locale!" }, region: { timeZone: "Europe/Paris" } },
		{ name: "values that are not text", stamp: { clientTimeZone: 330, clientLocale: ["en-IN"] }, region: {} },
		{ name: "empty text", stamp: { clientTimeZone: "", clientLocale: "" }, region: {} },
		{ name: "no stamp", stamp: undefined, region: {} },
	])("$name", ({ stamp, region }) => {
		expect(regionOf(stamp)).toEqual(region);
	});
});

const PAGE = "<!doctype html><title>where</title>";
const clients: Client[] = [];
const sites: Bun.Server<undefined>[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) await client.close();
	await teardown();
	for (const site of sites.splice(0)) await site.stop(true);
}, BROWSER_TEST_TIMEOUT_MS);

describeWithChrome("a browser opened for a chat whose host says where the person is", () => {
	test(
		"reads as that time zone and language, to the page and to the site",
		async () => {
			const asked: string[] = [];
			const site = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: (request) => {
					asked.push(request.headers.get("accept-language") ?? "");
					return new Response(PAGE, { headers: { "content-type": "text/html" } });
				},
			});
			sites.push(site);
			const rootDir = await createRoot();
			const runtime = newRuntime(rootDir);
			const viewDir = join(rootDir, "view");
			await mkdir(viewDir, { recursive: true });
			await writeFile(join(viewDir, "index.html"), "<!doctype html><title>view</title>");
			const server = await createBrowserServer({ runtime, viewDir, presets: [] });
			const client = new Client({ name: "client-region-test", version: "0.0.0" });
			clients.push(client);
			const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
			await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

			const opened = await client.callTool({
				name: "browser_open",
				arguments: { url: `http://127.0.0.1:${site.port}/` },
				_meta: {
					"ai.insodimension/caller": "model",
					"ai.insodimension/session": { sessionId: "phone", clientTimeZone: "Asia/Kolkata", clientLocale: "en-IN" },
				},
			});
			const { browserId } = opened.structuredContent as { browserId: string };
			const read = await runtime.actMany(
				browserId,
				[{ kind: "eval", expression: "[Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language]" }],
				"model",
				"phone",
			);

			const [zone, language] = JSON.parse(read.steps[0]?.value ?? "[]") as string[];
			expect(["Asia/Kolkata", "Asia/Calcutta"]).toContain(zone);
			expect(language).toBe("en-IN");
			expect(asked[0]).toStartWith("en-IN");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
