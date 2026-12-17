import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";
import { build } from "esbuild";
import { nodeBundle } from "../scripts/node-bundle.mjs";

const PACK = fileURLToPath(new URL("..", import.meta.url));
const MODULE_HEADER = /^\/\/ \S+\.[cm]?[jt]sx?$/gm;

function machineHoldSection(bundle: string): string {
	const headers = [...bundle.matchAll(MODULE_HEADER)];
	const at = headers.findIndex((header) => header[0].endsWith("/machine-hold.ts"));
	expect(at).toBeGreaterThanOrEqual(0);
	return bundle.slice(headers[at]!.index, headers[at + 1]?.index);
}

test("the shipped server bundle carries the machine-hold reader a fresh build of its source carries", async () => {
	const fresh = await build({ ...nodeBundle(PACK), entryPoints: [join(PACK, "src/stdio.ts")], write: false, logLevel: "silent" });
	const shipped = readFileSync(join(PACK, "app/server.mjs"), "utf8");
	expect(machineHoldSection(shipped)).toBe(machineHoldSection(fresh.outputFiles[0]!.text));
}, 60_000);
