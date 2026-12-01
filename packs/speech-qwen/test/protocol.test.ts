import { describe, expect, test } from "bun:test";
import type { VoiceFailureKind } from "../src/kit/failure";
import {
	type ContextLine,
	type Delegation,
	type LiveCloseReason,
	type LiveFrame,
	parseLiveFrame,
} from "../src/live/protocol";
import { delegationTask } from "../src/live/session";

const wire = (frame: unknown): LiveFrame | null => parseLiveFrame(JSON.stringify(frame));

function parsedDelegation(frame: unknown): Delegation {
	const parsed = wire(frame);
	if (parsed?.t !== "delegation") throw new Error(`expected a delegation, got ${JSON.stringify(parsed)}`);
	return parsed;
}

describe("frames the protocol does not define", () => {
	test.each<[string, string]>([
		["text that is not JSON", "{not json"],
		["an empty string", ""],
		["a JSON array", "[1,2]"],
		["a JSON string", '"session.updated"'],
		["a JSON null", "null"],
		["an object with no type", "{}"],
		["an event type nobody handles", JSON.stringify({ type: "usage", seconds: 5 })],
	])("%s is ignored", (_name, raw) => {
		expect(parseLiveFrame(raw)).toBeNull();
	});
});

describe("audio and transcripts", () => {
	test("output audio is decoded from base64 to the exact bytes", () => {
		const pcm = Uint8Array.from([0, 1, 2, 253, 254, 255]);

		const frame = wire({ type: "session.output_audio.delta", delta: Buffer.from(pcm).toString("base64") });

		expect(frame?.t === "audio" ? [...frame.pcm] : null).toEqual([...pcm]);
	});

	test("output audio with no delta is ignored", () => {
		expect(wire({ type: "session.output_audio.delta" })).toBeNull();
	});

	test.each<[string, string, "user" | "assistant"]>([
		["input", "session.input_transcript.delta", "user"],
		["output", "session.output_transcript.delta", "assistant"],
	])("%s transcript deltas belong to the %s role's turn", (_name, type, role) => {
		expect(wire({ type, delta: "hi", start_ms: 10, end_ms: 20 })).toEqual({
			t: "transcript",
			role,
			delta: "hi",
			startMs: 10,
			endMs: 20,
		});
	});

	test.each<[string, Record<string, unknown>]>([
		["no delta", { start_ms: 1, end_ms: 2 }],
		["a delta that is not text", { delta: 5, start_ms: 1, end_ms: 2 }],
		["no start", { delta: "hi", end_ms: 2 }],
		["no end", { delta: "hi", start_ms: 1 }],
		["a start that is text", { delta: "hi", start_ms: "1", end_ms: 2 }],
		["an end that is null", { delta: "hi", start_ms: 1, end_ms: null }],
	])("a transcript delta with %s is ignored", (_name, fields) => {
		expect(wire({ type: "session.input_transcript.delta", ...fields })).toBeNull();
	});
});

describe("delegation requests", () => {
	test("the fields of a full request are read as the service documents them", () => {
		const delegation = parsedDelegation({
			type: "session.delegation.created",
			event_id: "evt_1",
			delegation_id: "task_1",
			task_id: "task_1",
			summary: "  Check the stock  ",
			context: {
				summary: "",
				messages: [
					{ seq: 1, role: "user", content: " do you have umbrellas " },
					{ seq: 2, role: "assistant", content: "let me check" },
				],
			},
			supplements: [{ summary: " also the red ones ", context: { messages: [] } }],
		});

		expect(delegation).toEqual({
			t: "delegation",
			eventId: "evt_1",
			id: "task_1",
			summary: "Check the stock",
			context: [
				{ role: "user", content: "do you have umbrellas" },
				{ role: "assistant", content: "let me check" },
			],
			supplements: ["also the red ones"],
		});
	});

	test("delegation_id wins over task_id, and task_id alone is enough", () => {
		expect(parsedDelegation({ type: "session.delegation.created", delegation_id: "d", task_id: "t" }).id).toBe("d");
		expect(parsedDelegation({ type: "session.delegation.created", task_id: "t" }).id).toBe("t");
	});

	test.each<[string, Record<string, unknown>]>([
		["no id of any kind", { summary: "orphan" }],
		["an id that is not text", { delegation_id: 12 }],
		["an empty id", { delegation_id: "" }],
	])("a request with %s is ignored, since nothing could be answered to it", (_name, fields) => {
		expect(wire({ type: "session.delegation.created", ...fields })).toBeNull();
	});

	test("a request with nothing but an id still parses, with empty fields", () => {
		expect(parsedDelegation({ type: "session.delegation.created", delegation_id: "d" })).toEqual({
			t: "delegation",
			eventId: "",
			id: "d",
			summary: "",
			context: [],
			supplements: [],
		});
	});

	test("conversation lines from other roles, with blank content, or that are not objects are dropped", () => {
		const delegation = parsedDelegation({
			type: "session.delegation.created",
			delegation_id: "d",
			context: {
				messages: [
					{ role: "system", content: "hidden prompt" },
					{ role: "tool", content: "tool output" },
					{ role: "user", content: "   " },
					{ role: "user" },
					{ role: "assistant", content: 7 },
					"a stray string",
					null,
					{ role: "user", content: "kept" },
				],
			},
		});

		expect(delegation.context).toEqual([{ role: "user", content: "kept" }]);
	});

	test.each<[string, unknown]>([
		["a context that is not an object", "oops"],
		["a context with no messages", { summary: "x" }],
		["messages that are not a list", { messages: { 0: { role: "user", content: "hi" } } }],
	])("%s gives no conversation lines", (_name, context) => {
		expect(parsedDelegation({ type: "session.delegation.created", delegation_id: "d", context }).context).toEqual([]);
	});

	test("supplements without a summary, with a blank one, or that are not objects are dropped", () => {
		const delegation = parsedDelegation({
			type: "session.delegation.created",
			delegation_id: "d",
			supplements: [{ summary: "first" }, { context: {} }, { summary: "  " }, "text", null, { summary: "second" }],
		});

		expect(delegation.supplements).toEqual(["first", "second"]);
	});
});

describe("errors", () => {
	test.each<[string, VoiceFailureKind, string, string | undefined]>([
		["a server fault with an unknown code", "provider", "server_error", "something_new"],
		["a server fault with no code", "provider", "server_error", undefined],
		["a request fault with an unknown code", "refused", "invalid_request_error", "invalid_event_state"],
		["a request fault with no code", "refused", "invalid_request_error", undefined],
		["a rejected key", "key", "invalid_request_error", "InvalidApiKey"],
		["a rejected key in snake case", "key", "invalid_request_error", "invalid_api_key"],
		["an unauthorized caller", "key", "invalid_request_error", "Unauthorized"],
		["a denied account", "key", "invalid_request_error", "AccessDenied"],
		["a throttled caller", "busy", "invalid_request_error", "Throttling.RateQuota"],
		["a rate limit in snake case", "busy", "invalid_request_error", "rate_limit_exceeded"],
		["an exhausted quota", "busy", "invalid_request_error", "quota_exceeded"],
		["an overdue account", "busy", "invalid_request_error", "Arrearage"],
		["an unknown model", "not-offered", "invalid_request_error", "ModelNotFound"],
		["an unknown model in snake case", "not-offered", "invalid_request_error", "model_not_found"],
		["a known code outranking a server fault", "key", "server_error", "InvalidApiKey"],
	])("%s is `%s`", (_name, kind, type, code) => {
		const frame = wire({ type: "error", error: { type, ...(code === undefined ? {} : { code }), message: "words" } });

		expect(frame).toMatchObject({ t: "error", kind });
	});

	test("an error with no body is a refusal, and the detail joins whatever parts the service gave", () => {
		expect(wire({ type: "error" })).toEqual({ t: "error", kind: "refused", detail: "" });
		expect(wire({ type: "error", error: { type: "server_error", message: "boom" } })).toEqual({
			t: "error",
			kind: "provider",
			detail: "server_error boom",
		});
		expect(wire({ type: "error", error: { type: "invalid_request_error", code: "bad", message: "words" } })).toEqual({
			t: "error",
			kind: "refused",
			detail: "invalid_request_error bad words",
		});
	});
});

describe("session.closed", () => {
	test.each<[string, LiveCloseReason]>([
		["close_requested", "close_requested"],
		["expired", "expired"],
		["content", "content"],
		["remote_hangup", "remote_hangup"],
		["connection_lost", "connection_lost"],
		["a reason the docs never listed", "connection_lost"],
		["", "connection_lost"],
	])("the reason %p is read as %s", (reason, expected) => {
		expect(wire({ type: "session.closed", reason })).toEqual({ t: "closed", reason: expected });
	});

	test("a close with no reason is a lost connection", () => {
		expect(wire({ type: "session.closed" })).toEqual({ t: "closed", reason: "connection_lost" });
	});
});

describe("the task handed to the agent", () => {
	const delegation = (parts: {
		summary?: string;
		context?: readonly ContextLine[];
		supplements?: readonly string[];
	}): Delegation => ({
		t: "delegation",
		eventId: "evt",
		id: "task",
		summary: parts.summary ?? "",
		context: parts.context ?? [],
		supplements: parts.supplements ?? [],
	});
	const CAP = 2_000;

	test("a first request is the conversation so far, then the task", () => {
		const task = delegationTask(
			delegation({
				summary: "Check the stock",
				context: [
					{ role: "user", content: "do you have umbrellas" },
					{ role: "assistant", content: "let me check" },
				],
			}),
			false,
			CAP,
		);

		expect(task).toBe("User: do you have umbrellas\nVoice assistant: let me check\nTask: Check the stock");
	});

	test("with no conversation the task is just the request", () => {
		expect(delegationTask(delegation({ summary: "Check the stock" }), false, CAP)).toBe("Check the stock");
	});

	test("a first request with no summary falls back to the supplements, then to the user's last words", () => {
		expect(delegationTask(delegation({ supplements: ["one", "two"] }), false, CAP)).toBe("one two");
		const lastWords = delegationTask(
			delegation({
				context: [
					{ role: "user", content: "first thing" },
					{ role: "assistant", content: "ok" },
					{ role: "user", content: "check the stock" },
					{ role: "assistant", content: "sure" },
				],
			}),
			false,
			CAP,
		);
		expect(lastWords.endsWith("Task: check the stock")).toBe(true);
	});

	test("with nothing to go on the task is empty, so the engine can say so", () => {
		expect(delegationTask(delegation({}), false, CAP)).toBe("");
		expect(delegationTask(delegation({}), true, CAP)).toBe("");
		expect(delegationTask(delegation({ context: [{ role: "assistant", content: "only me" }] }), false, CAP)).toBe("");
	});

	test("a follow-up is only what was added, without the conversation", () => {
		const context: ContextLine[] = [{ role: "user", content: "earlier" }];

		expect(
			delegationTask(
				delegation({ summary: "Original", supplements: ["added one", "added two"], context }),
				true,
				CAP,
			),
		).toBe("added one added two");
		expect(delegationTask(delegation({ summary: "Original", context }), true, CAP)).toBe("Original");
		expect(delegationTask(delegation({ context }), true, CAP)).toBe("earlier");
	});

	test("whitespace inside conversation lines is collapsed to single spaces", () => {
		const task = delegationTask(
			delegation({ summary: "go", context: [{ role: "user", content: "a\n\n  b \t c" }] }),
			false,
			CAP,
		);

		expect(task).toBe("User: a b c\nTask: go");
	});

	test("a request longer than the cap keeps its end, and the cap itself is not exceeded", () => {
		const exactly = "x".repeat(CAP);
		const over = `${"x".repeat(CAP)}TAIL`;

		expect(delegationTask(delegation({ summary: exactly }), false, CAP)).toBe(exactly);
		const cut = delegationTask(delegation({ summary: over }), false, CAP);
		expect(cut).toHaveLength(CAP);
		expect(cut.endsWith("xxTAIL")).toBe(true);
		expect(delegationTask(delegation({ supplements: [over] }), true, CAP)).toBe(cut);
	});

	test("when the conversation will not fit, the oldest lines go first and the newest stay", () => {
		const task = delegationTask(
			delegation({
				summary: "go",
				context: [
					{ role: "user", content: "oldest line that is rather long indeed" },
					{ role: "assistant", content: "middle line also long enough" },
					{ role: "user", content: "newest" },
				],
			}),
			false,
			40,
		);

		expect(task).toBe("User: newest\nTask: go");
	});

	test("however the conversation is cut, the task fits the cap, ends with the request, and keeps a recent, unbroken run of lines", () => {
		let seed = 0x9e3779b9;
		const next = (limit: number): number => {
			seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
			return seed % limit;
		};
		for (let round = 0; round < 300; round++) {
			const cap = 30 + next(300);
			const lines: ContextLine[] = Array.from({ length: next(8) }, (_, index) => ({
				role: index % 2 === 0 ? "user" : "assistant",
				content: `line ${index} ${"w".repeat(next(120))}`,
			}));
			const summary = `request ${"r".repeat(next(12))}`;
			const label = `seed ${seed} round ${round} cap ${cap}`;

			const task = delegationTask(delegation({ summary, context: lines }), false, cap);

			expect(task.length, label).toBeLessThanOrEqual(cap);
			expect(task.endsWith(summary), label).toBe(true);
			const kept = task.split("\n").slice(0, -1);
			const wanted = lines.map(line => `${line.role === "user" ? "User: " : "Voice assistant: "}${line.content}`);
			expect(kept, label).toEqual(wanted.slice(wanted.length - kept.length));
		}
	});
});
