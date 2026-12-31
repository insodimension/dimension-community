/**
 * What the host tells this server about the chats that call it: how to ask what a chat is doing now, and the person's own
 * time zone and language. All of it comes from the host's stamps on a call, never from tool input.
 */
import {
	ARTIFACTORY_HOST_CONTEXT_META_KEY,
	type ArtifactoryHostContextRef,
	type ArtifactorySessionActivity,
} from "@dimension/sdk/artifactory";

/** The session a call belongs to, stamped by the host from the lane the call arrived on. */
export const SESSION_META_KEY = "ai.insodimension/session";
/** Chats remembered; the one heard from longest ago is forgotten first. */
const MAX_SESSIONS = 256;

/** Where the person is: what pages opened for them should read as the time zone and the language. */
export interface ClientRegion {
	/** IANA name, `Asia/Kolkata`. */
	timeZone?: string;
	/** BCP 47 tag, `en-IN`. */
	locale?: string;
}

interface HostSession {
	readonly context: ArtifactoryHostContextRef | undefined;
	readonly region: ClientRegion;
}

export type ReadActivity = (reference: ArtifactoryHostContextRef) => Promise<ArtifactorySessionActivity | undefined>;

function textOf(value: unknown, key: string): string | undefined {
	const field = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
	return typeof field === "string" && field.length > 0 ? field : undefined;
}

/** The value as `Intl` spells it, or undefined when it names nothing `Intl` knows (Chrome would refuse the page override). */
function known(canonical: () => string | undefined): string | undefined {
	try {
		return canonical();
	} catch {
		return undefined;
	}
}

export function regionOf(meta: unknown): ClientRegion {
	const zone = textOf(meta, "clientTimeZone");
	const tag = textOf(meta, "clientLocale");
	const timeZone = zone === undefined ? undefined : known(() => new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone);
	const locale = tag === undefined ? undefined : known(() => Intl.getCanonicalLocales(tag)[0]);
	return { ...(timeZone === undefined ? {} : { timeZone }), ...(locale === undefined ? {} : { locale }) };
}

export class HostSessions {
	readonly #sessions = new Map<string, HostSession>();
	readonly #readActivity: ReadActivity;

	constructor(readActivity: ReadActivity) {
		this.#readActivity = readActivity;
	}

	/** Keep what the host stamped on a call of `session`. */
	note(session: string, meta: Record<string, unknown> | undefined): void {
		const stamp = meta?.[ARTIFACTORY_HOST_CONTEXT_META_KEY];
		const token = textOf(stamp, "token");
		this.#keep(session, {
			context: token !== undefined && textOf(stamp, "sessionId") === session ? { sessionId: session, token } : undefined,
			region: regionOf(meta?.[SESSION_META_KEY]),
		});
	}

	/** The conversation went on under a new session. */
	continued(previous: string, successor: ArtifactoryHostContextRef): void {
		const region = this.region(previous);
		this.#sessions.delete(previous);
		this.#keep(successor.sessionId, { context: successor, region });
	}

	ended(session: string): void {
		this.#sessions.delete(session);
	}

	region(session: string | undefined): ClientRegion {
		return (session === undefined ? undefined : this.#sessions.get(session)?.region) ?? {};
	}

	/** Whether the chat is running a turn or waiting on the person right now. A host that does not offer the question has not said so; a question that failed counts as at work, because closing its browser would lose what it is doing. */
	async busy(session: string): Promise<boolean> {
		const context = this.#sessions.get(session)?.context;
		if (context === undefined) return false;
		return await this.#readActivity(context).then((activity) => activity !== undefined, () => true);
	}

	#keep(session: string, facts: HostSession): void {
		this.#sessions.delete(session);
		this.#sessions.set(session, facts);
		if (this.#sessions.size <= MAX_SESSIONS) return;
		for (const oldest of this.#sessions.keys()) {
			this.#sessions.delete(oldest);
			break;
		}
	}
}
