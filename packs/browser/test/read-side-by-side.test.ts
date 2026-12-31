import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PageReader, ReadOutcome } from "../src/engines/types";
import { READS_AT_ONCE, READS_AT_ONCE_WHEN_MEMORY_IS_SHORT } from "../src/shared-reader";
import type { BrowserRuntime } from "../src/runtime";
import { createBrowserServer } from "../src/server";
import { createRoot, newRuntime, teardown, waitUntil } from "./fixture";

afterEach(teardown);

const HOSTS = Array.from({ length: 12 }, (_, n) => `p${n}.test`);
const url = (n: number): string => `https://p${n}.test/`;

interface Load {
	url: string;
	reader: StandInReader;
	finish(): void;
}

class StandInReader implements PageReader {
	usable = true;
	closed = false;
	active = 0;
	activeAtClose: number | undefined;
	readonly #loads: Load[];
	constructor(loads: Load[]) {
		this.#loads = loads;
	}
	async read(target: string, _limit: number, _timeoutMs: number, _policy: unknown, signal?: AbortSignal): Promise<ReadOutcome> {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
		this.active += 1;
		this.#loads.push({ url: target, reader: this, finish: resolve });
		try {
			await promise;
		} finally {
			this.active -= 1;
		}
		return { kind: "read", page: { httpStatus: 200, url: target, title: "t", text: `text of ${target}`, truncated: false, bodyChars: 5_000, passwordShare: null, frames: [] } };
	}
	async close(): Promise<void> {
		this.usable = false;
		this.activeAtClose ??= this.active;
		this.closed = true;
	}
}

interface Rig {
	runtime: BrowserRuntime;
	rootDir: string;
	loads: Load[];
	readers: StandInReader[];
}

async function rig(launched: () => Promise<void> = async () => undefined, freeBytes = (): number => Number.MAX_SAFE_INTEGER): Promise<Rig> {
	const loads: Load[] = [];
	const readers: StandInReader[] = [];
	const rootDir = await createRoot();
	const runtime = newRuntime(rootDir, {
		allowPrivateReadHosts: HOSTS,
		testPool: { freeBytes },
		testLaunchers: {
			reader: async () => {
				await launched();
				const reader = new StandInReader(loads);
				readers.push(reader);
				return reader;
			},
		},
	});
	return { runtime, rootDir, loads, readers };
}

const loading = (r: Rig, count: number): Promise<number> => waitUntil(`${count} pages to be loading`, async () => r.loads.length, (seen) => seen === count, 1_000);
const settle = (): Promise<void> => Bun.sleep(30);
const closeReader = (runtime: BrowserRuntime): Promise<void> => (runtime as unknown as { closeReader(): Promise<void> }).closeReader();

describe("browser_read side by side", () => {
	test("two pages that answer only once both were asked for are both read, on one reader browser", async () => {
		const r = await rig(() => Bun.sleep(20));
		const both = Promise.all([r.runtime.read({ url: url(0) }), r.runtime.read({ url: url(1) })]);
		await loading(r, 2);
		for (const load of r.loads) load.finish();

		expect((await both).map((read) => (read.status === "ok" ? read.text : read.reason))).toEqual([`text of ${url(0)}`, `text of ${url(1)}`]);
		expect(r.readers).toHaveLength(1);
	});

	test("no more than the cap load at once, and the rest follow in the order they were asked", async () => {
		const r = await rig();
		const all = HOSTS.map((_, n) => r.runtime.read({ url: url(n) }));
		await loading(r, READS_AT_ONCE);
		await settle();
		expect(r.loads).toHaveLength(READS_AT_ONCE);
		for (let next = READS_AT_ONCE; next < HOSTS.length; next += 1) {
			r.loads[next - READS_AT_ONCE]?.finish();
			await loading(r, next + 1);
		}
		for (const load of r.loads) load.finish();
		await Promise.all(all);
		expect(r.loads.slice(READS_AT_ONCE).map((load) => load.url)).toEqual(HOSTS.slice(READS_AT_ONCE).map((_, n) => url(n + READS_AT_ONCE)));
	});

	test("fewer load at once while memory is short, and the full number again once it is free", async () => {
		let free = 0;
		const r = await rig(undefined, () => free);
		const all = HOSTS.map((_, n) => r.runtime.read({ url: url(n) }));
		await loading(r, READS_AT_ONCE_WHEN_MEMORY_IS_SHORT);
		await settle();
		expect(r.loads).toHaveLength(READS_AT_ONCE_WHEN_MEMORY_IS_SHORT);
		free = Number.MAX_SAFE_INTEGER;
		r.loads[0]?.finish();
		await loading(r, READS_AT_ONCE + 1);
		free = 0;
		r.loads[1]?.finish();
		await settle();
		expect(r.loads).toHaveLength(READS_AT_ONCE + 1);
		free = Number.MAX_SAFE_INTEGER;
		const finishing = setInterval(() => { for (const load of r.loads) load.finish(); }, 5);
		await Promise.all(all);
		clearInterval(finishing);
		expect(r.loads.map((load) => load.url)).toEqual(HOSTS.map((_, n) => url(n)));
	});

	test("closing the reader waits for every read in progress, and a read asked for meanwhile gets a new browser", async () => {
		const r = await rig();
		const reads = [r.runtime.read({ url: url(0) }), r.runtime.read({ url: url(1) })];
		await loading(r, 2);
		const closed = closeReader(r.runtime);
		const later = r.runtime.read({ url: url(2) });
		r.loads[0]?.finish();
		await reads[0];
		await settle();
		expect(r.readers[0]?.closed).toBe(false);
		expect(r.loads).toHaveLength(2);

		r.loads[1]?.finish();
		await closed;
		expect(r.readers[0]).toMatchObject({ closed: true, activeAtClose: 0 });
		await loading(r, 3);
		expect(r.loads[2]?.reader).toBe(r.readers[1] as StandInReader);
		r.loads[2]?.finish();
		expect((await later).status).toBe("ok");
	});

	test("a reader whose page would not close is replaced only after the other reads on it are done", async () => {
		const r = await rig();
		const other = r.runtime.read({ url: url(0) });
		const stuck = r.runtime.read({ url: url(1) });
		await loading(r, 2);
		(r.readers[0] as StandInReader).usable = false;
		r.loads[1]?.finish();
		expect((await stuck).status).toBe("ok");

		const next = r.runtime.read({ url: url(2) });
		await settle();
		expect(r.readers).toHaveLength(1);
		expect(r.readers[0]?.closed).toBe(false);

		r.loads[0]?.finish();
		expect((await other).status).toBe("ok");
		await loading(r, 3);
		expect(r.readers[0]).toMatchObject({ closed: true, activeAtClose: 0 });
		r.loads[2]?.finish();
		expect((await next).status).toBe("ok");
	});

	test("a cancelled read leaves the line without loading its page, and one on its page stops", async () => {
		const r = await rig();
		const stopFirst = new AbortController();
		const first = r.runtime.read({ url: url(0) }, stopFirst.signal);
		const busy = Array.from({ length: READS_AT_ONCE - 1 }, (_, n) => r.runtime.read({ url: url(n + 1) }));
		await loading(r, READS_AT_ONCE);
		const stopWaiting = new AbortController();
		const waiting = r.runtime.read({ url: url(10) }, stopWaiting.signal);
		const behind = r.runtime.read({ url: url(11) });
		await settle();

		stopWaiting.abort(new Error("given up in line"));
		expect(waiting).rejects.toThrow("given up in line");
		stopFirst.abort(new Error("given up on the page"));
		expect(first).rejects.toThrow("given up on the page");

		await loading(r, READS_AT_ONCE + 1);
		expect(r.loads.at(-1)?.url).toBe(url(11));
		for (const load of r.loads) load.finish();
		await Promise.all([...busy, behind]);
		expect(r.loads.map((load) => load.url)).not.toContain(url(10));
	});

	test("a caller that cancels browser_read over MCP frees its place", async () => {
		const r = await rig();
		const viewDir = join(r.rootDir, "view");
		await mkdir(viewDir, { recursive: true });
		await writeFile(join(viewDir, "index.html"), "<!doctype html><title>view</title>");
		const server = await createBrowserServer({ runtime: r.runtime, viewDir, presets: [] });
		const client = new Client({ name: "read-side-by-side-test", version: "0.0.0" });
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
		const busy = Array.from({ length: READS_AT_ONCE }, (_, n) => r.runtime.read({ url: url(n) }));
		await loading(r, READS_AT_ONCE);
		const abort = new AbortController();
		const asked = client.callTool({ name: "browser_read", arguments: { url: url(9) } }, undefined, { signal: abort.signal });
		await settle();
		abort.abort();
		expect(asked).rejects.toThrow();
		await settle();
		for (const load of r.loads) load.finish();
		await Promise.all(busy);
		await settle();
		expect(r.loads.map((load) => load.url)).not.toContain(url(9));
		await client.close();
	});
});
