// The pack's own pixels: a drop highlight, the "name this" field, two messages and the
// menus. The rows and headers are the kit's.
//
// A stylesheet string and not utility classes, because the host's Tailwind scans the
// kit's source, never a bundle loaded at runtime. The menu is portalled to the body, so
// it has a root of its own.
export const STYLE_SLOT = "chat-rail-styles";

const CHAT_RAIL_CSS = `
[data-slot="chat-rail"] {
	display: flex;
	min-height: 0;
	height: 100%;
	flex-direction: column;
}
[data-slot="chat-rail"] > aside {
	flex: 1;
}
[data-slot="chat-rail"] .er-search {
	width: 100%;
	border: 0;
	background: transparent;
	font-size: var(--fr-fs-xs);
	color: var(--fr-text);
	outline: none;
}
[data-slot="chat-rail"] .er-search::placeholder {
	color: var(--fr-text-2);
}
[data-slot="chat-rail"] .fr-rail-head[data-drop] button {
	background: var(--fr-surface-2);
	box-shadow: inset 0 0 0 1px var(--fr-accent-line);
}
[data-slot="chat-rail"] .er-glyph {
	display: flex;
	width: 16px;
	height: 16px;
	flex-shrink: 0;
	align-items: center;
	justify-content: center;
}
[data-slot="chat-rail"] .er-edit {
	display: flex;
	width: 100%;
	align-items: center;
	gap: 9px;
	padding: 5px 10px;
}
[data-slot="chat-rail"] .er-edit input {
	min-width: 0;
	flex: 1;
	border: 0;
	border-radius: calc(var(--fr-r) - 6px);
	padding: 2px 6px;
	background: var(--fr-surface-2);
	font-size: var(--fr-fs-base);
	line-height: var(--fr-rail-lh-base);
	color: var(--fr-text);
	outline: none;
	box-shadow: 0 0 0 1px var(--fr-accent-line);
}
[data-slot="chat-rail"] .er-empty {
	padding: 28px 12px;
	text-align: center;
	font-size: var(--fr-fs-sm);
	color: var(--fr-text-3);
}
[data-slot="chat-rail"] .er-empty strong {
	display: block;
	margin-bottom: 4px;
	font-weight: 500;
	color: var(--fr-text-2);
}
/* Over the list's lower edge, so a message that comes and goes moves nothing. */
[data-slot="chat-rail"] .er-problem-anchor {
	position: relative;
	z-index: 1;
}
[data-slot="chat-rail"] .er-problem {
	position: absolute;
	inset: auto 10px 8px;
	padding: 8px 10px;
	border: 1px solid var(--fr-del-line);
	border-radius: calc(var(--fr-r) - 2px);
	background: var(--fr-surface);
	font-size: var(--fr-fs-xs);
	line-height: var(--fr-rail-lh-xs);
	color: var(--fr-text);
}

[data-theme="light"] [data-slot="chat-rail-menu"] [data-accent="mono"] {
	--fr-accent: var(--fr-text);
	--fr-accent-ink: var(--fr-surface);
}
/* The row menu — portalled, so it cannot lean on the rail's scope. */
[data-slot="chat-rail-menu"] {
	position: fixed;
	z-index: 50;
	display: flex;
	min-width: 200px;
	max-width: 280px;
	max-height: min(70vh, 480px);
	flex-direction: column;
	gap: 1px;
	overflow-y: auto;
	padding: 4px;
	border: 1px solid var(--fr-border);
	border-radius: var(--fr-r);
	background: var(--fr-surface);
	box-shadow: 0 6px 20px color-mix(in srgb, black 24%, transparent);
	font-family: var(--fr-font-primary);
	font-size: var(--fr-fs-sm);
	color: var(--fr-text-2);
}
[data-slot="chat-rail-menu"] .erm-item {
	display: flex;
	width: 100%;
	align-items: center;
	gap: 8px;
	border: 0;
	border-radius: calc(var(--fr-r) - 4px);
	padding: 6px 8px;
	background: transparent;
	text-align: left;
	font: inherit;
	color: var(--fr-text-2);
	cursor: pointer;
}
[data-slot="chat-rail-menu"] .erm-item:hover,
[data-slot="chat-rail-menu"] .erm-item:focus-visible {
	background: var(--fr-surface-2);
	color: var(--fr-text);
	outline: none;
}
[data-slot="chat-rail-menu"] .erm-item[data-tone="danger"] {
	color: var(--fr-del);
}
[data-slot="chat-rail-menu"] .erm-item[data-tone="danger"]:hover,
[data-slot="chat-rail-menu"] .erm-item[data-tone="danger"]:focus-visible {
	background: var(--fr-del-bg);
}
[data-slot="chat-rail-menu"] .erm-glyph {
	display: flex;
	width: 14px;
	height: 14px;
	flex-shrink: 0;
	align-items: center;
	justify-content: center;
}
[data-slot="chat-rail-menu"] .erm-label {
	overflow: hidden;
	min-width: 0;
	flex: 1;
	text-overflow: ellipsis;
	white-space: nowrap;
}
[data-slot="chat-rail-menu"] .erm-heading {
	padding: 6px 8px 3px;
	font-family: var(--fr-font-secondary);
	font-size: var(--fr-fs-2xs);
	color: var(--fr-text-3);
}
[data-slot="chat-rail-menu"] .erm-item[data-accent] .erm-glyph {
	color: var(--fr-accent);
}
[data-slot="chat-rail-menu"] .erm-swatches {
	display: flex;
	gap: 8px;
	padding: 4px 8px 6px;
}
[data-slot="chat-rail-menu"] .erm-swatch {
	width: 20px;
	height: 20px;
	border: 0;
	border-radius: calc(var(--fr-r) - 4px);
	background: var(--fr-accent);
	cursor: pointer;
}
[data-slot="chat-rail-menu"] .erm-swatch:focus-visible,
[data-slot="chat-rail-menu"] .erm-swatch[aria-checked="true"] {
	outline: 2px solid var(--fr-accent);
	outline-offset: 2px;
}
[data-slot="chat-rail-menu"] .erm-icons {
	display: grid;
	grid-template-columns: repeat(7, 26px);
	gap: 1px;
	padding: 2px 5px 4px;
}
[data-slot="chat-rail-menu"] .erm-icon {
	display: flex;
	width: 26px;
	height: 26px;
	align-items: center;
	justify-content: center;
	border: 0;
	border-radius: calc(var(--fr-r) - 4px);
	background: transparent;
	color: var(--fr-text-2);
	cursor: pointer;
}
[data-slot="chat-rail-menu"] .erm-icon:hover,
[data-slot="chat-rail-menu"] .erm-icon:focus-visible {
	background: var(--fr-surface-3);
	color: var(--fr-text);
	outline: none;
}
[data-slot="chat-rail-menu"] .erm-icon[aria-checked="true"] {
	background: color-mix(in oklab, var(--fr-accent) 17%, transparent);
	color: var(--fr-accent);
}
[data-slot="chat-rail-menu"] .erm-rule {
	height: 1px;
	margin: 3px 4px;
	background: var(--fr-border-soft);
}
[data-slot="chat-rail-menu"] .erm-new {
	display: flex;
	flex-direction: column;
	gap: 6px;
	padding: 6px 8px 4px;
}
[data-slot="chat-rail-menu"] .erm-actions {
	display: flex;
	gap: 6px;
}
[data-slot="chat-rail-menu"] .erm-btn {
	border: 1px solid var(--fr-border);
	border-radius: calc(var(--fr-r) - 4px);
	padding: 3px 10px;
	background: var(--fr-surface-2);
	font: inherit;
	font-size: var(--fr-fs-xs);
	color: var(--fr-text);
	cursor: pointer;
	transition: background-color var(--fr-motion-fast);
}
[data-slot="chat-rail-menu"] .erm-btn:hover,
[data-slot="chat-rail-menu"] .erm-btn:focus-visible {
	background: var(--fr-surface-3);
	outline: none;
}
[data-slot="chat-rail-menu"] .erm-new input {
	border: 0;
	border-radius: calc(var(--fr-r) - 6px);
	padding: 4px 6px;
	background: var(--fr-surface-2);
	font: inherit;
	color: var(--fr-text);
	outline: none;
	box-shadow: 0 0 0 1px var(--fr-accent-line);
}

[data-slot="chat-rail-menu"] .erm-line {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 20px;
	padding: 3px 3px 3px 8px;
	white-space: nowrap;
}
[data-slot="chat-rail-menu"] .erm-choices {
	display: flex;
	gap: 1px;
}
[data-slot="chat-rail-menu"] .erm-choice {
	border: 0;
	border-radius: calc(var(--fr-r) - 4px);
	padding: 4px 8px;
	background: transparent;
	font: inherit;
	color: var(--fr-text-2);
	cursor: pointer;
}
[data-slot="chat-rail-menu"] .erm-choice:hover,
[data-slot="chat-rail-menu"] .erm-choice:focus-visible {
	color: var(--fr-text);
	background: var(--fr-surface-2);
	outline: none;
}
[data-slot="chat-rail-menu"] .erm-choice:focus-visible {
	box-shadow: 0 0 0 1px var(--fr-accent-line);
}
[data-slot="chat-rail-menu"] .erm-choice[aria-checked="true"] {
	color: var(--fr-text);
	background: var(--fr-surface-3);
}
[data-slot="chat-rail-menu"] .erm-ask {
	max-width: 240px;
	margin: 0;
	padding: 6px 8px;
	text-wrap: pretty;
}
[data-slot="chat-rail-menu"] .erm-ask strong {
	font-weight: 500;
	color: var(--fr-text);
}

@media (prefers-reduced-motion: reduce) {
	[data-slot="chat-rail-menu"] .erm-btn {
		transition: none;
	}
}
`;

export function ensureStyles(): void {
	if (typeof document === "undefined") return;
	if (document.head.querySelector(`style[data-slot="${STYLE_SLOT}"]`)) return;
	const style = document.createElement("style");
	style.dataset.slot = STYLE_SLOT;
	style.textContent = CHAT_RAIL_CSS;
	document.head.appendChild(style);
}
