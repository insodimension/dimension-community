import { Section } from "./chrome";
import type { ContextDoor } from "./types";

export function ContextSection({ door, agent }: { readonly door: ContextDoor; readonly agent: string }) {
	const Body = door.Section;
	return (
		<Section
			id="agent-context"
			title="Context"
			lede="What it starts every session with, what loads only when it is used, and what it has never touched."
		>
			<Body agent={agent} />
		</Section>
	);
}
