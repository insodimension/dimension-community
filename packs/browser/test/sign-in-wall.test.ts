import { describe, expect, test } from "bun:test";
import { signInWallOf } from "../src/sign-in-wall";

describe("signInWallOf", () => {
	test("an identity provider's sign-in page walls the site it would return to", () => {
		const rows = [
			"https://www.epicgames.com/id/login?client_id=xyza7891&redirect_uri=https%3a%2f%2fwww.fab.com%2fsocial%2fcomplete%2fepic%2f",
			"https://www.epicgames.com/id/authorize?client_id=xyza7891&redirect_uri=https%3A%2F%2Fwww.fab.com%2Fsocial%2Fcomplete%2Fepic%2F&response_type=code",
		];
		for (const url of rows) expect(signInWallOf(url), url).toEqual({ site: "fab.com" });
	});

	test("a site's own sign-in page walls that site", () => {
		expect(signInWallOf("https://www.linkedin.com/login")).toEqual({ site: "linkedin.com" });
		expect(signInWallOf("https://github.com/login?return_to=%2Fsettings")).toEqual({ site: "github.com" });
	});

	test("ordinary pages, and pages that only mention signing in, are no wall", () => {
		for (const url of ["https://www.fab.com/library", "https://www.fab.com/listings/94aa0d92", "https://blog.example.com/how-to-login-faster", "about:blank", "not a url"]) {
			expect(signInWallOf(url), url).toBeNull();
		}
	});
});
