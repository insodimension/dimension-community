import { afterEach, describe, expect, test } from "bun:test";
import { createRef } from "react";
import type { EditableField, NativePicker, Viewport } from "../src/contracts";
import type { PageInputEvent } from "../src/input";
import { PageView } from "../app/view/page-view";
import { keyboardEdits, SoftKeyboard, type SoftKeyboardHandle } from "../app/view/soft-keyboard";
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

const addressField: EditableField = { box: { x: 10, y: 10, width: 200, height: 30 }, type: "text", inputMode: "", autocomplete: "" };
const sameField = (): EditableField => ({ ...addressField, box: { ...addressField.box } });

async function phone(field: EditableField | undefined, fields: readonly EditableField[]) {
	screen(true);
	const handle = createRef<SoftKeyboardHandle>();
	const element = (next: EditableField | undefined) => <SoftKeyboard ref={handle} confirming={false} onInput={() => {}} field={next} fields={fields} />;
	const dom = await mount(element(field));
	const proxy = dom.find("input")[0] as Element;
	let focused = false;
	let raised = 0;
	const blur = () => {
		if (!focused) return;
		focused = false;
		proxy.dispatchEvent(new window.Event("focusout", { bubbles: true }));
	};
	Object.assign(proxy, {
		attachEvent: () => {},
		detachEvent: () => {},
		focus: () => {
			if (focused) return;
			focused = true;
			raised += 1;
			proxy.dispatchEvent(new window.Event("focusin", { bubbles: true }));
		},
		blur,
	});
	return {
		dom,
		timesRaised: () => raised,
		toggle: () => dom.find("button[aria-pressed]")[0] as Element,
		tap: (x: number, y: number) => dom.act(() => handle.current?.tap({ x, y })),
		report: (next: EditableField | undefined) => dom.rerender(element(next)),
		click: (label: string) => dom.click(dom.find("button").find(button => button.textContent === label) as Element),
		press: async (label: string) => {
			const button = dom.find("button").find(candidate => candidate.textContent === label) as Element;
			const mouseDown = new window.Event("mousedown", { bubbles: true, cancelable: true });
			await dom.act(() => void button.dispatchEvent(mouseDown));
			if (!mouseDown.defaultPrevented) await dom.act(blur);
			await dom.click(button);
		},
		loseFocus: () => dom.act(blur),
	};
}

describe("a keyboard the person put away", () => {
	test("stays away after Hide keyboard while the page keeps reporting the tapped field, even once it moves", async () => {
		const view = await phone(addressField, [addressField]);
		await view.tap(20, 20);
		await view.click("Hide keyboard");

		await view.report(sameField());
		await view.report({ ...addressField, box: { ...addressField.box, y: 200 } });

		expect(view.timesRaised()).toBe(1);
		expect(view.toggle().textContent).toBe("Keyboard");
	});

	test("does not take the focus back from the Paste box", async () => {
		const view = await phone(addressField, [addressField]);
		await view.tap(20, 20);
		await view.click("Paste");
		await view.loseFocus();

		await view.report(sameField());

		expect(view.timesRaised()).toBe(1);
		expect(view.dom.find("textarea")).toHaveLength(1);
	});

	test("stays away after a tap outside every field", async () => {
		const view = await phone(addressField, [addressField]);
		await view.tap(20, 20);
		await view.click("Hide keyboard");

		await view.tap(700, 500);
		await view.report(sameField());

		expect(view.timesRaised()).toBe(1);
		expect(view.toggle().textContent).toBe("Keyboard");
	});

	test("is lowered by Hide keyboard and not raised again by the press that asked for it", async () => {
		const view = await phone(addressField, [addressField]);
		await view.tap(20, 20);

		await view.press("Hide keyboard");

		expect(view.timesRaised()).toBe(1);
		expect(view.toggle().textContent).toBe("Keyboard");
	});
});

describe("a keyboard raised by a tap", () => {
	test("goes away when the page lets go of a field it had already reported before the tap", async () => {
		const view = await phone(addressField, [addressField]);
		await view.tap(20, 20);

		await view.report(undefined);

		expect(view.toggle().textContent).toBe("Keyboard");
	});

	test("comes up once for a field no list named, leaves with it, and does not return without another tap", async () => {
		const view = await phone(undefined, []);
		await view.tap(20, 20);
		await view.report(addressField);
		await view.report(sameField());
		expect(view.timesRaised()).toBe(1);
		expect(view.toggle().textContent).toBe("Hide keyboard");

		await view.report(undefined);
		expect(view.toggle().textContent).toBe("Keyboard");

		await view.report(sameField());
		expect(view.timesRaised()).toBe(1);
	});
});

const numberField: EditableField = { box: { x: 10, y: 60, width: 200, height: 30 }, type: "text", inputMode: "numeric", autocomplete: "one-time-code" };
const passwordField: EditableField = { box: { x: 10, y: 110, width: 200, height: 30 }, type: "password", inputMode: "", autocomplete: "current-password" };

/** Chromium gives an input that was ever `password` the password keyboard for good, so what each one has been is kept. */
async function kinds(fields: readonly EditableField[]) {
	screen(true);
	const handle = createRef<SoftKeyboardHandle>();
	const element = (next: EditableField | undefined) => <SoftKeyboard ref={handle} confirming={false} onInput={() => {}} field={next} fields={fields} />;
	const dom = await mount(element(undefined));
	const inputs = () => dom.find("input") as HTMLInputElement[];
	const everSecret = new Set<Element>();
	const note = () => {
		for (const input of inputs()) if (input.type === "password") everSecret.add(input);
	};
	note();
	let focused: HTMLInputElement | null = null;
	const prototype = window.HTMLInputElement.prototype;
	prototype.focus = function focus(this: HTMLInputElement) {
		if (focused === this) return;
		focused?.blur();
		focused = this;
		note();
		Object.assign(this, { attachEvent: () => {}, detachEvent: () => {} });
		this.dispatchEvent(new window.Event("focusin", { bubbles: true }));
	};
	prototype.blur = function blur(this: HTMLInputElement) {
		if (focused !== this) return;
		focused = null;
		this.dispatchEvent(new window.Event("focusout", { bubbles: true }));
	};
	return {
		passwordInputs: () => inputs().filter(input => input.type === "password").length,
		tap: async ({ box }: EditableField) => {
			await dom.act(() => handle.current?.tap({ x: box.x + 1, y: box.y + 1 }));
			note();
		},
		report: async (next: EditableField) => {
			await dom.rerender(element(next));
			note();
		},
		keyboard: () => {
			if (focused === null) throw new Error("no input has the keyboard");
			return { type: focused.type, inputMode: focused.inputMode, autocomplete: focused.getAttribute("autocomplete"), hasBeenPassword: everSecret.has(focused) };
		},
	};
}

describe("the kind of keyboard each field gets", () => {
	test("is the number pad for a code field, from an input that was never a password", async () => {
		const view = await kinds([numberField]);
		expect(view.passwordInputs()).toBe(0);

		await view.tap(numberField);

		expect(view.keyboard()).toEqual({ type: "text", inputMode: "numeric", autocomplete: "one-time-code", hasBeenPassword: false });
	});

	test("stays right on a sign-in page, moving between the password and the code both ways", async () => {
		const view = await kinds([numberField, passwordField]);
		await view.tap(passwordField);
		expect(view.keyboard()).toMatchObject({ type: "password", autocomplete: "current-password" });

		await view.tap(numberField);
		expect(view.keyboard()).toMatchObject({ type: "text", inputMode: "numeric", hasBeenPassword: false });

		await view.report(passwordField);
		expect(view.keyboard()).toMatchObject({ type: "password" });
		await view.report(numberField);
		expect(view.keyboard()).toMatchObject({ type: "text", hasBeenPassword: false });
	});

	test("is a password keyboard for a password field no list named", async () => {
		const view = await kinds([]);
		await view.tap(passwordField);
		await view.report(passwordField);

		expect(view.keyboard()).toMatchObject({ type: "password", autocomplete: "current-password" });
	});
});

interface Finger {
	down(x: number, y: number, id?: number): Promise<void>;
	move(x: number, y: number, id?: number): Promise<void>;
	up(x: number, y: number, id?: number): Promise<void>;
	cancel(x: number, y: number, id?: number): Promise<void>;
}

async function page(
	picker: NativePicker | null = null,
	viewport: Viewport = { width: 1600, height: 1200 },
): Promise<{ sent: PageInputEvent[]; finger: Finger; wait: (ms: number) => Promise<void>; dom: Dom }> {
	screen(false);
	const sent: PageInputEvent[] = [];
	const dom = await mount(
		<PageView picture={{ viewport }} canvas={() => {}} viewport={viewport} mode="live" picker={picker} label="page" onInput={event => sent.push(event)} onResize={() => {}} />,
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

	test("a tap stays one press and one release when the browser would follow it with mouse events of its own", async () => {
		const { sent, finger, dom } = await page();
		const picture = dom.find(".bx-frame")[0] as Element;
		const fire = async (type: string, props: Record<string, number> = {}) => {
			const event = Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), props);
			await dom.act(() => void picture.dispatchEvent(event));
			return event;
		};

		await finger.down(100, 50);
		await finger.up(100, 50);
		if (!(await fire("touchend")).defaultPrevented) {
			const at = { clientX: 100, clientY: 50, button: 0, detail: 1 };
			await fire("mousedown", { ...at, buttons: 1 });
			await fire("mouseup", { ...at, buttons: 0 });
		}

		expect(sent.filter(event => event.kind === "mouse" && event.type !== "move")).toEqual([mouse("down", 200, 100, 1), mouse("up", 200, 100, 0)]);
	});

	test("a pen tap is not cancelled, so the mouse events the browser follows it with press and release the page once", async () => {
		const { sent, dom } = await page();
		const picture = dom.find(".bx-frame")[0] as Element;
		const fire = async (type: string, props: Record<string, number | string>) => {
			const event = Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), props);
			await dom.act(() => void picture.dispatchEvent(event));
			return event;
		};
		const pen = { pointerType: "pen", pointerId: 1, clientX: 100, clientY: 50 };
		const at = { clientX: 100, clientY: 50, button: 0, detail: 1 };

		await fire("pointerdown", pen);
		await fire("pointerup", pen);
		const touchEnd = await fire("touchend", {});
		if (!touchEnd.defaultPrevented) {
			await fire("mousedown", { ...at, buttons: 1 });
			await fire("mouseup", { ...at, buttons: 0 });
		}

		expect(touchEnd.defaultPrevented).toBe(false);
		expect(sent).toEqual([
			{ ...mouse("down", 200, 100, 1), clickCount: 1, modifiers: 0 },
			{ ...mouse("up", 200, 100, 0), clickCount: 1, modifiers: 0 },
		]);
	});

	test.each([
		{ pointerType: "touch", cancelled: true },
		{ pointerType: "pen", cancelled: false },
	])("the touchend after a $pointerType press is cancelled: $cancelled", async ({ pointerType, cancelled }) => {
		const { dom } = await page();
		const surface = dom.find(".bx-page")[0] as Element;
		const picture = dom.find(".bx-frame")[0] as Element;
		const press = Object.assign(new window.Event("pointerdown", { bubbles: true, cancelable: true }), { pointerType, pointerId: 1, clientX: 100, clientY: 50 });
		const touchEnd = new window.Event("touchend", { bubbles: true, cancelable: true });

		await dom.act(() => void surface.dispatchEvent(press));
		await dom.act(() => void picture.dispatchEvent(touchEnd));

		expect(touchEnd.defaultPrevented).toBe(cancelled);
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

	test.each([
		{ name: "steps of 0.4 of a page pixel", pageWidth: 800, step: 0.4, moves: 200, scrolled: 80 },
		{ name: "steps of a third of a page pixel, as under a 3x zoom", pageWidth: 800 / 3, step: 1, moves: 100, scrolled: 100 / 3 },
	])("a slow drag in $name scrolls the whole distance", async ({ pageWidth, step, moves, scrolled }) => {
		const { sent, finger } = await page(null, { width: pageWidth, height: pageWidth * 0.75 });
		await finger.down(400, 300);
		await finger.move(400, 290);
		sent.length = 0;

		for (let count = 1; count <= moves; count += 1) await finger.move(400, 290 - step * count);

		const total = sent.reduce((sum, event) => sum + (event.kind === "wheel" ? event.deltaY : 0), 0);
		expect(Math.abs(total - scrolled)).toBeLessThanOrEqual(1);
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
