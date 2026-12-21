// An INDEPENDENT composer, assembled from published parts and the store.
//
// Parts from @fraym/ui: Composer (the field assembly — editor, mention pills,
// attachments, slash menu, chips, voice mic + dictation, send/stop row),
// ComposerTips, GoalComposerSurface + UsageLimitComposerSurface (top surfaces),
// and the slim-channel completion adapters (useSlashCommands /
// useFileCompletions / useArgumentCompletions — capabilities in, never a
// driver). Imports from our section implementations: NOTHING.
//
// THE STORE ANSWER: send -> actions.sendMessage (the ONE behavior path — the
// host executor resolves the live provider registry first, so this composer
// gets the same optimistic echo, queue awareness and steer-ghost as the
// shipped one). stop -> actions.interruptRunForQueuedMessage. state ->
// useObservable(session), the folded facts (isStreaming, goal). No driver.
//
// What is OURS here is the SECTION wiring — draft persistence, the send
// mapping, the surfaces' placement — exactly the part a marketplace author
// owns. The field, the tips, the surfaces and the voice subsystem are the
// published parts the reference also composes, so parity is structural.
import {
	Composer,
	GoalComposerSurface,
	type SessionViewContext,
	useArgumentCompletions,
	useFileCompletions,
	useObservable,
	useSectionViewContext,
	useSlashCommands,
	UsageLimitComposerSurface,
} from "@fraym/ui";
import { type ReactNode, useSyncExternalStore } from "react";

/** The prop shape this composer uses, declared structurally — a marketplace
 *  author has no path into the host's internal contract modules, and none is
 *  needed: the host passes these fields, types are erased at build. */
interface ComposerProps {
	readonly sessionRef: { readonly workspaceId: string; readonly sessionId: string } | null | undefined;
	readonly placeholder: string;
	readonly actions?:
		| {
				readonly sendMessage: (input: unknown) => Promise<boolean | void>;
				readonly interruptRunForQueuedMessage: () => Promise<void>;
		  }
		| null;
	readonly session?: { subscribe: (fn: () => void) => () => void; getSnapshot: () => unknown } | null;
	readonly disabled: boolean;
	readonly opening: boolean;
	readonly continuation: { readonly continued: boolean };
	readonly leftSlot?: ReactNode;
	readonly rightSlot?: ReactNode;
}

type ComposerSectionProps = ComposerProps;

/** Stable identity for the no-session case: `useObservable` is a
 *  useSyncExternalStore wrapper, so a fresh fallback object per render would
 *  unsubscribe/resubscribe on every render. */
const NO_SESSION = { subscribe: () => () => {}, getSnapshot: () => null };

/** Per-session draft persistence — the same BEHAVIOR as the reference's
 *  session-scoped drafts: switch away mid-sentence, come back, the words are
 *  still here. Module-level on purpose: it outlives the component, scoped by
 *  `workspaceId\0sessionId`, and never leaves the page. */
const drafts = new Map<string, string>();
const draftListeners = new Set<() => void>();

/** The one write. Every mounted composer reads the map, so words given back after a refused
 *  send show in whichever instance is on screen by then. */
function writeDraft(key: string, text: string): void {
	if (text) drafts.set(key, text);
	else drafts.delete(key);
	for (const listener of draftListeners) listener();
}

function subscribeDrafts(listener: () => void): () => void {
	draftListeners.add(listener);
	return () => {
		draftListeners.delete(listener);
	};
}

export default function IndependentComposer(props: ComposerSectionProps) {
	const { sessionRef, placeholder, actions, session, disabled, opening, continuation, leftSlot, rightSlot } = props;
	const draftKey = sessionRef ? `${sessionRef.workspaceId}\0${sessionRef.sessionId}` : "";
	// Read by key on every render: the host re-renders this same instance for another session.
	const draft = useSyncExternalStore(subscribeDrafts, () => drafts.get(draftKey) ?? "");
	const facts = (useObservable(session ?? NO_SESSION) ?? null) as {
		readonly isStreaming?: boolean;
		readonly turnPhase?: "streaming" | "settled";
		readonly goal?: unknown;
		readonly snapshot?: Parameters<SessionViewContext["hold"]>[1];
	} | null;
	const slashCommands = useSlashCommands(draft);
	const fileCompletionSource = useFileCompletions();
	const argumentCompletionSource = useArgumentCompletions();
	// The View context staged for the session this seat was mounted for (the binding takes no
	// session of its own): chips in the field, spent by the composer's own send.
	const viewContext = useSectionViewContext();

	const blocked = disabled || !sessionRef || !actions || continuation.continued;
	const running = Boolean(facts?.isStreaming) || facts?.turnPhase === "streaming";
	const goal = (facts?.goal ?? null) as { readonly objective?: string } | null | undefined;

	const send = async (
		text: string,
		attachments: readonly { readonly data: string; readonly mimeType: string; readonly name?: string }[] = [],
		spendViewContext = false,
	): Promise<boolean> => {
		if (!actions || blocked) return false;
		// NO `running` guard: `actions.sendMessage` is the ONE behavior path and
		// the HOST resolves queue-vs-send (a send while streaming QUEUES, the
		// same as the reference — the shipped composer has no streaming guard
		// either; `streaming` is presentation feeding the stop button). Blocking
		// on `running` vaporized the composed text — the draft was already
		// cleared, so the words were gone with no symptom. Found by the thread
		// phase's queue-while-streaming test. The null/blocked guard STAYS:
		// composer-core's sendStash fires onStashSend with no disabled gate, so
		// a stash send with null actions would be an unguarded TypeError.
		// Composer.submitValue hands (text, attachments) and then clears the
		// pills — dropping the second argument silently discarded every pasted
		// image behind an "[Image #N]" marker. Map them to the wire shape the
		// reference's sendComposed produces.
		const images = attachments.map(a => ({
			kind: "image" as const,
			mimeType: a.mimeType,
			data: a.data,
			name: a.name,
		}));
		const input = images.length > 0 ? { text, attachments: images } : text;
		// RETURN the host's delivery verdict. The comment above records this
		// file's own history of vaporizing composed text; the FAILURE path had
		// the same hole, because `onSubmit` clears the draft and this call threw
		// the answer away. Observed on a real device 2026-09-07: typed offline,
		// submitted, and the words were gone within ONE second — not in the
		// composer, not in the transcript, nowhere. `?? false` because a host
		// older than this contract resolves `undefined`, and "no answer" must
		// count as undelivered rather than as a silent success.
		const deliver = async (message: unknown) => (await actions.sendMessage(message)) ?? false;
		// The composer's own submit SPENDS the View context staged for this session
		// (chips the human sees above the field); a goal command or a stash send does
		// not — the first cannot carry it, the second never lived in this field.
		return spendViewContext ? viewContext.send(input, deliver, undefined, facts?.snapshot) : deliver(input);
	};
	const stop = () => {
		if (!actions) return;
		void actions.interruptRunForQueuedMessage();
	};

	return (
		<Composer
			value={draft}
			onChange={text => writeDraft(draftKey, text)}
			onSubmit={async (text, attachments) => {
				// Bound before the await: the answer acts on the session composed INTO.
				const sentKey = draftKey;
				// Cleared at the gesture, as the reference composer does. `sendMessage` resolves
				// when the whole TURN settles, so waiting for it left the sent words in the field
				// for as long as the reply took. The send paints the message in the thread at once
				// and the host's outbox holds it from there, a dead wire included.
				writeDraft(sentKey, "");
				let delivered = false;
				try {
					delivered = await send(text, attachments, true);
				} finally {
					// Refused: the words come back, above anything typed since. The host has
					// already dropped its copy, so this one is the last.
					if (!delivered) {
						const typedSince = drafts.get(sentKey);
						writeDraft(sentKey, typedSince ? `${text}\n\n${typedSince}` : text);
					}
				}
			}}
			onStashSend={(text, attachments) => void send(text, attachments)}
			onStop={stop}
			streaming={Boolean(running)}
			disabled={blocked}
			connecting={opening && !continuation.continued}
			focusWhenEnabled={!continuation.continued}
			placeholder={placeholder}
			showTips
			leftSlot={leftSlot}
			rightSlot={rightSlot}
			slashCommands={slashCommands}
			fileCompletionSource={fileCompletionSource}
			argumentCompletionSource={argumentCompletionSource}
			{...viewContext.composerProps}
			viewContextHold={text => viewContext.hold(text, facts?.snapshot)}
			topSlot={
				<>
					<UsageLimitComposerSurface />
					{goal?.objective ? (
						<GoalComposerSurface
							goal={goal as never}
							disabled={blocked}
							onEditGoal={objective => send(`/goal set ${objective}`)}
							onPauseGoal={() => send("/goal pause")}
							onResumeGoal={() => send("/goal resume")}
							onClearGoal={() => send("/goal drop")}
						/>
					) : null}
				</>
			}
		/>
	);
}
