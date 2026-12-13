import { useCallback, useId, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
//#region src/chat-mark.tsx
var SLOT = "chat-mark";
var STYLE_ID = `${SLOT}-styles`;
var SESSIONS_KEY = "sessions/list";
var CHAT_SPACE = "chat";
var CHAT_AGENT = "aether";
var S = `[data-slot="${SLOT}"]`;
var BUBBLE = "M46 36h68a22 22 0 0 1 22 22v36a22 22 0 0 1-22 22H82l-24 18v-18H46a22 22 0 0 1-22-22V58a22 22 0 0 1 22-22z";
var VOICE_CENTRE_Y = 76;
var BAR_WIDTH = 9;
var VOICE_BARS = [
	{
		x: 56,
		height: 16
	},
	{
		x: 72,
		height: 34
	},
	{
		x: 88,
		height: 40
	},
	{
		x: 104,
		height: 20
	}
];
var CSS = `
${S} { --chat-mark-tile-a: #2c2c2e; --chat-mark-tile-b: #1c1c1e; --chat-mark-ink: #e5e5ea; --chat-mark-cut: #242426; --chat-mark-accent: #e8a838; display: block; }
[data-theme="light"] ${S} { --chat-mark-tile-a: #e5e5ea; --chat-mark-tile-b: #d1d1d6; --chat-mark-ink: #1c1c1e; --chat-mark-cut: #dbdbe0; --chat-mark-accent: #c27a0e; }
${S} .chat-mark-bar { transform-box: fill-box; transform-origin: center; }
${S} .chat-mark-bar-1 { --chat-mark-delay: calc(var(--fr-motion-fast) * 0.5); --chat-mark-rate: calc(var(--fr-motion-slower) * 1.25); }
${S} .chat-mark-bar-2 { --chat-mark-delay: var(--fr-motion-fast); --chat-mark-rate: calc(var(--fr-motion-slower) * 1.9); }
${S} .chat-mark-bar-3 { --chat-mark-delay: calc(var(--fr-motion-fast) * 1.5); --chat-mark-rate: calc(var(--fr-motion-slower) * 1.45); }
${S} .chat-mark-bar-0 { --chat-mark-rate: calc(var(--fr-motion-slower) * 1.6); }
${S} .chat-mark-lit { opacity: 0; transition: opacity var(--fr-motion-base) var(--fr-ease-enter); }
${S}[data-active="true"] .chat-mark-lit, ${S}[data-working="true"] .chat-mark-lit { opacity: 1; }
${S}[data-animate="true"][data-hovered="true"]:not([data-active="true"]):not([data-working="true"]) .chat-mark-bar { animation: chat-mark-breath var(--fr-motion-slower) var(--fr-ease-inout) var(--chat-mark-delay, 0s) backwards; }
${S}[data-animate="true"][data-active="true"]:not([data-working="true"]) .chat-mark-bar { animation: chat-mark-rise var(--fr-motion-slow) var(--fr-ease-emphasized) var(--chat-mark-delay, 0s) backwards; }
${S}[data-animate="true"][data-working="true"] .chat-mark-bar { animation: chat-mark-talk var(--chat-mark-rate) var(--fr-ease-inout) infinite alternate; }
@keyframes chat-mark-breath { 0%, 100% { transform: scaleY(1); } 40% { transform: scaleY(0.45); } 70% { transform: scaleY(1.12); } }
@keyframes chat-mark-rise { from { transform: scaleY(0.15); } to { transform: scaleY(1); } }
@keyframes chat-mark-talk { 0% { transform: scaleY(1); } 50% { transform: scaleY(0.35); } 100% { transform: scaleY(1.1); } }
@media (prefers-reduced-motion: reduce) { :root:not([data-fr-motion="full"]) ${S} * { animation: none !important; transition: none !important; } }
`;
function isAetherWorking(entries) {
	return (entries ?? []).some((entry) => entry.liveStatus === "running" && (entry.space === CHAT_SPACE || entry.profile === CHAT_AGENT));
}
function installStyles(doc = globalThis.document) {
	if (!doc) return;
	const present = doc.getElementById(STYLE_ID);
	if (present) {
		if (present.textContent !== CSS) present.textContent = CSS;
		return;
	}
	const style = doc.createElement("style");
	style.id = STYLE_ID;
	style.textContent = CSS;
	doc.head.append(style);
}
var NO_SUBSCRIPTION = () => () => {};
function useAetherWorking(store) {
	const handle = useMemo(() => store?.watch(SESSIONS_KEY), [store]);
	const read = useCallback(() => isAetherWorking(handle?.getSnapshot()), [handle]);
	return useSyncExternalStore(handle?.subscribe ?? NO_SUBSCRIPTION, read, read);
}
function VoiceBar({ index, x, height }) {
	const shape = {
		x: x - BAR_WIDTH / 2,
		y: VOICE_CENTRE_Y - height / 2,
		width: BAR_WIDTH,
		height,
		rx: BAR_WIDTH / 2
	};
	return /* @__PURE__ */ jsxs("g", {
		className: `chat-mark-bar chat-mark-bar-${index}`,
		children: [/* @__PURE__ */ jsx("rect", {
			...shape,
			fill: "var(--chat-mark-cut)"
		}), /* @__PURE__ */ jsx("rect", {
			...shape,
			className: "chat-mark-lit",
			fill: "var(--chat-mark-accent)"
		})]
	});
}
function ChatMark({ size, active, hovered, animate, store }) {
	useLayoutEffect(() => installStyles(), []);
	const tile = `${SLOT}-tile-${useId().replace(/[^\w-]/g, "")}`;
	const working = useAetherWorking(store);
	return /* @__PURE__ */ jsxs("svg", {
		"data-space-mark": "",
		"data-slot": SLOT,
		"data-active": active,
		"data-hovered": hovered,
		"data-working": working,
		"data-animate": animate,
		width: size,
		height: size,
		viewBox: "0 0 160 160",
		role: "img",
		"aria-label": working ? "Chat · Aether working" : "Chat",
		children: [
			/* @__PURE__ */ jsx("defs", { children: /* @__PURE__ */ jsxs("linearGradient", {
				id: tile,
				x1: "0",
				y1: "0",
				x2: "0",
				y2: "1",
				children: [/* @__PURE__ */ jsx("stop", {
					offset: "0",
					stopColor: "var(--chat-mark-tile-a)"
				}), /* @__PURE__ */ jsx("stop", {
					offset: "1",
					stopColor: "var(--chat-mark-tile-b)"
				})]
			}) }),
			/* @__PURE__ */ jsx("rect", {
				width: "160",
				height: "160",
				rx: "36",
				fill: `url(#${tile})`
			}),
			/* @__PURE__ */ jsx("path", {
				d: BUBBLE,
				fill: "var(--chat-mark-ink)"
			}),
			VOICE_BARS.map((bar, index) => /* @__PURE__ */ jsx(VoiceBar, {
				index,
				x: bar.x,
				height: bar.height
			}, bar.x))
		]
	});
}
//#endregion
export { ChatMark, ChatMark as default, isAetherWorking };
