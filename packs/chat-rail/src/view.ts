import { useCallback, useState } from "react";
import { browserStorage } from "./collections";

export const CHOICES = {
	show: [
		["active", "Active"],
		["archived", "Archived"],
	],
	sort: [
		["recent", "Recent"],
		["name", "Name"],
	],
	rows: [
		["5", "5"],
		["10", "10"],
		["all", "All"],
	],
} as const;

export interface RailView {
	readonly show: (typeof CHOICES.show)[number][0];
	readonly sort: (typeof CHOICES.sort)[number][0];
	readonly rows: (typeof CHOICES.rows)[number][0];
}

export const DEFAULT_VIEW: RailView = { show: "active", sort: "recent", rows: "5" };
export const VIEW_KEY = "chat.rail.view.v1";

/** Anything unreadable falls back to the default, field by field. Archived is never
 *  restored: a rail that opens without today's chats looks as if they were lost. */
export function readView(raw: string | null): RailView {
	let saved: Partial<Record<keyof RailView, unknown>> | null;
	try {
		saved = JSON.parse(raw ?? "null");
	} catch {
		saved = null;
	}
	return {
		show: DEFAULT_VIEW.show,
		sort: CHOICES.sort.find(([value]) => value === saved?.sort)?.[0] ?? DEFAULT_VIEW.sort,
		rows: CHOICES.rows.find(([value]) => value === saved?.rows)?.[0] ?? DEFAULT_VIEW.rows,
	};
}

function savedView(): RailView {
	try {
		return readView(browserStorage()?.getItem(VIEW_KEY) ?? null);
	} catch {
		return DEFAULT_VIEW;
	}
}

export function useRailView(): readonly [RailView, (view: RailView) => void] {
	const [view, setView] = useState(savedView);
	const change = useCallback((next: RailView) => {
		setView(next);
		try {
			browserStorage()?.setItem(VIEW_KEY, JSON.stringify(next));
		} catch (error) {
			console.warn("[chat-rail] the view was not saved", error);
		}
	}, []);
	return [view, change];
}
