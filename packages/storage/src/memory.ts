import { BlobNotFoundError, validateBlobKey, type BlobStore, type BlobWriter } from "./blob-store.ts";

export class MemoryBlobStore implements BlobStore {
	readonly #values = new Map<string, Uint8Array>();

	async put(key: string, value: Uint8Array): Promise<void> {
		this.#values.set(validateBlobKey(key), Uint8Array.from(value));
	}

	async writer(key: string): Promise<BlobWriter> {
		const normalizedKey = validateBlobKey(key);
		const parts: Uint8Array[] = [];
		return {
			write: async (chunk) => {
				parts.push(Uint8Array.from(chunk));
			},
			commit: async () => {
				this.#values.set(normalizedKey, new Uint8Array(Buffer.concat(parts)));
			},
			abort: async () => {
				parts.length = 0;
			},
		};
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
