export class MemoryBudget {
	readonly #limit: () => number;
	#used = 0;

	constructor(limit: number | (() => number)) {
		this.#limit = typeof limit === "number" ? () => limit : limit;
	}

	get limit(): number {
		return this.#limit();
	}

	get used(): number {
		return this.#used;
	}

	get exhausted(): boolean {
		return this.#used >= this.limit;
	}

	take(bytes: number): boolean {
		if (bytes < 0 || this.#used + bytes > this.limit) {
			return false;
		}

		this.#used += bytes;
		return true;
	}

	release(bytes: number): void {
		this.#used = Math.max(0, this.#used - bytes);
	}
}
