import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { loadImageInput } from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { resizeImage } from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import { CONVERTIBLE_EXTENSIONS, convertFileWithMarkit } from "@oh-my-pi/pi-coding-agent/utils/markit";
import { pdfToMarkdown } from "@oh-my-pi/pi-natives";
import { formatBytes, isProbablyBinary, readImageMetadata } from "@oh-my-pi/pi-utils";

const MAX_TEXT_BYTES = 50_000;
const MAX_EXTRACT_BYTES = 50_000_000;
const MAX_SCAN_IMAGES = 5;
const MIN_SCAN_IMAGE_BYTES = 8_000;

// Under the home folder, so no other account of the computer can reach it, as one can in a shared /tmp.
const SAVE_ROOT = join(homedir(), ".cache", "dimension-google-drive", "files");
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
// A saved file is dated by the last read that wrote it. Younger than a day it is never removed, since a session may
// still be reading it; older, it goes after a week, or sooner, oldest first, while the folder holds over 1 GB.
const KEEP_ALWAYS_MS = 24 * 60 * 60 * 1000;
const KEEP_AT_MOST_MS = 7 * KEEP_ALWAYS_MS;
const MAX_SAVED_BYTES = 1_000_000_000;
const PRIVATE_FOLDER_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const NAME_CHARS = 80;

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
	"application/pdf": ".pdf",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
	"application/epub+zip": ".epub",
	"text/plain": ".txt",
	"text/csv": ".csv",
	"image/png": ".png",
	"image/jpeg": ".jpg",
};

export type ReadContent = (TextContent | ImageContent)[];

export interface SavedFile {
	readonly path: string;
	readonly name: string;
	readonly mimeType: string;
}

export function localFileName(name: string, mimeType: string, exported: boolean): string {
	const safe =
		name
			.replace(/[^\p{L}\p{M}\p{N} ._()-]/gu, "_")
			.replace(/^\.+/, "")
			.slice(-NAME_CHARS)
			.replace(/[. ]+$/, "") || "drive-file";
	const extension = EXTENSION_BY_MIME[mimeType];
	if (extension === undefined) return safe;
	const current = extname(safe).toLowerCase();
	const alreadyNamed = current === extension || (!exported && mimeType.startsWith("text/") && current !== "");
	return alreadyNamed || (extension === ".jpg" && current === ".jpeg") ? safe : `${safe}${extension}`;
}

interface SavedFolder {
	readonly path: string;
	readonly writtenAt: number;
	readonly bytes: number;
}

async function measure(path: string): Promise<SavedFolder | undefined> {
	try {
		const entries = [path, ...(await readdir(path)).map(name => join(path, name))];
		const [folder, ...files] = await Promise.all(entries.map(entry => stat(entry)));
		return {
			path,
			writtenAt: Math.max(folder!.mtimeMs, ...files.map(file => file.mtimeMs)),
			bytes: files.reduce((sum, file) => sum + file.size, 0),
		};
	} catch {
		// Another session moved or removed it meanwhile.
		return undefined;
	}
}

async function sweepSaved(): Promise<void> {
	const names = await readdir(SAVE_ROOT);
	const folders = (await Promise.all(names.map(name => measure(join(SAVE_ROOT, name)))))
		.filter(folder => folder !== undefined)
		.sort((a, b) => a.writtenAt - b.writtenAt);
	let held = folders.reduce((sum, folder) => sum + folder.bytes, 0);
	for (const folder of folders) {
		const age = Date.now() - folder.writtenAt;
		if (age <= KEEP_ALWAYS_MS || (age <= KEEP_AT_MOST_MS && held <= MAX_SAVED_BYTES)) return;
		// A file held open elsewhere cannot be removed: it stays until a later read.
		await rm(folder.path, { recursive: true, force: true }).catch(() => {});
		held -= folder.bytes;
	}
}

export function overDownloadLimit(name: string): Error {
	return new Error(`${name} is over ${formatBytes(MAX_DOWNLOAD_BYTES)}, the most this tool downloads.`);
}

async function replaceOrKeepIdenticalOpenCopy(download: string, saved: string): Promise<void> {
	try {
		await rename(download, saved);
	} catch (renameError) {
		const now = new Date();
		await utimes(saved, now, now).catch(() => {
			throw renameError;
		});
	}
}

/** Saves the download in a folder named for its name and content, so reading an unchanged file again keeps one copy. */
export async function saveToDisk(response: Response, fileName: string, signal?: AbortSignal): Promise<string> {
	await mkdir(SAVE_ROOT, { recursive: true, mode: PRIVATE_FOLDER_MODE });
	await sweepSaved();
	const download = await mkdtemp(join(SAVE_ROOT, "download-"));
	const partial = join(download, fileName);
	const digest = createHash("sha256").update(`${fileName}\0`);
	let received = 0;
	try {
		await pipeline(
			response.body ?? [],
			async function* (chunks: AsyncIterable<Uint8Array>) {
				for await (const chunk of chunks) {
					received += chunk.byteLength;
					if (received > MAX_DOWNLOAD_BYTES) throw overDownloadLimit(fileName);
					digest.update(chunk);
					yield chunk;
				}
			},
			createWriteStream(partial, { flags: "wx", mode: PRIVATE_FILE_MODE }),
			{ signal },
		);
		const folder = join(SAVE_ROOT, digest.digest("hex").slice(0, 32));
		await mkdir(folder, { recursive: true, mode: PRIVATE_FOLDER_MODE });
		const path = join(folder, fileName);
		await replaceOrKeepIdenticalOpenCopy(partial, path);
		return path;
	} finally {
		await rm(download, { recursive: true, force: true });
	}
}

function text(value: string): TextContent {
	return { type: "text", text: value };
}

async function headOf(content: Blob, path: string): Promise<string> {
	const head = await content.slice(0, MAX_TEXT_BYTES).bytes();
	const decoder = new TextDecoder();
	if (content.size <= MAX_TEXT_BYTES) return decoder.decode(head);
	const lastBreak = head.lastIndexOf(10);
	const shown = decoder.decode(lastBreak > 0 ? head.subarray(0, lastBreak) : head, { stream: true });
	const rest = lastBreak > 0 ? `${path}:${shown.split("\n").length + 1}-` : path;
	return `${shown}\n\n[...cut at ${formatBytes(MAX_TEXT_BYTES)} of ${formatBytes(content.size)}. Read the rest with read on "${rest}".]`;
}

async function imageContent(file: SavedFile, header: string, mimeType: string): Promise<ReadContent> {
	try {
		const loaded = await loadImageInput({
			path: file.path,
			resolvedPath: file.path,
			cwd: SAVE_ROOT,
			autoResize: true,
			detectedMimeType: mimeType,
		});
		if (loaded) {
			const note = loaded.dimensionNote ? `\n${loaded.dimensionNote}` : "";
			return [text(`${header}${note}`), { type: "image", data: loaded.data, mimeType: loaded.mimeType }];
		}
	} catch (error) {
		return [text(`${header}\n\nThe image cannot be shown: ${(error as Error).message}`)];
	}
	return [text(`${header}\n\nThe image cannot be shown.`)];
}

function embeddedJpegs(pdf: Buffer): Buffer[] {
	const images: Buffer[] = [];
	for (let at = pdf.indexOf("stream"); at !== -1; at = pdf.indexOf("stream", at + 1)) {
		let start = at + "stream".length;
		if (pdf[start] === 13) start++;
		if (pdf[start] === 10) start++;
		if (pdf[start] !== 0xff || pdf[start + 1] !== 0xd8 || pdf[start + 2] !== 0xff) continue;
		const end = pdf.indexOf("endstream", start);
		if (end === -1) break;
		if (end - start >= MIN_SCAN_IMAGE_BYTES) images.push(pdf.subarray(start, end));
		at = end + "endstream".length;
	}
	return images;
}

async function scannedPages(pdf: Buffer, pages: readonly number[]): Promise<ReadContent> {
	const images = embeddedJpegs(pdf);
	const missing = `Text may be missing on page ${pages.join(", ")}: it is mostly or wholly a picture.`;
	if (images.length === 0) return [text(`${missing} The scan is stored in a form this tool cannot show.`)];
	const shown = images.slice(0, MAX_SCAN_IMAGES);
	const resized = await Promise.all(shown.map(bytes => resizeImage({ bytes, mimeType: "image/jpeg" })));
	const decoded = resized.filter(image => !image.decodeFailed);
	if (decoded.length === 0) return [text(`${missing} The scan cannot be shown: its images are damaged.`)];
	const count = decoded.length < images.length ? `${decoded.length} of ${images.length}` : `${decoded.length}`;
	return [
		text(`${missing} Scanned images in the file (${count}, in file order):`),
		...decoded.map((image): ImageContent => ({ type: "image", data: image.data, mimeType: image.mimeType })),
	];
}

async function pdfContent(file: SavedFile, header: string): Promise<ReadContent> {
	const pdf = Buffer.from(await Bun.file(file.path).arrayBuffer());
	try {
		const { markdown, pagesNeedingOcr } = await pdfToMarkdown(pdf);
		const body = markdown ? `\n\n${await headOf(new Blob([markdown]), file.path)}` : "";
		const scans = pagesNeedingOcr.length > 0 ? await scannedPages(pdf, pagesNeedingOcr) : [];
		return [text(`${header}${body}`), ...scans];
	} catch (error) {
		return [text(`${header}\n\nNo text could be extracted: ${(error as Error).message}`)];
	}
}

async function officeContent(file: SavedFile, header: string, signal?: AbortSignal): Promise<ReadContent> {
	const result = await convertFileWithMarkit(file.path, signal);
	const body = result.ok
		? await headOf(new Blob([result.content]), file.path)
		: `No text could be extracted: ${result.error}.`;
	return [text(`${header}\n\n${body}`)];
}

async function documentContent(
	file: SavedFile,
	header: string,
	extension: string,
	signal?: AbortSignal,
): Promise<ReadContent> {
	const size = Bun.file(file.path).size;
	if (size > MAX_EXTRACT_BYTES) {
		return [text(`${header}\n\nNo text was extracted: the file is over ${formatBytes(MAX_EXTRACT_BYTES)}.`)];
	}
	return extension === ".pdf" ? pdfContent(file, header) : officeContent(file, header, signal);
}

function documentExtension(file: SavedFile): string | undefined {
	const extension = EXTENSION_BY_MIME[file.mimeType] ?? extname(file.path).toLowerCase();
	return CONVERTIBLE_EXTENSIONS.has(extension) ? extension : undefined;
}

export async function describeSavedFile(file: SavedFile, signal?: AbortSignal): Promise<ReadContent> {
	const content = Bun.file(file.path);
	const header = `${file.name} (${file.mimeType}, ${formatBytes(content.size)}) saved to ${file.path}`;

	const sniffedImage = (await readImageMetadata(file.path))?.mimeType;
	if (sniffedImage) return imageContent(file, header, sniffedImage);

	const extension = documentExtension(file);
	if (extension) return documentContent(file, header, extension, signal);

	const isText = !(await isProbablyBinary(file.path));
	if (isText) return [text(`${header}\n\n${await headOf(content, file.path)}`)];

	if (file.mimeType.startsWith("image/")) return imageContent(file, header, file.mimeType);
	return [text(`${header}\n\nNot a text, document or image file, so its content is not shown.`)];
}
