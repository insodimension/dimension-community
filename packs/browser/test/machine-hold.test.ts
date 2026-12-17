import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type MachineHold, MachineHoldReader } from "@dimension/sdk/process";
import { chromePidsByProfile, chromePidsByThrowaway } from "./chrome-processes";
import { BROWSER_TEST_TIMEOUT_MS, createRoot, describeWithChrome, failureCode, newRuntime, teardown, waitUntil } from "./fixture";

const VIEWPORT = { width: 640, height: 480 };
const HANDOFF = "INSO_MACHINE_HOLD_FILE";
const WATCH_BITE_BOUND_MS = 2_000;
const HANDED_ENV = ["INSO_HOME", HANDOFF] as const;
const handed = Object.fromEntries(HANDED_ENV.map((name) => [name, process.env[name]]));

function holdFor(level: MachineHold["level"]): MachineHold {
	return { level, by: "Inso", until: new Date(Date.now() + 3_600_000).toISOString(), reason: "playing a game" };
}

async function persist(file: string, hold: MachineHold | null): Promise<void> {
	const staged = `${file}.${process.pid}.tmp`;
	await writeFile(staged, JSON.stringify(hold));
	await rename(staged, file);
}

async function liveChromes(rootDir: string): Promise<number> {
	const [throwaways, profiles] = await Promise.all([chromePidsByThrowaway(rootDir), chromePidsByProfile(rootDir)]);
	return [...throwaways.values(), ...profiles.values()].filter((chrome) => chrome.main !== undefined).length;
}

async function engineHandsOff(rootDir: string): Promise<string> {
	const holdFile = join(rootDir, "engine-home", "machine-hold.json");
	await mkdir(join(rootDir, "engine-home"), { recursive: true });
	process.env[HANDOFF] = holdFile;
	return holdFile;
}

async function productionHomeHolding(rootDir: string): Promise<void> {
	const insoHome = join(rootDir, "person", ".inso");
	await mkdir(insoHome, { recursive: true });
	process.env.INSO_HOME = insoHome;
	await persist(join(insoHome, "machine-hold.json"), holdFor("stop"));
}

beforeEach(() => {
	for (const name of HANDED_ENV) delete process.env[name];
});

afterEach(async () => {
	await teardown();
	for (const name of HANDED_ENV) {
		if (handed[name] === undefined) delete process.env[name];
		else process.env[name] = handed[name];
	}
}, BROWSER_TEST_TIMEOUT_MS);

describeWithChrome("the machine hold", () => {
	test(
		"a stop written to the handed-off file parks the headless Chrome through the watch, refuses a new one, and the lift lets it launch again",
		async () => {
			const rootDir = await createRoot();
			const holdFile = await engineHandsOff(rootDir);
			const runtime = newRuntime(rootDir);
			const throwaway = await runtime.open({ viewport: VIEWPORT });
			await runtime.open({ viewport: VIEWPORT, profile: "default" });
			expect(await liveChromes(rootDir)).toBe(2);

			const heldAt = performance.now();
			await persist(holdFile, holdFor("stop"));
			await waitUntil("the stop hold to park every headless Chrome", () => liveChromes(rootDir), (live) => live === 0, WATCH_BITE_BOUND_MS);
			console.log(`[machine-hold] stop written -> Chrome parked in ${Math.round(performance.now() - heldAt)} ms`);
			await expect(runtime.state(throwaway.browserId)).rejects.toThrow(/the machine hold parked it: Inso put this machine on a stop hold/);

			expect(await failureCode(() => runtime.open({ viewport: VIEWPORT }))).toBe("machine_hold");
			await expect(runtime.open({ viewport: VIEWPORT, profile: "default" })).rejects.toThrow(
				/No browser was started: Inso put this machine on a stop hold until .* \("playing a game"\)/,
			);
			expect(await liveChromes(rootDir)).toBe(0);

			await persist(holdFile, null);
			const reopened = await runtime.open({ viewport: VIEWPORT, profile: "default" });
			expect(reopened.profile).toBe("default");
			expect(await liveChromes(rootDir)).toBe(1);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a throttle hold parks nothing and refuses nothing",
		async () => {
			const rootDir = await createRoot();
			const holdFile = join(rootDir, "machine-hold.json");
			const runtime = newRuntime(rootDir, { machineHold: new MachineHoldReader(holdFile) });
			await runtime.open({ viewport: VIEWPORT });
			await persist(holdFile, holdFor("throttle"));
			await runtime.applyMachineHold();
			await runtime.open({ viewport: VIEWPORT });
			expect(await liveChromes(rootDir)).toBe(2);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a hold in the production home does not reach a pack the engine handed no file, nor one handed a dev engine's file",
		async () => {
			const rootDir = await createRoot();
			await productionHomeHolding(rootDir);
			const unhandedRoot = await createRoot();
			await newRuntime(unhandedRoot).open({ viewport: VIEWPORT });
			await engineHandsOff(rootDir);
			await newRuntime(rootDir).open({ viewport: VIEWPORT });
			expect((await liveChromes(unhandedRoot)) + (await liveChromes(rootDir))).toBe(2);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

test("a stop in the dev engine's handed-off file refuses a launch while the production home holds none", async () => {
	const rootDir = await createRoot();
	const insoHome = join(rootDir, "person", ".inso");
	await mkdir(insoHome, { recursive: true });
	process.env.INSO_HOME = insoHome;
	const holdFile = await engineHandsOff(rootDir);
	await persist(holdFile, holdFor("stop"));
	expect(await failureCode(() => newRuntime(rootDir).open({ viewport: VIEWPORT }))).toBe("machine_hold");
});
