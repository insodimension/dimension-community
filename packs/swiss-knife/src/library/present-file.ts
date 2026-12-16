import type { PalaceHostDoor } from "@inso/palace-store/host-door";
import { PERSONAL_ORG, type PalaceWrite } from "@inso/palace-store/ports";
import type { PresentDetails } from "../present";
import { pathKey } from "./paths";

const SNAPSHOT_REF = /^blob:sha256:([0-9a-f]{64})$/;

export function presentedFileWrites(details: PresentDetails, sessionId: string): PalaceWrite[] {
	return details.presentation.items.map(item => {
		const sha256 = item.snapshot === undefined ? undefined : SNAPSHOT_REF.exec(item.snapshot.ref)?.[1];
		const kept = item.snapshot !== undefined && sha256 !== undefined;
		return {
			w: "file.put",
			input: {
				place: { session: sessionId },
				kind: item.kind,
				fileKind: item.kind,
				name: item.name,
				storage: kept ? "kept" : "linked",
				source: "present",
				version: {
					size: item.size,
					mime: item.mime,
					mtimeMs: item.mtimeMs,
					...(sha256 !== undefined ? { sha256 } : {}),
					...(item.width !== undefined ? { width: item.width } : {}),
					...(item.height !== undefined ? { height: item.height } : {}),
				},
				local: { originPath: item.path, pathKey: pathKey(item.path), mtimeMs: item.mtimeMs },
				...(kept && item.snapshot !== undefined ? { adopt: item.snapshot.path } : {}),
			},
		};
	});
}

export async function filePresented(door: PalaceHostDoor, details: PresentDetails, sessionId: string): Promise<void> {
	const writes = presentedFileWrites(details, sessionId);
	if (writes.length === 0) return;
	await door.write(sessionId, PERSONAL_ORG, writes, "present");
}
