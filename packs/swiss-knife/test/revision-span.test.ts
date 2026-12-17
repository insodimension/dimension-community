import { describe, expect, test } from "bun:test";
import { isOwnWrite, type RevisionSpan, spanOf } from "../src/library/revision";

describe("which write a View may adopt as its own", () => {
	const rows: { name: string; span: RevisionSpan; last: string | undefined; own: boolean }[] = [
		{ name: "a span that starts at the remembered palace revision", span: { before: "rep1:4", after: "rep1:5" }, last: "rep1:4", own: true },
		{ name: "a span that changed no row", span: { before: "rep1:4", after: "rep1:4" }, last: "rep1:4", own: true },
		{ name: "a span several ops long, as one write batch makes", span: { before: "rep1:9", after: "rep1:12" }, last: "rep1:9", own: true },
		{ name: "a remembered revision older than the span", span: { before: "rep1:5", after: "rep1:6" }, last: "rep1:4", own: false },
		{ name: "a remembered revision already at the span's end", span: { before: "rep1:4", after: "rep1:5" }, last: "rep1:5", own: false },
		{ name: "a span from another replica", span: { before: "rep2:4", after: "rep2:5" }, last: "rep1:4", own: false },
		{ name: "nothing remembered yet", span: { before: "rep1:4", after: "rep1:5" }, last: undefined, own: false },
		{ name: "a span another writer committed inside", span: { before: "rep1:4", after: "rep1:7", foreign: true }, last: "rep1:4", own: false },
	];
	for (const { name, span, last, own } of rows) {
		test(`${name} is ${own ? "" : "not "}an own write`, () => expect(isOwnWrite(span, last)).toBe(own));
	}
});

describe("the span a tool answer carries", () => {
	const span = { before: "rep1:4", after: "rep1:5" };
	const rows: { name: string; content: unknown; expected: RevisionSpan | undefined }[] = [
		{ name: "no content", content: undefined, expected: undefined },
		{ name: "null", content: null, expected: undefined },
		{ name: "a string", content: "revision", expected: undefined },
		{ name: "a number", content: 7, expected: undefined },
		{ name: "an array", content: [span], expected: undefined },
		{ name: "an object without a revision", content: { item: {} }, expected: undefined },
		{ name: "a null revision", content: { revision: null }, expected: undefined },
		{ name: "a revision that is a marker string", content: { revision: "rep1:4" }, expected: undefined },
		{ name: "a revision that is an array", content: { revision: ["rep1:4", "rep1:5"] }, expected: undefined },
		{ name: "a revision without an after", content: { revision: { before: "rep1:4" } }, expected: undefined },
		{ name: "a revision without a before", content: { revision: { after: "rep1:5" } }, expected: undefined },
		{ name: "a revision whose ends are numbers", content: { revision: { before: 4, after: 5 } }, expected: undefined },
		{ name: "a revision whose after is null", content: { revision: { before: "rep1:4", after: null } }, expected: undefined },
		{ name: "a revision beside other members", content: { item: {}, revision: span }, expected: span },
		{ name: "a revision with members beyond its ends", content: { revision: { ...span, note: "extra" } }, expected: span },
		{ name: "a revision another writer committed inside", content: { revision: { ...span, foreign: true } }, expected: { ...span, foreign: true } },
		{ name: "a revision whose foreign is not true", content: { revision: { ...span, foreign: "yes" } }, expected: span },
	];
	for (const { name, content, expected } of rows) {
		test(`${name} gives ${expected === undefined ? "no span" : "the span"}`, () => expect(spanOf(content)).toEqual(expected));
	}
});
