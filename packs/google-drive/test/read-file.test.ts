import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { zipSync } from "fflate";

const DOC = "application/vnd.google-apps.document";
const SHEET = "application/vnd.google-apps.spreadsheet";
const SLIDES = "application/vnd.google-apps.presentation";
const DRAWING = "application/vnd.google-apps.drawing";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const TOKEN = "fake-test-token";
const CUT = 50_000;

const sandbox = mkdtempSync(join(tmpdir(), "drive-read-test-"));
const home = join(sandbox, "home");
const temp = join(sandbox, "temp");
const saveRoot = join(home, ".cache", "dimension-google-drive", "files");
const ENV: Record<string, string> = {
	HOME: home,
	USERPROFILE: home,
	TMPDIR: temp,
	TEMP: temp,
	TMP: temp,
	PI_CODING_AGENT_DIR: join(home, "agent"),
};
const previousEnv = Object.fromEntries(Object.keys(ENV).map(key => [key, process.env[key]]));

type Block = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
interface ReadTool {
	execute(id: string, params: { fileId: string }, signal?: AbortSignal): Promise<{ content: Block[] }>;
}
interface Served {
	name: string;
	mimeType: string;
	size?: string;
	body: (fetchSignal: AbortSignal | null | undefined) => Uint8Array | ReadableStream<Uint8Array>;
}

let readTool: ReadTool;
let convertFileWithMarkit: (path: string) => Promise<{ content: string; ok: boolean }>;
let served: Served;
let requested: string[] = [];
let fetchSpy: { mockRestore(): void };

beforeAll(async () => {
	mkdirSync(join(home, ".config", "dimension-google-drive"), { recursive: true });
	mkdirSync(temp, { recursive: true });
	writeFileSync(
		join(home, ".config", "dimension-google-drive", "token.json"),
		JSON.stringify({ access: TOKEN, refresh: "r", expires: Date.now() + 86_400_000, clientId: "c" }),
	);
	Object.assign(process.env, ENV);
	if (homedir() !== home) throw new Error(`the tool would write under ${homedir()}, not the temporary home`);
	const extension = (await import("../index")).default;
	const tools = new Map<string, ReadTool>();
	await extension({
		registerTool(definition: ReadTool & { name: string }) {
			tools.set(definition.name, definition);
		},
	} as unknown as Parameters<typeof extension>[0]);
	readTool = tools.get("google_drive_read_file")!;
	({ convertFileWithMarkit } = await import("@oh-my-pi/pi-coding-agent/utils/markit"));
});

afterAll(() => {
	for (const [key, value] of Object.entries(previousEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
	requested = [];
	fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		if (new Headers(init?.headers).get("Authorization") !== `Bearer ${TOKEN}`) {
			throw new Error("the test credential was not used");
		}
		if (!url.startsWith("https://www.googleapis.com/drive/v3/files/")) throw new Error(`unexpected fetch ${url}`);
		requested.push(url);
		const fields = new URL(url).searchParams.get("fields");
		if (fields !== null) {
			const size = fields.split(",").includes("size") ? served.size : undefined;
			return Response.json({ id: "f", name: served.name, mimeType: served.mimeType, size });
		}
		return new Response(served.body(init?.signal));
	}) as typeof fetch);
});

afterEach(() => {
	fetchSpy.mockRestore();
});

interface Result {
	blocks: Block[];
	text: string;
	images: Extract<Block, { type: "image" }>[];
	path: string;
}

async function read(name: string, mimeType: string, bytes: Uint8Array): Promise<Result> {
	served = { name, mimeType, body: () => bytes };
	const { content } = await readTool.execute("call", { fileId: "f" });
	const text = content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
	const path = /saved to (.+)/.exec(text)?.[1];
	if (!path) throw new Error(`no saved path in ${text}`);
	return { blocks: content, text, images: content.filter(block => block.type === "image"), path };
}

function chunk(type: string, data: Uint8Array): Buffer {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(Bun.hash.crc32(body));
	return Buffer.concat([length, body, crc]);
}

function noisePng(size: number): Buffer {
	const rows = Buffer.alloc((size * 3 + 1) * size);
	let seed = 1234567;
	for (let y = 0; y < size; y++) {
		for (let x = 1; x <= size * 3; x++) {
			seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
			rows[y * (size * 3 + 1) + x] = seed >>> 24;
		}
	}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(size, 0);
	header.writeUInt32BE(size, 4);
	header.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", new Uint8Array()),
	]);
}

async function noiseJpeg(size: number): Promise<Buffer> {
	return Buffer.from(await new Bun.Image(noisePng(size)).jpeg({ quality: 90 }).bytes());
}

function stream(dictionary: string, data: Uint8Array): Buffer {
	return Buffer.concat([
		Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`),
		data,
		Buffer.from("\nendstream"),
	]);
}

function pdf(textRows: number, jpeg: Uint8Array): Buffer {
	const drawImage = "q 100 0 0 100 100 100 cm /Im1 Do Q";
	const drawText = Array.from(
		{ length: textRows },
		(_, row) => `BT /F1 12 Tf 50 ${750 - row * 16} Td (The harbour opens at nine every weekday, row ${row + 1}) Tj ET\n`,
	).join("");
	const objects: Buffer[] = [
		Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
		Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
		Buffer.from(
			"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> /XObject << /Im1 6 0 R >> >> >>",
		),
		stream("", Buffer.from(`${drawText}${drawImage}`)),
		Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"),
		stream(
			"/Type /XObject /Subtype /Image /Width 128 /Height 128 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode",
			jpeg,
		),
	];
	const parts: Buffer[] = [Buffer.from("%PDF-1.4\n")];
	const offsets: number[] = [];
	let length = parts[0]!.length;
	for (const [index, object] of objects.entries()) {
		const part = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), object, Buffer.from("\nendobj\n")]);
		offsets.push(length);
		length += part.length;
		parts.push(part);
	}
	const table = offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
	parts.push(
		Buffer.from(
			`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`,
		),
	);
	return Buffer.concat(parts);
}

function docx(paragraphs: readonly string[]): Uint8Array {
	const body = paragraphs.map(line => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`).join("");
	const xml = (value: string) => new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>${value}`);
	return zipSync({
		"[Content_Types].xml": xml(
			'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
		),
		"_rels/.rels": xml(
			'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
		),
		"word/document.xml": xml(
			`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
		),
	});
}

function utf8(value: string): Buffer {
	return Buffer.from(value, "utf8");
}

const RAW_BYTES = /[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFD]|JFIF|PK\x03\x04|%PDF-|endstream|ftypisom|SECRETPAYLOAD/;

function shownPart(text: string): string {
	return text.slice(text.indexOf("\n\n") + 2, text.lastIndexOf("\n\n[...cut at"));
}

function savedFolders(): string[] {
	return existsSync(saveRoot) ? readdirSync(saveRoot).sort() : [];
}

async function expectDecodable(images: Result["images"]): Promise<void> {
	for (const image of images) {
		const { width } = await new Bun.Image(Buffer.from(image.data, "base64")).png().bytes().then(png => new Bun.Image(png).metadata());
		expect(width).toBeGreaterThan(0);
	}
}

describe("binary files", () => {
	const mp4 = Buffer.concat([
		Buffer.from([0, 0, 0, 0x20]),
		utf8("ftypisom"),
		Buffer.from([0, 0, 2, 0]),
		utf8("isomiso2avc1mp41SECRETPAYLOAD"),
		Buffer.alloc(4096, 0),
	]);
	const cases: { name: string; mimeType: string; bytes: () => Uint8Array | Promise<Uint8Array> }[] = [
		{ name: "photo.jpg", mimeType: "image/jpeg", bytes: () => noiseJpeg(64) },
		{ name: "report.pdf", mimeType: "application/pdf", bytes: async () => pdf(20, await noiseJpeg(128)) },
		{ name: "letter.docx", mimeType: DOCX, bytes: () => docx(["Dear reader"]) },
		{ name: "clip.mp4", mimeType: "video/mp4", bytes: () => mp4 },
		{
			name: "bundle.zip",
			mimeType: "application/zip",
			bytes: () => zipSync({ "a.txt": utf8("SECRETPAYLOAD") }, { level: 0 }),
		},
		{ name: "mislabelled.txt", mimeType: "text/plain", bytes: () => mp4 },
	];
	for (const item of cases) {
		test(`${item.name} never puts its bytes in a text block and keeps them on disk`, async () => {
			const bytes = await item.bytes();
			const result = await read(item.name, item.mimeType, bytes);
			expect(result.text).not.toMatch(RAW_BYTES);
			expect(result.text.length).toBeLessThan(2_000);
			expect(readFileSync(result.path).equals(Buffer.from(bytes))).toBe(true);
		});
	}
});

describe("documents and images", () => {
	test("a text PDF with a picture on the page returns its text and no image", async () => {
		const result = await read("report.pdf", "application/pdf", pdf(20, await noiseJpeg(128)));
		expect(result.text).toContain("The harbour opens at nine every weekday, row 20");
		expect(result.images).toEqual([]);
	});

	test("a PDF whose page is a JPEG scan returns that scan as a decodable image block", async () => {
		const jpeg = await noiseJpeg(128);
		expect(jpeg.length).toBeGreaterThan(8_000);
		const result = await read("scan.pdf", "application/pdf", pdf(0, jpeg));
		expect(result.images).toHaveLength(1);
		await expectDecodable(result.images);
		expect(result.text).not.toMatch(RAW_BYTES);
	});

	test("an image returns an image block and the path of the saved original", async () => {
		const png = noisePng(32);
		const result = await read("dot.png", "image/png", png);
		expect(result.images).toHaveLength(1);
		await expectDecodable(result.images);
		expect(basename(result.path)).toBe("dot.png");
		expect(readFileSync(result.path).equals(png)).toBe(true);
	});

	const broken: { label: string; name: string; mimeType: string; bytes: Uint8Array }[] = [
		{
			label: "PDF",
			name: "broken.pdf",
			mimeType: "application/pdf",
			bytes: utf8("%PDF-1.4\n\u0000\u0001 this is not a document"),
		},
		{ label: "DOCX", name: "broken.docx", mimeType: DOCX, bytes: Buffer.from([0x50, 0x4b, 3, 4, 0, 1, 2, 3]) },
		{
			label: "image with a valid header",
			name: "half.png",
			mimeType: "image/png",
			bytes: noisePng(64).subarray(0, 60),
		},
		{
			label: "image with no header",
			name: "noise.png",
			mimeType: "image/png",
			bytes: Buffer.from([0, 1, 2, 3, 4, 5]),
		},
	];
	for (const item of broken) {
		test(`a corrupt ${item.label} returns a reason and the path, not an error or a picture`, async () => {
			const result = await read(item.name, item.mimeType, item.bytes);
			expect(result.text).toMatch(/No text could be extracted: \S|The image cannot be shown/);
			expect(existsSync(result.path)).toBe(true);
			expect(result.images).toEqual([]);
		});
	}

	test("a scan PDF holding a corrupt JPEG sends no undecodable image block", async () => {
		const corrupt = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(9_000, 0x41)]);
		const result = await read("badscan.pdf", "application/pdf", pdf(0, corrupt));
		await expectDecodable(result.images);
		expect(existsSync(result.path)).toBe(true);
	});
});

describe("the 50,000-byte cut", () => {
	const lines = Array.from({ length: 4_000 }, (_, index) => `row ${index + 1} ${"x".repeat(index % 40)}`);
	const cases = [
		{ label: "plain lines", all: lines },
		{ label: "blank lines between rows", all: lines.flatMap(line => [line, ""]) },
		{ label: "a line break exactly at the cut", all: ["a".repeat(99), "b".repeat(CUT - 100), "third", "fourth"] },
		{ label: "a line break just before the cut", all: ["a".repeat(CUT - 1), "second"] },
	];
	for (const item of cases) {
		test(`${item.label}: shows whole lines and names the first unshown one`, async () => {
			const result = await read("log.txt", "text/plain", utf8(item.all.join("\n")));
			const shown = shownPart(result.text).split("\n");
			expect(shown).toEqual(item.all.slice(0, shown.length));
			expect(Buffer.byteLength(shown.join("\n"))).toBeLessThanOrEqual(CUT);
			expect(result.text).toContain(`read on "${result.path}:${shown.length + 1}-"`);
		});
	}

	for (const [label, unit] of [
		["two-byte", "é"],
		["three-byte", "€"],
		["four-byte", "𝄞"],
	] as const) {
		test(`a single line of ${label} characters is cut between characters`, async () => {
			const result = await read("one.txt", "text/plain", utf8(`a${unit.repeat(30_000)}`));
			const shown = shownPart(result.text);
			const count = (shown.length - 1) / unit.length;
			expect(shown).toBe(`a${unit.repeat(count)}`);
			expect(Buffer.byteLength(shown)).toBeGreaterThan(CUT - 4);
			expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(CUT);
		});
	}

	test("a file of exactly 50,000 bytes is shown whole with no cut notice", async () => {
		const body = "z".repeat(CUT);
		const result = await read("exact.txt", "text/plain", utf8(body));
		expect(result.text.endsWith(`\n\n${body}`)).toBe(true);
	});

	test("a long DOCX names the first unshown line of the converted text that read would show", async () => {
		const paragraphs = Array.from({ length: 2_000 }, (_, index) => `Paragraph ${index + 1} of the long letter`);
		const result = await read("long.docx", DOCX, docx(paragraphs));
		const converted = (await convertFileWithMarkit(result.path)).content.split("\n");
		const shown = shownPart(result.text).split("\n");
		expect(shown).toEqual(converted.slice(0, shown.length));
		expect(result.text).toContain(`read on "${result.path}:${shown.length + 1}-"`);
	});
});

describe("saved file names", () => {
	for (const name of [
		"a:b.txt",
		"what?.txt",
		"a/b/c.txt",
		"..\\..\\evil.txt",
		"../../etc/passwd",
		"..",
		".",
		".env",
		"...hidden",
		"trailing. . ",
		`${"long".repeat(100)}.txt`,
		"名前".repeat(30),
	]) {
		test(`${JSON.stringify(name.slice(0, 40))} stays one visible file inside its own save folder`, async () => {
			const result = await read(name, "application/octet-stream", utf8("payload"));
			expect(dirname(dirname(result.path))).toBe(saveRoot);
			expect(basename(result.path)).not.toStartWith(".");
			expect(readdirSync(dirname(result.path))).toEqual([basename(result.path)]);
			expect(readFileSync(result.path, "utf8")).toBe("payload");
		});
	}

	const exports: { name: string; source: string; extension: string; exported: string }[] = [
		{ name: "Meeting notes", source: DOC, extension: ".txt", exported: "text/plain" },
		{ name: "Budget", source: SHEET, extension: ".csv", exported: "text/csv" },
		{ name: "Deck", source: SLIDES, extension: ".txt", exported: "text/plain" },
		{ name: "Sketch", source: DRAWING, extension: ".png", exported: "image/png" },
		{ name: "Report v2.1", source: DOC, extension: ".txt", exported: "text/plain" },
		{ name: "Budget 2026.Q1", source: SHEET, extension: ".csv", exported: "text/csv" },
	];
	for (const item of exports) {
		test(`the Google export of "${item.name}" is saved as ${item.extension}`, async () => {
			const bytes = item.exported === "image/png" ? noisePng(16) : utf8("a,b\n1,2");
			const result = await read(item.name, item.source, bytes);
			expect(requested.at(-1)).toEndWith(`/export?mimeType=${encodeURIComponent(item.exported)}`);
			expect(basename(result.path)).toBe(`${item.name}${item.extension}`);
		});
	}
});

async function expectNothingLeft(
	file: { name: string; mimeType: string },
	body: (controller: AbortController, fetchSignal: AbortSignal | null | undefined) => ReadableStream<Uint8Array>,
	message: RegExp,
): Promise<void> {
	const before = savedFolders();
	const controller = new AbortController();
	served = { ...file, body: signal => body(controller, signal) };
	const failure = await readTool.execute("call", { fileId: "f" }, controller.signal).then(
		() => "the download was reported as complete",
		(error: Error) => error.message,
	);
	expect(failure).toMatch(message);
	expect(savedFolders()).toEqual(before);
}

const HALF = { name: "half.bin", mimeType: "application/octet-stream" };

describe("a download that does not finish", () => {

	test("a connection that drops midway leaves no folder", async () => {
		let pulls = 0;
		await expectNothingLeft(
			HALF,
			() =>
				new ReadableStream({
					pull(stream) {
						if (pulls++ === 0) stream.enqueue(new Uint8Array(1024));
						else stream.error(new Error("connection reset"));
					},
				}),
			/connection reset/,
		);
	});

	test("an abort midway leaves no folder", async () => {
		let pulls = 0;
		await expectNothingLeft(
			HALF,
			(controller, fetchSignal) =>
				new ReadableStream({
					start(stream) {
						fetchSignal?.addEventListener("abort", () => stream.error(fetchSignal.reason));
					},
					pull(stream) {
						if (pulls++ === 0) stream.enqueue(new Uint8Array(1024));
						else controller.abort();
					},
				}),
			/abort/i,
		);
	});
});

const LIMIT = 200 * 1024 * 1024;

describe("the 200 MiB download limit", () => {
	test("a file Drive reports as one byte over is refused before its content is asked for", async () => {
		served = { ...HALF, size: String(LIMIT + 1), body: () => utf8("payload") };
		await expect(readTool.execute("call", { fileId: "f" })).rejects.toThrow(/is over 200/);
		expect(requested).toHaveLength(1);
		expect(requested[0]).toContain("?fields=");
	});

	test("a file Drive reports as exactly the limit is downloaded", async () => {
		served = { ...HALF, size: String(LIMIT), body: () => utf8("payload") };
		await readTool.execute("call", { fileId: "f" });
		expect(requested.at(-1)).toEndWith("?alt=media");
	});

	test("a Google export, which reports no size, is stopped while streaming and leaves no folder", async () => {
		const mebibyte = new Uint8Array(1024 * 1024);
		let sent = 0;
		await expectNothingLeft(
			{ name: "Huge notes", mimeType: DOC },
			() =>
				new ReadableStream({
					pull(stream) {
						if (sent++ < 260) stream.enqueue(mebibyte);
						else stream.close();
					},
				}),
			/is over 200/,
		);
	}, 60_000);
});

describe("the saved files folder", () => {
	const HOUR_MS = 60 * 60 * 1000;

	beforeEach(() => {
		rmSync(saveRoot, { recursive: true, force: true });
	});

	function plant(label: string, bytes: number, hoursOld: number): void {
		const folder = join(saveRoot, label);
		const file = join(folder, "kept.bin");
		mkdirSync(folder, { recursive: true });
		writeFileSync(file, "");
		truncateSync(file, bytes);
		const then = new Date(Date.now() - hoursOld * HOUR_MS);
		utimesSync(file, then, then);
		utimesSync(folder, then, then);
	}

	test("reading an unchanged file again keeps one copy; changed content is saved beside it", async () => {
		const first = await read("note.txt", "text/plain", utf8("one"));
		const again = await read("note.txt", "text/plain", utf8("one"));
		expect(again.path).toBe(first.path);
		expect(savedFolders()).toEqual([basename(dirname(first.path))]);

		const changed = await read("note.txt", "text/plain", utf8("two"));
		expect(changed.path).not.toBe(first.path);
		expect(readFileSync(first.path, "utf8")).toBe("one");
		expect(readFileSync(changed.path, "utf8")).toBe("two");
		expect(savedFolders()).toHaveLength(2);
	});

	test("reading an unchanged file again works while the saved copy is open for reading", async () => {
		const first = await read("open.txt", "text/plain", utf8("still being read"));
		const held = openSync(first.path, "r");
		try {
			const again = await read("open.txt", "text/plain", utf8("still being read"));
			expect(again.path).toBe(first.path);
			expect(readFileSync(held, "utf8")).toBe("still being read");
			expect(savedFolders()).toEqual([basename(dirname(first.path))]);
		} finally {
			closeSync(held);
		}
	});

	test("a file over a week old is removed by the next read, a younger one is kept", async () => {
		plant("planted-8-days", 10, 8 * 24);
		plant("planted-2-days", 10, 2 * 24);
		await read("other.txt", "text/plain", utf8("x"));
		expect(savedFolders().filter(name => name.startsWith("planted-"))).toEqual(["planted-2-days"]);
	});

	const overTheTotal: { label: string; files: [string, number, number][]; kept: string[] }[] = [
		{
			label: "removes only the oldest when that brings the total under 1 GB",
			files: [
				["planted-a-newer", 500_000_000, 2 * 24],
				["planted-b-oldest", 400_000_000, 3 * 24],
				["planted-c-recent", 400_000_000, 1],
			],
			kept: ["planted-a-newer", "planted-c-recent"],
		},
		{
			label: "removes nothing at exactly 1 GB",
			files: [
				["planted-a", 600_000_000, 3 * 24],
				["planted-b", 400_000_000, 2 * 24],
			],
			kept: ["planted-a", "planted-b"],
		},
		{
			label: "removes every old file but never one under a day old, even when that one alone is over 1 GB",
			files: [
				["planted-old-a", 100_000_000, 3 * 24],
				["planted-old-b", 100_000_000, 2 * 24],
				["planted-recent", 1_100_000_000, 23],
			],
			kept: ["planted-recent"],
		},
	];
	for (const item of overTheTotal) {
		test(`the total size bound ${item.label}`, async () => {
			for (const [label, bytes, hoursOld] of item.files) plant(label, bytes, hoursOld);
			try {
				await read("other.txt", "text/plain", utf8("x"));
				expect(savedFolders().filter(name => name.startsWith("planted-"))).toEqual(item.kept);
			} finally {
				rmSync(saveRoot, { recursive: true, force: true });
			}
		}, 60_000);
	}
});
