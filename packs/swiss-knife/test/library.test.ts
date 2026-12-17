import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ARTIFACTORY_HOST_CONTEXT_META_KEY } from "@dimension/sdk/artifactory";
import { createPalaceLibrary, keptBlobFile } from "../src/library/palace-library";
import { isOwnWrite } from "../src/library/revision";
import type { ShareRow } from "../src/library/types";
import { refFromMeta, viewerPalaceLink } from "../viewer/src/palace-link";
import { FIXTURE_WORKSPACE_PATH, type PalaceFixture, palaceFixture } from "./palace-fixture";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

let root: string;
let fixture: PalaceFixture;
let trashed: string[];
let revoked: string[];

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "palace-library-")));
	trashed = [];
	revoked = [];
	fixture = await palaceFixture(join(root, "home"), {
		revokeRemote: async share => {
			revoked.push(share.id);
		},
		trash: async path => {
			trashed.push(path);
		},
	});
});

afterEach(async () => {
	await fixture.close();
	await rm(root, { recursive: true, force: true });
});

async function made(name: string, bytes: Uint8Array | string = "hello"): Promise<string> {
	const path = join(root, "work", name);
	await mkdir(join(root, "work"), { recursive: true });
	await writeFile(path, bytes);
	return path;
}

async function filesUnder(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
	return entries
		.filter(entry => entry.isFile())
		.map(entry => relative(dir, join(entry.parentPath, entry.name)))
		.sort();
}

function shareRow(artifactId: string, id = "share-1"): ShareRow {
	return {
		id,
		artifactId,
		host: "p2p",
		remoteId: id,
		baseUrl: "https://relay.example/t/abc",
		key: "content-key",
		ownerToken: "owner-token",
		audience: { kind: "link" },
		version: 1,
		versionAt: 10,
		allowComments: true,
		createdAt: 10,
	};
}

describe("the Library over the palace", () => {
	test("stamp files the file at the calling session's place, in its workspace, and query and facets find it", async () => {
		const { library } = fixture;
		const ref = fixture.session("s-1");
		const path = await made("cover.png", PNG);
		const item = await library.stamp(ref, { path, source: "present", title: "Cover", tags: ["Art", "art", "draft"] });
		expect(item).toMatchObject({ path, name: "cover.png", title: "Cover", kind: "image", sessionId: "s-1", workspace: FIXTURE_WORKSPACE_PATH, state: "live", tags: ["Art", "draft"] });
		expect(await library.workspaceOf(ref)).toBe(FIXTURE_WORKSPACE_PATH);
		const page = await library.query(ref, { q: "cover" });
		expect(page.items.map(found => found.id)).toEqual([item.id]);
		expect(page.total).toBe(1);
		const facets = await library.facets(ref, {});
		expect(facets.kinds.image).toBe(1);
		expect(facets.workspaces).toEqual([{ path: FIXTURE_WORKSPACE_PATH, count: 1 }]);
		expect((await library.getByPath(ref, path))?.id).toBe(item.id);
		expect(await library.isLent(ref, path)).toBe(true);
		expect(await library.isLent(fixture.pack, path)).toBe(true);
	});

	test("secrets and non-files are refused", async () => {
		const ref = fixture.session();
		await expect(fixture.library.stamp(ref, { path: await made(".env", "KEY=1"), source: "human" })).rejects.toThrow("cannot add to the library");
		await expect(fixture.library.stamp(ref, { path: join(root, "work"), source: "human" })).rejects.toThrow();
		await expect(fixture.library.stamp(ref, { path: "relative.png", source: "human" })).rejects.toThrow("not an absolute path");
	});

	test("update retitles, notes, tags and stars as one span, read back from the palace", async () => {
		const { library } = fixture;
		const ref = fixture.session();
		const item = await library.stamp(ref, { path: await made("notes.md", "# hi"), source: "present", tags: ["one"] });
		const { value, span } = await library.witnessed(ref, () => library.update(ref, item.id, { title: "Notes", note: "keep", tags: ["two"], starred: true }));
		expect(value).toMatchObject({ title: "Notes", note: "keep", tags: ["two"], starred: true });
		expect(span.before).not.toBe(span.after);
		expect(await library.update(ref, item.id, { title: null, note: null })).not.toHaveProperty("note");
	});

	test("a write the View witnessed is its own on palace revisions; another session's write before it is not", async () => {
		const { library } = fixture;
		const ref = fixture.session();
		const item = await library.stamp(ref, { path: await made("own.txt"), source: "present" });
		const seen = await library.revision(ref);
		const own = (await library.witnessed(ref, () => library.update(ref, item.id, { starred: true }))).span;
		expect(own.after).not.toBe(own.before);
		expect(isOwnWrite(own, seen)).toBe(true);
		await library.update(fixture.session("s-2"), item.id, { note: "someone else" });
		const next = (await library.witnessed(ref, () => library.update(ref, item.id, { starred: false }))).span;
		expect(isOwnWrite(next, own.after)).toBe(false);
	});

	test("another session's write inside the span marks it foreign, so the View reloads instead of adopting it", async () => {
		const { library } = fixture;
		const ref = fixture.session();
		const item = await library.stamp(ref, { path: await made("inside.txt"), source: "present" });
		const seen = await library.revision(ref);
		const { span } = await library.witnessed(ref, async () => {
			await library.update(fixture.session("s-2"), item.id, { note: "someone else" });
			return await library.update(ref, item.id, { starred: true });
		});
		expect(span.before).toBe(seen);
		expect(span.foreign).toBe(true);
		expect(isOwnWrite(span, seen)).toBe(false);
	});

	test("check marks a vanished file missing and a changed one live with its new size; restore brings back a discard", async () => {
		const { library } = fixture;
		const ref = fixture.session();
		const path = await made("clip.txt", "abc");
		const item = await library.stamp(ref, { path, source: "present" });
		await writeFile(path, "abcdef");
		await utimes(path, new Date(), new Date(Date.now() + 5_000));
		expect((await library.check(ref, [item.id]))[0]).toMatchObject({ state: "live", size: 6 });
		expect((await library.get(ref, item.id))?.size).toBe(6);
		await rm(path);
		expect((await library.check(fixture.pack, [item.id]))[0]?.state).toBe("missing");
		await writeFile(path, "back");
		const discarded = await library.discard(ref, item.id, { trash: true });
		expect(discarded).toMatchObject({ trashed: true, revoked: 0 });
		expect(discarded.item.state).toBe("discarded");
		expect(trashed).toEqual([path]);
		expect(await library.isLent(ref, path)).toBe(false);
		expect((await library.restore(ref, item.id)).state).toBe("live");
	});

	test("a discarded file stays out when re-presented unchanged, and returns when it was made again or a human adds it", async () => {
		const { library } = fixture;
		const ref = fixture.session();
		const path = await made("deck.pptx", "deck");
		await utimes(path, new Date(0), new Date(1_000));
		const { id } = await library.stamp(ref, { path, source: "present" });
		await library.setThumb(ref, id, PNG, "image/png");
		await library.discard(ref, id, { trash: false });
		const discarded = await library.get(ref, id);
		expect(discarded).toMatchObject({ state: "discarded", hasThumb: false });
		expect(discarded?.thumbKey).toBeUndefined();
		expect((await library.stamp(ref, { path, source: "present" })).state).toBe("discarded");
		expect(await library.isLent(ref, path)).toBe(false);
		expect((await library.query(ref, {})).total).toBe(0);
		await utimes(path, new Date(), new Date(Date.now() + 5_000));
		const back = await library.stamp(ref, { path, source: "present" });
		expect(back.state).toBe("live");
		expect(back.discardedAt).toBeUndefined();
		await library.discard(ref, id, { trash: false });
		expect((await library.stamp(ref, { path, source: "human" })).state).toBe("live");
	});

	test("a thumbnail goes to the host's session blobs dir, is adopted by the palace, and is read from the store's kept-blob root, though the engine's home differs from the pack's", async () => {
		const { library, blobDirs } = fixture;
		const ref = fixture.session();
		const item = await library.stamp(ref, { path: await made("shot.png", PNG), source: "present" });
		await expect(library.setThumb(ref, item.id, PNG, "image/jpeg")).rejects.toThrow("not image/jpeg");
		const keptBefore = await filesUnder(blobDirs.palaceBlobsDir);
		await library.setThumb(ref, item.id, PNG, "image/png");
		const sha = createHash("sha256").update(PNG).digest("hex");
		expect(await readdir(blobDirs.blobsDir)).toEqual([`${sha}.png`]);
		const thumb = await library.thumbPath(fixture.pack, item.id);
		expect(thumb).toBe(keptBlobFile(blobDirs.palaceBlobsDir, sha));
		expect(await readFile(thumb ?? "")).toEqual(PNG);
		expect(await filesUnder(blobDirs.palaceBlobsDir)).toEqual([...keptBefore, join("sha256", sha.slice(0, 2), sha.slice(2, 4), sha)].sort());
		expect(await readdir(fixture.home).catch(() => [])).not.toContain("blobs");
		expect(await readdir(fixture.home).catch(() => [])).not.toContain("palace");
		expect((await library.get(ref, item.id))?.hasThumb).toBe(true);
	});

	test("a host that names no blobs directory gets a refusal, not a thumbnail in a guessed place", async () => {
		const blind = createPalaceLibrary({ home: fixture.home, link: { ...fixture.link, blobDirs: () => undefined } });
		const ref = fixture.session();
		const item = await blind.stamp(ref, { path: await made("shot.png", PNG), source: "present" });
		await expect(blind.setThumb(ref, item.id, PNG, "image/png")).rejects.toThrow("named no blobs directory");
		expect(await blind.thumbPath(ref, item.id)).toBeUndefined();
	});

	test("the viewer's link takes the blob dirs from the host's ref and never sends them back over the wire", async () => {
		const sent: Record<string, unknown>[] = [];
		const server = { server: { request: async (request: { params: Record<string, unknown> }) => (sent.push(request.params), { ok: true, value: "rev" }) } };
		const link = viewerPalaceLink(server as never);
		const ref = refFromMeta({ [ARTIFACTORY_HOST_CONTEXT_META_KEY]: { sessionId: "s-1", token: "t", ...fixture.blobDirs } });
		expect(ref).toBeDefined();
		expect(link.blobDirs(ref ?? { sessionId: "" })).toEqual(fixture.blobDirs);
		expect(link.blobDirs({ sessionId: "s-1", token: "t" })).toBeUndefined();
		await link.query(ref ?? { sessionId: "" }, { q: "revision" });
		await link.query({ principal: "pack:swiss-knife", token: "p", ...fixture.blobDirs }, { q: "revision" });
		expect(sent.map(params => Object.keys(params).sort())).toEqual([
			["org", "q", "sessionId", "token"],
			["org", "principal", "q", "token"],
		]);
	});

	test("discard revokes the file's live shares before it is marked discarded", async () => {
		const { library } = fixture;
		const ref = fixture.session();
		const item = await library.stamp(ref, { path: await made("deck.pdf", "%PDF-1.4"), source: "present" });
		await library.shares.insert(ref, shareRow(item.id));
		const outcome = await library.discard(ref, item.id, { trash: false });
		expect(outcome).toMatchObject({ trashed: false, revoked: 1, unrevoked: [] });
		expect(revoked).toEqual(["share-1"]);
		expect((await library.shares.get(ref, "share-1"))?.revokedAt).toBeNumber();
	});
});

describe("shares and comments: a session's and the pack's own principal", () => {
	test("a share made by a session is read, keys and all, by another session and by the pack principal", async () => {
		const { library } = fixture;
		const item = await library.stamp(fixture.session("s-1"), { path: await made("film.mp4", "x"), source: "present" });
		await library.shares.insert(fixture.session("s-1"), shareRow(item.id));
		const byOther = await library.shares.get(fixture.session("s-2"), "share-1");
		expect(byOther).toMatchObject({ key: "content-key", ownerToken: "owner-token", versionAt: 10 });
		const live = await library.shares.live(fixture.pack);
		expect(live.map(row => row.id)).toEqual(["share-1"]);
		await library.shares.update(fixture.pack, "share-1", { version: 2, versionAt: 20, commentsSeenAt: 30 });
		expect(await library.shares.summary(fixture.session("s-1"), "share-1")).toMatchObject({ version: 2, versionAt: 20, url: "https://relay.example/t/abc/a/share-1" });
	});

	test("comment sync as the pack: one comment per remote id, the latest remote id, read by any session, mark read by annotation id", async () => {
		const { library } = fixture;
		const ref = fixture.session();
		const item = await library.stamp(ref, { path: await made("cut.mp4", "x"), source: "present" });
		await library.shares.insert(ref, shareRow(item.id));
		const remote = { shareId: "share-1", author: "Ana", body: "Lovely", createdAt: 40 };
		expect(await library.comments.upsert(fixture.pack, { ...remote, id: "r-01", remoteId: "r-01" })).toBe(true);
		expect(await library.comments.upsert(fixture.pack, { ...remote, id: "r-01", remoteId: "r-01" })).toBe(false);
		expect(await library.comments.upsert(fixture.pack, { ...remote, id: "r-02", remoteId: "r-02", body: "Again", anchor: { startMs: 1_000 }, createdAt: 41 })).toBe(true);
		expect(await library.comments.latestRemoteId(fixture.pack, "share-1")).toBe("r-02");
		const unread = await library.comments.forArtifact(ref, item.id, { unread: true });
		expect(unread.map(comment => comment.remoteId)).toEqual(["r-01", "r-02"]);
		expect(unread[1]).toMatchObject({ anchor: { startMs: 1_000 }, shareUrl: "https://relay.example/t/abc/a/share-1" });
		const first = await library.comments.byRemoteId(ref, "share-1", "r-01");
		if (first === undefined) throw new Error("the synced comment was not found by its remote id");
		await library.comments.markRead(ref, [first.id]);
		expect((await library.comments.forArtifact(fixture.session("s-2"), item.id, { unread: true })).map(comment => comment.remoteId)).toEqual(["r-02"]);
		expect((await library.comments.get(ref, first.id))?.readAt).toBeNumber();
		expect((await library.shares.summary(ref, "share-1"))?.unread).toBe(1);
	});

	test("the pack principal may not stamp, update or discard", async () => {
		const { library } = fixture;
		const item = await library.stamp(fixture.session(), { path: await made("a.txt"), source: "present" });
		await expect(fixture.link.write(fixture.pack, [{ w: "file.mark", recordId: item.id, starred: true }])).rejects.toThrow("may not write file.mark");
		await expect(library.query(fixture.session(), {})).resolves.toMatchObject({ total: 1 });
		await expect(fixture.link.query(fixture.pack, { q: "files" })).rejects.toThrow("may not run the files query");
	});
});
