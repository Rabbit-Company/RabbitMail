import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateCredentialKey, writeCredentialKey } from "../src/auth/credential-cipher.ts";

const directories: string[] = [];

async function directory(): Promise<string> {
	const path = await mkdtemp(join(tmpdir(), "rabbitmail-key-"));
	directories.push(path);
	return path;
}

async function permissions(path: string): Promise<number> {
	return (await stat(path)).mode & 0o777;
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

describe("credential key file", () => {
	test("is created readable by the owner only and loads the same key again", async () => {
		const path = join(await directory(), "nested", "credential.key");
		const key = await loadOrCreateCredentialKey(undefined, path);

		expect(await permissions(path)).toBe(0o600);
		expect(await loadOrCreateCredentialKey(undefined, path)).toEqual(key);
	});

	test("tightens a key file that others can read", async () => {
		const path = join(await directory(), "credential.key");
		await writeFile(path, Buffer.from(new Uint8Array(32).fill(5)).toString("base64url"));
		await chmod(path, 0o644);

		expect(await loadOrCreateCredentialKey(undefined, path)).toEqual(new Uint8Array(32).fill(5));
		expect(await permissions(path)).toBe(0o600);
	});

	test("never replaces an existing key", async () => {
		const path = join(await directory(), "credential.key");
		await writeCredentialKey(path, new Uint8Array(32).fill(1));

		await expect(writeCredentialKey(path, new Uint8Array(32).fill(2))).rejects.toThrow();
		expect(await loadOrCreateCredentialKey(undefined, path)).toEqual(new Uint8Array(32).fill(1));
	});
});
