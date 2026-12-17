import type { Audience, CommentAnchor } from "@dimension/sdk/artifact-share";
import type { PresentedKind } from "@dimension/sdk/presentation";
import type { RevisionSpan } from "./revision";

export type ArtifactId = string;
export type EpochMs = number;
export type ArtifactSource = "present" | "stamp" | "human" | "pack" | "import" | "share-back";
export type ArtifactState = "live" | "missing" | "discarded";
export type LibrarySort = "recent" | "name" | "size" | "opened" | "relevance";
export type ShareHostId = "p2p" | (string & {});
export type ThumbMime = "image/webp" | "image/png" | "image/jpeg";

export interface BlobDirs {
	readonly blobsDir: string;
	readonly palaceBlobsDir: string;
}

export interface SessionRef extends Partial<BlobDirs> {
	readonly sessionId: string;
	readonly token?: string;
}

export interface PackRef extends Partial<BlobDirs> {
	readonly principal: `pack:${string}`;
	readonly token: string;
}

export type PalaceRef = SessionRef | PackRef;

export interface ShareRow {
	readonly id: string;
	readonly artifactId: ArtifactId;
	readonly host: ShareHostId;
	readonly remoteId: string;
	readonly baseUrl: string;
	readonly key: string;
	readonly ownerToken: string;
	readonly audience: Audience;
	readonly version: number;
	readonly versionAt: EpochMs;
	readonly allowComments: boolean;
	readonly createdAt: EpochMs;
	readonly expiresAt?: EpochMs;
	readonly revokedAt?: EpochMs;
	readonly commentsSeenAt?: EpochMs;
}

export interface CommentRow {
	readonly id: string;
	readonly shareId: string;
	readonly remoteId?: string;
	readonly author: string;
	readonly body: string;
	readonly anchor?: CommentAnchor;
	readonly createdAt: EpochMs;
	readonly readAt?: EpochMs;
	readonly resolvedAt?: EpochMs;
}

export interface ShareSummary {
	readonly id: string;
	readonly host: ShareHostId;
	readonly url: string;
	readonly audience: Audience;
	readonly version: number;
	readonly versionAt: EpochMs;
	readonly allowComments: boolean;
	readonly expiresAt?: EpochMs;
	readonly revokedAt?: EpochMs;
	readonly comments: number;
	readonly unread: number;
}

export interface LibraryItem {
	readonly id: ArtifactId;
	readonly path: string;
	readonly name: string;
	readonly title?: string;
	readonly note?: string;
	readonly tags: readonly string[];
	readonly kind: PresentedKind;
	readonly mime: string;
	readonly size: number;
	readonly mtimeMs: EpochMs;
	readonly width?: number;
	readonly height?: number;
	readonly durationMs?: number;
	readonly workspace?: string;
	readonly sessionId?: string;
	readonly source: ArtifactSource;
	readonly starred: boolean;
	readonly state: ArtifactState;
	readonly createdAt: EpochMs;
	readonly presentedAt: EpochMs;
	readonly openedAt?: EpochMs;
	readonly discardedAt?: EpochMs;
	readonly hasThumb: boolean;
	readonly thumbKey?: string;
	readonly shares: readonly ShareSummary[];
}

export interface LibraryQuery {
	readonly q?: string;
	readonly kinds?: readonly PresentedKind[];
	readonly tags?: readonly string[];
	readonly workspace?: string;
	readonly state?: "live" | "discarded";
	readonly starred?: boolean;
	readonly shared?: boolean;
	readonly sort?: LibrarySort;
	readonly cursor?: string;
	readonly limit?: number;
}

export interface LibraryPage {
	readonly items: readonly LibraryItem[];
	readonly next?: string;
	readonly total: number;
}

export interface LibraryFacets {
	readonly kinds: Readonly<Partial<Record<PresentedKind, number>>>;
	readonly workspaces: readonly { readonly path: string; readonly count: number }[];
	readonly tags: readonly { readonly tag: string; readonly count: number }[];
	readonly starred: number;
	readonly shared: number;
	readonly discarded: number;
}

export interface StampInput {
	readonly path: string;
	readonly source: ArtifactSource;
	readonly workspace?: string;
	readonly sessionId?: string;
	readonly title?: string;
	readonly note?: string;
	readonly tags?: readonly string[];
	readonly width?: number;
	readonly height?: number;
	readonly thumb?: { readonly bytes: Uint8Array; readonly mime: ThumbMime };
}

export interface ArtifactPatch {
	readonly title?: string | null;
	readonly note?: string | null;
	readonly tags?: readonly string[];
	readonly starred?: boolean;
	readonly durationMs?: number;
}

export interface UnrevokedShare {
	readonly shareId: string;
	readonly host: ShareHostId;
	readonly reason: string;
}

export interface DiscardOutcome {
	readonly item: LibraryItem;
	readonly trashed: boolean;
	readonly trashError?: string;
	readonly revoked: number;
	readonly unrevoked: readonly UnrevokedShare[];
}

export type SharePatch = Partial<Pick<ShareRow, "version" | "versionAt" | "audience" | "expiresAt" | "revokedAt" | "allowComments" | "commentsSeenAt">>;

export interface LibraryShares {
	insert(ref: PalaceRef, row: ShareRow): Promise<void>;
	update(ref: PalaceRef, id: string, patch: SharePatch): Promise<void>;
	get(ref: PalaceRef, id: string): Promise<ShareRow | undefined>;
	summary(ref: PalaceRef, id: string): Promise<ShareSummary | undefined>;
	forArtifact(ref: PalaceRef, artifactId: ArtifactId): Promise<readonly ShareRow[]>;
	live(ref: PalaceRef): Promise<readonly ShareRow[]>;
}

export type CommentWithUrl = CommentRow & { readonly shareUrl: string };

export interface LibraryComments {
	upsert(ref: PalaceRef, row: CommentRow): Promise<boolean>;
	forArtifact(ref: PalaceRef, artifactId: ArtifactId, options?: { readonly unread?: boolean }): Promise<readonly CommentWithUrl[]>;
	get(ref: PalaceRef, id: string): Promise<CommentWithUrl | undefined>;
	byRemoteId(ref: PalaceRef, shareId: string, remoteId: string): Promise<CommentWithUrl | undefined>;
	latestRemoteId(ref: PalaceRef, shareId: string): Promise<string | undefined>;
	markRead(ref: PalaceRef, ids: readonly string[]): Promise<void>;
}

export interface Library {
	readonly home: string;
	workspaceOf(ref: SessionRef): Promise<string | undefined>;
	query(ref: SessionRef, query: LibraryQuery): Promise<LibraryPage>;
	revision(ref: PalaceRef): Promise<string>;
	witnessed<T>(ref: PalaceRef, write: () => Promise<T>): Promise<{ readonly value: T; readonly span: RevisionSpan }>;
	facets(ref: PalaceRef, scope: { readonly workspace?: string; readonly state?: "live" | "discarded" }): Promise<LibraryFacets>;
	get(ref: PalaceRef, id: ArtifactId): Promise<LibraryItem | undefined>;
	getByPath(ref: PalaceRef, realPath: string): Promise<LibraryItem | undefined>;
	stamp(ref: SessionRef, input: StampInput): Promise<LibraryItem>;
	update(ref: SessionRef, id: ArtifactId, patch: ArtifactPatch): Promise<LibraryItem>;
	discard(ref: SessionRef, id: ArtifactId, options: { readonly trash: boolean }): Promise<DiscardOutcome>;
	restore(ref: SessionRef, id: ArtifactId): Promise<LibraryItem>;
	check(ref: PalaceRef, ids: readonly ArtifactId[]): Promise<readonly Pick<LibraryItem, "id" | "state" | "size" | "mtimeMs">[]>;
	markOpened(ref: SessionRef, id: ArtifactId): Promise<void>;
	setThumb(ref: SessionRef, id: ArtifactId, bytes: Uint8Array, mime: ThumbMime): Promise<RevisionSpan>;
	thumbPath(ref: PalaceRef, id: ArtifactId): Promise<string | undefined>;
	isLent(ref: PalaceRef, realPath: string): Promise<boolean>;
	readonly shares: LibraryShares;
	readonly comments: LibraryComments;
}

export type RevokeRemote = (share: ShareRow) => Promise<void>;
