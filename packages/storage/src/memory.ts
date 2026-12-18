import { BlobNotFoundError, validateBlobKey, type BlobStore } from "./blob-store.ts";

export class MemoryBlobStore implements BlobStore {
	readonly #values = new Map<string, Uint8Array>();

	async put(key: string, value: Uint8Array): Promise<void> {
		this.#values.set(validateBlobKey(key), Uint8Array.from(value));
	}

	async get(key: string): Promise<Uint8Array> {
		const normalizedKey = validateBlobKey(key);
		const value = this.#values.get(normalizedKey);

		if (!value) {
			throw new BlobNotFoundError(normalizedKey);
		}

		return Uint8Array.from(value);
	}

	async exists(key: string): Promise<boolean> {
		return this.#values.has(validateBlobKey(key));
	}

	async delete(key: string): Promise<void> {
		this.#values.delete(validateBlobKey(key));
	}
}
