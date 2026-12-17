import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";
import { build } from "esbuild";
import { nodeBundle } from "../scripts/node-bundle.mjs";

const PACK = fileURLToPath(new URL("..", import.meta.url));
const MODULE_HEADER = /^\/\/ \S+\.[cm]?[jt]sx?$/gm;

function machineHoldSections(bundle: string): string {
	const headers = [...bundle.matchAll(MODULE_HEADER)];
	const sections = headers.flatMap((header, at) =>
		header[0].endsWith("/machine-hold.ts") ? [bundle.slice(header.index, headers[at + 1]?.index)] : [],
	);
	expect(sections.join("")).toContain("watchMachineHoldFolder");
	return sections.join("");
}

test("the shipped server bundle carries the machine-hold reader a fresh build of its source carries", async () => {
	const fresh = await build({ ...nodeBundle(PACK), entryPoints: [join(PACK, "src/stdio.ts")], write: false, logLevel: "silent" });
	const shipped = readFileSync(join(PACK, "app/server.mjs"), "utf8");
	expect(machineHoldSections(shipped)).toBe(machineHoldSections(fresh.outputFiles[0]!.text));
}, 60_000);
