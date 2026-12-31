import { totalmem } from "node:os";
import { type FreeBytes, macFreeBytes } from "./free-memory.js";

export const ASSUMED_BYTES_PER_BROWSER = 400 * 1024 ** 2;
const LEAST_BYTES_LEFT_FOR_THE_MACHINE = 2 * 1024 ** 3;
const SHARE_LEFT_FOR_THE_MACHINE = 0.1;
export const MIN_BROWSERS = 4;
export const MAX_BROWSERS = 32;
const PLACES_ONLY_FOR_THE_PERSON = 1;
const LONGEST_WAIT_IN_LINE_MS = 15_000;
const PLACE_KEPT_AFTER_REFUSAL_MS = 2 * 60_000;
const FREE_MEMORY_RECHECK_MS = 1_000;
const WARM_UP_MS = 30_000;

export interface PoolOptions {
	limit?: number;
	freeBytes?: FreeBytes;
	waitMs?: number;
	warmUpMs?: number;
}

export interface Place {
	readonly person: boolean;
	session: string | undefined;
	readonly since: number;
	readonly until: number;
}

export class BrowserPool {
	readonly #waitMs: number;
	readonly #warmUpMs: number;
	readonly #open: () => number;
	readonly #starting: () => number;
	readonly #openedSince: (since: number) => number;
	readonly #limit: number | undefined;
	readonly #freeBytes: FreeBytes;
	readonly #line: Place[] = [];
	readonly #kept = new Map<string, { since: number; until: number }>();
	readonly #wakers = new Set<() => void>();

	constructor(open: () => number, starting: () => number, openedSince: (since: number) => number, options: PoolOptions = {}) {
		this.#open = open;
		this.#starting = starting;
		this.#openedSince = openedSince;
		this.#limit = options.limit;
		this.#freeBytes = options.freeBytes ?? (process.platform === "darwin" ? macFreeBytes() : () => process.availableMemory());
		this.#waitMs = options.waitMs ?? LONGEST_WAIT_IN_LINE_MS;
		this.#warmUpMs = options.warmUpMs ?? WARM_UP_MS;
	}

	limit(): number {
		return this.#limitWith(this.#moreThatFit());
	}

	get memoryIsShort(): boolean {
		return this.#moreThatFit() < 1;
	}

	#limitWith(more: number): number {
		return this.#limit ?? Math.min(MAX_BROWSERS, Math.max(MIN_BROWSERS, this.#open() + this.#starting() + more));
	}

	#moreThatFitUnreserved(): number {
		const free = this.#freeBytes() - Math.max(LEAST_BYTES_LEFT_FOR_THE_MACHINE, totalmem() * SHARE_LEFT_FOR_THE_MACHINE) - this.#starting() * ASSUMED_BYTES_PER_BROWSER;
		return Math.floor(free / ASSUMED_BYTES_PER_BROWSER);
	}

	#moreThatFit(): number {
		const unreserved = this.#moreThatFitUnreserved();
		const warmingUp = this.#openedSince(performance.now() - this.#warmUpMs);
		return Math.min(unreserved, Math.max(0, unreserved - warmingUp));
	}

	admits(person: boolean, place?: Place, extra = person): boolean {
		const first = this.#line[0];
		if (first !== undefined && first !== place && !(person && !first.person)) return false;
		return this.#open() + this.#starting() < this.limit() + (person && extra ? PLACES_ONLY_FOR_THE_PERSON : 0);
	}

	/** Whether `place` still needs a browser closed for it: those `leaving` free their places by themselves, and everyone ahead of it takes one first. */
	needsOneClosed(place: Place, leaving: number): boolean {
		const ahead = this.#line.indexOf(place);
		return ahead >= 0 && this.#open() - leaving + this.#starting() + ahead >= this.#limitWith(this.#moreThatFitUnreserved()) + (place.person ? PLACES_ONLY_FOR_THE_PERSON : 0);
	}

	join(person: boolean, session: string | undefined): Place {
		const now = performance.now();
		for (const [key, kept] of this.#kept) if (kept.until <= now) this.#kept.delete(key);
		const since = (session === undefined ? undefined : this.#kept.get(session)?.since) ?? now;
		if (session !== undefined) this.#kept.delete(session);
		const place: Place = { person, session, since, until: now + this.#waitMs };
		const behind = this.#line.findIndex((other) => (person === other.person ? other.since > since : person));
		this.#line.splice(behind < 0 ? this.#line.length : behind, 0, place);
		return place;
	}

	async turn(place: Place, signal?: AbortSignal): Promise<boolean> {
		signal?.throwIfAborted();
		const left = place.until - performance.now();
		if (left <= 0) {
			if (place.session !== undefined) this.#kept.set(place.session, { since: place.since, until: performance.now() + PLACE_KEPT_AFTER_REFUSAL_MS });
			return false;
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		const look = setInterval(() => {
			if (this.admits(place.person, place)) resolve();
		}, FREE_MEMORY_RECHECK_MS);
		const end = setTimeout(resolve, left);
		const giveUp = (): void => resolve();
		this.#wakers.add(resolve);
		signal?.addEventListener("abort", giveUp, { once: true });
		try {
			await promise;
		} finally {
			clearInterval(look);
			clearTimeout(end);
			this.#wakers.delete(resolve);
			signal?.removeEventListener("abort", giveUp);
		}
		signal?.throwIfAborted();
		return true;
	}

	continued(previous: string, successor: string): void {
		for (const place of this.#line) if (place.session === previous) place.session = successor;
		const kept = this.#kept.get(previous);
		if (kept === undefined) return;
		this.#kept.delete(previous);
		if (!this.#kept.has(successor)) this.#kept.set(successor, kept);
	}

	leave(place: Place): void {
		const at = this.#line.indexOf(place);
		if (at >= 0) this.#line.splice(at, 1);
		this.changed();
	}

	changed(): void {
		this.#freeBytes.readAgain?.();
		for (const wake of this.#wakers) wake();
	}
}
