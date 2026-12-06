export interface NavEntry {
	readonly id: string;
	readonly label: string;
}

const BEFORE_CONTEXT: readonly NavEntry[] = [
	{ id: "identity", label: "Identity" },
	{ id: "voice", label: "Voice" },
	{ id: "charter", label: "Charter" },
	{ id: "capabilities", label: "Capabilities" },
];

const CONTEXT_ENTRY: NavEntry = { id: "context", label: "Context" };

const AFTER_CONTEXT: readonly NavEntry[] = [
	{ id: "memory", label: "Memory" },
	{ id: "home", label: "Home" },
	{ id: "brain", label: "Brain" },
	{ id: "safety", label: "Safety" },
	{ id: "lineage", label: "Lineage" },
	{ id: "advanced", label: "Advanced" },
];

export function profileNav(showContext: boolean): readonly NavEntry[] {
	return showContext ? [...BEFORE_CONTEXT, CONTEXT_ENTRY, ...AFTER_CONTEXT] : [...BEFORE_CONTEXT, ...AFTER_CONTEXT];
}
