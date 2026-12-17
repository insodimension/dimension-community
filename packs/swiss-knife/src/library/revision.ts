export interface RevisionSpan {
	readonly before: string;
	readonly after: string;
}

export function isOwnWrite(span: RevisionSpan, last: string | undefined): boolean {
	return span.before === last;
}

export function spanOf(content: unknown): RevisionSpan | undefined {
	if (typeof content !== "object" || content === null || !("revision" in content)) return undefined;
	const { revision } = content;
	if (typeof revision !== "object" || revision === null || !("before" in revision) || !("after" in revision)) return undefined;
	const { before, after } = revision;
	return typeof before === "string" && typeof after === "string" ? { before, after } : undefined;
}
