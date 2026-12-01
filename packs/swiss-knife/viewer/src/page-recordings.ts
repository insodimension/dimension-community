export const MAX_PAGE_RECORDINGS = 256;

const RECORDING_EXTENSIONS = "mp3|wav|flac|ogg|oga|opus|m4a|m4b|aac|weba|mka|mp4|m4v|mov|webm|ogv|mkv";
const MEDIA_TAG_START = /<(?:audio|video|source)\b/gi;
const TAG_SRC = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const QUOTED_RECORDING = new RegExp(`(["'\`])([^"'\`\\n\\r<>\\\\]{1,512}?\\.(?:${RECORDING_EXTENSIONS})(?:[?#][^"'\`\\n\\r<>\\\\]*)?)\\1`, "gi");
const ENTITY = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|(amp|quot|apos|lt|gt));/g;
const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
const NOT_RELATIVE = /^(?:[a-z][a-z0-9+.-]*:|[\\/?#])/i;
const SEGMENT = /^[^\\/:\0]+$/;
const PROBE_FOLDER = "/folder/";
const PROBE = new URL(`http://page.invalid${PROBE_FOLDER}`);

export function routeSegments(route: string): string[] | undefined {
	const segments: string[] = [];
	for (const encoded of route.split("/")) {
		let segment: string;
		try {
			segment = decodeURIComponent(encoded);
		} catch {
			return undefined;
		}
		if (segment === "." || segment === ".." || !SEGMENT.test(segment)) return undefined;
		segments.push(segment);
	}
	return segments;
}

export function recordingRoute(reference: string): string | undefined {
	const text = reference.trim();
	if (text === "" || NOT_RELATIVE.test(text)) return undefined;
	let url: URL;
	try {
		url = new URL(text, PROBE);
	} catch {
		return undefined;
	}
	if (url.origin !== PROBE.origin || !url.pathname.startsWith(PROBE_FOLDER)) return undefined;
	return routeSegments(url.pathname.slice(PROBE_FOLDER.length))?.join("/");
}

function decodeEntities(value: string): string {
	return value.replace(ENTITY, (whole, decimal: string | undefined, hex: string | undefined, named: string | undefined) => {
		if (named !== undefined) return NAMED_ENTITIES[named] ?? whole;
		const code = decimal !== undefined ? Number(decimal) : Number.parseInt(hex ?? "", 16);
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}

export function pageRecordings(page: string): ReadonlySet<string> {
	const routes = new Set<string>();
	const add = (reference: string): boolean => {
		const route = recordingRoute(reference);
		if (route !== undefined) routes.add(route);
		return routes.size < MAX_PAGE_RECORDINGS;
	};
	const starts = Array.from(page.matchAll(MEDIA_TAG_START), start => start.index ?? 0);
	let tagEnd = -1;
	for (const [index, at] of starts.entries()) {
		if (at >= tagEnd) tagEnd = page.indexOf(">", at);
		if (tagEnd === -1) break;
		const src = TAG_SRC.exec(page.slice(at, Math.min(tagEnd, starts[index + 1] ?? tagEnd)));
		if (src !== null && !add(decodeEntities(src[1] ?? src[2] ?? src[3] ?? ""))) return routes;
	}
	for (const match of page.matchAll(QUOTED_RECORDING)) {
		if (!add(match[2] ?? "")) return routes;
	}
	return routes;
}
