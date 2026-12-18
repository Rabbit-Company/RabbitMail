import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemBlobStore } from "../src/filesystem.ts";
import { MemoryBlobStore } from "../src/memory.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

describe("blob stores", () => {
	test("memory storage copies values", async () => {
		const store = new MemoryBlobStore();
		const value = new Uint8Array([1, 2, 3]);
		await store.put("accounts/a/messages/one", value);
		value.fill(9);

		expect(await store.get("accounts/a/messages/one")).toEqual(new Uint8Array([1, 2, 3]));
	});

	test("filesystem storage writes and replaces blobs atomically", async () => {
		const directory = await mkdtemp(join(tmpdir(), "rabbitmail-storage-"));
		temporaryDirectories.push(directory);
		const store = new FilesystemBlobStore(directory);

		await store.put("accounts/a/messages/one", new Uint8Array([1, 2, 3]));
		await store.put("accounts/a/messages/one", new Uint8Array([4, 5]));

		expect(await store.exists("accounts/a/messages/one")).toBe(true);
		expect(await store.get("accounts/a/messages/one")).toEqual(new Uint8Array([4, 5]));
		expect((await stat(join(directory, "accounts/a/messages/one"))).mode & 0o777).toBe(0o600);

		await store.delete("accounts/a/messages/one");
		expect(await store.exists("accounts/a/messages/one")).toBe(false);
	});

	test("rejects traversal keys", async () => {
		const store = new MemoryBlobStore();
		await expect(store.put("../mail", new Uint8Array())).rejects.toBeInstanceOf(TypeError);
	});
});
