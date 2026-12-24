import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { BlobNotFoundError, validateBlobKey, type BlobStore, type BlobWriter } from "./blob-store.ts";

export class FilesystemBlobStore implements BlobStore {
	readonly #root: string;

	constructor(root: string) {
		this.#root = resolve(root);
	}

	#path(key: string): string {
		const path = resolve(this.#root, validateBlobKey(key));

		if (!path.startsWith(`${this.#root}${sep}`)) {
			throw new TypeError("Blob key resolves outside the storage root");
		}

		return path;
	}

	async put(key: string, value: Uint8Array): Promise<void> {
		const path = this.#path(key);
		const temporaryPath = `${path}.${crypto.randomUUID()}.pending`;
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });

		try {
			const handle = await open(temporaryPath, "wx", 0o600);

			try {
				await handle.writeFile(value);
			} finally {
				await handle.close();
			}

			await rename(temporaryPath, path);
		} catch (error) {
			await rm(temporaryPath, { force: true });
			throw error;
		}
	}

	async writer(key: string): Promise<BlobWriter> {
		const path = this.#path(key);
		const temporaryPath = `${path}.${crypto.randomUUID()}.pending`;
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		const handle = await open(temporaryPath, "wx", 0o600);
		let isOpen = true;
		const close = async () => {
			if (isOpen) {
				isOpen = false;
				await handle.close();
			}
		};

		return {
			write: async (chunk) => {
				let offset = 0;

				while (offset < chunk.byteLength) {
					const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
					offset += bytesWritten;
				}
			},
			commit: async () => {
				try {
					await close();
					await rename(temporaryPath, path);
				} catch (error) {
					await rm(temporaryPath, { force: true });
					throw error;
				}
			},
			abort: async () => {
				await close().catch(() => undefined);
				await rm(temporaryPath, { force: true });
			},
		};
	}

	async get(key: string): Promise<Uint8Array> {
		const file = Bun.file(this.#path(key));

		if (!(await file.exists())) {
			throw new BlobNotFoundError(key);
		}

		return new Uint8Array(await file.arrayBuffer());
	}

	exists(key: string): Promise<boolean> {
		return Bun.file(this.#path(key)).exists();
	}

	async delete(key: string): Promise<void> {
		await rm(this.#path(key), { force: true });
	}
}
