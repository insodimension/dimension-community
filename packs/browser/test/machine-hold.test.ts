import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type MachineHold, MachineHoldReader } from "@dimension/sdk/process";
import { RuntimeCodeBrowsers } from "../src/code/host/runtime-port";
import { establishKind } from "../src/code/kinds/establish";
import type { ProcessScanner } from "../src/code/kinds/spawned";
import { chromePidsByProfile, chromePidsByThrowaway } from "./chrome-processes";
import { BROWSER_TEST_TIMEOUT_MS, chromePath, createRoot, describeWithChrome, failureCode, newRuntime, teardown, waitUntil } from "./fixture";
import { alive, gone, killTree, startDebugChrome, stopDebugChromes } from "./kinds-fixture";

const VIEWPORT = { width: 640, height: 480 };
const HANDOFF = "INSO_MACHINE_HOLD_FILE";
const WATCH_BITE_BOUND_MS = 2_000;
const HANDED_ENV = ["INSO_HOME", HANDOFF] as const;
const handed = Object.fromEntries(HANDED_ENV.map((name) => [name, process.env[name]]));
const NOTHING_RUNNING: ProcessScanner = { running: async () => ({ processes: [], unreadable: false }) };
const never = new AbortController().signal;
const startedApps: number[] = [];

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

async function holdFolderIn(home: string): Promise<string> {
	await mkdir(join(home, "machine-hold"), { recursive: true });
	return join(home, "machine-hold", "hold.json");
}

async function engineHandsOff(rootDir: string): Promise<string> {
	const holdFile = await holdFolderIn(join(rootDir, "engine-home"));
	process.env[HANDOFF] = holdFile;
	return holdFile;
}

async function productionHomeHolding(rootDir: string): Promise<void> {
	const insoHome = join(rootDir, "person", ".inso");
	process.env.INSO_HOME = insoHome;
	await persist(await holdFolderIn(insoHome), holdFor("stop"));
}

async function ownHoldReader(rootDir: string): Promise<{ holdFile: string; machineHold: MachineHoldReader }> {
	const holdFile = await holdFolderIn(join(rootDir, "engine-home"));
	return { holdFile, machineHold: new MachineHoldReader(holdFile) };
}

beforeEach(() => {
	for (const name of HANDED_ENV) delete process.env[name];
});

afterEach(async () => {
	for (const pid of startedApps.splice(0)) await killTree(pid);
	await stopDebugChromes();
	await teardown();
	for (const name of HANDED_ENV) {
		if (handed[name] === undefined) delete process.env[name];
		else process.env[name] = handed[name];
	}
}, BROWSER_TEST_TIMEOUT_MS);

describeWithChrome("the machine hold", () => {
	test(
		"a stop in the production home is ignored; a stop written to the handed-off file parks the headless Chrome through the watch, refuses a new one, and the lift lets it launch again",
		async () => {
			const rootDir = await createRoot();
			const holdFile = await engineHandsOff(rootDir);
			const runtime = newRuntime(rootDir);
			const throwaway = await runtime.open({ viewport: VIEWPORT });
			await runtime.open({ viewport: VIEWPORT, profile: "default" });

			await productionHomeHolding(rootDir);
			await runtime.open({ viewport: VIEWPORT });
			expect(await liveChromes(rootDir)).toBe(3);

			const heldAt = performance.now();
			await persist(holdFile, holdFor("stop"));
			await waitUntil("the stop hold to park every headless Chrome", () => liveChromes(rootDir), (live) => live === 0, WATCH_BITE_BOUND_MS);
			console.log(`[machine-hold] stop written -> Chrome parked in ${Math.round(performance.now() - heldAt)} ms`);
			await expect(runtime.state(throwaway.browserId)).rejects.toThrow(/the machine hold parked it: "Inso" put this machine on a stop hold/);

			expect(await failureCode(() => runtime.open({ viewport: VIEWPORT }))).toBe("machine_hold");
			await expect(runtime.open({ viewport: VIEWPORT, profile: "default" })).rejects.toThrow(
				/No browser was started: "Inso" put this machine on a stop hold until .* \("playing a game"\)/,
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
			const { holdFile, machineHold } = await ownHoldReader(rootDir);
			const runtime = newRuntime(rootDir, { machineHold });
			await runtime.open({ viewport: VIEWPORT });
			await persist(holdFile, holdFor("throttle"));
			await runtime.applyMachineHold();
			await runtime.open({ viewport: VIEWPORT });
			expect(await liveChromes(rootDir)).toBe(2);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a Chrome whose launch is in flight when the stop lands is parked once it is up",
		async () => {
			const rootDir = await createRoot();
			const { holdFile, machineHold } = await ownHoldReader(rootDir);
			const runtime = newRuntime(rootDir, { machineHold });
			const opening = runtime.open({ viewport: VIEWPORT });
			await persist(holdFile, holdFor("stop"));
			await runtime.applyMachineHold();
			const opened = await opening;
			expect(await liveChromes(rootDir)).toBe(0);
			await expect(runtime.state(opened.browserId)).rejects.toThrow(/the machine hold parked it/);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);

	test(
		"a stop ends the application a cell started and leaves the person's own Chrome running",
		async () => {
			const rootDir = await createRoot();
			const { holdFile, machineHold } = await ownHoldReader(rootDir);
			const runtime = newRuntime(rootDir, { machineHold });
			const port = new RuntimeCodeBrowsers(runtime.codeSeam(), {
				establish: async (kind, options) => {
					const made = await establishKind(kind, { ...options, scanner: NOTHING_RUNNING });
					if ("attach" in made && made.attach.pid !== undefined) startedApps.push(made.attach.pid);
					return made;
				},
			});
			const appArgs = ["--headless=new", `--user-data-dir=${join(rootDir, "app-profile")}`, "--no-first-run", "--no-default-browser-check", "about:blank"];
			await port.acquire("cell", { kind: { kind: "spawned", path: chromePath!, args: appArgs } }, never);
			const persons = await startDebugChrome();
			await port.acquire("person", { kind: { kind: "connected", cdpUrl: persons.cdpUrl } }, never);
			expect(startedApps).toHaveLength(1);

			await persist(holdFile, holdFor("stop"));
			await runtime.applyMachineHold();
			expect(await gone(startedApps[0]!)).toBe(true);
			expect(alive(persons.pid)).toBe(true);
		},
		BROWSER_TEST_TIMEOUT_MS,
	);
});

describe("the machine hold before anything starts", () => {
	test("a stop in the dev engine's handed-off file refuses a launch while the production home holds none", async () => {
		const rootDir = await createRoot();
		process.env.INSO_HOME = join(rootDir, "person", ".inso");
		const holdFile = await engineHandsOff(rootDir);
		await persist(holdFile, holdFor("stop"));
		expect(await failureCode(() => newRuntime(rootDir).open({ viewport: VIEWPORT }))).toBe("machine_hold");
	});

	test("a stop refuses a cell's application before it is spawned", async () => {
		const rootDir = await createRoot();
		const { holdFile, machineHold } = await ownHoldReader(rootDir);
		await persist(holdFile, holdFor("stop"));
		let spawned = 0;
		const port = new RuntimeCodeBrowsers(newRuntime(rootDir, { machineHold }).codeSeam(), {
			establish: (kind, options) =>
				establishKind(kind, {
					...options,
					scanner: NOTHING_RUNNING,
					spawner: () => {
						spawned += 1;
						return { pid: undefined, exited: Promise.resolve(null) };
					},
				}),
		});
		await expect(port.acquire("cell", { kind: { kind: "spawned", path: process.execPath } }, never)).rejects.toMatchObject({ code: "machine_hold" });
		expect(spawned).toBe(0);
	});
});
