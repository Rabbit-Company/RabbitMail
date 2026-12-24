import { describe, expect, test } from "bun:test";
import { parseEncryptedVaultObject } from "@rabbitmail/protocol";
import { PAYLOAD_CHUNK_SIZE } from "../src/constants.ts";
import { VaultIntegrityError } from "../src/errors.ts";
import { decryptVaultObject, writeVaultObject } from "../src/object.ts";
import { createVault, unlockVault } from "../src/vault.ts";

describe("streamed vault objects", () => {
	test("write the same object format one chunk at a time", async () => {
		const created = await createVault("streaming master password");
		const unlocked = await unlockVault(created.registration, "streaming master password");

		for (const size of [0, 1, PAYLOAD_CHUNK_SIZE, PAYLOAD_CHUNK_SIZE + 1, 3 * PAYLOAD_CHUNK_SIZE + 17]) {
			const plaintext = crypto.getRandomValues(new Uint8Array(Math.max(size, 1))).subarray(0, size);
			const pieces: Uint8Array[] = [];
			const descriptor = { accountId: "account", objectId: `object-${size}`, purpose: "message" as const };
			const header = await writeVaultObject(created.registration, descriptor, plaintext, async (bytes) => {
				pieces.push(bytes);
			});
			const chunks = Math.max(1, Math.ceil(size / PAYLOAD_CHUNK_SIZE));

			expect(pieces).toHaveLength(chunks + 2);
			expect(Math.max(...pieces.map((piece) => piece.byteLength))).toBeLessThan(PAYLOAD_CHUNK_SIZE * 1.4 + 200);
			expect(header).toMatchObject({ keyId: created.registration.keyId, descriptor, payload: { plaintextSize: size, chunkSize: PAYLOAD_CHUNK_SIZE } });

			const object = parseEncryptedVaultObject(JSON.parse(Buffer.concat(pieces).toString("utf8")));
			expect(object.payload.chunks).toHaveLength(chunks);
			expect(await decryptVaultObject(unlocked, object)).toEqual(plaintext);
		}
	});

	test("binds each chunk to its position", async () => {
		const created = await createVault("streaming master password");
		const unlocked = await unlockVault(created.registration, "streaming master password");
		const pieces: Uint8Array[] = [];
		await writeVaultObject(
			created.registration,
			{ accountId: "a", objectId: "o", purpose: "message" },
			new Uint8Array(2 * PAYLOAD_CHUNK_SIZE),
			async (bytes) => {
				pieces.push(bytes);
			},
		);
		const object = parseEncryptedVaultObject(JSON.parse(Buffer.concat(pieces).toString("utf8")));
		const [first, second] = object.payload.chunks;
		object.payload.chunks = [
			{ ...second!, index: 0 },
			{ ...first!, index: 1 },
		];

		await expect(decryptVaultObject(unlocked, object)).rejects.toThrow(VaultIntegrityError);
	});
});
