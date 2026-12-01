export interface Turn {
	readonly text: string;
	readonly turn: number;
}

export interface TurnUpdate {
	readonly closed: Turn | undefined;
	readonly open: Turn;
}

export class TurnTracker {
	readonly #gapMs: number;
	#completed = 0;
	#text = "";
	#lastEndMs = Number.NEGATIVE_INFINITY;

	constructor(gapMs: number) {
		this.#gapMs = gapMs;
	}

	add(delta: string, startMs: number, endMs: number): TurnUpdate {
		const closed = this.#text !== "" && startMs - this.#lastEndMs > this.#gapMs ? this.close() : undefined;
		this.#text += delta;
		this.#lastEndMs = Math.max(this.#lastEndMs, endMs);
		return { closed, open: { text: this.#text.trim(), turn: this.#completed + 1 } };
	}

	close(): Turn | undefined {
		const text = this.#text.trim();
		this.#text = "";
		this.#lastEndMs = Number.NEGATIVE_INFINITY;
		if (text === "") return undefined;
		this.#completed += 1;
		return { text, turn: this.#completed };
	}
}
