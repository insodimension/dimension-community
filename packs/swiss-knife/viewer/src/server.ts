import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ARTIFACTORY_HOST_CONTEXT_ENDED_METHOD } from "@dimension/sdk/artifactory";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { engineHome } from "../../src/library/paths";
import { createPalaceLibrary, type PalaceLink } from "../../src/library/palace-library";
import type { Library, PackRef } from "../../src/library/types";
import { readChunk } from "./chunk";
import { MAX_CHUNK_BYTES, mediaTokenSchema, VIEWER_VIEW_URI } from "./contract";
import { createFence, type Fence } from "./fence";
import { registerLibraryTools } from "./library-tools";
import { type MediaServer, startMediaServer } from "./media-server";
import { declareLibraryCutover, refFromMeta, viewerPackRef, viewerPalaceLink } from "./palace-link";
import { registerShareTools, type ShareRuntime, startShareRuntime } from "./share";
import { APP_ONLY, describeError, failure, openViewedFile } from "./tool-support";

const MIME: Readonly<Record<string, string>> = {
	".js": "text/javascript",
	".mjs": "text/javascript",
	".css": "text/css",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".wasm": "application/wasm",
};
const TEXT_MIME: Readonly<Record<string, true>> = { "text/javascript": true, "text/css": true, "application/json": true, "image/svg+xml": true };

export interface ViewerServerOptions {
	readonly viewDir?: string;
	readonly fence?: Fence;
	readonly env?: NodeJS.ProcessEnv;
	readonly home?: string;
	readonly link?: PalaceLink;
	readonly packRef?: () => Promise<PackRef>;
}

export async function createViewerServer(options: ViewerServerOptions = {}): Promise<McpServer> {
	const env = options.env ?? process.env;
	const userHome = options.home ?? homedir();
	const home = engineHome(env, userHome);
	const server = new McpServer({ name: "dimension-community-viewer", version: "0.1.0" });
	const link = options.link ?? viewerPalaceLink(server);
	const library = createPalaceLibrary({ home, link });
	const background = options.packRef ?? viewerPackRef(server);
	server.server.oninitialized = () => {
		declareLibraryCutover(link, background).catch(error => {
			if (!closed) console.error(`viewer: the host was not told the Library runs on the Palace: ${describeError(error)}`);
		});
	};
	const fence =
		options.fence ??
		createFence({
			home: userHome,
			env,
			indexed: async (real, meta) => {
				try {
					return await library.isLent(refFromMeta(meta) ?? (await background()), real);
				} catch (error) {
					console.error(`viewer fence: the library could not be asked about ${JSON.stringify(real)}: ${describeError(error)}`);
					return false;
				}
			},
			log: detail => console.error(`viewer fence: ${detail}`),
		});
	const viewDir = options.viewDir ?? fileURLToPath(new URL("./dist/", import.meta.url));

	let media: MediaServer | undefined;
	let share: ShareRuntime | undefined;
	let closed = false;
	const shareRuntime = (): ShareRuntime => {
		if (closed) throw new Error("the viewer is shutting down");
		share ??= startShareRuntime({ library, background, fence, home });
		return share;
	};
	async function release(): Promise<void> {
		closed = true;
		await Promise.all([media?.close(), share?.close()]);
	}

	try {
		const html = await readFile(join(viewDir, "index.html"), "utf8");
		media = await startMediaServer(fence, Date.now, (ref, id) => library.thumbPath(ref, id));
		server.server.setNotificationHandler(
			z.object({ method: z.literal(ARTIFACTORY_HOST_CONTEXT_ENDED_METHOD), params: z.object({ sessionId: z.string() }).passthrough() }),
			async notification => media?.forgetSession(notification.params.sessionId),
		);
		server.server.onclose = () => {
			void release().catch(error => console.error(error));
		};
		await registerViewer(server, { fence, html, viewDir, media, library, wakeSharing: () => void shareRuntime() });
		registerShareTools(server, shareRuntime);
	} catch (error) {
		await release();
		throw error;
	}
	return server;
}

interface ViewerParts {
	readonly fence: Fence;
	readonly html: string;
	readonly viewDir: string;
	readonly media: MediaServer;
	readonly library: Library;
	readonly wakeSharing: () => void;
}

async function registerViewer(server: McpServer, { fence, html, viewDir, media, library, wakeSharing }: ViewerParts): Promise<void> {
	const metadata = { ui: { prefersBorder: false, permissions: { clipboardWrite: {} }, csp: { resourceDomains: [media.origin] } } };
	registerAppResource(server, "Viewer", VIEWER_VIEW_URI, { _meta: metadata }, async () => ({
		contents: [{ uri: VIEWER_VIEW_URI, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: metadata }],
	}));
	for (const entry of await readdir(viewDir, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || entry.name === "index.html") continue;
		const mimeType = MIME[extname(entry.name)];
		if (mimeType === undefined) throw new Error(`Unsupported viewer View asset: ${entry.name}`);
		const path = join(entry.parentPath, entry.name);
		const relative = path.slice(viewDir.replace(/[\\/]$/, "").length + 1).replaceAll("\\", "/");
		const uri = `ui://viewer/${relative}`;
		server.registerResource(relative, uri, { mimeType }, async () => {
			const bytes = await readFile(path);
			return {
				contents: [TEXT_MIME[mimeType] ? { uri, mimeType, text: bytes.toString("utf8") } : { uri, mimeType, blob: bytes.toString("base64") }],
			};
		});
	}

	registerAppTool(
		server,
		"view_file",
		{
			title: "View file",
			description:
				"Open a file from the user's computer in the viewer beside the conversation, as a tab. Renders images, PDF, HTML, Markdown, Word (.docx), PowerPoint (.pptx), Excel (.xlsx) and plain text, and plays audio and video; other files show a file card. " +
				"Pass the ABSOLUTE path of a file you created or were pointed at; opening the same file again refreshes its tab. annotate: true opens it ready for the user to mark up (a moment on a recording, an element on a page). " +
				"Only folders the user allowed are readable (their personal vault and the folders in VIEWER_ROOTS); anything else, and secrets such as .env files and keys, is refused with the reason.",
			inputSchema: {
				path: z.string().min(1).max(4096).describe("Absolute path of the file to open"),
				filename: z.string().min(1).max(255).optional().describe("Name to show in the tab; defaults to the file's own name"),
				annotate: z.boolean().optional().describe("Open in annotate mode, so the user can mark the file up"),
				origin: z.string().min(1).max(4096).optional().describe("For a presented copy: the absolute path of the file it was copied from. The host sends it; a page plays the recordings beside that file"),
			},
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
			_meta: { ui: { resourceUri: VIEWER_VIEW_URI } },
		},
		({ path, filename, annotate, origin }, extra) => openViewedFile(fence, { path, filename, annotate, origin }, extra._meta),
	);

	registerAppTool(
		server,
		"read_file_chunk",
		{
			title: "Read file chunk",
			description: `Read a byte range of a file the viewer may open, base64-encoded (at most ${MAX_CHUNK_BYTES} bytes per call). The View streams a document through this; it is not for the model.`,
			inputSchema: {
				path: z.string().min(1).max(4096),
				offset: z.number().int().min(0),
				length: z.number().int().min(0).max(MAX_CHUNK_BYTES),
			},
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
			_meta: APP_ONLY,
		},
		async ({ path, offset, length }, extra) => {
			const verdict = await fence.check(path, extra._meta);
			if (!verdict.ok) return failure(verdict.reason);
			try {
				const chunk = await readChunk(verdict.real, offset, length);
				return {
					content: [{ type: "text", text: `Read ${chunk.length} of ${chunk.size} bytes at offset ${chunk.offset}.` }],
					structuredContent: { ...chunk },
				};
			} catch (error) {
				return failure(`"${path}" cannot be read: ${describeError(error)}`);
			}
		},
	);

	registerAppTool(server, "open_media", {
		inputSchema: { path: z.string().min(1).max(4096), size: z.number().int().nonnegative(), mtimeMs: z.number(), token: mediaTokenSchema },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		_meta: APP_ONLY,
	}, async ({ path, size, mtimeMs, token }, extra) => {
		try {
			const source = await media.acquire(path, size, mtimeMs, extra._meta, token);
			return { content: [{ type: "text", text: "Recording ready for range playback." }], structuredContent: { ...source } };
		} catch (error) {
			return failure(describeError(error));
		}
	});
	registerAppTool(server, "open_page", {
		inputSchema: { path: z.string().min(1).max(4096), token: mediaTokenSchema, origin: z.string().min(1).max(4096).optional() },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		_meta: APP_ONLY,
	}, async ({ path, token, origin }, extra) => {
		try {
			const page = await media.acquirePage(path, extra._meta, token, origin);
			const text = page.base === undefined ? "The page names no recording beside it." : "Page ready to play the recordings it names.";
			return { content: [{ type: "text", text }], structuredContent: { ...page } };
		} catch (error) {
			return failure(describeError(error));
		}
	});
	registerAppTool(server, "close_media", {
		inputSchema: { token: mediaTokenSchema },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		_meta: APP_ONLY,
	}, async ({ token }) => {
		media.release(token);
		return { content: [{ type: "text", text: "Recording released." }], structuredContent: {} };
	});
	registerAppTool(server, "renew_media", {
		inputSchema: { token: mediaTokenSchema },
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		_meta: APP_ONLY,
	}, async ({ token }) => {
		const alive = media.renew(token);
		return { content: [{ type: "text", text: alive ? "Recording still held." : "Recording no longer held." }], structuredContent: { alive } };
	});

	registerLibraryTools(server, { library, fence, media, wakeSharing });
}
