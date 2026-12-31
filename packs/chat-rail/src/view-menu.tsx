import { type MenuAnchor, MenuShell } from "./menu";
import { CHOICES, type RailView } from "./view";

export function ViewMenu({
	anchor,
	view,
	grouped,
	onChange,
	onClose,
}: {
	readonly anchor: MenuAnchor;
	readonly view: RailView;
	readonly grouped: boolean;
	readonly onChange: (view: RailView) => void;
	readonly onClose: () => void;
}) {
	const line = <Key extends keyof RailView>(key: Key, label: string) => (
		<div className="erm-line" role="group" aria-label={label}>
			<span>{label}</span>
			<span className="erm-choices">
				{CHOICES[key].map(([value, text]) => (
					<button
						key={value}
						type="button"
						role="menuitemradio"
						aria-checked={view[key] === value}
						className="erm-choice"
						onClick={() => onChange({ ...view, [key]: value })}
					>
						{text}
					</button>
				))}
			</span>
		</div>
	);
	return (
		<MenuShell anchor={anchor} label="View" onClose={onClose}>
			{line("show", "Show")}
			{line("sort", "Sort by")}
			{grouped ? line("rows", "Per collection") : null}
		</MenuShell>
	);
}
