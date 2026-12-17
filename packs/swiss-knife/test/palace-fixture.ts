import { join } from "node:path";
import { openPalace } from "@inso/palace-store";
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
import type { Library, PackRef, PalaceRef, SessionRef } from "../src/library/types";

export const FIXTURE_PACK = "swiss-knife";
export const FIXTURE_WORKSPACE = { workspaceId: "inso-1a2b3c4d", name: "inso" };
export const FIXTURE_WORKSPACE_PATH = "/code/inso-1a2b3c4d/";

export interface PalaceFixture {
	readonly home: string;
	readonly palace: PalaceHandle;
	readonly link: PalaceLink;
	readonly library: Library;
	readonly pack: PackRef;
	session(sessionId?: string): SessionRef;
	close(): Promise<void>;
}

export type FixtureLibraryOptions = Omit<PalaceLibraryOptions, "home" | "link">;

function factsOf(sessionId: string): SessionFacts {
	return { sessionId, space: "code", workspace: FIXTURE_WORKSPACE, campaign: null, parentSessionId: null, name: `Session ${sessionId}`, createdAt: 1 };
}

export async function palaceFixture(home: string, options: FixtureLibraryOptions = {}): Promise<PalaceFixture> {
	const palace = await openPalace({
		home,
		org: PERSONAL_ORG,
		sessions: { session: factsOf },
		sessionBlobs: join(home, "blobs"),
	});
	const stamped = new Set<string>();
	const pack: PackRef = { principal: `pack:${FIXTURE_PACK}`, token: "fixture" };
	const link: PalaceLink = {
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
				return palace.write(batch, { actor: packPrincipal(FIXTURE_PACK), ...(cause === undefined ? {} : { cause }) });
			}
			if (!stamped.has(ref.sessionId)) {
				await palace.write([{ w: "place.stamp", target: { session: ref.sessionId } }], { actor: "engine" });
				stamped.add(ref.sessionId);
			}
			return palace.write(batch, { actor: `agent:${ref.sessionId}`, ...(cause === undefined ? {} : { cause }) });
		},
	};
	const library = createPalaceLibrary({ home, link, ...options });
	return {
		home,
		palace,
		link,
		library,
		pack,
		session: (sessionId = "s-1") => ({ sessionId, token: "fixture" }),
		close: () => palace.close(),
	};
}
