import type { PageReader } from "./engines/types.js";

export const READS_AT_ONCE = 6;

export class SharedReader {
	readonly #launch: () => Promise<PageReader>;
	readonly #idleMs: number;
	#reader: PageReader | null = null;
	#launching = false;
	#turn: Promise<unknown> = Promise.resolve();
	#admitted = 0;
	readonly #line = new Set<() => void>();
	#active = 0;
	#quiet: PromiseWithResolvers<void> | undefined;
	#idle: NodeJS.Timeout | undefined;

	constructor(launch: () => Promise<PageReader>, idleMs: number) {
		this.#launch = launch;
		this.#idleMs = idleMs;
	}

	get held(): boolean {
		return this.#reader !== null || this.#launching;
	}

	async use<T>(work: (reader: PageReader) => Promise<T>, signal?: AbortSignal): Promise<T> {
		await this.#admission(signal);
		clearTimeout(this.#idle);
		try {
			const reader = await this.#inTurn(async () => {
				signal?.throwIfAborted();
				const live = await this.#live();
				this.#active += 1;
				return live;
			});
			try {
				signal?.throwIfAborted();
				return await work(reader);
			} finally {
				this.#active -= 1;
				if (this.#active === 0) this.#quiet?.resolve();
			}
		} finally {
			this.#leave();
		}
	}

	close(): Promise<void> {
		return this.#inTurn(async () => {
			clearTimeout(this.#idle);
			await this.#end();
		});
	}

	async #admission(signal: AbortSignal | undefined): Promise<void> {
		signal?.throwIfAborted();
		if (this.#admitted < READS_AT_ONCE) {
			this.#admitted += 1;
			return;
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const giveUp = (): void => {
			if (this.#line.delete(resolve)) reject(signal?.reason);
		};
		this.#line.add(resolve);
		signal?.addEventListener("abort", giveUp, { once: true });
		try {
			await promise;
		} finally {
			signal?.removeEventListener("abort", giveUp);
		}
	}

	#leave(): void {
		for (const next of this.#line) {
			this.#line.delete(next);
			next();
			return;
		}
		this.#admitted -= 1;
		if (this.#admitted > 0 || this.#reader === null) return;
		this.#idle = setTimeout(() => void this.close().catch((error: unknown) => console.error("browser_read reader close failed:", error instanceof Error ? error.message : String(error))), this.#idleMs);
		this.#idle.unref();
	}

	async #live(): Promise<PageReader> {
		if (this.#reader?.usable) return this.#reader;
		await this.#end();
		this.#launching = true;
		try {
			this.#reader = await this.#launch();
			return this.#reader;
		} finally {
			this.#launching = false;
		}
	}

	async #end(): Promise<void> {
		if (this.#reader === null) return;
		if (this.#active > 0) {
			this.#quiet = Promise.withResolvers<void>();
			await this.#quiet.promise;
			this.#quiet = undefined;
		}
		await this.#reader.close();
		this.#reader = null;
	}

	#inTurn<T>(work: () => Promise<T>): Promise<T> {
		const next = this.#turn.then(work);
		this.#turn = next.catch(() => undefined);
		return next;
	}
}
