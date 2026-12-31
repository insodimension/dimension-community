import http from "node:http";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { BrowserState } from "../src/contracts";
import type { LiveFrame } from "../src/engines/types";
import { BrowserRuntimeError } from "../src/store";
import { LiveChannel, type LiveChannelOptions, type LiveRead, type LiveSource } from "../src/stream";
import { KIND_PICTURE, KIND_STATE, type Message, Reader } from "../src/wire";

const VIEWPORT = { width: 800, height: 600 };
const STATE_INTERVAL_MS = 5;

class Source implements LiveSource {
	readonly titles = new Map<string, string>();
	readonly closed = new Set<string>();
	readonly watchers = new Map<string, Set<(frame: LiveFrame) => void>>();
	readonly viewers = new Map<string, number>();
	readonly inputs: Array<{ browserId: string; session: string | undefined; events: unknown }> = [];
	stateReads = 0;

	previewHolding(): () => void {
		return () => {};
	}

	constructor(...browserIds: string[]) {
		for (const id of browserIds) {
			this.titles.set(id, "first");
			this.watchers.set(id, new Set());
		}
	}
	private require(browserId: string): void {
		if (!this.titles.has(browserId) || this.closed.has(browserId)) throw new BrowserRuntimeError("unknown_browser", "unknown or already closed browserId");
	}
	viewersOf(browserId: string): number {
		return this.viewers.get(browserId) ?? 0;
	}
	watching(browserId: string): number {
		return this.watchers.get(browserId)?.size ?? 0;
	}
	watchFrames(browserId: string, _session: string | undefined, onFrame: (frame: LiveFrame) => void): () => void {
		this.require(browserId);
		this.watchers.get(browserId)?.add(onFrame);
		return () => void this.watchers.get(browserId)?.delete(onFrame);
	}
	viewing(browserId: string): () => void {
		this.require(browserId);
		this.viewers.set(browserId, this.viewersOf(browserId) + 1);
		return () => void this.viewers.set(browserId, this.viewersOf(browserId) - 1);
	}
	async liveState(browserId: string): Promise<BrowserState> {
		this.require(browserId);
		this.stateReads += 1;
		return { browserId, title: this.titles.get(browserId) } as unknown as BrowserState;
	}
	async input(browserId: string, session: string | undefined, events: unknown): Promise<void> {
		this.require(browserId);
		this.inputs.push({ browserId, session, events });
	}
	push(browserId: string, id: string): void {
		for (const listener of [...(this.watchers.get(browserId) ?? [])]) listener({ id, jpeg: new Uint8Array([0xff, 0xd8, 1]), viewport: VIEWPORT, capturedAt: 1 });
	}
	async sampled(): Promise<void> {
		const target = this.stateReads + 2;
		await waitUntil(() => this.stateReads >= target);
	}
}

const channels: LiveChannel[] = [];
const restores: Array<() => void> = [];

afterEach(async () => {
	for (const restore of restores.splice(0)) restore();
	for (const channel of channels.splice(0)) await channel.close();
});

function channelFor(source: LiveSource, options: LiveChannelOptions = {}): LiveChannel {
	const channel = new LiveChannel(source, { stateIntervalMs: STATE_INTERVAL_MS, ...options });
	channels.push(channel);
	return channel;
}

async function waitUntil(check: () => boolean, ms = 2_000): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for the condition");
		await Bun.sleep(2);
	}
}

const pause = () => Bun.sleep(4 * STATE_INTERVAL_MS);

function decoded(read: LiveRead) {
	const messages: Message[] = new Reader().push(read.bytes);
	return {
		pictures: messages.flatMap(message => (message.kind === KIND_PICTURE ? [message.head.id] : [])),
		titles: messages.flatMap(message => (message.kind === KIND_STATE ? [(message.state as BrowserState).title] : [])),
		ended: read.ended,
	};
}

async function joined(source: Source, channel: LiveChannel, frames = true) {
	const { token } = await channel.mintRemote("a", "s1");
	const read = () => channel.readRemote("a", "s1", token, frames);
	const first = decoded(await read());
	return { token, read, first };
}

describe("reading a browser over tool calls", () => {
	test("a read hands out the newest state and picture once: nothing replaced comes back, nothing already read is repeated", async () => {
		const source = new Source("a");
		const channel = channelFor(source);
		const { read, first } = await joined(source, channel);
		expect(first).toEqual({ pictures: [], titles: ["first"], ended: false });

		for (const id of ["p1", "p2", "p3"]) source.push("a", id);
		source.titles.set("a", "second");
		await source.sampled();
		source.titles.set("a", "third");
		await source.sampled();

		expect(decoded(await read())).toEqual({ pictures: ["p3"], titles: ["third"], ended: false });

		source.push("a", "p4");
		expect(decoded(await read())).toEqual({ pictures: ["p4"], titles: [], ended: false });
	});

	test("a read with nothing new waits, and is answered by the next picture or state change", async () => {
		const source = new Source("a");
		const channel = channelFor(source);
		const { read } = await joined(source, channel);

		const forPicture = read();
		await pause();
		expect(Bun.peek.status(forPicture)).toBe("pending");
		source.push("a", "new");
		expect(decoded(await forPicture)).toEqual({ pictures: ["new"], titles: [], ended: false });

		const forState = read();
		await pause();
		expect(Bun.peek.status(forState)).toBe("pending");
		source.titles.set("a", "renamed");
		expect(decoded(await forState)).toEqual({ pictures: [], titles: ["renamed"], ended: false });
	});

	test("a state-only reader starts no screencast and is handed no picture", async () => {
		const source = new Source("a");
		const channel = channelFor(source);
		const { read, first } = await joined(source, channel, false);

		expect(first.titles).toEqual(["first"]);
		expect(source.watching("a")).toBe(0);
		source.titles.set("a", "still told");
		expect(decoded(await read())).toEqual({ pictures: [], titles: ["still told"], ended: false });
	});

	test("opens no listener, for minting, reading or sending", async () => {
		const createServer = spyOn(http, "createServer");
		restores.push(() => createServer.mockRestore());
		const source = new Source("a");
		const channel = channelFor(source);

		const { token } = await joined(source, channel);
		await channel.sendRemote("a", "s1", token, [{ kind: "text", text: "x" }]);
		expect(createServer).not.toHaveBeenCalled();

		await channel.mint("a", "s1");
		expect(createServer).toHaveBeenCalledTimes(1);
	});

	test("a browser that does not exist gets no token", async () => {
		await expect(channelFor(new Source()).mintRemote("nope", "s1")).rejects.toThrow(/unknown or already closed browserId/);
	});
});

describe("whose token it is", () => {
	test("input with the owner's token reaches its browser as sent", async () => {
		const source = new Source("a");
		const channel = channelFor(source);
		const { token } = await channel.mintRemote("a", "s1");
		const events = [{ kind: "text", text: "hello" }];

		await channel.sendRemote("a", "s1", token, events);

		expect(source.inputs).toEqual([{ browserId: "a", session: "s1", events }]);
	});

	test.each([
		{ name: "another session", browserId: "a", session: "s2", forge: false },
		{ name: "an unstamped caller", browserId: "a", session: undefined, forge: false },
		{ name: "another browser", browserId: "b", session: "s1", forge: false },
		{ name: "a made-up token", browserId: "a", session: "s1", forge: true },
	])("$name is told the view ended, can send nothing, and leaves the owner reading", async ({ browserId, session, forge }) => {
		const source = new Source("a", "b");
		const channel = channelFor(source);
		const { token, read } = await joined(source, channel);
		const used = forge ? `${token}x` : token;

		expect(await channel.readRemote(browserId, session, used, true)).toEqual({ bytes: new Uint8Array(0), ended: true });
		await expect(channel.sendRemote(browserId, session, used, [{ kind: "text", text: "x" }])).rejects.toMatchObject({ code: "no_seat" });
		expect(source.inputs).toEqual([]);
		expect([source.viewersOf("a"), source.viewersOf("b")]).toEqual([1, 0]);
		source.push("a", "mine");
		expect(decoded(await read()).pictures).toEqual(["mine"]);
	});
});

describe("what ends a remote read", () => {
	test.each([
		{ name: "the browser closes", end: async (source: Source) => void source.closed.add("a") },
		{ name: "the session's hold is revoked", end: async (_source: Source, channel: LiveChannel) => channel.revokeSession("a", "s1") },
		{ name: "the pack stops", end: async (_source: Source, channel: LiveChannel) => await channel.close() },
		{
			name: "input finds the browser gone",
			end: async (source: Source, channel: LiveChannel, token: string) => {
				source.closed.add("a");
				await expect(channel.sendRemote("a", "s1", token, [])).rejects.toMatchObject({ code: "unknown_browser" });
			},
		},
	])("$name: the waiting read is answered ended and the browser is left with no viewer and no screencast", async ({ end }) => {
		const source = new Source("a");
		const channel = channelFor(source);
		const { token, read } = await joined(source, channel);
		const waiting = read();
		await pause();
		expect([source.viewersOf("a"), source.watching("a")]).toEqual([1, 1]);

		await end(source, channel, token);

		expect(decoded(await waiting).ended).toBe(true);
		expect([source.viewersOf("a"), source.watching("a")]).toEqual([0, 0]);
		expect((await read()).ended).toBe(true);
		expect(source.viewersOf("a")).toBe(0);
	});

	test("a View that stops reading lets the browser go, while one whose read is merely waiting keeps it", async () => {
		const real = performance.now;
		let now = Math.floor(real.call(performance));
		performance.now = () => now;
		restores.push(() => void (performance.now = real));
		const source = new Source("a");
		const channel = channelFor(source, { tokenIdleMs: 10 });
		const { read } = await joined(source, channel);

		const waiting = read();
		now += 60_000;
		await pause();
		expect([source.viewersOf("a"), Bun.peek.status(waiting)]).toEqual([1, "pending"]);
		source.push("a", "x");
		await waiting;

		now += 60_000;
		await waitUntil(() => source.viewersOf("a") === 0);
		expect(source.watching("a")).toBe(0);
	});
});
