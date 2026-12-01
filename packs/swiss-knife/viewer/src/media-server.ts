import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { createServer } from "node:http";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { THUMB_CONTENT_TYPES } from "../../src/library/thumbs";
import type { Library } from "../../src/library/types";
import { readRange } from "./chunk";
import { MEDIA_TOKEN_PATTERN } from "./contract";
import { denyReason, type Fence, insideRoot } from "./fence";
import { detectKind, KIND_HEAD_BYTES, sniffMedia } from "./kind";

export const MAX_LEASES = 64;
/** How long a lease may go without a sign of life (a request for it, or its pane renewing it) before a full table may reclaim it. The pane renews every 30 s, so this tolerates a throttled background frame. */
export const LEASE_TTL_MS = 5 * 60_000;
const TRANSFERS_PER_LEASE = 3;
export const MAX_TRANSFERS = MAX_LEASES * TRANSFERS_PER_LEASE;
const KEEP_ALIVE_HEADROOM = MAX_LEASES;
const MAX_REMEMBERED_RELEASES = MAX_LEASES * 16;
const STREAM_BUFFER_BYTES = 64 * 1024;
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const SANDBOXED_VIEW_ORIGIN = "null";
const THUMB_ROUTE = /^\/thumbs\/([a-f0-9]{48})\/([A-Za-z0-9]{8,40})(?:\?.*)?$/;
const MEDIA_ROUTE = /^\/media\/([a-f0-9]{48})$/;
const PAGE_ROUTE = /^\/page\/([a-f0-9]{48})\/([^?#]*)(?:\?.*)?$/;
const SIBLING_SEGMENT = /^[^\\/:\0]+$/;

type Held = { path: string; meta: unknown; responses: Set<ServerResponse>; lastSeen: number };
type Lease = Held & { kind: "recording"; size: number; mtimeMs: number; mime: string };
type PageLease = Held & { kind: "page"; folder: string };

export interface MediaServer {
	readonly origin: string;
	readonly thumbBase: string;
	acquire(path: string, size: number, mtimeMs: number, meta: unknown, token: string): Promise<{ url: string; token: string; mime: string }>;
	acquirePage(path: string, meta: unknown, token: string): Promise<{ base: string; token: string }>;
	release(token: string): void;
	renew(token: string): boolean;
	close(): Promise<void>;
}

function matchesRevision(info: { size: number; mtimeMs: number }, size: number, mtimeMs: number): boolean {
	return info.size === size && info.mtimeMs === mtimeMs;
}

async function admitRecording(fence: Fence, path: string, size: number, mtimeMs: number, meta: unknown): Promise<Lease> {
	const verdict = await fence.check(path, meta);
	if (!verdict.ok) throw new Error(verdict.reason);
	const head = await readRange(verdict.real, 0, KIND_HEAD_BYTES);
	if (!matchesRevision(head, size, mtimeMs)) throw new Error("The file changed. Open it again.");
	const media = sniffMedia(head.bytes, verdict.real);
	if (media === undefined) throw new Error("This file is not a supported recording.");
	return { kind: "recording", path: verdict.real, size, mtimeMs, mime: media.mime, meta, responses: new Set(), lastSeen: 0 };
}

async function admitPage(fence: Fence, path: string, meta: unknown): Promise<PageLease> {
	const verdict = await fence.check(path, meta);
	if (!verdict.ok) throw new Error(verdict.reason);
	const head = await readRange(verdict.real, 0, KIND_HEAD_BYTES);
	if (detectKind(verdict.real, head.bytes, head.size) !== "html") throw new Error("This file is not a page.");
	return { kind: "page", path: verdict.real, folder: dirname(verdict.real), meta, responses: new Set(), lastSeen: 0 };
}

export function siblingPath(folder: string, route: string): string | undefined {
	const segments: string[] = [];
	for (const encoded of route.split("/")) {
		let segment: string;
		try {
			segment = decodeURIComponent(encoded);
		} catch {
			return undefined;
		}
		if (segment === "." || segment === ".." || !SIBLING_SEGMENT.test(segment)) return undefined;
		segments.push(segment);
	}
	return join(folder, ...segments);
}

async function admitSibling(page: PageLease, route: string): Promise<Lease | undefined> {
	const wanted = siblingPath(page.folder, route);
	if (wanted === undefined) return undefined;
	const real = await realpath(wanted).catch(() => undefined);
	if (real === undefined || !insideRoot(real, page.folder, process.platform) || denyReason(real) !== undefined) return undefined;
	const head = await readRange(real, 0, KIND_HEAD_BYTES).catch(() => undefined);
	const media = head === undefined ? undefined : sniffMedia(head.bytes, real);
	if (head === undefined || media === undefined) return undefined;
	return { kind: "recording", path: real, size: head.size, mtimeMs: head.mtimeMs, mime: media.mime, meta: page.meta, responses: page.responses, lastSeen: 0 };
}

type ByteWindow = { start: number; end: number };
type RangeSpec = { first: string; last: string };
type RangeVerdict = { kind: "whole" } | { kind: "window"; window: ByteWindow } | { kind: "unsatisfiable" };
type ServedVerdict = Exclude<RangeVerdict, { kind: "unsatisfiable" }>;

const RANGE_SPEC = /^(\d*)-(\d*)$/;

function parseRangeSpec(header: string): RangeSpec | "ignore" | "invalid" {
	const equals = header.indexOf("=");
	if (equals < 0) return "invalid";
	if (header.slice(0, equals).trim().toLowerCase() !== "bytes") return "ignore";
	const spec = header.slice(equals + 1).trim();
	if (spec.includes(",")) return "ignore";
	const match = RANGE_SPEC.exec(spec);
	return match === null ? "invalid" : { first: match[1] ?? "", last: match[2] ?? "" };
}

function windowOf({ first, last }: RangeSpec, size: number): ByteWindow | null {
	if (size === 0) return null;
	if (first === "") {
		const suffix = Number(last);
		return last === "" || suffix === 0 ? null : { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(first);
	const end = last === "" ? size - 1 : Number(last);
	return start >= size || end < start ? null : { start, end: Math.min(end, size - 1) };
}

function selectRange(method: string | undefined, header: string | undefined, size: number): RangeVerdict {
	if (method !== "GET" || header === undefined) return { kind: "whole" };
	const spec = parseRangeSpec(header);
	if (spec === "ignore") return { kind: "whole" };
	const window = spec === "invalid" ? null : windowOf(spec, size);
	return window === null ? { kind: "unsatisfiable" } : { kind: "window", window };
}

function responseHead(lease: Lease, verdict: ServedVerdict, size: number): { status: 200 | 206; headers: OutgoingHttpHeaders; range: ByteWindow } {
	const range = verdict.kind === "window" ? verdict.window : { start: 0, end: size - 1 };
	const headers: OutgoingHttpHeaders = {
		"Content-Type": lease.mime,
		"Content-Length": range.end - range.start + 1,
		"Accept-Ranges": "bytes",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	};
	if (verdict.kind === "window") headers["Content-Range"] = `bytes ${range.start}-${range.end}/${size}`;
	return { status: verdict.kind === "window" ? 206 : 200, headers, range };
}

function comesFromView(req: IncomingMessage, listenerHost: string): boolean {
	const origin = req.headers.origin;
	return req.headers.host === listenerHost && (origin === undefined || origin === SANDBOXED_VIEW_ORIGIN);
}

async function streamRecording(req: IncomingMessage, res: ServerResponse, lease: Lease): Promise<void> {
	const file = await open(lease.path, OPEN_FLAGS);
	try {
		const stats = await file.stat();
		if (res.destroyed) return;
		if (!stats.isFile() || !matchesRevision(stats, lease.size, lease.mtimeMs)) {
			res.writeHead(409).end();
			return;
		}
		const verdict = selectRange(req.method, req.headers.range, stats.size);
		if (verdict.kind === "unsatisfiable") {
			res.writeHead(416, { "Content-Range": `bytes */${stats.size}` }).end();
			return;
		}
		const head = responseHead(lease, verdict, stats.size);
		res.writeHead(head.status, head.headers);
		if (req.method === "HEAD" || stats.size === 0) res.end();
		else await pipeline(file.createReadStream({ start: head.range.start, end: head.range.end, highWaterMark: STREAM_BUFFER_BYTES, autoClose: false }), res);
	} finally {
		await file.close();
	}
}

export async function startMediaServer(fence: Fence, now: () => number = Date.now, thumbs?: Pick<Library, "thumbPath">): Promise<MediaServer> {
	const thumbCapability = randomBytes(24).toString("hex");
	const leases = new Map<string, Lease | PageLease>();

	async function serveThumb(req: IncomingMessage, res: ServerResponse, capability: string, id: string): Promise<void> {
		if (req.method !== "GET" && req.method !== "HEAD") {
			res.writeHead(405, { Allow: "GET, HEAD" }).end();
			return;
		}
		const path = capability === thumbCapability ? thumbs?.thumbPath(id) : undefined;
		const type = path === undefined ? undefined : THUMB_CONTENT_TYPES[extname(path).slice(1)];
		if (path === undefined || type === undefined) {
			res.writeHead(404).end();
			return;
		}
		const bytes = await readFile(path);
		res.writeHead(200, {
			"Content-Type": type,
			"Content-Length": bytes.length,
			"Cache-Control": "private, max-age=86400",
			"X-Content-Type-Options": "nosniff",
		});
		res.end(req.method === "HEAD" ? undefined : bytes);
	}

	const pendingAdmissions = new Map<string, { cancelled: boolean }>();
	const releasedTokens = new Set<string>();
	let active = 0;
	let host = "";
	let closing: Promise<void> | undefined;
	const server = createServer((req, res) => {
		if (!comesFromView(req, host)) {
			res.writeHead(404).end();
			return;
		}
		res.setHeader("Access-Control-Allow-Origin", "*");
		const thumb = THUMB_ROUTE.exec(req.url ?? "");
		if (thumb !== null) {
			void serveThumb(req, res, thumb[1] ?? "", thumb[2] ?? "").catch(() => {
				if (!res.headersSent) res.writeHead(404).end();
				else res.destroy();
			});
			return;
		}
		const url = req.url ?? "";
		const recordingToken = MEDIA_ROUTE.exec(url)?.[1];
		const page = recordingToken === undefined ? PAGE_ROUTE.exec(url) : null;
		const held = leases.get(recordingToken ?? page?.[1] ?? "");
		const open =
			held?.kind === "recording" && recordingToken !== undefined
				? async () => held
				: held?.kind === "page" && page !== null
					? () => admitSibling(held, page[2] ?? "")
					: undefined;
		if (held === undefined || open === undefined) {
			res.writeHead(404).end();
			return;
		}
		held.lastSeen = now();
		void serve(req, res, held, open).catch(() => {
			if (!res.headersSent) res.writeHead(500).end();
			else res.destroy();
		});
	});
	server.requestTimeout = 30_000;
	server.headersTimeout = 10_000;
	server.maxConnections = MAX_TRANSFERS + KEEP_ALIVE_HEADROOM;

	async function serve(req: IncomingMessage, res: ServerResponse, held: Lease | PageLease, open: () => Promise<Lease | undefined>): Promise<void> {
		if (req.method !== "GET" && req.method !== "HEAD") {
			res.writeHead(405, { Allow: "GET, HEAD" }).end();
			return;
		}
		if (active >= MAX_TRANSFERS) {
			res.writeHead(503).end();
			return;
		}
		active++;
		held.responses.add(res);
		try {
			const verdict = await fence.check(held.path, held.meta);
			const lease = verdict.ok && verdict.real === held.path ? await open() : undefined;
			if (lease === undefined) {
				res.writeHead(404).end();
				return;
			}
			await streamRecording(req, res, lease);
		} finally {
			held.responses.delete(res);
			active--;
		}
	}

	function release(token: string): void {
		const admission = pendingAdmissions.get(token);
		if (admission !== undefined) admission.cancelled = true;
		for (const response of leases.get(token)?.responses ?? []) response.destroy();
		leases.delete(token);
		releasedTokens.add(token);
		if (releasedTokens.size > MAX_REMEMBERED_RELEASES) {
			const oldest = releasedTokens.values().next();
			if (!oldest.done) releasedTokens.delete(oldest.value);
		}
	}

	function reapExpired(): void {
		const cutoff = now() - LEASE_TTL_MS;
		for (const [token, lease] of [...leases]) if (lease.responses.size === 0 && lease.lastSeen < cutoff) release(token);
	}

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("Media listener did not bind a TCP port");
	host = `127.0.0.1:${address.port}`;
	const origin = `http://${host}`;
	async function hold<T extends Lease | PageLease>(token: string, admit: () => Promise<T>): Promise<T> {
		if (closing !== undefined) throw new Error("The recording server is closed.");
		if (!MEDIA_TOKEN_PATTERN.test(token) || leases.has(token) || pendingAdmissions.has(token)) throw new Error("Invalid recording capability.");
		if (releasedTokens.has(token)) throw new Error("Recording opening was cancelled.");
		if (leases.size + pendingAdmissions.size >= MAX_LEASES) {
			reapExpired();
			if (leases.size + pendingAdmissions.size >= MAX_LEASES) throw new Error("Close an open recording before opening another.");
		}
		const admission = { cancelled: false };
		pendingAdmissions.set(token, admission);
		try {
			const lease = await admit();
			if (admission.cancelled) throw new Error("Recording opening was cancelled.");
			lease.lastSeen = now();
			leases.set(token, lease);
			return lease;
		} finally {
			pendingAdmissions.delete(token);
		}
	}
	return {
		origin,
		thumbBase: `${origin}/thumbs/${thumbCapability}`,
		async acquire(path: string, size: number, mtimeMs: number, meta: unknown, token: string) {
			const lease = await hold(token, () => admitRecording(fence, path, size, mtimeMs, meta));
			return { url: `${origin}/media/${token}`, token, mime: lease.mime };
		},
		async acquirePage(path: string, meta: unknown, token: string) {
			await hold(token, () => admitPage(fence, path, meta));
			return { base: `${origin}/page/${token}/`, token };
		},
		release,
		renew(token: string) {
			const lease = leases.get(token);
			if (lease !== undefined) {
				lease.lastSeen = now();
				return true;
			}
			return pendingAdmissions.has(token);
		},
		close() {
			closing ??= new Promise<void>((resolve, reject) => {
				for (const lease of leases.values()) for (const response of lease.responses) response.destroy();
				leases.clear();
				for (const admission of pendingAdmissions.values()) admission.cancelled = true;
				server.close(error => error ? reject(error) : resolve());
				server.closeAllConnections();
			});
			return closing;
		},
	};
}
