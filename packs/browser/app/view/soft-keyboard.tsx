import { Icon } from "@fraym/ui/icons";
import { type KeyboardEvent, useRef, useState, useSyncExternalStore } from "react";
import type { PageInputEvent } from "../../src/input";

const DELETABLE_PADDING = "\u2022".repeat(24);
const TOUCH_SCREEN = "(pointer: coarse)";
const PASSED_KEYS: Readonly<Record<string, { readonly keyCode: number; readonly text?: string }>> = {
	Enter: { keyCode: 13, text: "\r" },
	Tab: { keyCode: 9 },
	ArrowLeft: { keyCode: 37 },
	ArrowUp: { keyCode: 38 },
	ArrowRight: { keyCode: 39 },
	ArrowDown: { keyCode: 40 },
};

function keyStroke(key: string, keyCode: number, text?: string): PageInputEvent[] {
	const stroke = { kind: "key", key, code: key, keyCode, ...(text === undefined ? {} : { text }) } as const;
	return [
		{ ...stroke, type: "down" },
		{ ...stroke, type: "up" },
	];
}

const visibleCharacters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function charactersOf(value: string): string[] {
	return Array.from(visibleCharacters.segment(value), ({ segment }) => segment);
}

export function keyboardEdits(before: string, after: string): PageInputEvent[] {
	const old = charactersOf(before);
	const next = charactersOf(after);
	let shared = 0;
	while (shared < old.length && shared < next.length && old[shared] === next[shared]) shared += 1;
	const typed = next.slice(shared).join("");
	return [
		...old.slice(shared).flatMap(() => keyStroke("Backspace", 8)),
		...(typed.length > 0 ? [{ kind: "text", text: typed } as const] : []),
	];
}

function subscribeTouchScreen(changed: () => void): () => void {
	const query = window.matchMedia(TOUCH_SCREEN);
	query.addEventListener("change", changed);
	return () => query.removeEventListener("change", changed);
}

const isTouchScreen = () => window.matchMedia(TOUCH_SCREEN).matches;

export function SoftKeyboard({ onInput }: { readonly onInput: (event: PageInputEvent) => void }) {
	const touchScreen = useSyncExternalStore(subscribeTouchScreen, isTouchScreen, () => false);
	const field = useRef<HTMLInputElement | null>(null);
	const sent = useRef(DELETABLE_PADDING);
	const [open, setOpen] = useState(false);
	if (!touchScreen) return null;

	const restorePadding = () => {
		if (field.current !== null) field.current.value = DELETABLE_PADDING;
		sent.current = DELETABLE_PADDING;
	};
	const forwardEdit = () => {
		const value = field.current?.value ?? "";
		for (const event of keyboardEdits(sent.current, value)) onInput(event);
		sent.current = value;
		if (value.length < DELETABLE_PADDING.length) restorePadding();
	};
	const forwardKey = (event: KeyboardEvent<HTMLInputElement>) => {
		const passed = PASSED_KEYS[event.key];
		if (passed === undefined) return;
		event.preventDefault();
		for (const stroke of keyStroke(event.key, passed.keyCode, passed.text)) onInput(stroke);
		restorePadding();
	};

	return (
		<div className="bx-soft-keyboard">
			<input
				ref={field}
				type="password"
				className="bx-soft-keyboard-field"
				aria-label="Type on the page"
				tabIndex={-1}
				autoComplete="off"
				autoCapitalize="none"
				autoCorrect="off"
				spellCheck={false}
				enterKeyHint="enter"
				defaultValue={DELETABLE_PADDING}
				onFocus={() => {
					restorePadding();
					setOpen(true);
				}}
				onBlur={() => setOpen(false)}
				onInput={forwardEdit}
				onKeyDown={forwardKey}
			/>
			<button
				type="button"
				className="bx-soft-keyboard-toggle"
				aria-pressed={open}
				onPointerDown={event => event.preventDefault()}
				onClick={() => (open ? field.current?.blur() : field.current?.focus({ preventScroll: true }))}
			>
				<Icon name="keyboard" size={18} strokeWidth={2} aria-hidden="true" />
				{open ? "Hide keyboard" : "Keyboard"}
			</button>
		</div>
	);
}
