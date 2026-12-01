/** WHAT BREAKS IN THE PRODUCT IF THIS GOES RED: profiles stop being profiles.
 *  Either a named profile forgets the login the human established in it (a
 *  cookie that did not survive reopening), or one profile can SEE another's
 *  session, or two sessions drive the same on-disk Chrome profile at once —
 *  which corrupts it — or a lock survives a clean close and the profile is
 *  bricked until someone deletes a file by hand. Nothing upstream can catch
 *  any of these: they are properties of real Chrome writing a real user-data
 *  directory, so these tests use both.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { openFailureText } from "../app/view/browser-client";
import type { BrowserState } from "../src/contracts";
import { BrowserRuntimeError } from "../src/store";
import {
	BROWSER_TEST_TIMEOUT_MS,
	createRoot,
	createRuntime,
	describeWithChrome,
	failureCode,
	newRuntime,
	perform,
	startFixture,
	teardown,
} from "./fixture";

const VIEWPORT = { width: 640, height: 480 };

const writeLock = async (rootDir: string, slug: string, pid: number, at: Date = new Date()) => {
	await mkdir(join(rootDir, "profiles", slug), { recursive: true });
	await writeFile(join(rootDir, "profiles", slug, "runtime.lock"), `${JSON.stringify({ pid, token: "foreign", at: at.toISOString() })}\n`);
};

const keepAliveChild = () => Bun.spawn([process.execPath, "-e", "process.stdin.resume()"], { stdin: "pipe" });

// Closing a real Chrome and deleting its profile on Windows takes longer than
// bun's default hook budget; a leaked browser poisons every later test.
afterEach(teardown, BROWSER_TEST_TIMEOUT_MS);

describeWithChrome("profiles", () => {
	test(
		"a cookie survives reopening the same profile and is invisible to another profile",
		async () => {
			const fixture = startFixture();
			const { runtime } = await createRuntime();

			const first = await runtime.open({ profile: "signed-in", create: true, viewport: VIEWPORT }, { caller: "app" });
			await perform(runtime, first.browserId, { kind: "navigate", url: fixture.url("/set-cookie") });
			await runtime.close(first.browserId);

			const reopened = await runtime.open({ profile: "signed-in", create: true, viewport: VIEWPORT }, { caller: "app" });
			expect(reopened.browserId).not.toBe(first.browserId);
			await perform(runtime, reopened.browserId, { kind: "navigate", url: fixture.url("/show-cookie") });
			const persisted = await runtime.snapshot(reopened.browserId);
			expect(persisted.text).toContain(`COOKIE:${fixture.cookieValue}`);

			const other = await runtime.open({ profile: "other", create: true, viewport: VIEWPORT }, { caller: "app" });
			await perform(runtime, other.browserId, { kind: "navigate", url: fixture.url("/show-cookie") });
			const isolated = await runtime.snapshot(other.browserId);
			expect(isolated.text).toContain("COOKIE:none");
			expect(isolated.text).not.toContain(fixture.cookieValue);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a second open of a live profile joins it instead of starting a second Chrome",
		async () => {
			const { runtime } = await createRuntime();
			const settled = await Promise.allSettled([
				runtime.open({ profile: "shared", create: true, viewport: VIEWPORT }, { caller: "app" }),
				runtime.open({ profile: "shared", create: true, viewport: VIEWPORT }, { caller: "app" }),
			]);
			const opened = settled.filter((r): r is PromiseFulfilledResult<BrowserState> => r.status === "fulfilled");
			expect(opened).toHaveLength(2);
			const live = opened[0]?.value as BrowserState;
			expect(opened[1]?.value.browserId).toBe(live.browserId);
			expect((await runtime.state(live.browserId)).profile).toBe("shared");
			expect((await runtime.open({ profile: "shared", create: true, viewport: VIEWPORT }, { caller: "app" })).browserId).toBe(live.browserId);
			expect((await runtime.profileList()).map((profile) => profile.name)).toEqual(["shared"]);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a second runtime cannot steal a held profile, and inherits it after a clean close",
		async () => {
			const { runtime, rootDir } = await createRuntime();
			const holder = await runtime.open({ profile: "exclusive", create: true, viewport: VIEWPORT }, { caller: "app" });

			const intruder = newRuntime(rootDir);
			const stolen = await intruder.open({ profile: "exclusive", create: true, viewport: VIEWPORT }, { caller: "app" }).catch((error: unknown) => error);
			expect(stolen).toBeInstanceOf(BrowserRuntimeError);
			expect(openFailureText(stolen)).toBe("That profile's browser is already open in another window. Close it there, or open a Private one.");
			// The refusal must not have disturbed the holder's browser.
			expect((await runtime.state(holder.browserId)).browserId).toBe(holder.browserId);

			await runtime.close(holder.browserId);

			const handedOver = await intruder.open({ profile: "exclusive", create: true, viewport: VIEWPORT }, { caller: "app" });
			expect(handedOver.profile).toBe("exclusive");
			// A close releases the lock but never destroys what the profile stores.
			expect(existsSync(join(rootDir, "profiles", "exclusive", "chrome"))).toBe(true);
			expect((await intruder.profileList()).map((profile) => profile.name)).toContain("exclusive");
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a lock left by a dead engine is reclaimed; a lock held by a live process is not",
		async () => {
			const { runtime, rootDir } = await createRuntime();

			// The engine was killed mid-session: its lock stays on disk, its pid is
			// gone. Refusing forever would brick the profile until a human deletes
			// the file.
			const dead = Bun.spawn([process.execPath, "-e", ""]);
			await dead.exited;
			await writeLock(rootDir, "orphaned", dead.pid);
			const reclaimed = await runtime.open({ profile: "orphaned", create: true, viewport: VIEWPORT }, { caller: "app" });
			expect(reclaimed.profile).toBe("orphaned");
			await runtime.close(reclaimed.browserId);

			// Another process still owns it: never take it over. The child stays
			// alive until we kill it, blocked on a stdin that never closes.
			const live = keepAliveChild();
			try {
				await writeLock(rootDir, "held", live.pid);
				expect(await failureCode(() => runtime.open({ profile: "held", create: true, viewport: VIEWPORT }, { caller: "app" }))).toBe(
					"profile_locked",
				);
			} finally {
				live.kill();
				await live.exited;
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a lock written before the machine booted is reclaimed even when its pid now belongs to a live, unrelated process",
		async () => {
			const { runtime, rootDir } = await createRuntime();
			const reusedPid = keepAliveChild();
			try {
				await writeLock(rootDir, "rebooted", reusedPid.pid, new Date("2000-01-01T00:00:00.000Z"));
				const listed = (await runtime.profileList()).find((profile) => profile.name === "rebooted");
				expect(listed?.heldBy).toBeNull();
				const reclaimed = await runtime.open({ profile: "rebooted", create: true, viewport: VIEWPORT }, { caller: "app" });
				expect(reclaimed.profile).toBe("rebooted");
				await runtime.close(reclaimed.browserId);
			} finally {
				reusedPid.kill();
				await reusedPid.exited;
			}
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a launch that never started a browser leaves the profile openable",
		async () => {
			const rootDir = await createRoot();
			const broken = newRuntime(rootDir, { executablePath: join(rootDir, "no-such-chrome") });

			// Nothing was launched, so nothing of ours can still be writing this
			// profile. Holding its lock anyway would brick the profile for good:
			// a live runtime's lock is never taken over, so only closing this
			// runtime would ever get it back.
			await expect(broken.open({ profile: "recovered", create: true, viewport: VIEWPORT }, { caller: "app" })).rejects.toThrow();

			const survivor = newRuntime(rootDir);
			const opened = await survivor.open({ profile: "recovered", create: true, viewport: VIEWPORT }, { caller: "app" });
			expect(opened.profile).toBe("recovered");
			expect((await survivor.state(opened.browserId)).browserId).toBe(opened.browserId);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"the refused abp engine launches nothing and leaves the profile openable by another engine",
		async () => {
			const { runtime, rootDir } = await createRuntime();

			// ABP's control port takes commands from any page it visits, so the
			// driver is refused before it can start a browser holding real logins.
			expect(await failureCode(() => runtime.open({ profile: "declined", create: true, engine: "abp", viewport: VIEWPORT }, { caller: "app" }))).toBe(
				"abp_unauthenticated_control_port",
			);
			// The refusal took the profile lock on the way in. Keeping it would
			// brick the name for every other engine, since a lock is never stolen.
			const opened = await runtime.open({ profile: "declined", create: true, engine: "chromium", viewport: VIEWPORT }, { caller: "app" });
			expect((await runtime.state(opened.browserId)).engine).toBe("chromium");
			await runtime.close(opened.browserId);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});
