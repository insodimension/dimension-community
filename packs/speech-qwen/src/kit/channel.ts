export class EventChannel<T> implements AsyncIterable<T> {
	readonly #queue: T[] = [];
	#wake: (() => void) | null = null;
	#closed = false;

	emit(event: T): void {
		if (this.#closed) return;
		this.#queue.push(event);
		this.#wake?.();
	}

	close(): void {
		this.#closed = true;
		this.#wake?.();
	}

	async *[Symbol.asyncIterator](): AsyncGenerator<T, void, void> {
		try {
			while (true) {
				if (this.#queue.length > 0) {
					yield this.#queue.shift() as T;
					continue;
				}
				if (this.#closed) return;
				const { promise, resolve } = Promise.withResolvers<void>();
				this.#wake = resolve;
				await promise;
				this.#wake = null;
			}
		} finally {
			this.#closed = true;
			this.#queue.length = 0;
		}
	}
}
