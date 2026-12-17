import {
	ARTIFACTORY_HOST_CONTEXT_META_KEY,
	ARTIFACTORY_PALACE_PRINCIPAL_METHOD,
	ARTIFACTORY_PALACE_QUERY_METHOD,
	ARTIFACTORY_PALACE_WRITE_METHOD,
} from "@dimension/sdk/artifactory";
import { PERSONAL_ORG, type QueryResultOf, type WriteReceipt } from "@inso/palace-store/ports";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { LibraryError } from "../../src/library/errors";
import type { PalaceLink } from "../../src/library/palace-library";
import type { PackRef, PalaceRef, SessionRef } from "../../src/library/types";

const ANSWER = z.object({ ok: z.literal(true), value: z.unknown() });
const BLOB_DIRS = { blobsDir: z.string().min(1).optional(), palaceBlobsDir: z.string().min(1).optional() };
const HOST_CONTEXT_REF = z.object({ sessionId: z.string().min(1), token: z.string().min(1), ...BLOB_DIRS });
const PACK_REF = z.object({
	principal: z.custom<`pack:${string}`>(value => typeof value === "string" && value.startsWith("pack:")),
	token: z.string().min(1),
	...BLOB_DIRS,
});

export function refFromMeta(meta: unknown): SessionRef | undefined {
	if (typeof meta !== "object" || meta === null) return undefined;
	const parsed = HOST_CONTEXT_REF.safeParse((meta as Record<string, unknown>)[ARTIFACTORY_HOST_CONTEXT_META_KEY]);
	return parsed.success ? parsed.data : undefined;
}

export function callerRef(meta: unknown): SessionRef {
	const ref = refFromMeta(meta);
	if (ref === undefined) throw new LibraryError("this call carries no session ref from the host, so the library cannot act for it");
	return ref;
}

function wireRef(ref: PalaceRef): Record<string, string | undefined> {
	return "principal" in ref ? { principal: ref.principal, token: ref.token } : { sessionId: ref.sessionId, token: ref.token };
}

export function viewerPalaceLink(server: McpServer): PalaceLink {
	return {
		async query(ref, q) {
			const answer = await server.server.request(
				{ method: ARTIFACTORY_PALACE_QUERY_METHOD, params: { ...wireRef(ref), org: PERSONAL_ORG, q } },
				ANSWER,
			);
			return answer.value as QueryResultOf<typeof q>;
		},
		async write(ref, batch, cause) {
			const answer = await server.server.request(
				{ method: ARTIFACTORY_PALACE_WRITE_METHOD, params: { ...wireRef(ref), org: PERSONAL_ORG, batch, ...(cause === undefined ? {} : { cause }) } },
				ANSWER,
			);
			return answer.value as WriteReceipt;
		},
		blobDirs(ref) {
			return ref.blobsDir === undefined || ref.palaceBlobsDir === undefined ? undefined : { blobsDir: ref.blobsDir, palaceBlobsDir: ref.palaceBlobsDir };
		},
	};
}

export function viewerPackRef(server: McpServer): () => Promise<PackRef> {
	let issued: PackRef | undefined;
	return async () => {
		issued ??= await server.server.request({ method: ARTIFACTORY_PALACE_PRINCIPAL_METHOD, params: {} }, PACK_REF);
		return issued;
	};
}

export async function declareLibraryCutover(link: PalaceLink, packRef: () => Promise<PackRef>): Promise<void> {
	await link.write(await packRef(), [{ w: "library.cutover" }], "swiss-knife runs on the Palace and no longer writes library.db");
}
