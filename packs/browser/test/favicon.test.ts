import { describe, expect, test } from "bun:test";
import { FaviconCache } from "../src/favicon";

async function iconServedAs(contentType: string): Promise<string | null> {
	const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<!doctype html>", { headers: { "content-type": contentType } }) });
	try {
		const icons = new FaviconCache();
		const page = `http://127.0.0.1:${server.port}/`;
		await icons.load(page, async () => null);
		return icons.get(page);
	} finally {
		await server.stop(true);
	}
}

describe("what /favicon.ico answers", () => {
	test.each(["text/html", "Text/HTML; charset=utf-8"])("a page served as %s is not used as the tab's icon", async contentType => {
		expect(await iconServedAs(contentType)).toBeNull();
	});

	test("an icon served without an image type is still used", async () => {
		expect(await iconServedAs("application/octet-stream")).toStartWith("data:image/x-icon;base64,");
	});
});
