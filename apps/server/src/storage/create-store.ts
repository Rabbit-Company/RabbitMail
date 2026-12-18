import { FilesystemBlobStore, S3BlobStore, type BlobStore } from "@rabbitmail/storage";
import type { ServerConfig } from "../config.ts";

export function createBlobStore(config: ServerConfig["storage"]): BlobStore {
	if (config.driver === "filesystem") {
		return new FilesystemBlobStore(config.path);
	}

	return new S3BlobStore(config);
}
