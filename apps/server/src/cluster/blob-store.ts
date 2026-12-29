import type { ClusterBlobs } from "@rabbit-company/cluster/blobs";
import { BlobNotFoundError, validateBlobKey, type BlobStore, type BlobWriter } from "@rabbitmail/storage";

export class ClusterBlobStore implements BlobStore {
	readonly #blobs: ClusterBlobs;

	constructor(blobs: ClusterBlobs) {
		this.#blobs = blobs;
	}

	async put(key: string, value: Uint8Array): Promise<void> {
		await this.#blobs.put(validateBlobKey(key), value);
	}

	async writer(key: string): Promise<BlobWriter> {
		return await this.#blobs.writer(validateBlobKey(key));
	}

	async get(key: string): Promise<Uint8Array> {
		const value = await this.#blobs.get(validateBlobKey(key));

		if (!value) {
			throw new BlobNotFoundError(key);
		}

		return value;
	}

	async exists(key: string): Promise<boolean> {
		return await this.#blobs.exists(validateBlobKey(key));
	}

	async delete(key: string): Promise<void> {
		await this.#blobs.delete(validateBlobKey(key));
	}
}
