export interface BlobWriter {
	write(chunk: Uint8Array): Promise<void>;
	commit(): Promise<void>;
	abort(): Promise<void>;
}

export interface BlobStore {
	put(key: string, value: Uint8Array): Promise<void>;
	writer(key: string): Promise<BlobWriter>;
	get(key: string): Promise<Uint8Array>;
	exists(key: string): Promise<boolean>;
	delete(key: string): Promise<void>;
}

export class BlobNotFoundError extends Error {
	constructor(key: string) {
		super(`Blob not found: ${key}`);
		this.name = "BlobNotFoundError";
	}
}

export function validateBlobKey(key: string): string {
	if (
		key.length < 1 ||
		key.length > 512 ||
		key.startsWith("/") ||
		key.endsWith("/") ||
		key.includes("\\") ||
		key.split("/").some((segment) => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(segment))
	) {
		throw new TypeError("Invalid blob key");
	}

	return key;
}
