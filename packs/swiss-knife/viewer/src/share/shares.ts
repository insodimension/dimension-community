import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { userInfo } from "node:os";
import { TUNNEL_MAX_ANNOUNCED_SHARES } from "@dimension/artifact-host/tunnel-protocol";
import {
	AspError,
	type Audience,
	audienceAllowedBy,
	type CommentAnchor,
	decodeBase64Url,
	deriveCommentKey,
	encodeBase64Url,
	generateContentKey,
	importContentKey,
	newVersionPrefix,
	type SharePolicy,
	sealComment,
	sealedSize,
	sealManifest,
	shareLink,
} from "@dimension/sdk/artifact-share";
import { errorMessage } from "../../../src/library/errors";
import { deleteRemoteShare, revokeRemote } from "../../../src/library/remote";
import type { RevisionSpan } from "../../../src/library/revision";
import type { CommentRow, Library, LibraryItem, SessionRef, ShareRow, ShareSummary } from "../../../src/library/types";
import { fileChanged } from "../../../src/library/versions";
import type { Fence } from "../fence";
import { type ChunkSource, FileChangedError, openChunkSource } from "./chunk-source";
import type { CommentSync } from "./comments";
import type { HostDirectory } from "./directory";
import { StoredFileError } from "./fs-json";
import { HostClient, HostRequestError, type PostedComment } from "./host-api";
import { HostConfigError, P2P_HOST_ID } from "./hosts";
import { buildManifest } from "./manifest";
import type { P2pRuntime } from "./p2p";
import { type PendingUpload, uploadVersion } from "./upload";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 8;
const MAX_PROGRESS_ENTRIES = 64;
const COMMENT_CATCH_UP_MS = 4000;
const MAX_AUTHOR_CHARS = 80;
const OPEN_LINK_ONLY = "a link from this computer is open to anyone who has it; signing in needs your own server";
const BUSY = "that file is already being shared; wait for it to finish";

function audienceKey(audience: Audience): string {
	if (audience.kind === "link") return "link";
	const sorted = (values: readonly string[] | undefined) => [...(values ?? [])].map(value => value.toLowerCase()).sort();
	return JSON.stringify(["signin", sorted(audience.emails), sorted(audience.domains)]);
}

/** The link a new share of this file would duplicate: open, on the same server, for the same people. */
function sameLink(shares: readonly ShareSummary[], host: string, audience: Audience, now: number): ShareSummary | undefined {
	const wanted = audienceKey(audience);
	return shares.find(
		share => share.host === host && share.revokedAt === undefined && (share.expiresAt === undefined || share.expiresAt > now) && audienceKey(share.audience) === wanted,
	);
}

export class ShareError extends Error {
	override readonly name = "ShareError";
}

export type SharePhase = "sealing" | "uploading" | "done" | "failed";

export interface ShareProgress {
	readonly phase: SharePhase;
	readonly sent: number;
	readonly total: number;
	readonly error?: string;
	/** On `done`: the link as it now stands and what the share did to it, so a View that lost the call's answer reads the truth. */
	readonly share?: ShareSummary;
	readonly outcome?: ShareOutcome;
	readonly shareId?: string;
}

export interface CreateShareInput {
	readonly artifactId: string;
	readonly host: string;
	readonly audience: Audience;
	readonly expiresInDays?: number;
	readonly allowComments: boolean;
}

export interface ShareUpdateInput {
	readonly shareId: string;
	readonly audience?: Audience;
	readonly expiresInDays?: number;
	readonly allowComments?: boolean;
}

export type ShareOutcome = "created" | "updated" | "unchanged";
export type CreatedShare = ShareSummary & { readonly link: string; readonly outcome: ShareOutcome };
export type CommentWithUrl = CommentRow & { readonly shareUrl: string };

export interface RevokeOutcome {
	readonly shareId: string;
	readonly revokedAt: number;
	readonly warning?: string;
}

export interface ShareServiceOptions {
	readonly library: Library;
	readonly fence: Fence;
	readonly directory: HostDirectory;
	readonly p2p: P2pRuntime;
	readonly sync: CommentSync;
	readonly onSharesChanged: () => void;
	readonly now?: () => number;
	readonly displayName?: () => Promise<string | undefined>;
}

interface UploadSession {
	readonly pending: PendingUpload;
	readonly keyBytes: Uint8Array;
	readonly key: CryptoKey;
	readonly baseUrl: string;
	readonly signature?: string;
	readonly expiresAt?: number;
}

function failureMessage(error: unknown): string {
	const known =
		error instanceof ShareError ||
		error instanceof HostRequestError ||
		error instanceof HostConfigError ||
		error instanceof FileChangedError ||
		error instanceof StoredFileError;
	return known ? error.message : `sharing failed: ${errorMessage(error)}`;
}

function sameFingerprint(session: UploadSession, source: ChunkSource): boolean {
	return session.pending.fingerprint.size === source.size && session.pending.fingerprint.mtimeMs === source.mtimeMs;
}

export class ShareService {
	readonly #options: ShareServiceOptions;
	readonly #library: Library;
	readonly #now: () => number;
	readonly #abort = new AbortController();
	readonly #running = new Set<string>();
	readonly #progress = new Map<string, ShareProgress>();
	readonly #sessions = new Map<string, UploadSession>();

	constructor(options: ShareServiceOptions) {
		this.#options = options;
		this.#library = options.library;
		this.#now = options.now ?? Date.now;
	}

	close(): void {
		this.#abort.abort();
	}

	progress(artifactId: string): ShareProgress {
		return this.#progress.get(artifactId) ?? { phase: "done", sent: 0, total: 0 };
	}

	#report(artifactId: string, progress: ShareProgress): void {
		this.#progress.delete(artifactId);
		this.#progress.set(artifactId, progress);
		for (const [oldest] of this.#progress) {
			if (this.#progress.size <= MAX_PROGRESS_ENTRIES) break;
			this.#progress.delete(oldest);
		}
	}

	async summarize(ref: SessionRef, shareId: string): Promise<ShareSummary> {
		const summary = await this.#library.shares.summary(ref, shareId);
		if (summary === undefined) throw new ShareError("that share does not exist");
		return summary;
	}

	async #liveItem(ref: SessionRef, artifactId: string): Promise<LibraryItem> {
		const item = await this.#library.get(ref, artifactId);
		if (item === undefined) throw new ShareError("that file is not in your library");
		if (item.state === "discarded") throw new ShareError("that file was discarded, so it cannot be shared");
		if (item.state === "missing") throw new ShareError("that file is no longer on this computer");
		return item;
	}

	async #realPath(ref: SessionRef, item: LibraryItem): Promise<string> {
		const verdict = await this.#options.fence.check(item.path);
		if (!verdict.ok) throw new ShareError(`that file cannot be shared: ${verdict.reason}`);
		if ((await this.#library.getByPath(ref, verdict.real))?.id !== item.id) throw new ShareError("that file moved since it was added to your library; open the library to refresh it");
		return verdict.real;
	}

	async #liveRow(ref: SessionRef, shareId: string): Promise<ShareRow> {
		const row = await this.#library.shares.get(ref, shareId);
		if (row === undefined) throw new ShareError("that share does not exist");
		if (row.revokedAt !== undefined) throw new ShareError("that link has been revoked");
		return row;
	}

	async linkOf(ref: SessionRef, shareId: string): Promise<string> {
		const row = await this.#liveRow(ref, shareId);
		return shareLink({ base: row.baseUrl, id: row.remoteId, key: decodeBase64Url(row.key) });
	}

	async #track<T>(artifactId: string, work: () => Promise<T>): Promise<T> {
		if (this.#running.has(artifactId)) throw new ShareError(BUSY);
		this.#running.add(artifactId);
		this.#report(artifactId, { phase: "sealing", sent: 0, total: 0 });
		try {
			return await work();
		} catch (error) {
			const last = this.progress(artifactId);
			const message = failureMessage(error);
			this.#report(artifactId, { phase: "failed", sent: last.sent, total: last.total, error: message });
			throw error instanceof ShareError ? error : new ShareError(message);
		} finally {
			this.#running.delete(artifactId);
		}
	}

	async #finish(ref: SessionRef, artifactId: string, shareId: string, outcome: ShareOutcome): Promise<void> {
		const { total } = this.progress(artifactId);
		this.#report(artifactId, { phase: "done", sent: total, total, shareId, share: await this.summarize(ref, shareId), outcome });
	}

	/**
	 * One file, one link per server and audience: sharing a file that already has that link publishes the current file
	 * to it as a new version when the file changed since, so the people who have it and their comments carry over.
	 */
	async create(ref: SessionRef, input: CreateShareInput): Promise<CreatedShare> {
		const item = await this.#liveItem(ref, input.artifactId);
		const existing = sameLink(item.shares, input.host, input.audience, this.#now());
		return this.#track(item.id, async () => {
			const { id, outcome } =
				existing !== undefined
					? { id: existing.id, outcome: await this.#reuse(ref, item, existing.id, input) }
					: { id: (input.host === P2P_HOST_ID ? await this.#createP2p(ref, input, item) : await this.#createHosted(ref, input, item)).id, outcome: "created" as const };
			await this.#finish(ref, item.id, id, outcome);
			this.#options.onSharesChanged();
			return { ...(await this.summarize(ref, id)), link: await this.linkOf(ref, id), outcome };
		});
	}

	async #reuse(ref: SessionRef, item: LibraryItem, shareId: string, input: CreateShareInput): Promise<ShareOutcome> {
		const before = await this.#liveRow(ref, shareId);
		if (before.allowComments !== input.allowComments || input.expiresInDays !== undefined) {
			await this.update(ref, { shareId, allowComments: input.allowComments, ...(input.expiresInDays === undefined ? {} : { expiresInDays: input.expiresInDays }) });
		}
		const row = await this.#liveRow(ref, shareId);
		if (!fileChanged(row, (await stat(await this.#realPath(ref, item))).mtimeMs)) return "unchanged";
		await this.#publishVersion(ref, row);
		return "updated";
	}

	#checkPolicy(audience: Audience, expiresInDays: number | undefined, policy: SharePolicy, oidc: boolean, size: number | undefined): void {
		const refusal = audienceAllowedBy(audience, policy);
		if (refusal !== undefined) throw new ShareError(refusal);
		if (audience.kind === "signin" && !oidc) throw new ShareError("this server has no sign-in set up, so a link that needs signing in cannot be made here");
		if (expiresInDays !== undefined && expiresInDays > policy.maxDays) throw new ShareError(`this server keeps shares for at most ${policy.maxDays} days`);
		if (size !== undefined && size > policy.maxBytes) throw new ShareError(`this server accepts files up to ${policy.maxBytes} bytes; this one is ${size}`);
	}

	async #createP2p(ref: SessionRef, input: CreateShareInput, item: LibraryItem): Promise<ShareRow> {
		if (input.audience.kind !== "link") throw new ShareError(OPEN_LINK_ONLY);
		const live = (await this.#options.p2p.liveRows()).length;
		if (live >= TUNNEL_MAX_ANNOUNCED_SHARES) throw new ShareError(`this computer already shares ${live} links directly; stop one or use a share server`);
		const { discovery } = await this.#options.directory.resolveRelay();
		const refusal = audienceAllowedBy(input.audience, discovery.policy);
		if (refusal !== undefined) throw new ShareError(refusal);
		const real = await this.#realPath(ref, item);
		const info = await stat(real);
		if (!info.isFile()) throw new ShareError("only a regular file can be shared");
		const fingerprint = { size: info.size, mtimeMs: info.mtimeMs };
		return this.#options.p2p.withTunnel(async session => {
			const id = encodeBase64Url(randomBytes(16));
			const now = this.#now();
			const row: ShareRow = {
				id,
				artifactId: item.id,
				host: P2P_HOST_ID,
				remoteId: id,
				baseUrl: session.baseUrl,
				key: encodeBase64Url(generateContentKey()),
				ownerToken: session.token,
				audience: { kind: "link" },
				version: 1,
				versionAt: now,
				allowComments: input.allowComments,
				createdAt: now,
				...(input.expiresInDays === undefined ? {} : { expiresAt: now + input.expiresInDays * DAY_MS }),
			};
			await this.#options.p2p.server.create(row, item, fingerprint);
			try {
				await this.#library.shares.insert(ref, row);
			} catch (error) {
				await this.#options.p2p.server.forget(id);
				throw error;
			}
			this.#options.p2p.announce();
			return row;
		});
	}

	async #createHosted(ref: SessionRef, input: CreateShareInput, item: LibraryItem): Promise<ShareRow> {
		const { host, client, discovery } = await this.#options.directory.resolve(input.host);
		const source = await openChunkSource(await this.#realPath(ref, item));
		try {
			this.#checkPolicy(input.audience, input.expiresInDays, discovery.policy, discovery.auth.oidc !== undefined, source.size);
			const sessionKey = `create|${item.id}|${host.id}`;
			const signature = JSON.stringify([input.audience, input.expiresInDays ?? null, input.allowComments, client.baseUrl]);
			let session = this.#sessions.get(sessionKey);
			if (session !== undefined && (session.signature !== signature || !sameFingerprint(session, source))) {
				this.#dropSession(sessionKey, session);
				session = undefined;
			}
			if (session === undefined) {
				const keyBytes = generateContentKey();
				const key = await importContentKey(keyBytes);
				const requestedExpiry = input.expiresInDays === undefined ? undefined : this.#now() + input.expiresInDays * DAY_MS;
				const created = await client.createShare(
					host.token,
					{
						audience: input.audience,
						...(requestedExpiry === undefined ? {} : { expiresAt: requestedExpiry }),
						allowComments: input.allowComments,
						chunks: source.chunks,
						sealedBytes: sealedSize(source.size),
					},
					this.#abort.signal,
				);
				const expiresAt = created.expiresAt ?? requestedExpiry;
				session = {
					pending: await this.#pendingFor(ref, item, key, created.id, created.ownerToken, created.version, source),
					keyBytes,
					key,
					baseUrl: client.baseUrl,
					signature,
					...(expiresAt === undefined ? {} : { expiresAt }),
				};
				this.#keepSession(sessionKey, session);
			}
			await this.#upload(item.id, sessionKey, session, client, source);
			const createdAt = this.#now();
			const row: ShareRow = {
				id: encodeBase64Url(randomBytes(16)),
				artifactId: item.id,
				host: host.id,
				remoteId: session.pending.remoteId,
				baseUrl: client.baseUrl,
				key: encodeBase64Url(session.keyBytes),
				ownerToken: session.pending.ownerToken,
				audience: input.audience,
				version: session.pending.version,
				versionAt: createdAt,
				allowComments: input.allowComments,
				createdAt,
				...(session.expiresAt === undefined ? {} : { expiresAt: session.expiresAt }),
			};
			try {
				await this.#library.shares.insert(ref, row);
			} catch (error) {
				this.#dropSession(sessionKey, session);
				throw error;
			}
			this.#sessions.delete(sessionKey);
			return row;
		} finally {
			await source.close();
		}
	}

	async #pendingFor(ref: SessionRef, item: LibraryItem, key: CryptoKey, remoteId: string, ownerToken: string, version: number, source: ChunkSource): Promise<PendingUpload> {
		const prefix = newVersionPrefix();
		const manifest = await buildManifest(this.#library, ref, item, version, source.size);
		return {
			remoteId,
			ownerToken,
			version,
			prefix,
			sealedManifest: await sealManifest(key, prefix, manifest),
			fingerprint: { size: source.size, mtimeMs: source.mtimeMs },
			chunks: source.chunks,
			sealedBytes: sealedSize(source.size),
			done: new Set<number>(),
		};
	}

	#keepSession(sessionKey: string, session: UploadSession): void {
		this.#sessions.set(sessionKey, session);
		for (const [oldestKey, oldest] of this.#sessions) {
			if (this.#sessions.size <= MAX_SESSIONS) break;
			this.#dropSession(oldestKey, oldest);
		}
	}

	#dropSession(sessionKey: string, session: UploadSession): void {
		this.#sessions.delete(sessionKey);
		void deleteRemoteShare({ baseUrl: session.baseUrl, remoteId: session.pending.remoteId, ownerToken: session.pending.ownerToken }).catch(() => undefined);
	}

	async #upload(artifactId: string, sessionKey: string, session: UploadSession, client: HostClient, source: ChunkSource): Promise<void> {
		const total = session.pending.sealedBytes;
		this.#report(artifactId, { phase: "uploading", sent: 0, total });
		try {
			await uploadVersion(session.pending, {
				client,
				key: session.key,
				source,
				signal: this.#abort.signal,
				onProgress: sent => this.#report(artifactId, { phase: "uploading", sent, total }),
			});
		} catch (error) {
			if (!(error instanceof HostRequestError && error.retryable)) this.#dropSession(sessionKey, session);
			throw error;
		}
	}

	async newVersion(ref: SessionRef, shareId: string): Promise<ShareSummary> {
		const row = await this.#liveRow(ref, shareId);
		return this.#track(row.artifactId, async () => {
			await this.#publishVersion(ref, row);
			await this.#finish(ref, row.artifactId, row.id, "updated");
			return await this.summarize(ref, row.id);
		});
	}

	async #publishVersion(ref: SessionRef, row: ShareRow): Promise<void> {
		if (row.host === P2P_HOST_ID) await this.#options.p2p.server.newVersion(row);
		else await this.#newHostedVersion(ref, row);
		this.#options.p2p.announce();
	}

	async #newHostedVersion(ref: SessionRef, row: ShareRow): Promise<void> {
		const item = await this.#liveItem(ref, row.artifactId);
		const { client, discovery } = await this.#options.directory.resolve(row.host, row.baseUrl);
		const source = await openChunkSource(await this.#realPath(ref, item));
		try {
			this.#checkPolicy(row.audience, undefined, discovery.policy, discovery.auth.oidc !== undefined, source.size);
			const sessionKey = `version|${row.id}`;
			let session = this.#sessions.get(sessionKey);
			if (session !== undefined && !sameFingerprint(session, source)) {
				this.#sessions.delete(sessionKey);
				session = undefined;
			}
			if (session === undefined) {
				const version = await client.createVersion(row.ownerToken, row.remoteId, { chunks: source.chunks, sealedBytes: sealedSize(source.size) }, this.#abort.signal);
				const keyBytes = decodeBase64Url(row.key);
				const key = await importContentKey(keyBytes);
				session = { pending: await this.#pendingFor(ref, item, key, row.remoteId, row.ownerToken, version, source), keyBytes, key, baseUrl: client.baseUrl };
				this.#sessions.set(sessionKey, session);
			}
			await this.#upload(row.artifactId, sessionKey, session, client, source);
			this.#sessions.delete(sessionKey);
			await this.#library.shares.update(ref, row.id, { version: session.pending.version, versionAt: this.#now() });
		} finally {
			await source.close();
		}
	}

	async update(ref: SessionRef, input: ShareUpdateInput): Promise<ShareSummary> {
		const row = await this.#liveRow(ref, input.shareId);
		const audience = input.audience ?? row.audience;
		const patch: { audience?: Audience; expiresAt?: number; allowComments?: boolean } = {};
		if (input.expiresInDays !== undefined) patch.expiresAt = this.#now() + input.expiresInDays * DAY_MS;
		if (input.audience !== undefined) patch.audience = input.audience;
		if (input.allowComments !== undefined) patch.allowComments = input.allowComments;
		if (row.host === P2P_HOST_ID) {
			if (audience.kind !== "link") throw new ShareError(OPEN_LINK_ONLY);
		} else {
			const { client, discovery } = await this.#options.directory.resolve(row.host, row.baseUrl);
			this.#checkPolicy(audience, input.expiresInDays, discovery.policy, discovery.auth.oidc !== undefined, undefined);
			try {
				const confirmed = await client.patch(row.ownerToken, row.remoteId, patch, this.#abort.signal);
				if (confirmed.expiresAt !== undefined) patch.expiresAt = confirmed.expiresAt;
			} catch (error) {
				throw new ShareError(failureMessage(error));
			}
		}
		await this.#library.shares.update(ref, row.id, patch);
		this.#options.onSharesChanged();
		return await this.summarize(ref, row.id);
	}

	async revoke(ref: SessionRef, shareId: string): Promise<RevokeOutcome> {
		const row = await this.#library.shares.get(ref, shareId);
		if (row === undefined) throw new ShareError("that share does not exist");
		if (row.revokedAt !== undefined) return { shareId, revokedAt: row.revokedAt };
		const revokedAt = this.#now();
		if (row.host === P2P_HOST_ID) {
			await this.#library.shares.update(ref, row.id, { revokedAt });
			await this.#options.p2p.server.forget(row.id);
			let warning: string | undefined;
			try {
				await revokeRemote(row);
			} catch (error) {
				warning = errorMessage(error);
			}
			this.#options.onSharesChanged();
			return { shareId, revokedAt, ...(warning === undefined ? {} : { warning }) };
		}
		try {
			await revokeRemote(row);
		} catch (error) {
			throw new ShareError(errorMessage(error));
		}
		await this.#library.shares.update(ref, row.id, { revokedAt });
		this.#options.onSharesChanged();
		return { shareId, revokedAt };
	}

	async comments(ref: SessionRef, artifactId: string): Promise<readonly CommentWithUrl[]> {
		const live = (await this.#library.shares.forArtifact(ref, artifactId)).filter(row => row.revokedAt === undefined);
		await this.#options.sync.catchUp(live, AbortSignal.timeout(COMMENT_CATCH_UP_MS));
		return await this.#library.comments.forArtifact(ref, artifactId);
	}

	async markRead(ref: SessionRef, ids: readonly string[]): Promise<RevisionSpan> {
		return (await this.#library.witnessed(ref, () => this.#library.comments.markRead(ref, ids))).span;
	}

	async reply(ref: SessionRef, shareId: string, body: string, anchor?: CommentAnchor): Promise<CommentWithUrl> {
		const row = await this.#liveRow(ref, shareId);
		if (!row.allowComments) throw new ShareError("comments are turned off for this link");
		const author = ((await this.#options.displayName?.()) ?? userInfo().username).slice(0, MAX_AUTHOR_CHARS);
		const at = this.#now();
		let sealed: Uint8Array;
		try {
			sealed = await sealComment(await deriveCommentKey(decodeBase64Url(row.key)), { author, body, ...(anchor === undefined ? {} : { anchor }), version: row.version, at });
		} catch (error) {
			if (error instanceof AspError) throw new ShareError("that reply is empty or longer than 8000 characters");
			throw error;
		}
		let posted: PostedComment;
		try {
			posted = await new HostClient(row.baseUrl).postComment(row.ownerToken, row.remoteId, encodeBase64Url(sealed), this.#abort.signal);
		} catch (error) {
			throw new ShareError(failureMessage(error));
		}
		await this.#library.comments.upsert(ref, {
			id: posted.id,
			remoteId: posted.id,
			shareId: row.id,
			author,
			body: body.trim(),
			...(anchor === undefined ? {} : { anchor }),
			createdAt: posted.at,
		});
		const stored = await this.#library.comments.byRemoteId(ref, row.id, posted.id);
		if (stored === undefined) throw new ShareError("the reply was posted but could not be read back");
		await this.#library.comments.markRead(ref, [stored.id]);
		return (await this.#library.comments.get(ref, stored.id)) ?? stored;
	}
}
