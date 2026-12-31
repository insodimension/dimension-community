import { ActivityDot, Icon } from "@fraym/ui";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { type Collection, styleOf } from "./collections";
import { anchorOf, type MenuAnchor } from "./menu";

export type LiveState = ComponentProps<typeof ActivityDot>["state"];

const GROWTH_SHOWN_MS = 700;

function useJustGrew(count: number): boolean {
	const previous = useRef(count);
	const [grew, setGrew] = useState(false);
	useEffect(() => {
		const more = count > previous.current;
		previous.current = count;
		if (!more) return;
		setGrew(true);
		const timer = setTimeout(() => setGrew(false), GROWTH_SHOWN_MS);
		return () => clearTimeout(timer);
	}, [count]);
	return grew;
}

export function CollectionHead({
	collection,
	count,
	open,
	live,
	unread,
	menuOpen,
	onToggle,
	onOpenMenu,
}: {
	readonly collection: Collection;
	readonly count: number;
	readonly open: boolean;
	readonly live: LiveState | undefined;
	readonly unread: boolean;
	readonly menuOpen: boolean;
	readonly onToggle: (id: string) => void;
	readonly onOpenMenu: ((collection: Collection, anchor: MenuAnchor) => void) | undefined;
}) {
	const { icon } = styleOf(collection);
	const grew = useJustGrew(count);
	return (
		<div className="er-section-head" data-manage={onOpenMenu ? "" : undefined}>
			<button
				type="button"
				className="er-section-toggle"
				aria-expanded={open}
				onClick={() => onToggle(collection.id)}
				onContextMenu={event => {
					if (!onOpenMenu) return;
					event.preventDefault();
					onOpenMenu(collection, anchorOf(event));
				}}
			>
				<span className="er-tile" data-grew={grew ? "" : undefined}>
					<Icon name={icon} size={12} strokeWidth={2} aria-hidden="true" />
				</span>
				<span className="er-section-name">{collection.name}</span>
				{!open && live ? <ActivityDot state={live} /> : null}
				{!open && !live && unread ? <span className="er-unread" role="img" aria-label="Unread" /> : null}
				<span className="er-count">{count}</span>
			</button>
			{onOpenMenu ? (
				<button
					type="button"
					className="er-options"
					aria-label={`Options for ${collection.name}`}
					aria-haspopup="menu"
					aria-expanded={menuOpen}
					onClick={event => {
						const rect = event.currentTarget.getBoundingClientRect();
						onOpenMenu(collection, { x: rect.right, y: rect.bottom + 4 });
					}}
				>
					<Icon name="dots" size={16} strokeWidth={3.2} aria-hidden="true" />
				</button>
			) : null}
		</div>
	);
}
