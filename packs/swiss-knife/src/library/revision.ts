/** The Library's revision marker around one call's writes. `foreign` says another writer committed inside it. */
export interface RevisionSpan {
	readonly before: string;
	readonly after: string;
	readonly foreign?: true;
}

/** The seq of a `<replica>:<seq>` marker. */
export function seqOf(revision: string): number {
	return Number(revision.slice(revision.lastIndexOf(":") + 1));
}

export function isOwnWrite(span: RevisionSpan, last: string | undefined): boolean {
	return span.before === last && span.foreign !== true;
}

export function spanOf(content: unknown): RevisionSpan | undefined {
	if (typeof content !== "object" || content === null || !("revision" in content)) return undefined;
	const { revision } = content;
	if (typeof revision !== "object" || revision === null || !("before" in revision) || !("after" in revision)) return undefined;
	const { before, after } = revision;
	if (typeof before !== "string" || typeof after !== "string") return undefined;
	return "foreign" in revision && revision.foreign === true ? { before, after, foreign: true } : { before, after };
}
