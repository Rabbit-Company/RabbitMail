import { BlobNotFoundError, validateBlobKey, type BlobStore } from "./blob-store.ts";

export interface S3BlobStoreOptions {
	accessKeyId?: string;
	secretAccessKey?: string;
	sessionToken?: string;
	bucket: string;
	endpoint?: string;
	region?: string;
}

export class S3BlobStore implements BlobStore {
	readonly #client: Bun.S3Client;

	constructor(options: S3BlobStoreOptions) {
		this.#client = new Bun.S3Client(options);
	}

	async put(key: string, value: Uint8Array): Promise<void> {
		await this.#client.write(validateBlobKey(key), value, {
			type: "application/octet-stream",
		});
	}

	async get(key: string): Promise<Uint8Array> {
		const normalizedKey = validateBlobKey(key);

		if (!(await this.#client.exists(normalizedKey))) {
			throw new BlobNotFoundError(normalizedKey);
		}

		return new Uint8Array(await this.#client.file(normalizedKey).arrayBuffer());
	}

	exists(key: string): Promise<boolean> {
		return this.#client.exists(validateBlobKey(key));
	}

	delete(key: string): Promise<void> {
		return this.#client.delete(validateBlobKey(key));
	}
}
