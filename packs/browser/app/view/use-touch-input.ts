import { type PointerEvent, type RefObject, useEffect, useMemo, useRef } from "react";
import type { Viewport } from "../../src/contracts";
import type { PageInputEvent } from "../../src/input";
import { type Point, viewportPixelsPerSeatPixel } from "./geometry";
import type { PictureZoom } from "./use-picture-zoom";

const PAN_SLOP_PX = 8;
const HOLD_TO_DRAG_MS = 350;

interface TouchInputOptions {
	readonly page: RefObject<HTMLElement | null>;
	readonly live: boolean;
	readonly viewport: Viewport;
	readonly onInput: (event: PageInputEvent) => void;
	readonly pointAt: (clientX: number, clientY: number) => Point | null;
	readonly consumeTap: () => boolean;
	/** The page was tapped there, told inside the tap itself. */
	readonly onTap: (point: Point) => void;
	readonly zoom: PictureZoom;
}

interface Gesture {
	readonly pointerId: number;
	readonly startX: number;
	readonly startY: number;
	lastX: number;
	lastY: number;
	/** The part of a page pixel the finger has moved and the page has not been sent yet. */
	restX: number;
	restY: number;
	/** `pinching`: a second finger came down; the page gets nothing more from this touch. */
	phase: "pressed" | "panning" | "dragging" | "pinching";
	holdTimer: number;
	second: { readonly pointerId: number; x: number; y: number } | null;
}

/** The two fingers' distance and the point between them. */
function spanOf({ lastX, lastY }: Gesture, second: { readonly x: number; readonly y: number }) {
	return { size: Math.max(1, Math.hypot(second.x - lastX, second.y - lastY)), x: (lastX + second.x) / 2, y: (lastY + second.y) / 2 };
}

interface TouchInput {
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
		const press = (type: "move" | "down" | "up", clientX: number, clientY: number, buttons: number) => {
			const point = latest.current.pointAt(clientX, clientY);
			if (point !== null) latest.current.onInput({ kind: "mouse", type, ...point, button: "left", buttons });
		};
		const pan = (gesture: Gesture, clientX: number, clientY: number) => {
			const page = latest.current.page.current;
			const at = latest.current.pointAt(gesture.startX, gesture.startY);
			if (page === null || at === null) return;
			const left = latest.current.zoom.pan(clientX - gesture.lastX, clientY - gesture.lastY);
			const scale = viewportPixelsPerSeatPixel(page.getBoundingClientRect(), latest.current.viewport);
			gesture.restX -= left.x * scale;
			gesture.restY -= left.y * scale;
			const deltaX = Math.round(gesture.restX);
			const deltaY = Math.round(gesture.restY);
			gesture.restX -= deltaX;
			gesture.restY -= deltaY;
			if (deltaX !== 0 || deltaY !== 0) latest.current.onInput({ kind: "wheel", ...at, deltaX, deltaY });
		};
		const release = (event: PointerEvent<HTMLElement>): Gesture | null => {
			const gesture = gestureRef.current;
			if (gesture === null || gesture.pointerId !== event.pointerId) return null;
			window.clearTimeout(gesture.holdTimer);
			gestureRef.current = null;
			return gesture;
		};
		/** The second finger left: the first goes on alone, and only moves the picture or the page. */
		const liftSecond = (event: PointerEvent<HTMLElement>): boolean => {
			const gesture = gestureRef.current;
			if (gesture?.second?.pointerId !== event.pointerId) return false;
			gesture.second = null;
			gesture.phase = "panning";
			return true;
		};
		const input: TouchInput = {
			down(event) {
				event.preventDefault();
				const { clientX, clientY, pointerId } = event;
				const held = gestureRef.current;
				if (held !== null) {
					if (held.phase === "dragging" || held.second !== null) return;
					window.clearTimeout(held.holdTimer);
					held.phase = "pinching";
					held.second = { pointerId, x: clientX, y: clientY };
					return;
				}
				if (!latest.current.live) return;
				const gesture: Gesture = { pointerId, startX: clientX, startY: clientY, lastX: clientX, lastY: clientY, restX: 0, restY: 0, phase: "pressed", holdTimer: 0, second: null };
				gesture.holdTimer = window.setTimeout(() => {
					gesture.phase = "dragging";
					press("move", clientX, clientY, 0);
					press("down", clientX, clientY, 1);
				}, HOLD_TO_DRAG_MS);
				gestureRef.current = gesture;
			},
			move(event) {
				const gesture = gestureRef.current;
				if (gesture === null) return;
				const { clientX, clientY } = event;
				if (gesture.phase === "pinching") {
					const { second } = gesture;
					if (second === null || (event.pointerId !== gesture.pointerId && event.pointerId !== second.pointerId)) return;
					const before = spanOf(gesture, second);
					if (event.pointerId === second.pointerId) {
						second.x = clientX;
						second.y = clientY;
					} else {
						gesture.lastX = clientX;
						gesture.lastY = clientY;
					}
					const now = spanOf(gesture, second);
					latest.current.zoom.zoom(now.size / before.size, now.x, now.y, now.x - before.x, now.y - before.y);
					return;
				}
				if (gesture.pointerId !== event.pointerId) return;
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
				if (liftSecond(event)) return;
				const gesture = release(event);
				if (gesture === null) return;
				const { clientX, clientY } = event;
				if (gesture.phase === "dragging") press("up", clientX, clientY, 0);
				if (gesture.phase !== "pressed" || latest.current.consumeTap()) return;
				const point = latest.current.pointAt(clientX, clientY);
				press("move", clientX, clientY, 0);
				press("down", clientX, clientY, 1);
				press("up", clientX, clientY, 0);
				// Last: it may move the picture, and the click belongs where the finger was.
				if (point !== null) latest.current.onTap(point);
			},
			cancel(event) {
				if (liftSecond(event)) return;
				const gesture = release(event);
				if (gesture?.phase === "dragging") press("up", gesture.lastX, gesture.lastY, 0);
			},
		};
		return input;
	}, []);

	useEffect(() => () => window.clearTimeout(gestureRef.current?.holdTimer), []);
	return touch;
}
