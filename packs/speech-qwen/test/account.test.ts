import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AccountRead,
	ConnectedQwenAccount,
	parseAccount,
	type QwenAccount,
	readStoredAccount,
	workspaceHost,
} from "../src/account";
import { QwenError } from "../src/failure";
import { originOf, type QwenTransport } from "../src/socket";
import { accountWithoutKey, accountWithoutWorkspace, connectedAccount, TEST_KEY, transportFor } from "./support";

const missing = (what: "key" | "workspace"): AccountRead => ({ ok: false, missing: what });

describe("parsing the stored account", () => {
	test.each<[string, unknown]>([
		["nothing stored", undefined],
		["null", null],
		["a string", "sk-abc"],
		["an array", [{ access: "sk-abc", workspaceId: "ws-1" }]],
		["a number", 7],
	])("%s is a missing key", (_name, stored) => {
		expect(parseAccount(stored)).toEqual(missing("key"));
	});

	test.each<[string, Record<string, unknown>]>([
		["no key field", { workspaceId: "ws-1" }],
		["an empty key", { access: "", workspaceId: "ws-1" }],
		["a blank key", { access: "  \t\n", workspaceId: "ws-1" }],
		["a key that is not text", { access: 12345, workspaceId: "ws-1" }],
		["a missing key beside an invalid workspace", { access: "", workspaceId: "not a host" }],
	])("%s is a missing key, even when the workspace is fine", (_name, stored) => {
		expect(parseAccount(stored)).toEqual(missing("key"));
	});

	test.each<[string, unknown]>([
		["no workspace field", undefined],
		["an empty workspace", ""],
		["a blank workspace", "   "],
		["a workspace that is not text", 12345],
		["a dotted host", "evil.example.com"],
		["a path", "ws/../admin"],
		["a user-info prefix", "ws@evil.example.com"],
		["a port", "ws:443"],
		["a query", "ws?x=1"],
		["a fragment", "ws#frag"],
		["a backslash", "ws\\evil"],
		["an embedded newline", "ws\nHost: evil.example.com"],
		["an embedded space", "ws evil"],
		["an IPv6 literal", "[::1]"],
		["a leading hyphen", "-ws"],
		["an underscore", "ws_1"],
		["a non-ASCII letter", "wörkspace"],
		["64 characters, one past the limit", "a".repeat(64)],
	])("a key with %s is a missing workspace, so no host can be built from it", (_name, workspaceId) => {
		expect(parseAccount({ access: TEST_KEY, workspaceId })).toEqual(missing("workspace"));
	});

	test.each([["a"], ["0"], ["ws-1"], ["Ws-1-AbC"], ["a".repeat(63)]])(
		"the workspace %p is accepted as written",
		workspaceId => {
			const read = parseAccount({ access: TEST_KEY, workspaceId });
			expect(read.ok && read.account.workspaceId).toBe(workspaceId);
		},
	);

	test("the key and the workspace are trimmed", () => {
		expect(parseAccount({ access: "  sk-padded\n", workspaceId: "\tws-1 ", region: " cn-beijing " })).toEqual({
			ok: true,
			account: { key: "sk-padded", workspaceId: "ws-1", region: "cn-beijing" },
		});
	});

	test("cn-beijing is kept", () => {
		const read = parseAccount({ access: TEST_KEY, workspaceId: "ws-1", region: "cn-beijing" });
		expect(read.ok && read.account.region).toBe("cn-beijing");
	});

	test.each<[string, unknown]>([
		["an unknown region", "us-east-1"],
		["a region in capitals", "CN-BEIJING"],
		["an empty region", ""],
		["no region", undefined],
		["a region that is not text", 42],
		["a host in the region field", "evil.example.com/x#"],
	])("%s falls back to ap-southeast-1", (_name, region) => {
		const read = parseAccount({ access: TEST_KEY, workspaceId: "ws-1", region });
		expect(read.ok && read.account.region).toBe("ap-southeast-1");
	});

	test("an unlisted region can never reach the host the key is sent to", () => {
		const read = parseAccount({ access: TEST_KEY, workspaceId: "ws-1", region: "evil.example.com/x#" });
		if (!read.ok) throw new Error("expected a connected account");
		expect(workspaceHost(read.account)).toBe("ws-1.ap-southeast-1.maas.aliyuncs.com");
	});
});

describe("where requests go", () => {
	const account = (region: QwenAccount["region"]): QwenAccount => ({ key: TEST_KEY, workspaceId: "ws-1", region });
	const noOverride = (): QwenTransport => {
		const { origin: _origin, ...rest } = transportFor("http://127.0.0.1:1");
		return rest;
	};

	test.each<[QwenAccount["region"], string]>([
		["ap-southeast-1", "ws-1.ap-southeast-1.maas.aliyuncs.com"],
		["cn-beijing", "ws-1.cn-beijing.maas.aliyuncs.com"],
	])("the %s workspace lives on its own host", (region, host) => {
		expect(workspaceHost(account(region))).toBe(host);
		expect(originOf(noOverride(), account(region), "wss")).toBe(`wss://${host}`);
		expect(originOf(noOverride(), account(region), "https")).toBe(`https://${host}`);
	});
});

describe("reading the stored account from disk", () => {
	const homes: string[] = [];

	afterEach(async () => {
		for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
	});

	async function homeWith(content: string | undefined): Promise<string> {
		const home = await mkdtemp(join(tmpdir(), "qwen-account-"));
		homes.push(home);
		if (content !== undefined) {
			await mkdir(join(home, ".config", "dimension-speech"), { recursive: true });
			await writeFile(join(home, ".config", "dimension-speech", "qwen.json"), content);
		}
		return home;
	}

	test("a saved key and workspace connect the account", async () => {
		const home = await homeWith(JSON.stringify({ access: TEST_KEY, workspaceId: "ws-9", region: "cn-beijing" }));
		expect(await readStoredAccount(home)).toEqual({
			ok: true,
			account: { key: TEST_KEY, workspaceId: "ws-9", region: "cn-beijing" },
		});
	});

	test("a saved key with no workspace asks for the workspace", async () => {
		const home = await homeWith(JSON.stringify({ access: TEST_KEY }));
		expect(await readStoredAccount(home)).toEqual(missing("workspace"));
	});

	test.each<[string, string | undefined]>([
		["no file", undefined],
		["a file that is not JSON", "{not json"],
		["an empty file", ""],
		["a JSON file with no key", "{}"],
	])("%s is a missing key", async (_name, content) => {
		expect(await readStoredAccount(await homeWith(content))).toEqual(missing("key"));
	});
});

describe("readiness", () => {
	const KEY_ENV = "DASHSCOPE_API_KEY";
	const ENV_KEY_VALUE = "sk-from-the-environment-ABC";

	test("a connected account is ready", async () => {
		expect(await new ConnectedQwenAccount(connectedAccount).readiness({})).toEqual({ ready: true });
	});

	test("a missing key asks for the key, not the workspace", async () => {
		const readiness = await new ConnectedQwenAccount(accountWithoutKey).readiness({});
		if (readiness.ready) throw new Error("expected not ready");
		expect(readiness.reason).toBe("needs-key");
		expect(readiness.detail).toMatch(/key/i);
		expect(readiness.detail).not.toMatch(/workspace/i);
	});

	test("a missing workspace asks for the workspace ID, not the key", async () => {
		const readiness = await new ConnectedQwenAccount(accountWithoutWorkspace).readiness({});
		if (readiness.ready) throw new Error("expected not ready");
		expect(readiness.reason).toBe("needs-key");
		expect(readiness.detail).toMatch(/workspace ID/);
		expect(readiness.detail).not.toMatch(/API key/i);
	});

	test("a key in the environment never makes it ready, is named but never echoed, and nothing says it was used", async () => {
		const readiness = await new ConnectedQwenAccount(accountWithoutKey).readiness({ [KEY_ENV]: ENV_KEY_VALUE });
		if (readiness.ready) throw new Error("expected not ready");
		expect(readiness.reason).toBe("needs-key");
		expect(readiness.detail).toContain(KEY_ENV);
		expect(readiness.detail).not.toContain(ENV_KEY_VALUE);
		expect(readiness.detail).toMatch(/not used/i);
	});

	test("a blank environment key reads as no environment key", async () => {
		const account = new ConnectedQwenAccount(accountWithoutKey);
		expect(await account.readiness({ [KEY_ENV]: "  \n" })).toEqual(await account.readiness({}));
	});

	test("an environment key does not hide a missing workspace", async () => {
		const account = new ConnectedQwenAccount(accountWithoutWorkspace);
		expect(await account.readiness({ [KEY_ENV]: ENV_KEY_VALUE })).toEqual(await account.readiness({}));
	});
});

describe("requiring the account", () => {
	async function refusal(read: () => Promise<AccountRead>): Promise<QwenError> {
		try {
			await new ConnectedQwenAccount(read).require();
		} catch (error) {
			expect(error).toBeInstanceOf(QwenError);
			return error as QwenError;
		}
		throw new Error("expected require() to reject");
	}

	test("a connected account is handed over whole", async () => {
		expect(await new ConnectedQwenAccount(connectedAccount).require()).toMatchObject({
			key: TEST_KEY,
			workspaceId: "ws-test",
		});
	});

	test("a missing key rejects as no-key, so the engine asks for a sign-in", async () => {
		const error = await refusal(accountWithoutKey);
		expect(error.kind).toBe("no-key");
		expect(error.code).toBe("no-key");
		expect(error.message).toMatch(/key/i);
	});

	test("a missing workspace is refused with the same sentence readiness gives, naming the workspace ID", async () => {
		const error = await refusal(accountWithoutWorkspace);
		const readiness = await new ConnectedQwenAccount(accountWithoutWorkspace).readiness({});
		expect(error.kind).toBe("refused");
		expect(error.code).toBeUndefined();
		expect(error.detail).toStartWith(
			"The Model Studio workspace ID on the speech-qwen pack is missing or is not a workspace ID",
		);
		if (readiness.ready) throw new Error("expected not ready");
		expect(readiness.detail).toBe(error.detail);
	});
});
