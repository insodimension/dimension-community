import { afterEach, describe, expect, test } from "bun:test";
import type { NativePicker } from "../src/contracts";
import type { PageInputEvent } from "../src/input";
import { PageView } from "../app/view/page-view";
import { keyboardEdits, SoftKeyboard } from "../app/view/soft-keyboard";
import { type Dom, mount, unmountAll } from "./dom-harness";

const restores: Array<() => void> = [];

afterEach(async () => {
	await unmountAll();
	for (const restore of restores.splice(0)) restore();
});

function override(key: "matchMedia" | "setTimeout" | "clearTimeout", value: unknown): void {
	const prior = Object.getOwnPropertyDescriptor(globalThis, key);
	Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	restores.push(() => {
		if (prior) Object.defineProperty(globalThis, key, prior);
		else Reflect.deleteProperty(globalThis, key);
	});
}

function screen(coarse: boolean): void {
	override("matchMedia", () => ({ matches: coarse, addEventListener() {}, removeEventListener() {} }));
}

function clock(): (ms: number) => void {
	const timers = new Map<number, { at: number; run: () => void }>();
	let now = 0;
	let next = 0;
	override("setTimeout", (run: () => void, ms = 0) => {
		timers.set((next += 1), { at: now + ms, run });
		return next;
	});
	override("clearTimeout", (id: number) => void timers.delete(id));
	return ms => {
		now += ms;
		for (const [id, timer] of timers) {
			if (timer.at > now) continue;
			timers.delete(id);
			timer.run();
		}
	};
}

const backspace = [
	{ kind: "key", type: "down", key: "Backspace", code: "Backspace", keyCode: 8 },
	{ kind: "key", type: "up", key: "Backspace", code: "Backspace", keyCode: 8 },
] as const;
const typed = (text: string) => ({ kind: "text", text }) as const;

describe("what a phone keyboard's edit becomes on the page", () => {
	test.each([
		{ name: "appending types only the new characters", before: "hel", after: "hello", events: [typed("lo")] },
		{ name: "deleting one character is one Backspace", before: "hello", after: "hell", events: [...backspace] },
		{ name: "deleting a word is one Backspace per character", before: "go on", after: "go", events: [...backspace, ...backspace, ...backspace] },
		{ name: "an autocorrect replacement rubs out back to the first difference, then types the rest", before: "teh ", after: "the ", events: [...backspace, ...backspace, ...backspace, typed("he ")] },
		{ name: "an emoji is typed whole", before: "hi ", after: "hi 😀", events: [typed("😀")] },
		{ name: "an emoji is rubbed out with one Backspace, not one per UTF-16 half", before: "hi 😀", after: "hi ", events: [...backspace] },
		{ name: "an emoji swapped for one sharing its first UTF-16 half is replaced, never split", before: "😀", after: "😁", events: [...backspace, typed("😁")] },
		{ name: "a family emoji is rubbed out with one Backspace", before: "ab👨‍👩‍👧", after: "ab", events: [...backspace] },
		{ name: "no change sends nothing", before: "same", after: "same", events: [] },
	])("$name", ({ before, after, events }) => {
		expect(keyboardEdits(before, after)).toEqual(events as PageInputEvent[]);
	});
});

describe("the phone's keyboard", () => {
	test("is not offered where the pointer is a mouse", async () => {
		screen(false);
		const dom = await mount(<SoftKeyboard confirming={false} onInput={() => {}} />);

		expect(dom.find("input, button")).toHaveLength(0);
	});

	test("types into the page, and Backspace keeps working when nothing typed here is left to delete", async () => {
		screen(true);
		const sent: PageInputEvent[] = [];
		const dom = await mount(<SoftKeyboard confirming={false} onInput={event => sent.push(event)} />);
		const field = dom.find("input")[0] as HTMLInputElement;
		const edit = (change: (value: string) => string) =>
			dom.act(() => {
				field.value = change(field.value);
				field.dispatchEvent(new window.Event("input", { bubbles: true }));
			});

		await edit(value => `${value}ok`);
		expect(sent.splice(0)).toEqual([typed("ok")]);

		await edit(value => value.slice(0, -2));
		expect(sent.splice(0)).toEqual([...backspace, ...backspace]);

		const padding = field.value;
		for (let press = 0; press < 3; press += 1) await edit(value => value.slice(0, -1));
		expect(sent.splice(0)).toEqual([...backspace, ...backspace, ...backspace]);
		expect(field.value).toBe(padding);
	});

	test("Enter and Tab stay off the page while a post awaits confirmation; arrows still reach it", async () => {
		screen(true);
		const sent: PageInputEvent[] = [];
		const dom = await mount(<SoftKeyboard confirming onInput={event => sent.push(event)} />);
		const field = dom.find("input")[0] as Element;
		Object.assign(field, { attachEvent: () => {}, detachEvent: () => {} });
		await dom.act(() => void field.dispatchEvent(new window.Event("focusin", { bubbles: true })));
		await dom.key(field, "Enter");
		await dom.key(field, "Tab");
		expect(sent).toEqual([]);

		await dom.key(field, "ArrowLeft");
		await dom.act(() => void field.dispatchEvent(new window.Event("focusout", { bubbles: true })));
		expect(sent.map(event => event.kind === "key" && event.key)).toEqual(["ArrowLeft", "ArrowLeft"]);
	});

	test("Enter reaches the page as a key press that types a line break", async () => {
		screen(true);
		const sent: PageInputEvent[] = [];
		const dom = await mount(<SoftKeyboard confirming={false} onInput={event => sent.push(event)} />);

		const field = dom.find("input")[0] as Element;
		Object.assign(field, { attachEvent: () => {}, detachEvent: () => {} });
		await dom.act(() => void field.dispatchEvent(new window.Event("focusin", { bubbles: true })));
		await dom.key(field, "Enter");
		await dom.act(() => void field.dispatchEvent(new window.Event("focusout", { bubbles: true })));

		expect(sent).toEqual([
			{ kind: "key", type: "down", key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
			{ kind: "key", type: "up", key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
		]);
	});
});

interface Finger {
	down(x: number, y: number, id?: number): Promise<void>;
	move(x: number, y: number, id?: number): Promise<void>;
	up(x: number, y: number, id?: number): Promise<void>;
	cancel(x: number, y: number, id?: number): Promise<void>;
}

async function page(picker: NativePicker | null = null): Promise<{ sent: PageInputEvent[]; finger: Finger; wait: (ms: number) => Promise<void>; dom: Dom }> {
	screen(false);
	const sent: PageInputEvent[] = [];
	const dom = await mount(
		<PageView picture={{ viewport: { width: 1600, height: 1200 } }} canvas={() => {}} viewport={{ width: 1600, height: 1200 }} mode="live" picker={picker} label="page" onInput={event => sent.push(event)} onResize={() => {}} />,
	);
	Object.assign(window.HTMLElement.prototype, { setPointerCapture() {} });
	const advance = clock();
	const surface = dom.find(".bx-page")[0] as Element;
	const pointer = (type: string) => (clientX: number, clientY: number, pointerId = 1) =>
		dom.act(() => {
			surface.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { pointerType: "touch", pointerId, clientX, clientY }));
		});
	const finger: Finger = { down: pointer("pointerdown"), move: pointer("pointermove"), up: pointer("pointerup"), cancel: pointer("pointercancel") };
	return { sent, finger, wait: ms => dom.act(() => advance(ms)), dom };
}

const mouse = (type: "move" | "down" | "up", x: number, y: number, buttons: number) => ({ kind: "mouse", type, x, y, button: "left", buttons }) as const;

describe("a finger on the page", () => {
	test("a tap is a move, a press and a release at the point touched, in page pixels, once", async () => {
		const { sent, finger, wait } = await page();

		await finger.down(100, 50);
		await finger.move(103, 52);
		await finger.up(103, 52);
		await wait(5_000);

		expect(sent).toEqual([mouse("move", 206, 104, 0), mouse("down", 206, 104, 1), mouse("up", 206, 104, 0)]);
	});

	test("a drag scrolls the page under the finger by the distance in page pixels and never clicks", async () => {
		const { sent, finger, wait } = await page();

		await finger.down(400, 300);
		await finger.move(400, 290);
		await finger.down(10, 10, 2);
		await finger.move(700, 500, 2);
		await finger.up(700, 500, 2);
		await finger.move(380, 290);
		await finger.move(390, 320);
		await wait(5_000);
		await finger.up(390, 320);

		expect(sent).toEqual([
			{ kind: "wheel", x: 800, y: 600, deltaX: 0, deltaY: 20 },
			{ kind: "wheel", x: 800, y: 600, deltaX: 40, deltaY: 0 },
			{ kind: "wheel", x: 800, y: 600, deltaX: -20, deltaY: -60 },
		]);
	});

	test("holding then moving drags with the button held, releases where the finger lifts, and clicks nothing more", async () => {
		const { sent, finger, wait } = await page();

		await finger.down(100, 100);
		await wait(1_000);
		await finger.move(150, 120);
		await finger.up(160, 130);

		expect(sent).toEqual([mouse("move", 200, 200, 0), mouse("down", 200, 200, 1), mouse("move", 300, 240, 1), mouse("up", 320, 260, 0)]);
	});

	test("a drag the system takes away releases the button where it was last seen", async () => {
		const { sent, finger, wait } = await page();

		await finger.down(100, 100);
		await wait(1_000);
		await finger.move(150, 120);
		await finger.cancel(0, 0);

		expect(sent.at(-1)).toEqual(mouse("up", 300, 240, 0));
	});

	test("a touch the system takes away before it became anything sends nothing, even later", async () => {
		const { sent, finger, wait } = await page();

		await finger.down(100, 100);
		await finger.cancel(100, 100);
		await wait(5_000);

		expect(sent).toEqual([]);
	});

	test("a tap beside an open list closes it instead of clicking what is under the finger", async () => {
		const { sent, finger } = await page({ id: "select-1", box: { x: 0, y: 0, width: 100, height: 20 }, options: [{ index: 0, label: "One", disabled: false, selected: true }] } as unknown as NativePicker);

		await finger.down(600, 500);
		await finger.up(600, 500);

		expect(sent).toEqual([
			{ kind: "key", type: "down", key: "Escape", code: "Escape", keyCode: 27 },
			{ kind: "key", type: "up", key: "Escape", code: "Escape", keyCode: 27 },
		]);
	});
});
