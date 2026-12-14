import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BrowserRuntimePort } from "../src/contracts";
import { createBrowserServer, HTTP_ONLY_MESSAGE } from "../src/server";
import { createRoot, teardown } from "./fixture";

const clients: Client[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) await client.close().catch(() => undefined);
	await teardown();
});

async function connect(opened: string[]): Promise<Client> {
	const rootDir = await createRoot();
	const viewDir = join(rootDir, "view");
	await mkdir(viewDir, { recursive: true });
	await writeFile(join(viewDir, "index.html"), "<!doctype html><title>view</title>");
	const runtime: Pick<BrowserRuntimePort, "open" | "viewOf" | "connections" | "profileMeta" | "onConnectionsChanged" | "requireOpen" | "dispose"> = {
		open: async () => {
			opened.push("open");
			throw new Error("a refused address must never open a browser");
		},
		viewOf: () => undefined,
		connections: async () => ({}),
		profileMeta: async () => ({}),
		onConnectionsChanged: () => () => {},
		requireOpen: () => {},
		dispose: async () => {},
	};
	const server = await createBrowserServer({ runtime: runtime as BrowserRuntimePort, viewDir, presets: [] });
	const client = new Client({ name: "view-url-refusal-test", version: "0.0.0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	clients.push(client);
	return client;
}

test("browser_view answers a file:// address with one plain sentence, never a schema issue list", async () => {
	const opened: string[] = [];
	const client = await connect(opened);
	const answer = await client.callTool({ name: "browser_view", arguments: { url: "file:///x/index.html" } });
	const text = (answer.content as { text?: string }[]).map(block => block.text ?? "").join("\n");
	expect(answer.isError).toBe(true);
	expect(text).toBe(HTTP_ONLY_MESSAGE);
	expect(opened).toEqual([]);
});
