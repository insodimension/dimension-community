import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFence } from "../src/fence";
import { siblingPath, startMediaServer, type MediaServer } from "../src/media-server";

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
let directory: string;
let pages: string;
let pagePath: string;
let outsidePath: string;
let server: MediaServer;

beforeEach(async () => {
	directory = await realpath(await mkdtemp(join(tmpdir(), "viewer-page-")));
	pages = join(directory, "board");
	await mkdir(join(pages, "clips"), { recursive: true });
	await mkdir(join(directory, "elsewhere"), { recursive: true });
	pagePath = join(pages, "ratings.html");
	outsidePath = join(directory, "elsewhere", "out.wav");
	await writeFile(pagePath, "<!doctype html><audio src='clips/a.wav'></audio>");
	await writeFile(join(pages, "clips", "a.wav"), CLIP);
	await writeFile(join(pages, "clips", "b c.wav"), CLIP);
	await writeFile(join(pages, "notes.txt"), "not a recording");
	await writeFile(join(pages, "id_rsa.wav"), CLIP);
	await writeFile(outsidePath, CLIP);
	server = await startMediaServer(createFence({ home: directory, env: {}, roots: [directory] }));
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

async function openPage() {
	const opened = await server.acquirePage(pagePath, undefined, freshToken());
	return { ...opened, route: new URL(opened.base).pathname };
}

describe("a page's folder on the recording origin", () => {
	test("the base is a folder URL on the recording origin, named by the page's own capability", async () => {
		const { base, token } = await openPage();
		expect(base).toBe(`${server.origin}/page/${token}/`);
	});

	test("a recording inside the page's folder is served, whole and by range", async () => {
		const { route } = await openPage();
		const whole = await raw(`${route}clips/a.wav`);
		expect(whole.status).toBe(200);
		expect(whole.headers["content-type"]).toBe("audio/wav");
		expect(whole.bytes.equals(CLIP)).toBe(true);
		const part = await raw(`${route}clips/a.wav`, { Range: "bytes=0-3" });
		expect(part.status).toBe(206);
		expect(part.bytes.toString("latin1")).toBe("RIFF");
		const spaced = await raw(`${route}clips/b%20c.wav`);
		expect(spaced.status).toBe(200);
	});

	for (const escape of [
		"../elsewhere/out.wav",
		"clips/../../elsewhere/out.wav",
		"%2e%2e/elsewhere/out.wav",
		"..%2Felsewhere%2Fout.wav",
		"..%5Celsewhere%5Cout.wav",
		"clips/./a.wav",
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

	test("a link inside the folder that leads out of it is refused", async () => {
		await symlink(join(directory, "elsewhere"), join(pages, "linked"), "junction");
		const { route } = await openPage();
		expect((await raw(`${route}linked/out.wav`)).status).toBe(404);
	});

	test("only recordings are served: a text file and a secret's name are refused even inside the folder", async () => {
		const { route } = await openPage();
		expect((await raw(`${route}notes.txt`)).status).toBe(404);
		expect((await raw(`${route}id_rsa.wav`)).status).toBe(404);
		expect((await raw(`${route}ratings.html`)).status).toBe(404);
	});

	test("only a page opens a folder: a recording or a missing file is refused", async () => {
		await expect(server.acquirePage(join(pages, "clips", "a.wav"), undefined, freshToken())).rejects.toThrow("not a page");
		await expect(server.acquirePage(join(pages, "missing.html"), undefined, freshToken())).rejects.toThrow();
	});

	test("a released page serves nothing, and a page capability is not a recording capability", async () => {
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

describe("siblingPath", () => {
	test("joins clean segments and refuses every other shape", () => {
		const folder = join(directory, "board");
		expect(siblingPath(folder, "clips/a.wav")).toBe(join(folder, "clips", "a.wav"));
		for (const route of ["", "/a.wav", "a/", "..", ".", "a\\b.wav", "C:/x.wav", "a%2fb.wav"]) expect(siblingPath(folder, route), route).toBeUndefined();
	});
});
