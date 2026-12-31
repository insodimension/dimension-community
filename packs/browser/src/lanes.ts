export class BrowserLanes {
	#gate: Promise<unknown> = Promise.resolve();
	readonly #tails = new Map<string, Promise<unknown>>();

	tab<T>(key: string, work: () => Promise<T>): Promise<T> {
		const next = (this.#tails.get(key) ?? this.#gate).then(work);
		this.#follow(key, next.catch(() => undefined));
		return next;
	}

	alone<T>(work: () => Promise<T>): Promise<T> {
		const next = Promise.all([this.#gate, ...this.#tails.values()]).then(work);
		this.#gate = next.catch(() => undefined);
		this.#tails.clear();
		return next;
	}

	move(from: string, to: string): void {
		const tail = this.#tails.get(from);
		if (tail === undefined) return;
		this.#tails.delete(from);
		const known = this.#tails.get(to);
		this.#follow(to, known === undefined ? tail : Promise.all([tail, known]));
	}

	#follow(key: string, tail: Promise<unknown>): void {
		this.#tails.set(key, tail);
		void tail.then(() => {
			if (this.#tails.get(key) === tail) this.#tails.delete(key);
		});
	}
}
