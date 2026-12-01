import { describe, expect, test } from "bun:test";
import type { SpeechProvider, SpeechReadiness } from "@dimension/sdk/provider";
import { createQwenProvider } from "../src/index";
import type { QwenTransport } from "../src/socket";
import { accountWithoutKey, accountWithoutWorkspace, connectedAccount, context, transportFor } from "./support";

function dialledTransport(): { readonly transport: QwenTransport; readonly dialled: string[] } {
	const dialled: string[] = [];
	const transport = transportFor("http://127.0.0.1:1", {
		origin: (_account, scheme) => {
			dialled.push(scheme);
			return "http://127.0.0.1:1";
		},
	});
	return { transport, dialled };
}

function notReady(readiness: SpeechReadiness | undefined): Extract<SpeechReadiness, { ready: false }> {
	if (readiness === undefined || readiness.ready) throw new Error("expected a readiness that is not ready");
	return readiness;
}

describe("provider status", () => {
	test("a connected account makes speak, listen and live all ready", async () => {
		const provider = createQwenProvider({ account: connectedAccount });

		expect(await provider.status(context())).toEqual({
			speak: { ready: true },
			listen: { ready: true },
			converse: { ready: true },
		});
	});

	test("with no key, all three ask for the key in the same words, and the engine reads that as a missing sign-in", async () => {
		const provider = createQwenProvider({ account: accountWithoutKey });

		const status = await provider.status(context());

		const speak = notReady(status.speak);
		expect(speak.reason).toBe("needs-key");
		expect(speak.detail).toMatch(/key/i);
		expect(speak.detail).not.toMatch(/workspace/i);
		expect(status.listen).toEqual(status.speak);
		expect(status.converse).toEqual(status.speak);
		expect(speak.code).toBeUndefined();
	});

	test("with a key but no workspace, all three ask for the workspace ID instead", async () => {
		const provider = createQwenProvider({ account: accountWithoutWorkspace });

		const status = await provider.status(context());

		const converse = notReady(status.converse);
		expect(converse.reason).toBe("needs-key");
		expect(converse.detail).toMatch(/workspace ID/);
		expect(status.speak).toEqual(status.converse);
		expect(status.listen).toEqual(status.converse);
	});

	test("a key in the environment is named in the answer but never makes the provider ready", async () => {
		const provider = createQwenProvider({ account: accountWithoutKey });

		const status = await provider.status(context({ DASHSCOPE_API_KEY: "sk-from-env" }));

		const speak = notReady(status.speak);
		expect(speak.detail).toContain("DASHSCOPE_API_KEY");
		expect(speak.detail).not.toContain("sk-from-env");
		expect(notReady(status.converse).detail).toBe(speak.detail);
	});

	test("asking never dials anyone, connected or not", async () => {
		const { transport, dialled } = dialledTransport();

		await createQwenProvider({ account: connectedAccount, transport }).status(context());
		await createQwenProvider({ account: accountWithoutKey, transport }).status(context());

		expect(dialled).toEqual([]);
	});

	test("a key saved after the first answer is picked up by the next one", async () => {
		let saved = false;
		const provider = createQwenProvider({ account: () => (saved ? connectedAccount() : accountWithoutKey()) });

		const before = await provider.status(context());
		saved = true;
		const after = await provider.status(context());

		expect(notReady(before.converse).reason).toBe("needs-key");
		expect(after.converse).toEqual({ ready: true });
	});
});

describe("opening anything without an account", () => {
	const signal = new AbortController().signal;
	const entry = { model: "m", voice: "v" };

	test.each<[string, (provider: SpeechProvider) => Promise<unknown> | undefined]>([
		["speak", provider => provider.openSpeak?.(context(), entry, { signal, audioTags: false })],
		["listen", provider => provider.openListen?.(context(), entry, { signal, endSilenceMs: 400 })],
		[
			"live",
			provider =>
				provider.openConverse?.(context(), entry, { signal, instructions: "x", agentName: "a", sessionId: "s" }),
		],
	])("%s refuses with no-key and dials no one", async (_capability, open) => {
		const { transport, dialled } = dialledTransport();
		const provider = createQwenProvider({ account: accountWithoutKey, transport });

		const failure = await open(provider)?.then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(failure).toMatchObject({ kind: "no-key", code: "no-key" });
		expect(dialled).toEqual([]);
	});
});
