import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACTORY_GRANT_META_KEY } from "@dimension/sdk/artifactory";
import { createFence } from "../src/fence";
import { startMediaServer, type MediaServer } from "../src/media-server";

function wav(samples: number): Buffer {
	const bytes = Buffer.alloc(44 + samples * 2);
	bytes.write("RIFF", 0, "latin1");
	bytes.writeUInt32LE(36 + samples * 2, 4);
	bytes.write("WAVEfmt ", 8, "latin1");
	bytes.writeUInt32LE(16, 16);
	bytes.writeUInt16LE(1, 20);
	bytes.writeUInt16LE(1, 22);
	bytes.writeUInt32LE(8000, 24);
	bytes.writeUInt32LE(16000, 28);
	bytes.writeUInt16LE(2, 32);
	bytes.writeUInt16LE(16, 34);
	bytes.write("data", 36, "latin1");
	bytes.writeUInt32LE(samples * 2, 40);
	return bytes;
}

const CLIP = wav(800);
const PAGE = [
	"<!doctype html>",
	"<audio src='clips/a.wav'></audio>",
	'<audio src="clips/b%20c.wav"></audio>',
	"<audio src='notes.txt'></audio>",
	"<audio src='id_rsa.wav'></audio>",
	"<audio src='linked/out.wav'></audio>",
	"<audio src='../elsewhere/out.wav'></audio>",
	"<script>new Audio(\"clips/scripted.wav\")</script>",
].join("");

let directory: string;
let pages: string;
let pagePath: string;
let outsidePath: string;
let server: MediaServer;

beforeEach(async () => {
	directory = await realpath(await mkdtemp(join(tmpdir(), "viewer-page-")));
	pages = join(directory, "work", "board");
	await mkdir(join(pages, "clips"), { recursive: true });
	await mkdir(join(directory, "elsewhere"), { recursive: true });
	pagePath = join(pages, "ratings.html");
	outsidePath = join(directory, "elsewhere", "out.wav");
	await writeFile(pagePath, PAGE);
	for (const name of ["a.wav", "b c.wav", "scripted.wav", "unnamed.wav"]) await writeFile(join(pages, "clips", name), CLIP);
	await writeFile(join(pages, "notes.txt"), "not a recording");
	await writeFile(join(pages, "id_rsa.wav"), CLIP);
	await writeFile(outsidePath, CLIP);
	server = await startMediaServer(createFence({ home: directory, env: {}, roots: [directory] }), Date.now, undefined, directory);
});

afterEach(async () => {
	await server?.close();
	await rm(directory, { recursive: true, force: true });
});

const freshToken = (): string => randomBytes(24).toString("hex");

function raw(path: string, headers: Record<string, string> = {}) {
	const target = new URL(server.origin);
	return new Promise<{ status: number; headers: IncomingHttpHeaders; bytes: Buffer }>((resolve, reject) => {
		const req = request({ host: target.hostname, port: target.port, path, headers }, res => {
			const chunks: Buffer[] = [];
			res.on("data", chunk => chunks.push(Buffer.from(chunk)));
			res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes: Buffer.concat(chunks) }));
			res.on("error", reject);
		});
		req.on("error", reject);
		req.end();
	});
}

async function openPage(path = pagePath, meta?: unknown, origin?: string) {
	const opened = await server.acquirePage(path, meta, freshToken(), origin);
	if (opened.base === undefined) throw new Error("the page lent nothing");
	return { ...opened, base: opened.base, route: new URL(opened.base).pathname };
}

describe("a page lends the recordings it names, from its own folder", () => {
	test("the base is a folder URL on the recording origin, named by the page's own capability", async () => {
		const { base, token } = await openPage();
		expect(base).toBe(`${server.origin}/page/${token}/`);
	});

	test("a recording the page names is served, whole and by range, from a tag or from a script", async () => {
		const { route } = await openPage();
		const whole = await raw(`${route}clips/a.wav`);
		expect(whole.status).toBe(200);
		expect(whole.headers["content-type"]).toBe("audio/wav");
		expect(whole.bytes.equals(CLIP)).toBe(true);
		const part = await raw(`${route}clips/a.wav`, { Range: "bytes=0-3" });
		expect(part.status).toBe(206);
		expect(part.bytes.toString("latin1")).toBe("RIFF");
		expect((await raw(`${route}clips/b%20c.wav`)).status).toBe(200);
		expect((await raw(`${route}clips/scripted.wav`)).status).toBe(200);
	});

	test("a recording beside the page that the page does not name is refused, so a page cannot probe its folder", async () => {
		const { route } = await openPage();
		expect((await raw(`${route}clips/unnamed.wav`)).status).toBe(404);
		expect((await raw(`${route}Clips/a.wav`)).status).toBe(404);
	});

	test("a page that names no recording holds no lease and gets no base", async () => {
		const quiet = join(pages, "quiet.html");
		await writeFile(quiet, "<!doctype html><p>no sound <a href='#x'>here</a></p><img src='clips/a.wav.png'>");
		const token = freshToken();
		expect(await server.acquirePage(quiet, undefined, token)).toEqual({ token });
		expect(server.renew(token)).toBe(false);
	});

	for (const escape of [
		"../elsewhere/out.wav",
		"clips/../../elsewhere/out.wav",
		"%2e%2e/elsewhere/out.wav",
		"..%2Felsewhere%2Fout.wav",
		"..%5Celsewhere%5Cout.wav",
		"clips//a.wav",
		"%ZZ.wav",
		"clips/a.wav%00",
		"clips/a.wav:stream",
	]) {
		test(`a path that leaves or bends the folder is refused: ${escape}`, async () => {
			const { route } = await openPage();
			expect((await raw(`${route}${escape}`)).status).toBe(404);
		});
	}

	test("an absolute path is refused, as written and encoded", async () => {
		const { route } = await openPage();
		const forward = outsidePath.replaceAll("\\", "/").replaceAll(" ", "%20");
		for (const absolute of [forward, `/${forward}`, encodeURIComponent(outsidePath), encodeURIComponent(forward)]) {
			expect((await raw(`${route}${absolute}`)).status, absolute).toBe(404);
		}
	});

	test("a named link inside the folder that leads out of it is refused", async () => {
		await symlink(join(directory, "elsewhere"), join(pages, "linked"), "junction");
		const { route } = await openPage();
		expect((await raw(`${route}linked/out.wav`)).status).toBe(404);
	});

	test("only recordings are served: a named text file and a secret's name are refused", async () => {
		const { route } = await openPage();
		expect((await raw(`${route}notes.txt`)).status).toBe(404);
		expect((await raw(`${route}id_rsa.wav`)).status).toBe(404);
		expect((await raw(`${route}ratings.html`)).status).toBe(404);
	});

	test("a page's recordings carry no CORS grant, so page script cannot read their samples; a recording's own route keeps it", async () => {
		const { route } = await openPage();
		const sibling = await raw(`${route}clips/a.wav`, { Origin: "null" });
		expect(sibling.status).toBe(200);
		expect(sibling.headers["access-control-allow-origin"]).toBeUndefined();
		const recording = join(pages, "clips", "a.wav");
		const token = freshToken();
		const stats = await stat(recording);
		await server.acquire(recording, stats.size, stats.mtimeMs, undefined, token);
		expect((await raw(`/media/${token}`, { Origin: "null" })).headers["access-control-allow-origin"]).toBe("*");
	});

	test("only a page opens a folder: a recording or a missing file is refused", async () => {
		await expect(server.acquirePage(join(pages, "clips", "a.wav"), undefined, freshToken())).rejects.toThrow("not a page");
		await expect(server.acquirePage(join(pages, "missing.html"), undefined, freshToken())).rejects.toThrow();
	});

	test("a page released serves nothing, and a page capability is not a recording capability", async () => {
		const { route, token } = await openPage();
		expect((await raw(`/media/${token}`)).status).toBe(404);
		server.release(token);
		expect((await raw(`${route}clips/a.wav`)).status).toBe(404);
	});

	test("a page renews like a recording", async () => {
		const { token } = await openPage();
		expect(server.renew(token)).toBe(true);
		server.release(token);
		expect(server.renew(token)).toBe(false);
	});
});

describe("a page whose folder is too broad lends nothing", () => {
	for (const where of [[], ["Downloads"], ["Desktop"]]) {
		test(`a page in ${where.length === 0 ? "the home folder" : where[0]} is refused`, async () => {
			const folder = join(directory, ...where);
			await mkdir(folder, { recursive: true });
			const page = join(folder, "invoice.html");
			await writeFile(page, PAGE);
			await expect(server.acquirePage(page, undefined, freshToken())).rejects.toThrow("does not lend its recordings");
		});
	}

	test("a page in a folder under Downloads lends its own recordings", async () => {
		const folder = join(directory, "Downloads", "report");
		await mkdir(join(folder, "clips"), { recursive: true });
		await writeFile(join(folder, "index.html"), PAGE);
		await writeFile(join(folder, "clips", "a.wav"), CLIP);
		const { route } = await openPage(join(folder, "index.html"));
		expect((await raw(`${route}clips/a.wav`)).status).toBe(200);
	});
});

describe("a presented copy lends the recordings beside the file it was presented from", () => {
	let copy: string;
	let meta: unknown;

	beforeEach(async () => {
		const blobs = join(directory, ".inso", "agent", "blobs");
		await mkdir(blobs, { recursive: true });
		copy = join(blobs, `${createHash("sha256").update(PAGE).digest("hex")}.html`);
		await writeFile(copy, PAGE);
		meta = { [ARTIFACTORY_GRANT_META_KEY]: { read: [copy] } };
	});

	test("with the original named, the copy's recordings come from the original's folder", async () => {
		const { route } = await openPage(copy, meta, pagePath);
		expect((await raw(`${route}clips/a.wav`)).status).toBe(200);
		expect((await raw(`${route}clips/unnamed.wav`)).status).toBe(404);
	});

	test("without the original the copy lends from the blob store, which holds no recording a page may have", async () => {
		const blobsClips = join(directory, ".inso", "agent", "blobs", "clips");
		await mkdir(blobsClips, { recursive: true });
		await writeFile(join(blobsClips, "a.wav"), CLIP);
		const { route } = await openPage(copy, meta);
		expect((await raw(`${route}clips/a.wav`)).status).toBe(404);
	});

	test("an original that no longer holds what was presented lends nothing", async () => {
		await writeFile(pagePath, `${PAGE}<!-- edited -->`);
		await expect(server.acquirePage(copy, meta, freshToken(), pagePath)).rejects.toThrow("no longer holds what was presented");
	});

	test("an original that is another file with other bytes lends nothing", async () => {
		await expect(server.acquirePage(copy, meta, freshToken(), outsidePath)).rejects.toThrow("no longer holds what was presented");
		await expect(server.acquirePage(copy, meta, freshToken(), "relative/page.html")).rejects.toThrow("no longer holds what was presented");
	});

	test("only a presented copy may name an original", async () => {
		await expect(server.acquirePage(pagePath, undefined, freshToken(), pagePath)).rejects.toThrow("Only a presented copy");
	});
});
