import { describe, expect, test } from "bun:test";
import { MAX_PAGE_RECORDINGS, pageRecordings, recordingRoute, routeSegments } from "../src/page-recordings";

describe("pageRecordings: what a page names", () => {
	test("media tags in every quoting, with entities decoded, and recording literals in scripts", () => {
		const page = [
			"<audio src='clips/a.wav'></audio>",
			'<video controls src="takes/b%20c.mp4"></video>',
			"<video><source type=audio/wav src=clips/d.wav></video>",
			"<audio SRC='clips/e&amp;f.wav'></audio>",
			"<script>const take = new Audio(\"clips/scripted.ogg\"); player.src = `voice/line 2.m4a`;</script>",
			"<audio src='./clips/g.wav'></audio>",
		].join("");
		const routes = [...pageRecordings(page)];
		for (const route of ["clips/a.wav", "clips/d.wav", "clips/e&f.wav", "clips/g.wav", "clips/scripted.ogg", "takes/b c.mp4", "voice/line 2.m4a"]) {
			expect(routes).toContain(route);
		}
		expect(routes.filter(route => !route.startsWith("clips/") && !route.startsWith("takes/") && !route.startsWith("voice/"))).toEqual([]);
	});

	test("nothing that leaves the folder, names another origin or is not a recording", () => {
		const page = [
			"<audio src='../up.wav'></audio>",
			"<audio src='/rooted.wav'></audio>",
			"<audio src='//host/x.wav'></audio>",
			"<audio src='https://example.com/x.wav'></audio>",
			"<audio src='data:audio/wav;base64,AAAA'></audio>",
			"<audio src='#t'></audio>",
			"<img src='pics/a.png'>",
			"<img srcset='pics/b.wav 2x'>",
			"<script>fetch('notes.txt'); const s = 'clips/a.wav.bak';</script>",
		].join("");
		expect([...pageRecordings(page)]).toEqual([]);
	});

	test("a page that names more recordings than the cap lends only the first", () => {
		const page = Array.from({ length: MAX_PAGE_RECORDINGS + 10 }, (_, index) => `<audio src='c/${index}.wav'></audio>`).join("");
		expect(pageRecordings(page).size).toBe(MAX_PAGE_RECORDINGS);
	});

	test("an unclosed media tag repeated through a large page is read in linear time", () => {
		const started = performance.now();
		expect(pageRecordings("<audio x ".repeat(120_000)).size).toBe(0);
		expect(performance.now() - started).toBeLessThan(1_000);
	});

	test("many media tag starts sharing one closing bracket are read in linear time", () => {
		const started = performance.now();
		expect([...pageRecordings(`${"<audio ".repeat(150_000)} src="clips/a.wav">`)]).toEqual(["clips/a.wav"]);
		expect(performance.now() - started).toBeLessThan(1_000);
	});
});

describe("recordingRoute and routeSegments agree with the browser's resolution", () => {
	test("a reference and the path a browser asks for name the same route", () => {
		const base = "http://127.0.0.1:9/page/0123/";
		for (const reference of ["clips/a b.wav", "clips/%C3%A9.wav", "clips/é.wav", "clips/x.wav?v=2", "a/./b/../c.wav"]) {
			const asked = new URL(reference, base).pathname.slice("/page/0123/".length);
			expect(routeSegments(asked)?.join("/"), reference).toBe(recordingRoute(reference));
		}
	});

	test("routeSegments refuses every shape that is not a clean relative path", () => {
		expect(routeSegments("clips/a.wav")).toEqual(["clips", "a.wav"]);
		for (const route of ["", "/a.wav", "a/", "..", ".", "a\\b.wav", "C:/x.wav", "a%2fb.wav", "%ZZ"]) expect(routeSegments(route), route).toBeUndefined();
	});
});
