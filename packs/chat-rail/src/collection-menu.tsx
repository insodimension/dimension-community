import { Icon } from "@fraym/ui";
import { type FormEvent, useState } from "react";
import {
	COLLECTION_COLORS,
	COLLECTION_ICONS,
	type Collection,
	type CollectionChange,
	MAX_COLLECTION_NAME_LENGTH,
	styleOf,
} from "./collections";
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

/** The one-field form a menu names a collection with. The draft stays with the
 *  menu, so it survives "Back". */
export function CollectionNameForm({
	name,
	placeholder,
	selectOnFocus,
	submitLabel,
	onChange,
	onSubmit,
	onBack,
}: {
	readonly name: string;
	readonly placeholder?: string;
	readonly selectOnFocus?: boolean;
	readonly submitLabel: string;
	readonly onChange: (name: string) => void;
	readonly onSubmit: () => void;
	readonly onBack: () => void;
}) {
	const blank = name.trim() === "";
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (!blank) onSubmit();
	};
	return (
		<form className="erm-new" onSubmit={submit}>
			<input
				// biome-ignore lint/a11y/noAutofocus: the form exists only because the person just asked to name something
				autoFocus
				aria-label="Collection name"
				placeholder={placeholder}
				value={name}
				maxLength={MAX_COLLECTION_NAME_LENGTH}
				onFocus={selectOnFocus ? event => event.currentTarget.select() : undefined}
				onChange={event => onChange(event.target.value)}
			/>
			<div className="erm-actions">
				<button type="submit" className="erm-btn" disabled={blank}>
					{submitLabel}
				</button>
				<button type="button" className="erm-btn" onClick={onBack}>
					Back
				</button>
			</div>
		</form>
	);
}

export function CollectionMenu({
	anchor,
	collection,
	collections,
	change,
	onClose,
	onChoosePicture,
}: {
	readonly anchor: MenuAnchor;
	readonly collection: Collection;
	readonly collections: readonly Collection[];
	readonly change: (change: CollectionChange) => void;
	readonly onClose: () => void;
	readonly onChoosePicture: () => void;
}) {
	const [step, setStep] = useState<"options" | "rename" | "delete">("options");
	const [name, setName] = useState(collection.name);
	const style = styleOf(collection);
	const ids = collections.map(({ id }) => id);
	const at = ids.indexOf(collection.id);
	const moveTo = (position: number) => () => {
		const order = ids.filter(id => id !== collection.id);
		order.splice(position, 0, collection.id);
		change({ kind: "reorder", ids: order });
		onClose();
	};
	const label = `Options for ${collection.name}`;
	if (step === "rename") {
		return (
			<MenuShell anchor={anchor} label={label} onClose={onClose}>
				<CollectionNameForm
					name={name}
					selectOnFocus
					submitLabel="Save"
					onChange={setName}
					onSubmit={() => {
						change({ kind: "update", id: collection.id, name });
						onClose();
					}}
					onBack={() => setStep("options")}
				/>
			</MenuShell>
		);
	}
	if (step === "delete") {
		return (
			<MenuShell anchor={anchor} label={label} onClose={onClose}>
				<p className="erm-ask">
					Delete <strong>{collection.name}</strong>? Its chats stay in your list.
				</p>
				<MenuItem
					icon="trash"
					tone="danger"
					onSelect={() => {
						change({ kind: "remove", id: collection.id });
						onClose();
					}}
				>
					Delete collection
				</MenuItem>
				<MenuItem onSelect={() => setStep("options")}>Keep it</MenuItem>
			</MenuShell>
		);
	}
	return (
		<MenuShell anchor={anchor} label={label} onClose={onClose}>
			<MenuItem icon="edit" onSelect={() => setStep("rename")}>
				Rename
			</MenuItem>
			<MenuItem icon="image" onSelect={onChoosePicture}>
				{collection.image ? "Change picture" : "Add a picture"}
			</MenuItem>
			{collection.image ? (
				<MenuItem icon="x" onSelect={() => change({ kind: "update", id: collection.id, image: null })}>
					Remove picture
				</MenuItem>
			) : null}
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
						aria-checked={!collection.image && icon === style.icon}
						aria-label={ICON_LABELS[icon]}
						className="erm-icon"
						onClick={() => change({ kind: "update", id: collection.id, icon, image: null })}
					>
						<Icon name={icon} size={14} strokeWidth={1.8} aria-hidden="true" />
					</button>
				))}
			</div>
			<MenuRule />
			<MenuItem
				icon="trash"
				tone="danger"
				onSelect={() => setStep("delete")}
			>
				Delete collection
			</MenuItem>
		</MenuShell>
	);
}
