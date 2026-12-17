import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { commentMark } from "@inso/palace-store/anchors";
import { writeFileAtomic } from "../../../../lib/durable-file.mjs";
import type {
	CommentView,
	FileItem,
	PalaceQuery,
	PalaceWrite,
	QueryResultOf,
	ShareSummaryView,
	ShareView,
	TypedAnchor,
	WriteReceipt,
} from "@inso/palace-store/ports";
import type { CommentAnchor } from "@dimension/sdk/artifact-share";
import { classifyFile, type PresentedKind } from "@dimension/sdk/presentation";
import { denyReason, textRefusal } from "../../viewer/src/fence";
import { MAX_THUMB_BYTES } from "../thumbnail";
import { errorMessage, hasCode, LibraryError } from "./errors";
import { pathKey } from "@inso/palace-store/path-key";
import { revokeRemote as defaultRevokeRemote } from "./remote";
import { type RevisionSpan, seqOf } from "./revision";
import { MAX_TAG_CHARS, MAX_TAGS } from "./tags";
import { moveToTrash } from "./trash";
import type {
	ArtifactId,
	ArtifactPatch,
	BlobDirs,
	CommentRow,
	DiscardOutcome,
	Library,
	LibraryComments,
	LibraryFacets,
	LibraryItem,
	LibraryPage,
	LibraryQuery,
	LibraryShares,
	PalaceRef,
	RevokeRemote,
	SessionRef,
	ShareRow,
	ShareSummary,
	StampInput,
	ThumbMime,
	UnrevokedShare,
} from "./types";

export interface PalaceLink {
	query<Q extends PalaceQuery>(ref: PalaceRef, q: Q): Promise<QueryResultOf<Q>>;
	write(ref: PalaceRef, batch: readonly PalaceWrite[], cause?: string): Promise<WriteReceipt>;
	blobDirs(ref: PalaceRef): BlobDirs | undefined;
}

export interface PalaceLibraryOptions {
	readonly home: string;
	readonly link: PalaceLink;
	readonly platform?: NodeJS.Platform;
	readonly revokeRemote?: RevokeRemote;
	readonly trash?: (path: string) => Promise<void>;
}

const HEAD_BYTES = 512;
const CHECK_BATCH = 32;
const MAX_CHECK_IDS = 200;
const MAX_TITLE_CHARS = 200;
const MAX_NOTE_CHARS = 4000;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const LIBRARY_CAUSE = "library";
const THUMB_EXTENSIONS: Record<ThumbMime, string> = { "image/webp": "webp", "image/png": "png", "image/jpeg": "jpg" };
const THUMB_KEY_CHARS = 16;

type Checked = Pick<LibraryItem, "id" | "state" | "size" | "mtimeMs">;

function cleanText(field: string, value: string | null | undefined, max: number): string | null | undefined {
	if (value === undefined || value === null) return value;
	const trimmed = value.trim();
	if ([...trimmed].length > max) throw new LibraryError(`${field} is longer than ${max} characters`);
	return trimmed === "" ? null : trimmed;
}

function cleanTags(tags: readonly string[] | undefined): string[] | undefined {
	if (tags === undefined) return undefined;
	const seen = new Set<string>();
	const clean: string[] = [];
	for (const tag of tags) {
		const trimmed = tag.trim();
		if (trimmed === "") continue;
		if ([...trimmed].length > MAX_TAG_CHARS) throw new LibraryError(`a tag is longer than ${MAX_TAG_CHARS} characters`);
		const folded = trimmed.toLowerCase();
		if (seen.has(folded)) continue;
		seen.add(folded);
		clean.push(trimmed);
	}
	if (clean.length > MAX_TAGS) throw new LibraryError(`an artifact takes at most ${MAX_TAGS} tags`);
	return clean;
}

export function thumbMimeOf(bytes: Uint8Array): ThumbMime | undefined {
	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (Buffer.from(bytes.subarray(0, 4)).toString("latin1") === "RIFF" && Buffer.from(bytes.subarray(8, 12)).toString("latin1") === "WEBP") return "image/webp";
	return undefined;
}

export function shareUrl(baseUrl: string, remoteId: string): string {
	return `${baseUrl.replace(/\/+$/, "")}/a/${encodeURIComponent(remoteId)}`;
}

export function keptBlobFile(palaceBlobsDir: string, sha256: string): string {
	return join(palaceBlobsDir, "sha256", sha256.slice(0, 2), sha256.slice(2, 4), sha256);
}

function anchorOf(view: CommentView): CommentAnchor | undefined {
	const typed = view.anchor;
	const at: CommentAnchor = {
		...(view.pageNo === null ? {} : { page: view.pageNo }),
		...(view.tStartMs === null ? {} : { startMs: view.tStartMs }),
		...(view.tEndMs === null ? {} : { endMs: view.tEndMs }),
	};
	if (typed?.kind === "text") return { text: { quote: typed.anchor.quote, prefix: typed.anchor.prefix, suffix: typed.anchor.suffix }, ...at };
	if (typed?.kind === "spatial") return { shape: typed.anchor.shape as CommentAnchor["shape"], ...at };
	return Object.keys(at).length === 0 ? undefined : at;
}

function summaryOf(view: ShareSummaryView): ShareSummary {
	return {
		id: view.shareId,
		host: view.host,
		url: shareUrl(view.baseUrl ?? "", view.remoteId ?? view.shareId),
		audience: view.audience as ShareSummary["audience"],
		version: view.version,
		versionAt: view.versionAt,
		allowComments: view.allowComments,
		...(view.expiresAt === null ? {} : { expiresAt: view.expiresAt }),
		...(view.revokedAt === null ? {} : { revokedAt: view.revokedAt }),
		comments: view.comments,
		unread: view.unread,
	};
}

function rowOf(view: ShareView): ShareRow {
	if (view.secret === null) throw new LibraryError(`this session cannot read the keys of share ${view.shareId}`);
	return {
		id: view.shareId,
		artifactId: view.recordId,
		host: view.host,
		remoteId: view.remoteId ?? "",
		baseUrl: view.baseUrl ?? "",
		key: view.secret.contentKey,
		ownerToken: view.secret.ownerToken,
		audience: view.audience as ShareRow["audience"],
		version: view.version,
		versionAt: view.versionAt,
		allowComments: view.allowComments,
		createdAt: view.createdAt,
		...(view.expiresAt === null ? {} : { expiresAt: view.expiresAt }),
		...(view.revokedAt === null ? {} : { revokedAt: view.revokedAt }),
		...(view.commentsSeenAt === null ? {} : { commentsSeenAt: view.commentsSeenAt }),
	};
}

function commentOf(view: CommentView, shareUrls: ReadonlyMap<string, string>): CommentRow & { readonly shareUrl: string } {
	const anchor = anchorOf(view);
	return {
		id: view.annotationId,
		shareId: view.shareId ?? "",
		...(view.remoteId === null ? {} : { remoteId: view.remoteId }),
		author: view.authorName,
		body: view.body,
		...(anchor === undefined ? {} : { anchor }),
		createdAt: view.createdAt,
		...(view.readAt === null ? {} : { readAt: view.readAt }),
		...(view.resolvedAt === null ? {} : { resolvedAt: view.resolvedAt }),
		shareUrl: shareUrls.get(view.shareId ?? "") ?? "",
	};
}

export function createPalaceLibrary(options: PalaceLibraryOptions): Library {
	const { home, link } = options;
	const platform = options.platform ?? process.platform;
	const revokeRemote = options.revokeRemote ?? defaultRevokeRemote;
	const trashFile = options.trash ?? ((path: string) => moveToTrash(path, platform));
	const sessionWorkspaces = new Map<string, string | null>();

	/** The ops this call's own writes committed (made with the span's own ref), counted per `witnessed`
	 *  span; concurrent spans never mix. */
	const ownOps = new AsyncLocalStorage<{ readonly ref: PalaceRef; count: number }>();

	const write = async (ref: PalaceRef, batch: readonly PalaceWrite[]): Promise<WriteReceipt> => {
		const receipt = await link.write(ref, batch, LIBRARY_CAUSE);
		const own = ownOps.getStore();
		if (own?.ref === ref) own.count += Math.max(0, receipt.lastSeq - receipt.firstSeq + 1);
		return receipt;
	};

	function itemsOf(files: readonly FileItem[]): LibraryItem[] {
		return files.map(file => {
			const { file: fields } = file;
			const thumbSha = fields.state === "discarded" ? null : (fields.thumbSha256 ?? fields.posterSha256);
			return {
				id: file.recordId,
				path: fields.originPath ?? "",
				name: fields.name,
				...(file.title === fields.name ? {} : { title: file.title }),
				...(fields.note === null ? {} : { note: fields.note }),
				tags: file.tags,
				kind: fields.fileKind as PresentedKind,
				mime: fields.mime,
				size: fields.size,
				mtimeMs: fields.mtimeMs ?? file.updatedAt,
				...(fields.width === null ? {} : { width: fields.width }),
				...(fields.height === null ? {} : { height: fields.height }),
				...(fields.durationMs === null ? {} : { durationMs: fields.durationMs }),
				...(file.workspacePath === null ? {} : { workspace: file.workspacePath }),
				...(file.madeIn === null ? {} : { sessionId: file.madeIn }),
				source: fields.source,
				starred: fields.starred,
				state: fields.state,
				createdAt: file.createdAt,
				presentedAt: file.updatedAt,
				...(fields.openedAt === null ? {} : { openedAt: fields.openedAt }),
				...(fields.discardedAt === null ? {} : { discardedAt: fields.discardedAt }),
				hasThumb: thumbSha !== null,
				...(thumbSha === null ? {} : { thumbKey: thumbSha.slice(0, THUMB_KEY_CHARS) }),
				shares: file.shares.map(summaryOf),
			};
		});
	}

	async function fileItem(ref: PalaceRef, id: ArtifactId): Promise<FileItem | undefined> {
		return (await link.query(ref, { q: "fileItems", ids: [id] }))[0];
	}

	async function get(ref: PalaceRef, id: ArtifactId): Promise<LibraryItem | undefined> {
		const found = await fileItem(ref, id);
		return found === undefined ? undefined : itemsOf([found])[0];
	}

	async function requireItem(ref: PalaceRef, id: ArtifactId): Promise<LibraryItem> {
		const item = await get(ref, id);
		if (item === undefined) throw new LibraryError(`no artifact ${id} in the library`);
		return item;
	}

	async function revision(ref: PalaceRef): Promise<string> {
		return await link.query(ref, { q: "revision" });
	}

	/** A write's revision span. It is `foreign` when the marker moved by more than this call's own ops,
	 *  i.e. another writer committed inside it, so the View reloads instead of adopting it. */
	async function witnessed<T>(ref: PalaceRef, run: () => Promise<T>): Promise<{ readonly value: T; readonly span: RevisionSpan }> {
		const before = await revision(ref);
		const own = { ref, count: 0 };
		const value = await ownOps.run(own, run);
		const after = await revision(ref);
		const moved = seqOf(after) - seqOf(before);
		return { value, span: moved === own.count ? { before, after } : { before, after, foreign: true } };
	}

	async function workspaceOf(ref: SessionRef): Promise<string | undefined> {
		const known = sessionWorkspaces.get(ref.sessionId);
		if (known !== undefined) return known ?? undefined;
		const receipt = await write(ref, [{ w: "place.stamp", target: { session: ref.sessionId } }]);
		const placeId = receipt.ids[0];
		const chain = placeId === undefined ? [] : await link.query(ref, { q: "placeChain", placeId });
		const workspace = chain.find(place => place.rung === "workspace")?.path ?? null;
		sessionWorkspaces.set(ref.sessionId, workspace);
		return workspace ?? undefined;
	}

	async function query(ref: SessionRef, request: LibraryQuery): Promise<LibraryPage> {
		const page = await link.query(ref, {
			q: "files",
			...(request.q === undefined || request.q.trim() === "" ? {} : { text: request.q }),
			...(request.kinds === undefined ? {} : { kinds: request.kinds }),
			...(request.tags === undefined ? {} : { tags: request.tags }),
			...(request.workspace === undefined ? {} : { below: request.workspace as `/${string}` }),
			...(request.state === undefined ? {} : { state: request.state }),
			...(request.starred === undefined ? {} : { starred: request.starred }),
			...(request.shared === undefined ? {} : { shared: request.shared }),
			...(request.sort === undefined ? {} : { sort: request.sort }),
			...(request.cursor === undefined ? {} : { cursor: request.cursor }),
			...(request.limit === undefined ? {} : { limit: request.limit }),
		});
		return { items: itemsOf(page.items), ...(page.cursor === null ? {} : { next: page.cursor }), total: page.total };
	}

	async function facets(ref: PalaceRef, scope: { readonly workspace?: string; readonly state?: "live" | "discarded" }): Promise<LibraryFacets> {
		const counted = await link.query(ref, {
			q: "fileFacets",
			...(scope.workspace === undefined ? {} : { below: scope.workspace as `/${string}` }),
			...(scope.state === undefined ? {} : { state: scope.state }),
		});
		return {
			kinds: Object.fromEntries(counted.kinds.map(kind => [kind.value, kind.n])),
			workspaces: counted.workspaces.map(workspace => ({ path: workspace.value, count: workspace.n })),
			tags: counted.tags.map(tag => ({ tag: tag.value, count: tag.n })),
			starred: counted.starred,
			shared: counted.shared,
			discarded: counted.discarded,
		};
	}

	async function getByPath(ref: PalaceRef, realPath: string): Promise<LibraryItem | undefined> {
		const found = await link.query(ref, { q: "fileByPath", path: realPath });
		return found === null ? undefined : itemsOf([found])[0];
	}

	function patchWrites(current: FileItem, patch: ArtifactPatch): PalaceWrite[] {
		const writes: PalaceWrite[] = [];
		const title = cleanText("title", patch.title, MAX_TITLE_CHARS);
		if (title !== undefined) writes.push({ w: "record.retitle", recordId: current.recordId, title: title ?? current.file.name });
		const note = cleanText("note", patch.note, MAX_NOTE_CHARS);
		if (patch.durationMs !== undefined && (!Number.isFinite(patch.durationMs) || patch.durationMs < 0)) {
			throw new LibraryError("durationMs must be a number of milliseconds, zero or more");
		}
		if (note !== undefined || patch.starred !== undefined || patch.durationMs !== undefined) {
			writes.push({
				w: "file.mark",
				recordId: current.recordId,
				...(note === undefined ? {} : { note }),
				...(patch.starred === undefined ? {} : { starred: patch.starred }),
				...(patch.durationMs === undefined ? {} : { durationMs: patch.durationMs }),
			});
		}
		const tags = cleanTags(patch.tags);
		if (tags !== undefined) {
			const wanted = new Set(tags.map(tag => tag.toLowerCase()));
			const held = new Set(current.tags.map(tag => tag.toLowerCase()));
			const add = tags.filter(tag => !held.has(tag.toLowerCase()));
			const remove = current.tags.filter(tag => !wanted.has(tag.toLowerCase()));
			if (add.length > 0 || remove.length > 0) writes.push({ w: "file.tag", recordId: current.recordId, add, remove });
		}
		return writes;
	}

	async function update(ref: SessionRef, id: ArtifactId, patch: ArtifactPatch): Promise<LibraryItem> {
		const current = await fileItem(ref, id);
		if (current === undefined) throw new LibraryError(`no artifact ${id} in the library`);
		const writes = patchWrites(current, patch);
		if (writes.length > 0) await write(ref, writes);
		return await requireItem(ref, id);
	}

	function blobDirsOf(ref: PalaceRef): BlobDirs {
		const dirs = link.blobDirs(ref);
		if (dirs === undefined) throw new LibraryError("the host named no blobs directory, so the library cannot reach thumbnail bytes");
		return dirs;
	}

	async function adoptedThumb(ref: SessionRef, bytes: Uint8Array, mime: ThumbMime): Promise<string> {
		if (bytes.length === 0 || bytes.length > MAX_THUMB_BYTES) {
			throw new LibraryError(`a thumbnail is 1 byte to ${MAX_THUMB_BYTES} bytes; this one is ${bytes.length}`);
		}
		if (thumbMimeOf(bytes) !== mime) throw new LibraryError(`the thumbnail bytes are not ${mime}`);
		const { blobsDir } = blobDirsOf(ref);
		const sha = createHash("sha256").update(bytes).digest("hex");
		const target = join(blobsDir, `${sha}.${THUMB_EXTENSIONS[mime]}`);
		await writeFileAtomic(target, bytes);
		return target;
	}

	async function setThumb(ref: SessionRef, id: ArtifactId, bytes: Uint8Array, mime: ThumbMime): Promise<RevisionSpan> {
		const adopt = await adoptedThumb(ref, bytes, mime);
		return (await witnessed(ref, () => write(ref, [{ w: "file.thumb", recordId: id, adopt }]))).span;
	}

	async function stamp(ref: SessionRef, input: StampInput): Promise<LibraryItem> {
		const requested = input.path;
		const refuse = (reason: string) => new LibraryError(`cannot add to the library: ${reason}`);
		if (typeof requested !== "string" || requested.trim() === "") throw refuse("the path is empty");
		if (requested.includes("\0")) throw refuse("the path contains a NUL byte");
		if (!isAbsolute(requested)) throw refuse(`"${requested}" is not an absolute path`);
		const spelling = textRefusal(requested, platform, "presentable");
		if (spelling !== undefined) throw refuse(spelling);
		const early = denyReason(resolve(requested));
		if (early !== undefined) throw refuse(early);
		let real: string;
		try {
			real = await realpath(resolve(requested));
		} catch (error) {
			throw refuse(hasCode(error, "ENOENT", "ENOTDIR") ? `no such file: "${requested}"` : `"${requested}" cannot be resolved (${errorMessage(error)})`);
		}
		if (denyReason(real) !== undefined) throw refuse("it resolves to a protected location (credentials, keys or engine state)");
		const handle = await open(real, READ_FLAGS);
		let facts: { readonly kind: PresentedKind; readonly mime: string; readonly size: number; readonly mtimeMs: number };
		try {
			const opened = await handle.stat();
			if (!opened.isFile()) throw refuse("it is not a regular file");
			const head = Buffer.allocUnsafe(Math.min(HEAD_BYTES, opened.size));
			const { bytesRead } = await handle.read(head, 0, head.length, 0);
			const { kind, mime } = classifyFile(basename(real), head.subarray(0, bytesRead));
			facts = { kind, mime, size: opened.size, mtimeMs: opened.mtimeMs };
		} finally {
			await handle.close();
		}
		const title = cleanText("title", input.title, MAX_TITLE_CHARS) ?? undefined;
		const note = cleanText("note", input.note, MAX_NOTE_CHARS) ?? undefined;
		const tags = cleanTags(input.tags);
		const receipt = await write(ref, [
			{
				w: "file.put",
				input: {
					place: { session: ref.sessionId },
					madeIn: ref.sessionId,
					kind: facts.kind,
					fileKind: facts.kind,
					name: basename(real),
					...(title === undefined ? {} : { title }),
					...(note === undefined ? {} : { note }),
					storage: "linked",
					source: input.source,
					version: {
						size: facts.size,
						mime: facts.mime,
						mtimeMs: facts.mtimeMs,
						...(input.width === undefined ? {} : { width: input.width }),
						...(input.height === undefined ? {} : { height: input.height }),
					},
					local: { originPath: real, mtimeMs: facts.mtimeMs },
				},
			},
		]);
		const id = receipt.ids[0];
		if (id === undefined) throw new LibraryError(`"${requested}" could not be recorded`);
		const current = await fileItem(ref, id);
		if (current === undefined) throw new LibraryError(`"${requested}" could not be recorded`);
		if (current.file.state === "discarded") return await requireItem(ref, id);
		const later = patchWrites(current, {
			...(title === undefined || title === current.title ? {} : { title }),
			...(note === undefined || note === current.file.note ? {} : { note }),
			...(tags === undefined ? {} : { tags: [...new Set([...current.tags, ...tags])] }),
		});
		if (later.length > 0) await write(ref, later);
		if (input.thumb !== undefined) await setThumb(ref, id, input.thumb.bytes, input.thumb.mime);
		return await requireItem(ref, id);
	}

	async function verifiedFile(item: LibraryItem): Promise<string> {
		const real = await realpath(item.path);
		const unchanged = pathKey(real, platform) === pathKey(item.path, platform) && denyReason(real) === undefined && (await stat(real)).isFile();
		if (!unchanged) throw new LibraryError("the path no longer leads to the file that was added, so it was left in place");
		return real;
	}

	async function liveShareRows(ref: PalaceRef, id: ArtifactId): Promise<ShareRow[]> {
		return (await link.query(ref, { q: "shares", recordId: id })).filter(view => view.revokedAt === null).map(rowOf);
	}

	async function discard(ref: SessionRef, id: ArtifactId, request: { readonly trash: boolean }): Promise<DiscardOutcome> {
		const before = await requireItem(ref, id);
		let revoked = 0;
		const unrevoked: UnrevokedShare[] = [];
		const revokes: PalaceWrite[] = [];
		for (const share of await liveShareRows(ref, id)) {
			try {
				await revokeRemote(share);
			} catch (error) {
				if (share.host !== "p2p") {
					unrevoked.push({ shareId: share.id, host: share.host, reason: errorMessage(error) });
					continue;
				}
			}
			revokes.push({ w: "share.revoke", shareId: share.id });
			revoked++;
		}
		await write(ref, [...revokes, { w: "file.mark", recordId: id, state: "discarded" }]);
		let trashed = false;
		let trashError: string | undefined;
		if (request.trash) {
			try {
				await trashFile(await verifiedFile(before));
				trashed = true;
			} catch (error) {
				trashError = hasCode(error, "ENOENT") ? "the file no longer exists" : errorMessage(error);
			}
		}
		return { item: await requireItem(ref, id), trashed, ...(trashError === undefined ? {} : { trashError }), revoked, unrevoked };
	}

	async function check(ref: PalaceRef, ids: readonly ArtifactId[]): Promise<readonly Checked[]> {
		const wanted = [...new Set(ids)].slice(0, MAX_CHECK_IDS);
		if (wanted.length === 0) return [];
		const files = await link.query(ref, { q: "fileItems", ids: wanted });
		const answers = new Map<string, Checked>();
		const changes: PalaceWrite[] = [];
		for (let start = 0; start < files.length; start += CHECK_BATCH) {
			await Promise.all(
				files.slice(start, start + CHECK_BATCH).map(async file => {
					const known: Checked = { id: file.recordId, state: file.file.state, size: file.file.size, mtimeMs: file.file.mtimeMs ?? file.updatedAt };
					if (known.state === "discarded" || file.file.originPath === null) {
						answers.set(file.recordId, known);
						return;
					}
					let next = known;
					try {
						const info = await stat(file.file.originPath);
						const kept = file.file.storage === "kept";
						next = info.isFile() ? { id: file.recordId, state: "live", size: kept ? known.size : info.size, mtimeMs: info.mtimeMs } : { ...known, state: "missing" };
					} catch (error) {
						if (hasCode(error, "ENOENT", "ENOTDIR")) next = { ...known, state: "missing" };
					}
					answers.set(file.recordId, next);
					if (next.state !== known.state || next.size !== known.size || next.mtimeMs !== known.mtimeMs) {
						changes.push(
							next.state === "missing"
								? { w: "file.check", recordId: file.recordId, state: "missing" }
								: { w: "file.check", recordId: file.recordId, state: "live", size: next.size, mtimeMs: next.mtimeMs },
						);
					}
				}),
			);
		}
		if (changes.length > 0) await write(ref, changes);
		return wanted.flatMap(id => answers.get(id) ?? []);
	}

	async function restore(ref: SessionRef, id: ArtifactId): Promise<LibraryItem> {
		const item = await requireItem(ref, id);
		if (item.state !== "discarded") return item;
		await write(ref, [{ w: "file.mark", recordId: id, state: "live" }]);
		await check(ref, [id]);
		return await requireItem(ref, id);
	}

	async function shareUrlsOf(ref: PalaceRef, recordId: string): Promise<Map<string, string>> {
		const views = await link.query(ref, { q: "shares", recordId });
		return new Map(views.map(view => [view.shareId, summaryOf(view).url]));
	}

	const shares: LibraryShares = {
		async insert(ref, row) {
			const batch: PalaceWrite[] = [
				{
					w: "share.create",
					input: {
						shareId: row.id,
						recordId: row.artifactId,
						host: row.host,
						...(row.remoteId === "" ? {} : { remoteId: row.remoteId }),
						...(row.baseUrl === "" ? {} : { baseUrl: row.baseUrl }),
						audience: row.audience,
						version: row.version,
						allowComments: row.allowComments,
						...(row.expiresAt === undefined ? {} : { expiresAt: row.expiresAt }),
						contentKey: row.key,
						ownerToken: row.ownerToken,
					},
				},
				{
					w: "share.update",
					shareId: row.id,
					versionAt: row.versionAt,
					...(row.commentsSeenAt === undefined ? {} : { commentsSeenAt: row.commentsSeenAt }),
				},
			];
			if (row.revokedAt !== undefined) batch.push({ w: "share.revoke", shareId: row.id });
			await write(ref, batch);
		},
		async update(ref, id, patch) {
			const batch: PalaceWrite[] = [];
			const fields = {
				...(patch.version === undefined ? {} : { version: patch.version }),
				...(patch.versionAt === undefined ? {} : { versionAt: patch.versionAt }),
				...(patch.audience === undefined ? {} : { audience: patch.audience }),
				...("expiresAt" in patch ? { expiresAt: patch.expiresAt ?? null } : {}),
				...(patch.allowComments === undefined ? {} : { allowComments: patch.allowComments }),
				...("commentsSeenAt" in patch ? { commentsSeenAt: patch.commentsSeenAt ?? null } : {}),
			};
			if (Object.keys(fields).length > 0) batch.push({ w: "share.update", shareId: id, ...fields });
			if (patch.revokedAt !== undefined) batch.push({ w: "share.revoke", shareId: id });
			if (batch.length > 0) await write(ref, batch);
		},
		async get(ref, id) {
			const [view] = await link.query(ref, { q: "shares", shareId: id });
			return view === undefined ? undefined : rowOf(view);
		},
		async summary(ref, id) {
			const [view] = await link.query(ref, { q: "shares", shareId: id });
			return view === undefined ? undefined : summaryOf(view);
		},
		async forArtifact(ref, artifactId) {
			return (await link.query(ref, { q: "shares", recordId: artifactId })).map(rowOf);
		},
		async live(ref) {
			return (await link.query(ref, { q: "shares", live: true })).map(rowOf);
		},
	};

	const comments: LibraryComments = {
		async upsert(ref, row) {
			const [share] = await link.query(ref, { q: "shares", shareId: row.shareId });
			if (share === undefined) throw new LibraryError(`no share ${row.shareId}`);
			const remoteId = row.remoteId ?? row.id;
			const known = await link.query(ref, { q: "comments", shareId: row.shareId });
			if (known.some(comment => comment.remoteId === remoteId)) return false;
			const mark = commentMark(row.anchor);
			const receipt = await write(ref, [
				{
					w: "annotation.add",
					input: {
						recordId: share.recordId,
						body: row.body,
						anchor: mark.typed,
						at: {
							...(mark.projection.tStartMs === null ? {} : { tStartMs: mark.projection.tStartMs }),
							...(mark.projection.tEndMs === null ? {} : { tEndMs: mark.projection.tEndMs }),
							...(mark.projection.pageNo === null ? {} : { pageNo: mark.projection.pageNo }),
						},
						authorName: row.author,
						shareId: row.shareId,
						remoteId,
						createdAt: row.createdAt,
					},
				},
			]);
			const annotationId = receipt.ids[0];
			if (row.readAt !== undefined && annotationId !== undefined) await write(ref, [{ w: "annotation.read", annotationIds: [annotationId] }]);
			return true;
		},
		async forArtifact(ref, artifactId, filter) {
			const found = await link.query(ref, { q: "comments", recordId: artifactId, ...(filter?.unread === true ? { unread: true } : {}) });
			const urls = await shareUrlsOf(ref, artifactId);
			return found.filter(comment => comment.shareId !== null).map(comment => commentOf(comment, urls));
		},
		async get(ref, id) {
			const [found] = await link.query(ref, { q: "comments", annotationId: id });
			if (found === undefined) return undefined;
			return commentOf(found, await shareUrlsOf(ref, found.recordId));
		},
		async byRemoteId(ref, shareId, remoteId) {
			const found = (await link.query(ref, { q: "comments", shareId })).find(comment => comment.remoteId === remoteId);
			if (found === undefined) return undefined;
			return commentOf(found, await shareUrlsOf(ref, found.recordId));
		},
		async latestRemoteId(ref, shareId) {
			let latest: string | undefined;
			for (const comment of await link.query(ref, { q: "comments", shareId })) {
				if (comment.remoteId !== null && (latest === undefined || comment.remoteId > latest)) latest = comment.remoteId;
			}
			return latest;
		},
		async markRead(ref, ids) {
			for (let start = 0; start < ids.length; start += 500) {
				await write(ref, [{ w: "annotation.read", annotationIds: ids.slice(start, start + 500) }]);
			}
		},
	};

	return {
		home,
		workspaceOf,
		query,
		revision,
		witnessed,
		facets,
		get,
		getByPath,
		stamp,
		update,
		discard,
		restore,
		check,
		async markOpened(ref, id) {
			await write(ref, [{ w: "file.mark", recordId: id, opened: true }]);
		},
		setThumb,
		async thumbPath(ref, id) {
			const found = await fileItem(ref, id);
			const sha = found === undefined || found.file.state === "discarded" ? null : (found.file.thumbSha256 ?? found.file.posterSha256);
			return sha === null ? undefined : keptBlobFile(blobDirsOf(ref).palaceBlobsDir, sha);
		},
		async isLent(ref, realPath) {
			const found = await link.query(ref, { q: "fileByPath", path: realPath });
			return found !== null && found.file.state !== "discarded";
		},
		shares,
		comments,
	};
}
