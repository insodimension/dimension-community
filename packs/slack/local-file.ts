import { lstat, mkdir, mkdtemp, open, realpath, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export interface UploadableFile {
	readonly name: string;
	readonly bytes: Buffer;
}

function inside(root: string, target: string): string | null {
	const rel = relative(root, target);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
	return rel;
}

async function linkOnTheWay(base: string, named: string): Promise<boolean> {
	let at = base;
	for (const part of named.split(sep)) {
		at = join(at, part);
		if ((await lstat(at)).isSymbolicLink()) return true;
	}
	return false;
}

export async function readUploadable(root: string, requested: string, forbidden: readonly string[]): Promise<UploadableFile> {
	const lexical = resolve(root, requested);
	let real: string;
	let realRoot: string;
	try {
		[real, realRoot] = await Promise.all([realpath(lexical), realpath(root)]);
	} catch {
		throw new Error(`There is no file at ${requested}.`);
	}
	const rel = inside(realRoot, real);
	if (rel === null) {
		throw new Error(`${requested} is outside the session's folder, so it is not uploaded.`);
	}
	if (rel.split(sep).some(part => part.startsWith("."))) {
		throw new Error(`${requested} is in a hidden file or folder, so it is not uploaded.`);
	}
	const lexicalRoot = resolve(root);
	const viaLexical = inside(lexicalRoot, lexical);
	const named = viaLexical ?? inside(realRoot, lexical);
	if (named === null) {
		throw new Error(`${requested} cannot be matched to the session's folder; give a path inside it.`);
	}
	if (await linkOnTheWay(viaLexical === null ? realRoot : lexicalRoot, named)) {
		throw new Error(`${requested} goes through a link, so it is not uploaded.`);
	}
	if (!(await stat(real)).isFile()) throw new Error(`${requested} is not a file.`);
	const secrets = await Promise.all(forbidden.map(path => stat(path, { bigint: true }).catch(() => null)));
	const handle = await open(real, "r");
	try {
		const info = await handle.stat({ bigint: true });
		if (secrets.some(secret => secret !== null && secret.ino !== 0n && secret.ino === info.ino && secret.dev === info.dev)) {
			throw new Error(`${requested} is a saved Slack token, so it is not uploaded.`);
		}
		const size = Number(info.size);
		if (size === 0) throw new Error(`${requested} is empty.`);
		if (size > MAX_UPLOAD_BYTES) throw new Error(`${requested} is ${size} bytes; the limit is ${MAX_UPLOAD_BYTES}.`);
		const buffer = Buffer.allocUnsafe(size + 1);
		const { bytesRead } = await handle.read(buffer, 0, size + 1, 0);
		if (bytesRead !== size) throw new Error(`${requested} changed while it was being read.`);
		return { name: basename(real), bytes: buffer.subarray(0, size) };
	} finally {
		await handle.close();
	}
}

export interface SlackFileBlob {
	readonly uri: string;
	readonly mimeType: string;
	readonly data: string;
}

export interface SavedSlackFile {
	readonly path: string;
	readonly bytes: number;
}

export type SlackFileSaver = (file: SlackFileBlob) => Promise<SavedSlackFile>;

const EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
	"application/msword": ".doc",
	"application/vnd.ms-excel": ".xls",
	"application/vnd.ms-powerpoint": ".ppt",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
	"application/octet-stream": ".bin",
};

function extensionOf(mimeType: string): string {
	const known = EXTENSION_BY_MIME[mimeType];
	if (known) return known;
	const subtype = mimeType.split("/")[1] ?? "";
	return /^[a-z0-9]{1,8}$/.test(subtype) ? `.${subtype}` : ".bin";
}

function fileNameOf(file: SlackFileBlob): string {
	const last = file.uri.split(/[/:]/).filter(Boolean).pop() ?? "";
	const safe = last.replace(/[^\w.-]/g, "_").replace(/^\.+/, "") || "slack-file";
	return extname(safe) ? safe : `${safe}${extensionOf(file.mimeType)}`;
}

const PRIVATE_FOLDER_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export function createSlackFileSaver(root: string): SlackFileSaver {
	return async file => {
		const bytes = Buffer.from(file.data, "base64");
		await mkdir(root, { recursive: true, mode: PRIVATE_FOLDER_MODE });
		const folder = await mkdtemp(join(root, "file-"));
		const path = join(folder, fileNameOf(file));
		await writeFile(path, bytes, { mode: PRIVATE_FILE_MODE, flag: "wx" });
		return { path, bytes: bytes.length };
	};
}
