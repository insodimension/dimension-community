import { Icon } from "@fraym/ui";
import { COLLECTION_COLORS, COLLECTION_ICONS, type Collection, type CollectionChange, styleOf } from "./collections";
import { type MenuAnchor, MenuHeading, MenuItem, MenuRule, MenuShell } from "./menu";

const ICON_LABELS: Readonly<Record<(typeof COLLECTION_ICONS)[number], string>> = {
	folder: "Folder",
	globe: "Globe",
	card: "Card",
	calendar: "Calendar",
	book: "Book",
	smile: "Smile",
	spark: "Spark",
	star: "Star",
	camera: "Camera",
	play: "Play",
	code: "Code",
	hammer: "Hammer",
	chart: "Chart",
	bolt: "Bolt",
	sun: "Sun",
	moon: "Moon",
	chat: "Chat",
	tag: "Tag",
	compose: "Pencil",
	memory: "Memory",
};

export function CollectionMenu({
	anchor,
	collection,
	collections,
	change,
	onClose,
	onRename,
	onDelete,
}: {
	readonly anchor: MenuAnchor;
	readonly collection: Collection;
	readonly collections: readonly Collection[];
	readonly change: (change: CollectionChange) => void;
	readonly onClose: () => void;
	readonly onRename: (collection: Collection) => void;
	readonly onDelete: (collection: Collection) => void;
}) {
	const style = styleOf(collection);
	const ids = collections.map(({ id }) => id);
	const at = ids.indexOf(collection.id);
	const moveTo = (position: number) => () => {
		const order = ids.filter(id => id !== collection.id);
		order.splice(position, 0, collection.id);
		change({ kind: "reorder", ids: order });
		onClose();
	};
	return (
		<MenuShell anchor={anchor} label={`Options for ${collection.name}`} onClose={onClose}>
			<MenuItem
				icon="edit"
				onSelect={() => {
					onClose();
					onRename(collection);
				}}
			>
				Rename
			</MenuItem>
			{at > 0 ? (
				<MenuItem icon="arrowU" onSelect={moveTo(at - 1)}>
					Move up
				</MenuItem>
			) : null}
			{at < ids.length - 1 ? (
				<MenuItem icon="arrowD" onSelect={moveTo(at + 1)}>
					Move down
				</MenuItem>
			) : null}
			<MenuRule />
			<MenuHeading>Color</MenuHeading>
			<div className="erm-swatches">
				{COLLECTION_COLORS.map(color => (
					<button
						key={color}
						type="button"
						role="menuitemradio"
						aria-checked={color === style.color}
						aria-label={color === "mono" ? "Neutral" : color[0]?.toUpperCase() + color.slice(1)}
						data-accent={color}
						className="erm-swatch"
						onClick={() => change({ kind: "update", id: collection.id, color })}
					/>
				))}
			</div>
			<MenuHeading>Icon</MenuHeading>
			<div className="erm-icons" data-accent={style.color}>
				{COLLECTION_ICONS.map(icon => (
					<button
						key={icon}
						type="button"
						role="menuitemradio"
						aria-checked={icon === style.icon}
						aria-label={ICON_LABELS[icon]}
						className="erm-icon"
						onClick={() => change({ kind: "update", id: collection.id, icon })}
					>
						<Icon name={icon} size={14} strokeWidth={1.8} aria-hidden="true" />
					</button>
				))}
			</div>
			<MenuRule />
			<MenuItem
				icon="trash"
				tone="danger"
				onSelect={() => {
					onClose();
					onDelete(collection);
				}}
			>
				Delete collection
			</MenuItem>
		</MenuShell>
	);
}
