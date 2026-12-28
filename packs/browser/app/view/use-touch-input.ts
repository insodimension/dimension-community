import { type PointerEvent, type RefObject, useEffect, useMemo, useRef } from "react";
import type { Viewport } from "../../src/contracts";
import type { PageInputEvent } from "../../src/input";
import { type Point, toViewportPoint } from "./geometry";

const PAN_SLOP_PX = 8;
const HOLD_TO_DRAG_MS = 350;

interface TouchInputOptions {
	readonly page: RefObject<HTMLElement | null>;
	readonly live: boolean;
	readonly viewport: Viewport;
	readonly onInput: (event: PageInputEvent) => void;
	readonly onTap: (clientX: number, clientY: number) => boolean;
}

interface Gesture {
	readonly pointerId: number;
	readonly startX: number;
	readonly startY: number;
	lastX: number;
	lastY: number;
	phase: "pressed" | "panning" | "dragging";
	holdTimer: number;
}

export interface TouchInput {
	down(event: PointerEvent<HTMLElement>): void;
	move(event: PointerEvent<HTMLElement>): void;
	up(event: PointerEvent<HTMLElement>): void;
	cancel(event: PointerEvent<HTMLElement>): void;
}

export function useTouchInput(options: TouchInputOptions): TouchInput {
	const latest = useRef(options);
	latest.current = options;
	const gestureRef = useRef<Gesture | null>(null);

	const touch = useMemo(() => {
		const pointAt = (clientX: number, clientY: number): Point | null => {
			const page = latest.current.page.current;
			return page === null ? null : toViewportPoint(page.getBoundingClientRect(), clientX, clientY, latest.current.viewport);
		};
		const press = (type: "move" | "down" | "up", clientX: number, clientY: number, buttons: number) => {
			const point = pointAt(clientX, clientY);
			if (point !== null) latest.current.onInput({ kind: "mouse", type, ...point, button: "left", buttons });
		};
		const pan = (gesture: Gesture, clientX: number, clientY: number) => {
			const page = latest.current.page.current;
			const at = pointAt(gesture.startX, gesture.startY);
			if (page === null || at === null) return;
			const width = page.getBoundingClientRect().width;
			const pagePixelsPerSeatPixel = width > 0 ? latest.current.viewport.width / width : 1;
			const deltaX = Math.round((gesture.lastX - clientX) * pagePixelsPerSeatPixel);
			const deltaY = Math.round((gesture.lastY - clientY) * pagePixelsPerSeatPixel);
			if (deltaX !== 0 || deltaY !== 0) latest.current.onInput({ kind: "wheel", ...at, deltaX, deltaY });
		};
		const release = (event: PointerEvent<HTMLElement>): Gesture | null => {
			const gesture = gestureRef.current;
			if (gesture === null || gesture.pointerId !== event.pointerId) return null;
			window.clearTimeout(gesture.holdTimer);
			gestureRef.current = null;
			return gesture;
		};
		const input: TouchInput = {
			down(event) {
				event.preventDefault();
				if (!latest.current.live || gestureRef.current !== null) return;
				const { clientX, clientY, pointerId } = event;
				const gesture: Gesture = { pointerId, startX: clientX, startY: clientY, lastX: clientX, lastY: clientY, phase: "pressed", holdTimer: 0 };
				gesture.holdTimer = window.setTimeout(() => {
					gesture.phase = "dragging";
					press("move", clientX, clientY, 0);
					press("down", clientX, clientY, 1);
				}, HOLD_TO_DRAG_MS);
				gestureRef.current = gesture;
			},
			move(event) {
				const gesture = gestureRef.current;
				if (gesture === null || gesture.pointerId !== event.pointerId) return;
				const { clientX, clientY } = event;
				if (gesture.phase === "pressed") {
					if (Math.hypot(clientX - gesture.startX, clientY - gesture.startY) < PAN_SLOP_PX) return;
					window.clearTimeout(gesture.holdTimer);
					gesture.phase = "panning";
				}
				if (gesture.phase === "dragging") press("move", clientX, clientY, 1);
				else pan(gesture, clientX, clientY);
				gesture.lastX = clientX;
				gesture.lastY = clientY;
			},
			up(event) {
				const gesture = release(event);
				if (gesture === null) return;
				const { clientX, clientY } = event;
				if (gesture.phase === "dragging") press("up", clientX, clientY, 0);
				if (gesture.phase !== "pressed" || latest.current.onTap(clientX, clientY)) return;
				press("move", clientX, clientY, 0);
				press("down", clientX, clientY, 1);
				press("up", clientX, clientY, 0);
			},
			cancel(event) {
				const gesture = release(event);
				if (gesture?.phase === "dragging") press("up", gesture.lastX, gesture.lastY, 0);
			},
		};
		return input;
	}, []);

	useEffect(() => () => window.clearTimeout(gestureRef.current?.holdTimer), []);
	return touch;
}
