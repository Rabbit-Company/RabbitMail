import { describe, expect, test } from "bun:test";
import { decodeUtf8, encodeUtf8 } from "../src/encoding.ts";
import { VaultAuthenticationError, VaultIntegrityError } from "../src/errors.ts";
import { decryptVaultObject, encryptVaultObject } from "../src/object.ts";
import { PAYLOAD_CHUNK_SIZE } from "../src/constants.ts";
import { changeMasterPassword, createVault, recoverVault, unlockVault } from "../src/vault.ts";

const originalPassword = "correct horse battery staple";

describe("vault lifecycle", () => {
	test("encrypts objects for a client-controlled key", async () => {
		const created = await createVault(originalPassword, new Date("2026-10-05T12:00:00.000Z"));
		const encrypted = await encryptVaultObject(
			created.registration,
			{
				accountId: "account-1",
				objectId: "message-1",
				purpose: "message",
			},
			encodeUtf8("From: alice@example.com\r\n\r\nHello RabbitMail"),
		);
		const unlocked = await unlockVault(created.registration, originalPassword);
		const plaintext = await decryptVaultObject(unlocked, encrypted);

		expect(decodeUtf8(plaintext)).toBe("From: alice@example.com\r\n\r\nHello RabbitMail");
		expect(JSON.stringify(encrypted.payload)).not.toContain("Hello RabbitMail");
	});

	test("changes the password without changing the ingestion key", async () => {
		const created = await createVault(originalPassword);
		const updated = await changeMasterPassword(created.registration, originalPassword, "a newer and longer master password");

		await expect(unlockVault(updated, originalPassword)).rejects.toBeInstanceOf(VaultAuthenticationError);
		const unlocked = await unlockVault(updated, "a newer and longer master password");

		expect(unlocked.keyId).toBe(created.registration.keyId);
		expect(updated.publicIngestionKey).toBe(created.registration.publicIngestionKey);
	});

	test("recovers the vault and replaces the password envelope", async () => {
		const created = await createVault(originalPassword);
		const recovered = await recoverVault(created.registration, created.recoveryCode, "replacement master password");

		const unlocked = await unlockVault(recovered, "replacement master password");
		expect(unlocked.keyId).toBe(created.registration.keyId);
	});

	test("rejects modified encrypted objects", async () => {
		const created = await createVault(originalPassword);
		const encrypted = await encryptVaultObject(
			created.registration,
			{
				accountId: "account-1",
				objectId: "message-1",
				purpose: "message",
			},
			encodeUtf8("message"),
		);
		const unlocked = await unlockVault(created.registration, originalPassword);
		const tampered = {
			...encrypted,
			descriptor: {
				...encrypted.descriptor,
				objectId: "message-2",
			},
		};

		await expect(decryptVaultObject(unlocked, tampered)).rejects.toBeInstanceOf(VaultIntegrityError);
	});

	test("round trips payloads spanning multiple authenticated chunks", async () => {
		const created = await createVault(originalPassword);
		const plaintext = new Uint8Array(PAYLOAD_CHUNK_SIZE + 31);
		crypto.getRandomValues(plaintext.subarray(0, 65_536));
		plaintext.fill(173, 65_536);
		const encrypted = await encryptVaultObject(
			created.registration,
			{
				accountId: "account-1",
				objectId: "message-large",
				purpose: "message",
			},
			plaintext,
		);
		const unlocked = await unlockVault(created.registration, originalPassword);
		const decrypted = await decryptVaultObject(unlocked, encrypted);

		expect(encrypted.payload.chunks).toHaveLength(2);
		expect(decrypted).toEqual(plaintext);
	});

	test("rejects missing or reordered chunks", async () => {
		const created = await createVault(originalPassword);
		const encrypted = await encryptVaultObject(
			created.registration,
			{
				accountId: "account-1",
				objectId: "message-chunks",
				purpose: "message",
			},
			new Uint8Array(PAYLOAD_CHUNK_SIZE + 1),
		);
		const unlocked = await unlockVault(created.registration, originalPassword);
		const missing = {
			...encrypted,
			payload: {
				...encrypted.payload,
				chunks: encrypted.payload.chunks.slice(0, 1),
			},
		};
		const reordered = {
			...encrypted,
			payload: {
				...encrypted.payload,
				chunks: [...encrypted.payload.chunks].reverse(),
			},
		};

		await expect(decryptVaultObject(unlocked, missing)).rejects.toBeInstanceOf(VaultIntegrityError);
		await expect(decryptVaultObject(unlocked, reordered)).rejects.toBeInstanceOf(VaultIntegrityError);
	});

	test("rejects a modified declared plaintext size", async () => {
		const created = await createVault(originalPassword);
		const encrypted = await encryptVaultObject(
			created.registration,
			{
				accountId: "account-1",
				objectId: "message-size",
				purpose: "message",
			},
			encodeUtf8("message"),
		);
		const unlocked = await unlockVault(created.registration, originalPassword);
		const tampered = {
			...encrypted,
			payload: {
				...encrypted.payload,
				plaintextSize: encrypted.payload.plaintextSize + 1,
			},
		};

		await expect(decryptVaultObject(unlocked, tampered)).rejects.toBeInstanceOf(VaultIntegrityError);
	});
});
