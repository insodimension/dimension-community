import { describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { YAML } from "bun";
import { QWEN_CATALOG } from "../src/catalog";

const DIR = join(import.meta.dir, "..", "voice-profiles");
const HALVES = ["speak", "listen", "converse"] as const;

interface Choice {
	readonly provider: string;
	readonly model: string;
	readonly voice?: string;
	readonly language?: string;
}

async function loadProfiles(): Promise<Map<string, Record<(typeof HALVES)[number], Choice[]>>> {
	const profiles = new Map<string, Record<(typeof HALVES)[number], Choice[]>>();
	for (const file of await readdir(DIR)) {
		const parsed = YAML.parse(await Bun.file(join(DIR, file)).text()) as Record<string, Choice[] | undefined>;
		profiles.set(file.replace(/\.yml$/, ""), {
			speak: parsed.speak ?? [],
			listen: parsed.listen ?? [],
			converse: parsed.converse ?? [],
		});
	}
	return profiles;
}

describe("the voice profiles this pack ships", () => {
	test("every Qwen choice names a model and voice the pack's own catalog offers for that half", async () => {
		for (const [name, profile] of await loadProfiles()) {
			for (const half of HALVES) {
				for (const choice of profile[half].filter(entry => entry.provider === "qwen")) {
					const model = QWEN_CATALOG[half]?.find(candidate => candidate.id === choice.model);
					expect({ name, half, model: choice.model, offered: model !== undefined }).toEqual({
						name,
						half,
						model: choice.model,
						offered: true,
					});
					if (choice.voice) expect(model?.voices?.map(voice => voice.id)).toContain(choice.voice);
				}
			}
		}
	});

	test("qwen listens and speaks with Qwen and nothing else: no on-device fallback that would download a model unasked", async () => {
		const qwen = (await loadProfiles()).get("qwen");

		expect(qwen).toBeDefined();
		expect(qwen?.listen.map(choice => [choice.provider, choice.model])).toEqual([
			["qwen", "qwen-audio-3.1-asr-flash"],
		]);
		expect(qwen?.speak.map(choice => [choice.provider, choice.model])).toEqual([
			["qwen", "qwen-audio-3.1-tts-flash"],
		]);
		expect(qwen?.converse).toEqual([]);
	});

	test("live-qwen is the live profile, next to qwen", async () => {
		const profiles = await loadProfiles();

		expect([...profiles.keys()].sort()).toEqual(["live-qwen", "qwen"]);
		expect(profiles.get("live-qwen")?.converse.map(choice => [choice.provider, choice.model])).toEqual([
			["qwen", "qwen-audio-3.1-live"],
		]);
	});
});
