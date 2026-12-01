const MAX_ERROR_TEXT = 300;

export function truncate(text: string): string {
	return text.length <= MAX_ERROR_TEXT ? text : `${text.slice(0, MAX_ERROR_TEXT)}…`;
}

const SENTENCE_END = /[.!?…।]["')\]”’]*(?= )/g;

function cutPoint(text: string, maxCharacters: number): number {
	const window = text.slice(0, maxCharacters + 1);
	let cut = -1;
	for (const match of window.matchAll(SENTENCE_END)) cut = match.index + match[0].length;
	if (cut <= 0) cut = window.lastIndexOf(" ");
	if (cut > 0) return cut;
	const lastUnit = text.charCodeAt(maxCharacters - 1);
	return lastUnit >= 0xd800 && lastUnit <= 0xdbff ? maxCharacters - 1 : maxCharacters;
}

export function* splitAtSentences(text: string, maxCharacters: number): Generator<string> {
	let rest = text;
	while (rest.length > maxCharacters) {
		const cut = cutPoint(rest, maxCharacters);
		yield rest.slice(0, cut).trimEnd();
		rest = rest.slice(cut).trimStart();
	}
	if (rest !== "") yield rest;
}

function utf8Bytes(codePoint: number): number {
	if (codePoint <= 0x7f) return 1;
	if (codePoint <= 0x7ff) return 2;
	if (codePoint <= 0xffff) return 3;
	return 4;
}

export function chunkByBytes(text: string, maxBytes: number): string[] {
	const chunks: string[] = [];
	let start = 0;
	let bytes = 0;
	let index = 0;
	while (index < text.length) {
		const codePoint = text.codePointAt(index) as number;
		const width = utf8Bytes(codePoint);
		if (bytes + width > maxBytes) {
			chunks.push(text.slice(start, index));
			start = index;
			bytes = 0;
		}
		bytes += width;
		index += codePoint > 0xffff ? 2 : 1;
	}
	if (start < text.length) chunks.push(text.slice(start));
	return chunks;
}
