import { createHash, createHmac, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, open, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative } from "node:path";
import { createServer } from "node:http";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { isLargeCopyFile, markUsed } from "../../src/large-copy-file";
import { thumbMimeOf } from "../../src/library/palace-library";
import type { SessionRef } from "../../src/library/types";
import { readRange } from "./chunk";
import { MAX_CHUNK_BYTES, MEDIA_TOKEN_PATTERN } from "./contract";
import { denyReason, type Fence, insideRoot, textRefusal } from "./fence";
import { detectKind, KIND_HEAD_BYTES, sniffMedia } from "./kind";
import { pageRecordings, routeSegments } from "./page-recordings";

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
const UNLENT_HOME_FOLDERS = ["Downloads", "Desktop"] as const;
const MAX_THUMB_CALLERS = 64;

type Held = { path: string; meta: unknown; responses: Set<ServerResponse>; lastSeen: number };
type Lease = Held & { kind: "recording"; size: number; mtimeMs: number; mime: string };
type PageLease = Held & { kind: "page"; folder: string; recordings: ReadonlySet<string> };

export type ThumbPath = (ref: SessionRef, id: string) => Promise<string | undefined>;

export interface MediaServer {
	readonly origin: string;
	thumbBase(ref: SessionRef): string;
	forgetSession(sessionId: string): void;
	acquire(path: string, size: number, mtimeMs: number, meta: unknown, token: string): Promise<{ url: string; token: string; mime: string }>;
	acquirePage(path: string, meta: unknown, token: string, origin?: string): Promise<{ base?: string; token: string }>;
	release(token: string): void;
	renew(token: string): boolean;
	close(): Promise<void>;
}

function matchesRevision(info: { size: number; mtimeMs: number }, size: number, mtimeMs: number): boolean {
	return info.size === size && info.mtimeMs === mtimeMs;
}

/** Tells the clean-up of large copies that this one is being played. */
async function markPlaying(lease: Lease): Promise<void> {
	if (!isLargeCopyFile(lease.path)) return;
	// A copy that cannot be marked still plays, and one that is gone is answered by the next range request.
	await markUsed(lease.path, lease.mtimeMs).catch(() => undefined);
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

async function digest(path: string, size: number): Promise<string | undefined> {
	const file = await open(path, OPEN_FLAGS).catch(() => undefined);
	if (file === undefined) return undefined;
	try {
		const stats = await file.stat();
		if (!stats.isFile() || stats.size !== size) return undefined;
		const hash = createHash("sha256");
		for await (const chunk of file.createReadStream({ highWaterMark: STREAM_BUFFER_BYTES, autoClose: false })) hash.update(chunk);
		return hash.digest("hex");
	} finally {
		await file.close();
	}
}

async function presentedFrom(copy: string, size: number, origin: string): Promise<string> {
	if (denyReason(copy) === undefined || denyReason(copy, { allowBlobCopy: true }) !== undefined) {
		throw new Error("Only a presented copy of a page names the file it came from.");
	}
	const unbound = new Error("The page's original no longer holds what was presented, so its recordings are not lent.");
	if (!isAbsolute(origin) || origin.includes("\0") || textRefusal(origin, process.platform) !== undefined || denyReason(origin) !== undefined) throw unbound;
	const real = await realpath(origin).catch(() => undefined);
	if (real === undefined || denyReason(real) !== undefined) throw unbound;
	const [copied, original] = await Promise.all([digest(copy, size), digest(real, size)]);
	if (copied === undefined || copied !== original) throw unbound;
	return real;
}

function lendsFolder(folder: string, home: string): boolean {
	if (parse(folder).root === folder || insideRoot(home, folder, process.platform)) return false;
	return UNLENT_HOME_FOLDERS.every(name => relative(join(home, name), folder) !== "");
}

async function admitPage(fence: Fence, path: string, meta: unknown, origin: string | undefined, home: string): Promise<PageLease | undefined> {
	const verdict = await fence.check(path, meta);
	if (!verdict.ok) throw new Error(verdict.reason);
	const page = await readRange(verdict.real, 0, MAX_CHUNK_BYTES);
	if (detectKind(verdict.real, page.bytes.subarray(0, KIND_HEAD_BYTES), page.size) !== "html") throw new Error("This file is not a page.");
	const recordings = pageRecordings(page.bytes.toString("utf8"));
	if (recordings.size === 0) return undefined;
	const folder = dirname(origin === undefined ? verdict.real : await presentedFrom(verdict.real, page.size, origin));
	if (!lendsFolder(folder, home)) throw new Error("A page in a home, Downloads or Desktop folder, or at a drive's root, does not lend its recordings.");
	return { kind: "page", path: verdict.real, folder, recordings, meta, responses: new Set(), lastSeen: 0 };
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

function responseHead(mime: string, verdict: ServedVerdict, size: number): { status: 200 | 206; headers: OutgoingHttpHeaders; range: ByteWindow } {
	const range = verdict.kind === "window" ? verdict.window : { start: 0, end: size - 1 };
	const headers: OutgoingHttpHeaders = {
		"Content-Type": mime,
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

async function sendFile(req: IncomingMessage, res: ServerResponse, file: FileHandle, size: number, mime: string): Promise<void> {
	const verdict = selectRange(req.method, req.headers.range, size);
	if (verdict.kind === "unsatisfiable") {
		res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
		return;
	}
	const head = responseHead(mime, verdict, size);
	res.writeHead(head.status, head.headers);
	if (req.method === "HEAD" || size === 0) res.end();
	else await pipeline(file.createReadStream({ start: head.range.start, end: head.range.end, highWaterMark: STREAM_BUFFER_BYTES, autoClose: false }), res);
}

async function streamRecording(req: IncomingMessage, res: ServerResponse, lease: Lease): Promise<boolean> {
	const file = await open(lease.path, OPEN_FLAGS);
	try {
		const stats = await file.stat();
		if (res.destroyed) return true;
		if (!stats.isFile() || !matchesRevision(stats, lease.size, lease.mtimeMs)) {
			res.writeHead(409).end();
			return true;
		}
		await sendFile(req, res, file, stats.size, lease.mime);
		return true;
	} finally {
		await file.close();
	}
}

async function streamPageRecording(req: IncomingMessage, res: ServerResponse, page: PageLease, route: string): Promise<boolean> {
	const segments = routeSegments(route);
	if (segments === undefined || !page.recordings.has(segments.join("/"))) return false;
	const real = await realpath(join(page.folder, ...segments)).catch(() => undefined);
	if (real === undefined || !insideRoot(real, page.folder, process.platform) || denyReason(real) !== undefined) return false;
	const file = await open(real, OPEN_FLAGS).catch(() => undefined);
	if (file === undefined) return false;
	try {
		const stats = await file.stat();
		if (!stats.isFile()) return false;
		const head = Buffer.alloc(Math.min(KIND_HEAD_BYTES, stats.size));
		const { bytesRead } = await file.read(head, 0, head.length, 0);
		const media = sniffMedia(head.subarray(0, bytesRead), real);
		if (media === undefined) return false;
		if (!res.destroyed) await sendFile(req, res, file, stats.size, media.mime);
		return true;
	} finally {
		await file.close();
	}
}

export async function startMediaServer(
	fence: Fence,
	now: () => number = Date.now,
	thumbPath?: ThumbPath,
	home: string = homedir(),
): Promise<MediaServer> {
	const thumbKey = randomBytes(32);
	const thumbCallers = new Map<string, SessionRef>();
	const leases = new Map<string, Lease | PageLease>();

	async function serveThumb(req: IncomingMessage, res: ServerResponse, capability: string, id: string): Promise<void> {
		if (req.method !== "GET" && req.method !== "HEAD") {
			res.writeHead(405, { Allow: "GET, HEAD" }).end();
			return;
		}
		const caller = thumbCallers.get(capability);
		const path = caller === undefined ? undefined : await thumbPath?.(caller, id);
		const bytes = path === undefined ? undefined : await readFile(path);
		const type = bytes === undefined ? undefined : thumbMimeOf(bytes);
		if (bytes === undefined || type === undefined) {
			res.writeHead(404).end();
			return;
		}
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
		const thumb = THUMB_ROUTE.exec(req.url ?? "");
		if (thumb !== null) {
			res.setHeader("Access-Control-Allow-Origin", "*");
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
		const deliver =
			held?.kind === "recording" && recordingToken !== undefined
				? () => streamRecording(req, res, held)
				: held?.kind === "page" && page !== null
					? () => streamPageRecording(req, res, held, page[2] ?? "")
					: undefined;
		if (recordingToken !== undefined) res.setHeader("Access-Control-Allow-Origin", "*");
		if (held === undefined || deliver === undefined) {
			res.writeHead(404).end();
			return;
		}
		held.lastSeen = now();
		void serve(req, res, held, deliver).catch(() => {
			if (!res.headersSent) res.writeHead(500).end();
			else res.destroy();
		});
	});
	server.requestTimeout = 30_000;
	server.headersTimeout = 10_000;
	server.maxConnections = MAX_TRANSFERS + KEEP_ALIVE_HEADROOM;

	async function serve(req: IncomingMessage, res: ServerResponse, held: Lease | PageLease, deliver: () => Promise<boolean>): Promise<void> {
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
			const delivered = verdict.ok && verdict.real === held.path && (await deliver());
			if (!delivered && !res.headersSent) res.writeHead(404).end();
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
	async function hold<T extends Lease | PageLease>(token: string, admit: () => Promise<T | undefined>): Promise<T | undefined> {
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
			if (lease === undefined) return undefined;
			lease.lastSeen = now();
			leases.set(token, lease);
			return lease;
		} finally {
			pendingAdmissions.delete(token);
		}
	}
	return {
		origin,
		thumbBase(ref: SessionRef) {
			const capability = createHmac("sha256", thumbKey).update(ref.sessionId).update("\0").update(ref.token ?? "").digest("hex").slice(0, 48);
			thumbCallers.delete(capability);
			thumbCallers.set(capability, ref);
			for (const [oldest] of thumbCallers) {
				if (thumbCallers.size <= MAX_THUMB_CALLERS) break;
				thumbCallers.delete(oldest);
			}
			return `${origin}/thumbs/${capability}`;
		},
		forgetSession(sessionId: string) {
			for (const [capability, ref] of thumbCallers) if (ref.sessionId === sessionId) thumbCallers.delete(capability);
		},
		async acquire(path: string, size: number, mtimeMs: number, meta: unknown, token: string) {
			const lease = await hold(token, () => admitRecording(fence, path, size, mtimeMs, meta));
			if (lease === undefined) throw new Error("Recording opening was cancelled.");
			await markPlaying(lease);
			return { url: `${origin}/media/${token}`, token, mime: lease.mime };
		},
		async acquirePage(path: string, meta: unknown, token: string, from?: string) {
			const lease = await hold(token, () => admitPage(fence, path, meta, from, home));
			return lease === undefined ? { token } : { base: `${origin}/page/${token}/`, token };
		},
		release,
		renew(token: string) {
			const lease = leases.get(token);
			if (lease !== undefined) {
				lease.lastSeen = now();
				if (lease.kind === "recording") void markPlaying(lease);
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
