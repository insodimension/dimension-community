import { afterEach, expect, test } from "bun:test";
import type { BrowserRuntime } from "../src/runtime";
import { BrowserRuntimeError, ProfileStore } from "../src/store";
import { BROWSER_TEST_TIMEOUT_MS, createRoot, describeWithChrome, newRuntime, teardown } from "./fixture";

afterEach(teardown, BROWSER_TEST_TIMEOUT_MS);

const SESSION = "chat-node";
const VIEW_GONE = /unknown or already closed browserId/i;
const BARE_REFUSAL = "unknown or already closed browserId";

async function runtimeWithSavedProfile(): Promise<BrowserRuntime> {
	const rootDir = await createRoot();
	new ProfileStore(rootDir).ensureProfile("work");
	return newRuntime(rootDir);
}

function refusalOf(access: () => void): { code: string; message: string } {
	try {
		access();
	} catch (error) {
		if (error instanceof BrowserRuntimeError) return { code: error.code, message: error.message };
		throw error;
	}
	throw new Error("expected the access to be refused, but it was let through");
}

describeWithChrome("a saved profile's browser needs a host-stamped session and nothing else", () => {
	test("an access with no caller stamp or no session is refused session_required; a stamped model and the person pass with no approval", async () => {
		const runtime = await runtimeWithSavedProfile();
		const { browserId } = await runtime.open({ profile: "work" }, { caller: "app" });
		const unstamped: Array<[string, () => void]> = [
			["no caller stamp and no session", () => runtime.requireProfileAccess(browserId)],
			["no caller stamp, with the chat's session", () => runtime.requireProfileAccess(browserId, undefined, SESSION)],
			["a model with no session", () => runtime.requireProfileAccess(browserId, "model")],
		];
		for (const [name, access] of unstamped) {
			expect({ name, ...refusalOf(access) }).toMatchObject({ name, code: "session_required", message: expect.stringContaining("host-stamped model session") });
		}
		runtime.requireProfileAccess(browserId, "model", SESSION);
		runtime.requireProfileAccess(browserId, "app");
		runtime.requireProfileAccess(browserId, "app", SESSION);
		await runtime.close(browserId, "app");
	}, BROWSER_TEST_TIMEOUT_MS);

	test("an id the runtime never held is refused in the View's gone phrase alone, and an id it closed carries the recorded reason after it", async () => {
		const runtime = await runtimeWithSavedProfile();
		const accesses: Array<[string, (browserId: string) => void]> = [
			["the person's profile access", (browserId) => runtime.requireProfileAccess(browserId, "app")],
			["a stamped model's profile access", (browserId) => runtime.requireProfileAccess(browserId, "model", SESSION)],
			["a stamped model's saved-profile access", (browserId) => runtime.requireSavedProfileAccess(browserId, "model", SESSION)],
		];
		const { browserId } = await runtime.open({ profile: "work" }, { caller: "app" });
		expect(await runtime.leave(browserId, "app")).toEqual({ closed: true });

		for (const [name, access] of accesses) {
			expect(refusalOf(() => access("never-opened")), name).toEqual({ code: "unknown_browser", message: BARE_REFUSAL });
			const closed = refusalOf(() => access(browserId));
			expect(closed.code, name).toBe("unknown_browser");
			expect(closed.message, name).toMatch(VIEW_GONE);
			expect(closed.message, name).toContain("left it for another profile");
		}
	}, BROWSER_TEST_TIMEOUT_MS);
});
