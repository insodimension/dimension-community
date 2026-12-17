import { homedir } from "node:os";
import { type PalaceHostDoor, palaceHostDoor } from "@inso/palace-store/host-door";
import { PERSONAL_ORG } from "@inso/palace-store/ports";
import { LibraryError } from "./errors";
import { createPalaceLibrary, type PalaceLink } from "./palace-library";
import { engineHome } from "./paths";
import type { Library } from "./types";

export function hostDoorLink(door: () => PalaceHostDoor | null): PalaceLink {
	const open = (): PalaceHostDoor => {
		const found = door();
		if (found === null) throw new LibraryError("the palace is not open on this host, so the library is unavailable");
		return found;
	};
	return {
		query: (ref, q) => open().query(ref.sessionId, PERSONAL_ORG, q),
		write: (ref, batch, cause) => open().write(ref.sessionId, PERSONAL_ORG, batch, cause),
	};
}

let shared: Library | undefined;

export function sharedLibrary(): Library {
	shared ??= createPalaceLibrary({ home: engineHome(process.env, homedir()), link: hostDoorLink(palaceHostDoor) });
	return shared;
}
