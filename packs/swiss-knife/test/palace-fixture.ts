import { join } from "node:path";
import { openPalace } from "@inso/palace-store";
import type { PalaceHostDoor } from "@inso/palace-store/host-door";
import {
	isPackPrincipalQuery,
	isPackPrincipalWrite,
	type PalaceHandle,
	PERSONAL_ORG,
	packPrincipal,
	type SessionFacts,
	withAsker,
} from "@inso/palace-store/ports";
import { createPalaceLibrary, type PalaceLibraryOptions, type PalaceLink } from "../src/library/palace-library";
import type { BlobDirs, Library, PackRef, PalaceRef, SessionRef } from "../src/library/types";

export const FIXTURE_PACK = "swiss-knife";
export const FIXTURE_WORKSPACE = { workspaceId: "inso-1a2b3c4d", name: "inso" };
export const FIXTURE_WORKSPACE_PATH = "/code/inso-1a2b3c4d/";
export const FIXTURE_OTHER_WORKSPACE = { workspaceId: "game-5e6f7a8b", name: "game" };

export type FixtureWorkspace = typeof FIXTURE_WORKSPACE;

export interface PalaceFixture {
	readonly home: string;
	readonly palaceHome: string;
	readonly blobDirs: BlobDirs;
	readonly palace: PalaceHandle;
	readonly link: PalaceLink;
	readonly door: PalaceHostDoor;
	readonly library: Library;
	readonly pack: PackRef;
	session(sessionId?: string): SessionRef;
	close(): Promise<void>;
}

export type FixtureLibraryOptions = Omit<PalaceLibraryOptions, "home" | "link">;

export async function palaceFixture(
	home: string,
	options: FixtureLibraryOptions = {},
	sessionWorkspaces: Readonly<Record<string, FixtureWorkspace>> = {},
): Promise<PalaceFixture> {
	const factsOf = (sessionId: string): SessionFacts => ({
		sessionId,
		space: "code",
		workspace: sessionWorkspaces[sessionId] ?? FIXTURE_WORKSPACE,
		campaign: null,
		parentSessionId: null,
		name: `Session ${sessionId}`,
		createdAt: 1,
	});
	const palaceHome = join(home, "engine-agent");
	const blobDirs: BlobDirs = {
		blobsDir: join(home, "engine-data", "blobs"),
		palaceBlobsDir: join(palaceHome, "palace", "personal", "blobs"),
	};
	const palace = await openPalace({
		home: palaceHome,
		org: PERSONAL_ORG,
		sessions: { session: factsOf },
		sessionBlobs: blobDirs.blobsDir,
	});
	const stamped = new Set<string>();
	const pack: PackRef = { principal: `pack:${FIXTURE_PACK}`, token: "fixture" };
	const link: PalaceLink = {
		blobDirs: () => blobDirs,
		async query(ref: PalaceRef, q) {
			if ("principal" in ref) {
				if (!isPackPrincipalQuery(q.q)) throw new Error(`${ref.principal} may not run the ${q.q} query`);
				return (await palace.query(withAsker(q, packPrincipal(FIXTURE_PACK)))) as never;
			}
			return (await palace.query(withAsker(q, `agent:${ref.sessionId}`))) as never;
		},
		async write(ref: PalaceRef, batch, cause) {
			if ("principal" in ref) {
				const outside = batch.find(write => !isPackPrincipalWrite(write.w));
				if (outside !== undefined) throw new Error(`${ref.principal} may not write ${outside.w}`);
				if (batch.some(write => write.w === "library.cutover")) return (await palace.cutOverLibrary({})).receipt;
				return palace.write(batch, { actor: packPrincipal(FIXTURE_PACK), ...(cause === undefined ? {} : { cause }) });
			}
			if (!stamped.has(ref.sessionId)) {
				await palace.write([{ w: "place.stamp", target: { session: ref.sessionId } }], { actor: "engine" });
				stamped.add(ref.sessionId);
			}
			return palace.write(batch, { actor: `agent:${ref.sessionId}`, via: FIXTURE_PACK, ...(cause === undefined ? {} : { cause }) });
		},
	};
	const library = createPalaceLibrary({ home, link, ...options });
	const door: PalaceHostDoor = {
		query: (sessionId, _org, q) => link.query({ sessionId }, q),
		write: (sessionId, _org, batch, cause) => link.write({ sessionId }, batch, cause),
		blobDirs,
	};
	return {
		home,
		palaceHome,
		blobDirs,
		palace,
		link,
		door,
		library,
		pack,
		session: (sessionId = "s-1") => ({ sessionId, token: "fixture" }),
		close: () => palace.close(),
	};
}
