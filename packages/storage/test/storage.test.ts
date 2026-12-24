import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FilesystemBlobStore } from "../src/filesystem.ts";
import { MemoryBlobStore } from "../src/memory.ts";
import { S3BlobStore } from "../src/s3.ts";
import { BlobNotFoundError } from "../src/blob-store.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

describe("blob stores", () => {
	test("memory storage keeps a streamed blob only after commit", async () => {
		const store = new MemoryBlobStore();
		const writer = await store.writer("streamed/one");
		await writer.write(new Uint8Array([1, 2]));
		await writer.write(new Uint8Array([3]));
		expect(await store.exists("streamed/one")).toBe(false);
		await writer.commit();
		expect(await store.get("streamed/one")).toEqual(new Uint8Array([1, 2, 3]));

		const abandoned = await store.writer("streamed/two");
		await abandoned.write(new Uint8Array([9]));
		await abandoned.abort();
		expect(await store.exists("streamed/two")).toBe(false);
	});

	test("filesystem storage streams into a pending file and leaves nothing behind on abort", async () => {
		const directory = await mkdtemp(join(tmpdir(), "rabbitmail-storage-"));
		temporaryDirectories.push(directory);
		const store = new FilesystemBlobStore(directory);
		const writer = await store.writer("vault/one.json");
		const large = crypto.getRandomValues(new Uint8Array(65_536));

		for (let index = 0; index < 20; index += 1) {
			await writer.write(large);
		}

		expect(await store.exists("vault/one.json")).toBe(false);
		await writer.commit();
		const stored = await store.get("vault/one.json");
		expect(stored.byteLength).toBe(20 * large.byteLength);
		expect(stored.subarray(19 * large.byteLength)).toEqual(large);
		expect((await stat(join(directory, "vault/one.json"))).mode & 0o777).toBe(0o600);

		const abandoned = await store.writer("vault/two.json");
		await abandoned.write(large);
		await abandoned.abort();
		expect(await store.exists("vault/two.json")).toBe(false);
		expect(await Array.fromAsync(new Bun.Glob("vault/*").scan({ cwd: directory }))).toEqual(["vault/one.json"]);
	});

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

	test("s3 storage reads each object with one request and checks the bucket", async () => {
		const objects = new Map<string, Uint8Array<ArrayBuffer>>();
		const requests: string[] = [];
		let readOnly = false;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const key = decodeURIComponent(new URL(request.url).pathname.replace(/^\/mail\//u, ""));
				requests.push(`${request.method} ${key}`);

				if (!request.headers.get("authorization")?.includes("Credential=test-key/")) {
					return new Response("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>", { status: 403 });
				}

				if (request.method === "PUT") {
					if (readOnly) {
						return new Response("<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>", { status: 403 });
					}

					objects.set(key, new Uint8Array(await request.arrayBuffer()));
					return new Response(null, { status: 200 });
				}

				if (request.method === "DELETE") {
					objects.delete(key);
					return new Response(null, { status: 204 });
				}

				const value = objects.get(key);

				if (!value) {
					return new Response(request.method === "HEAD" ? null : "<Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>", {
						status: 404,
					});
				}

				return new Response(request.method === "HEAD" ? null : value, { headers: { "Content-Length": String(value.byteLength) } });
			},
		});

		try {
			const options = { endpoint: `http://127.0.0.1:${server.port}`, bucket: "mail", region: "auto", accessKeyId: "test-key", secretAccessKey: "secret" };
			const store = new S3BlobStore(options);
			await store.put("accounts/a/messages/one", new Uint8Array([1, 2, 3]));
			requests.length = 0;

			expect(await store.get("accounts/a/messages/one")).toEqual(new Uint8Array([1, 2, 3]));
			expect(requests).toEqual(["GET accounts/a/messages/one"]);
			await expect(store.get("accounts/a/messages/missing")).rejects.toBeInstanceOf(BlobNotFoundError);

			await store.check();
			expect([...objects.keys()]).toEqual(["accounts/a/messages/one"]);

			readOnly = true;
			await expect(store.check()).rejects.toThrow();
			readOnly = false;
			await expect(new S3BlobStore({ ...options, accessKeyId: "wrong" }).check()).rejects.toThrow();
			expect([...objects.keys()]).toEqual(["accounts/a/messages/one"]);
		} finally {
			server.stop(true);
		}
	});

	test("rejects traversal keys", async () => {
		const store = new MemoryBlobStore();
		await expect(store.put("../mail", new Uint8Array())).rejects.toBeInstanceOf(TypeError);
	});
});
