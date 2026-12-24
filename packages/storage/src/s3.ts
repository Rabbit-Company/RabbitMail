import { BlobNotFoundError, validateBlobKey, type BlobStore, type BlobWriter } from "./blob-store.ts";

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

	async writer(key: string): Promise<BlobWriter> {
		const normalizedKey = validateBlobKey(key);
		const sink = this.#client.file(normalizedKey).writer({ type: "application/octet-stream", partSize: 8 * 1024 * 1024, retry: 3 });
		return {
			write: async (chunk) => {
				await sink.write(chunk);
			},
			commit: async () => {
				await sink.end();
			},
			abort: async () => {
				await Promise.resolve(sink.end(new Error("Upload was abandoned"))).catch(() => undefined);
				await this.#client.delete(normalizedKey).catch(() => undefined);
			},
		};
	}

	async get(key: string): Promise<Uint8Array> {
		const normalizedKey = validateBlobKey(key);

		try {
			return new Uint8Array(await this.#client.file(normalizedKey).arrayBuffer());
		} catch (error) {
			if ((error as { code?: unknown }).code === "NoSuchKey") {
				throw new BlobNotFoundError(normalizedKey);
			}

			let present: boolean;

			try {
				present = await this.#client.exists(normalizedKey);
			} catch {
				throw error;
			}

			throw present ? error : new BlobNotFoundError(normalizedKey);
		}
	}

	async check(): Promise<void> {
		const key = `rabbitmail-check/${crypto.randomUUID()}`;
		const probe = crypto.getRandomValues(new Uint8Array(32));
		await this.put(key, probe);

		try {
			const read = await this.get(key);

			if (!Buffer.from(read).equals(Buffer.from(probe))) {
				throw new Error("The bucket returned different content than was written");
			}
		} finally {
			await this.delete(key);
		}
	}

	exists(key: string): Promise<boolean> {
		return this.#client.exists(validateBlobKey(key));
	}

	delete(key: string): Promise<void> {
		return this.#client.delete(validateBlobKey(key));
	}
}
