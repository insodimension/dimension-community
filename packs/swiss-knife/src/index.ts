import { homedir } from "node:os";
import { join } from "node:path";
import type { BlobRef } from "@dimension/sdk/presentation";
import { type PalaceHostDoor, palaceHostDoor } from "@inso/palace-store/host-door";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { registerArtifactsTool } from "./artifacts";
import { type LargeCopies, largeCopies } from "./large-copy";
import { LARGE_COPY_FOLDER } from "./large-copy-file";
import { errorMessage } from "./library/errors";
import { engineHome } from "./library/paths";
import { filePresented } from "./library/present-file";
import { sharedLibrary } from "./library/shared";
import type { Library } from "./library/types";
import { type KeepSnapshot, type PresentDetails, presentPaths } from "./present";

function blobSnapshots(ctx: ExtensionContext): KeepSnapshot {
	return async (bytes, extension) => {
		const blob = await ctx.sessionManager.putBlob(bytes, { extension });
		return { path: blob.displayPath, ref: blob.ref as BlobRef };
	};
}

export interface SwissKnifeDeps {
	readonly library: () => Library;
	readonly palace?: () => PalaceHostDoor | null;
	readonly large?: LargeCopies;
}

export default function swissKnife(pi: ExtensionAPI, deps: SwissKnifeDeps = { library: sharedLibrary }): void {
	const z = pi.zod;
	const large = deps.large ?? largeCopies({ folder: join(engineHome(process.env, homedir()), LARGE_COPY_FOLDER) });

	pi.registerTool({
		name: "present",
		label: "Present",
		approval: "read",
		description:
			"Show the user one or more files (images, PDFs, documents, decks, sheets) as cards they can open and annotate.",
		parameters: z.object({
			path: z
				.union([z.string(), z.array(z.string())])
				.describe("Absolute file path, or an array of up to 12 paths."),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<PresentDetails>> {
			const { text, details } = await presentPaths(params.path, { cwd: ctx.cwd, signal, snapshot: blobSnapshots(ctx), large });
			const palace = (deps.palace ?? palaceHostDoor)();
			if (palace !== null) {
				try {
					await filePresented(palace, details, ctx.sessionManager.getSessionId());
				} catch (error) {
					console.error(`palace: presented files were not filed: ${errorMessage(error)}`);
				}
			}
			return { content: [{ type: "text", text }], details };
		},
	});

	registerArtifactsTool(pi, deps.library);
}
