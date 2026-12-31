// The person's own look at the picture on a touch screen: two fingers zoom it, one moves it while it is larger than its window.
// Only the picture moves; the page in the browser is never told. It is a CSS transform written straight to the element, so a
// gesture costs no render, and every point still maps to the page through the element's own box (page-view.tsx `pointAt`).
import { type RefObject, useMemo } from "react";
import type { BrowserRegion } from "../../src/contracts";
import type { Point } from "./geometry";

const MAX_ZOOM = 5;
/** Room kept between a field brought into view and the edge of the window. */
const REVEAL_MARGIN_PX = 24;

export interface PictureZoom {
	/** Scale by `factor` around a point of the screen that itself moved by (`dx`, `dy`). */
	zoom(factor: number, clientX: number, clientY: number, dx: number, dy: number): void;
	/** Move the picture with the finger; answers what of the movement it had no room for. */
	pan(dx: number, dy: number): Point;
	/** Keep the picture inside its window after either changed size. */
	settle(): void;
	/** Move the picture so `box` (page px, of a page `pageWidth` wide) shows above `clearBottom` px of the window's foot. */
	reveal(box: BrowserRegion, pageWidth: number, clearBottom: number): void;
}

export function usePictureZoom(frame: RefObject<HTMLElement | null>, sheet: RefObject<HTMLElement | null>): PictureZoom {
	return useMemo(() => {
		const at = { scale: 1, x: 0, y: 0 };
		const hold = (value: number, room: number, size: number) => Math.min(0, Math.max(Math.min(0, room - size), value));
		const place = (x: number, y: number) => {
			if (frame.current === null || sheet.current === null) return;
			at.x = hold(x, frame.current.clientWidth, sheet.current.offsetWidth * at.scale);
			at.y = hold(y, frame.current.clientHeight, sheet.current.offsetHeight * at.scale);
			sheet.current.style.transform = at.scale === 1 && at.x === 0 && at.y === 0 ? "" : `translate(${at.x}px, ${at.y}px) scale(${at.scale})`;
		};
		return {
			zoom(factor, clientX, clientY, dx, dy) {
				if (frame.current === null) return;
				const area = frame.current.getBoundingClientRect();
				const x = clientX - area.left;
				const y = clientY - area.top;
				const scale = Math.min(MAX_ZOOM, Math.max(1, at.scale * factor));
				const grown = scale / at.scale;
				at.scale = scale;
				place(x - (x - dx - at.x) * grown, y - (y - dy - at.y) * grown);
			},
			pan(dx, dy) {
				const { x, y } = at;
				place(x + dx, y + dy);
				return { x: dx - (at.x - x), y: dy - (at.y - y) };
			},
			settle: () => place(at.x, at.y),
			reveal(box, pageWidth, clearBottom) {
				if (frame.current === null || sheet.current === null) return;
				const perPagePx = (sheet.current.offsetWidth * at.scale) / pageWidth;
				const shift = (start: number, size: number, offset: number, room: number) => {
					const from = start * perPagePx + offset;
					const to = from + size * perPagePx;
					if (from < REVEAL_MARGIN_PX) return REVEAL_MARGIN_PX - from;
					return to > room - REVEAL_MARGIN_PX ? Math.max(REVEAL_MARGIN_PX - from, room - REVEAL_MARGIN_PX - to) : 0;
				};
				place(at.x + shift(box.x, box.width, at.x, frame.current.clientWidth), at.y + shift(box.y, box.height, at.y, frame.current.clientHeight - clearBottom));
			},
		};
	}, [frame, sheet]);
}
