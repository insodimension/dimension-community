// The device's own keyboard, for the page: a hidden field takes the focus, and what the person types into it goes to the page as
// text and key strokes. It is dressed as the page's field is (kind of keyboard, what to offer), and comes up by itself when the
// person taps one. Nothing typed is kept: the field is emptied whenever it is left.
import { Icon } from "@fraym/ui/icons";
import { usePointer } from "@fraym/ui/lib/form-factor";
import { type FormEvent, forwardRef, type KeyboardEvent, type RefObject, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { type EditableField, MAX_INPUT_TEXT } from "../../src/contracts";
import type { PageInputEvent } from "../../src/input";
import type { Point } from "./geometry";

/** Something for Backspace to delete: an empty field reports none. */
const DELETABLE_PADDING = "\u2022".repeat(24);
/** How long after a tap the page's own word that a field took the focus still raises the keyboard. */
const TAP_ANSWER_MS = 4_000;
const NO_FIELDS: readonly EditableField[] = [];
const PASSED_KEYS: Readonly<Record<string, { readonly keyCode: number; readonly text?: string }>> = {
	Enter: { keyCode: 13, text: "\r" },
	Tab: { keyCode: 9 },
	ArrowLeft: { keyCode: 37 },
	ArrowUp: { keyCode: 38 },
	ArrowRight: { keyCode: 39 },
	ArrowDown: { keyCode: 40 },
};
/** The keyboard an input's own `type` asks for, when the page wrote no `inputmode`. */
const TYPE_KEYBOARDS: Readonly<Record<string, string>> = { email: "email", tel: "tel", url: "url", search: "search", number: "decimal" };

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

/** `text` as the page takes it: at most MAX_INPUT_TEXT in one event. */
function textEvents(text: string): PageInputEvent[] {
	const events: PageInputEvent[] = [];
	for (let start = 0; start < text.length; start += MAX_INPUT_TEXT) events.push({ kind: "text", text: text.slice(start, start + MAX_INPUT_TEXT) });
	return events;
}

export function keyboardEdits(before: string, after: string): PageInputEvent[] {
	const old = charactersOf(before);
	const next = charactersOf(after);
	let shared = 0;
	while (shared < old.length && shared < next.length && old[shared] === next[shared]) shared += 1;
	// The keyboard put a whole new value in (a one-time code, autofill): the padding it wrote over was never on the page.
	const replaced = shared === 0 && next.length > 0 && before.startsWith(DELETABLE_PADDING);
	return [
		...old.slice(replaced ? DELETABLE_PADDING.length : shared).flatMap(() => keyStroke("Backspace", 8)),
		...textEvents(next.slice(shared).join("")),
	];
}

const holds = ({ box }: EditableField, { x, y }: Point) => x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;

export interface SoftKeyboardHandle {
	/** The person tapped the page there. Called inside the tap: iOS raises a keyboard at no other time. */
	tap(point: Point): void;
}

interface SoftKeyboardProps {
	readonly confirming: boolean;
	readonly onInput: (event: PageInputEvent) => void;
	/** The field the page has focused. */
	readonly field?: EditableField;
	/** The text fields in view. */
	readonly fields?: readonly EditableField[];
	/** The keyboard was raised for this field. */
	readonly onField?: (field: EditableField) => void;
	/** The keyboard is up, for the page or for the Paste box. */
	readonly onOpen?: (open: boolean) => void;
}

export const SoftKeyboard = forwardRef<SoftKeyboardHandle, SoftKeyboardProps>(function SoftKeyboard({ confirming, onInput, field, fields = NO_FIELDS, onField, onOpen }, ref) {
	const touchScreen = usePointer() === "coarse";
	const plain = useRef<HTMLInputElement | null>(null);
	const secret = useRef<HTMLInputElement | null>(null);
	const focused = useRef<HTMLInputElement | null>(null);
	const sent = useRef(DELETABLE_PADDING);
	const [open, setOpen] = useState(false);
	const [pasting, setPasting] = useState(false);
	const [secretDressed, setSecretDressed] = useState(false);
	const pasteField = useRef<HTMLTextAreaElement | null>(null);
	const tappedAt = useRef(Number.NEGATIVE_INFINITY);
	/** While the keyboard is up: whether the page has said, since it was raised, that a field has the focus. */
	const raised = useRef<{ answered: boolean } | null>(null);

	/** One tap raises the keyboard once, and no more once the person has put it away or opened Paste. */
	const spendTap = () => {
		tappedAt.current = Number.NEGATIVE_INFINITY;
	};

	const restorePadding = (input: HTMLInputElement) => {
		input.value = DELETABLE_PADDING;
		sent.current = DELETABLE_PADDING;
	};
	const dress = (target: EditableField) => {
		const hidden = target.type === "password";
		const input = (hidden ? secret : plain).current;
		if (input === null) return null;
		setSecretDressed(hidden);
		const inputMode = target.inputMode || TYPE_KEYBOARDS[target.type] || "";
		const autocomplete = target.autocomplete || "off";
		if (input.inputMode !== inputMode) input.inputMode = inputMode;
		if (input.getAttribute("autocomplete") !== autocomplete) input.setAttribute("autocomplete", autocomplete);
		return input;
	};
	const inputFor = (target: EditableField | undefined) => (target === undefined ? plain.current : dress(target));
	const raise = (target: EditableField) => {
		const input = dress(target);
		// A keyboard the person put away leaves the field focused, and focusing it again would not bring it back.
		input?.blur();
		input?.focus({ preventScroll: true });
		spendTap();
		onField?.(target);
	};
	useImperativeHandle(ref, () => ({
		tap(point) {
			tappedAt.current = performance.now();
			const target = fields.find(entry => holds(entry, point)) ?? (field !== undefined && holds(field, point) ? field : undefined);
			if (target !== undefined) raise(target);
		},
	}));
	// Every state the page sends is a new object: only another field, or one that moved, is news.
	const fieldKey = JSON.stringify(field);
	// The page's own word: a field a tap reached that no list named (an iframe's) raises the keyboard, one the page let go of puts it away.
	useEffect(() => {
		if (field === undefined) {
			if (raised.current?.answered) focused.current?.blur();
			return;
		}
		if (open) {
			const input = dress(field);
			if (input !== focused.current) input?.focus({ preventScroll: true });
		} else if (performance.now() - tappedAt.current < TAP_ANSWER_MS) raise(field);
		if (raised.current !== null) raised.current.answered = true;
	}, [fieldKey]);
	const typing = open || pasting;
	useLayoutEffect(() => onOpen?.(typing), [typing]);
	if (!touchScreen) return null;

	const changeOpen = (input: HTMLInputElement, next: boolean) => {
		focused.current = next ? input : null;
		restorePadding(input);
		setOpen(next);
	};
	const forwardEdit = ({ currentTarget }: FormEvent<HTMLInputElement>) => {
		const { value } = currentTarget;
		for (const event of keyboardEdits(sent.current, value)) onInput(event);
		sent.current = value;
		if (value.length < DELETABLE_PADDING.length) restorePadding(currentTarget);
	};
	const forwardKey = (event: KeyboardEvent<HTMLInputElement>) => {
		const passed = PASSED_KEYS[event.key];
		if (passed === undefined) return;
		event.preventDefault();
		if (confirming && (event.key === "Tab" || event.key === "Enter")) return;
		for (const stroke of keyStroke(event.key, passed.keyCode, passed.text)) onInput(stroke);
		restorePadding(event.currentTarget);
	};
	const closePaste = () => {
		// The keyboard stays up for the page's field, inside the person's own tap.
		inputFor(field)?.focus({ preventScroll: true });
		setPasting(false);
	};
	const paste = (text: string) => {
		for (const event of textEvents(text)) onInput(event);
		closePaste();
	};

	const hiddenInput = (input: RefObject<HTMLInputElement | null>, type: "text" | "password") => (
		<input
			key={type}
			ref={input}
			type={type}
			className="bx-soft-keyboard-field"
			aria-label="Type on the page"
			tabIndex={-1}
			autoComplete="off"
			autoCapitalize="none"
			autoCorrect="off"
			spellCheck={false}
			enterKeyHint="enter"
			defaultValue={DELETABLE_PADDING}
			onFocus={({ currentTarget }) => {
				raised.current = { answered: field !== undefined };
				changeOpen(currentTarget, true);
			}}
			onBlur={({ currentTarget }) => {
				raised.current = null;
				changeOpen(currentTarget, false);
			}}
			onInput={forwardEdit}
			onKeyDown={forwardKey}
		/>
	);

	return (
		<div className="bx-soft-keyboard">
			{(secretDressed || field?.type === "password" || fields.some(entry => entry.type === "password")) && hiddenInput(secret, "password")}
			{hiddenInput(plain, "text")}
			{pasting ? (
				<div className="bx-paste">
					{/* A sandboxed View may not read the clipboard: the person pastes, here. */}
					<textarea
						ref={pasteField}
						className="bx-paste-field"
						autoFocus
						rows={2}
						aria-label="Paste into the page"
						placeholder="Press and hold here, then Paste"
						autoComplete="off"
						autoCapitalize="none"
						spellCheck={false}
						onPaste={event => {
							const text = event.clipboardData.getData("text/plain");
							if (text.length === 0) return;
							event.preventDefault();
							paste(text);
						}}
					/>
					<div className="bx-paste-actions">
						<button type="button" className="bx-soft-keyboard-toggle" onClick={closePaste}>
							Cancel
						</button>
						<button type="button" className="bx-soft-keyboard-toggle" onClick={() => paste(pasteField.current?.value ?? "")}>
							Insert
						</button>
					</div>
				</div>
			) : (
				<>
					{(open || field !== undefined) && (
						<button
							type="button"
							className="bx-soft-keyboard-toggle"
							onMouseDown={event => event.preventDefault()}
							onClick={() => {
								spendTap();
								setPasting(true);
							}}
						>
							<Icon name="copy" size={18} strokeWidth={2} aria-hidden="true" />
							Paste
						</button>
					)}
					<button
						type="button"
						className="bx-soft-keyboard-toggle"
						aria-pressed={open}
						onMouseDown={event => event.preventDefault()}
						onClick={() => {
							spendTap();
							if (open) return focused.current?.blur();
							inputFor(field)?.focus({ preventScroll: true });
						}}
					>
						<Icon name="keyboard" size={18} strokeWidth={2} aria-hidden="true" />
						{open ? "Hide keyboard" : "Keyboard"}
					</button>
				</>
			)}
		</div>
	);
});
