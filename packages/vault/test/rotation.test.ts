import { describe, expect, test } from "bun:test";
import { parseVaultRegistration, type VaultObjectDescriptor } from "@rabbitmail/protocol";
import {
	answerKeyChallenge,
	createKeyChallenge,
	createVault,
	decryptVaultObject,
	encryptVaultObject,
	recoverVault,
	rotateVault,
	unlockVault,
	VaultAuthenticationError,
} from "../src/index.ts";
import { decodeBase64Url, encodeBase64Url } from "../src/encoding.ts";

const descriptor: VaultObjectDescriptor = { accountId: "native:one", objectId: "message-1", purpose: "message" };
const plaintext = new TextEncoder().encode("Subject: Before\r\n\r\nold mail\r\n");

describe("vault key rotation", () => {
	test("keeps earlier mail readable while new mail uses the new key", async () => {
		const original = await createVault("first master password");
		const before = await unlockVault(original.registration, "first master password");
		const old = await encryptVaultObject(original.registration, descriptor, plaintext);

		const rotated = await rotateVault(before, "second master password");
		const registration = parseVaultRegistration(JSON.parse(JSON.stringify(rotated.registration)));
		expect(registration.keyId).not.toBe(original.registration.keyId);
		expect(registration.publicIngestionKey).not.toBe(original.registration.publicIngestionKey);
		expect(registration.previousKeys?.map((key) => key.keyId)).toEqual([original.registration.keyId]);
		expect(rotated.recoveryCode).not.toBe(original.recoveryCode);

		await expect(unlockVault(registration, "first master password")).rejects.toBeInstanceOf(VaultAuthenticationError);
		const after = await unlockVault(registration, "second master password");
		expect(await decryptVaultObject(after, old)).toEqual(plaintext);

		const fresh = await encryptVaultObject(registration, { ...descriptor, objectId: "message-2" }, plaintext);
		expect(fresh.keyId).toBe(registration.keyId);
		expect(await decryptVaultObject(after, fresh)).toEqual(plaintext);
		await expect(decryptVaultObject(before, fresh)).rejects.toThrow();

		const reencrypted = await encryptVaultObject(registration, descriptor, await decryptVaultObject(after, old));
		const retired = { ...registration };
		delete retired.previousKeys;
		const withoutOld = await unlockVault(retired, "second master password");
		expect(await decryptVaultObject(withoutOld, reencrypted)).toEqual(plaintext);
		await expect(decryptVaultObject(withoutOld, old)).rejects.toThrow();

		const recovered = await recoverVault(registration, rotated.recoveryCode, "third master password");
		expect(await decryptVaultObject(await unlockVault(recovered, "third master password"), old)).toEqual(plaintext);
		await expect(recoverVault(registration, original.recoveryCode, "x".repeat(12))).rejects.toBeInstanceOf(VaultAuthenticationError);
	});

	test("carries every unfinished earlier key through another rotation and refuses an endless chain", async () => {
		const original = await createVault("master password one");
		const old = await encryptVaultObject(original.registration, descriptor, plaintext);
		let vault = await unlockVault(original.registration, "master password one");
		let registration = original.registration;

		for (let round = 0; round < 8; round += 1) {
			registration = (await rotateVault(vault, "master password one")).registration;
			vault = await unlockVault(registration, "master password one");
		}

		expect(registration.previousKeys).toHaveLength(8);
		expect(await decryptVaultObject(vault, old)).toEqual(plaintext);
		await expect(rotateVault(vault, "master password one")).rejects.toThrow("Finish re-encrypting");
	}, 60_000);

	test("rejects registrations that repeat or omit earlier keys", async () => {
		const original = await createVault("master password one");
		const rotated = (await rotateVault(await unlockVault(original.registration, "master password one"), "master password two")).registration;
		const entry = rotated.previousKeys![0]!;

		expect(() => parseVaultRegistration({ ...rotated, previousKeys: [entry, entry] })).toThrow("each earlier key once");
		expect(() => parseVaultRegistration({ ...rotated, previousKeys: [{ ...entry, keyId: rotated.keyId }] })).toThrow("each earlier key once");
		expect(() => parseVaultRegistration({ ...rotated, previousKeys: [] })).toThrow("1 to 8");
		expect(() => parseVaultRegistration({ ...rotated, previousKeys: [{ ...entry, extra: true }] })).toThrow("unknown property");
	});

	test("proves possession of the private key without revealing it", async () => {
		const created = await createVault("master password one");
		const other = await createVault("master password two");
		const vault = await unlockVault(created.registration, "master password one");
		const { challenge, secret } = await createKeyChallenge(created.registration, "account-1");

		expect(await answerKeyChallenge(vault, challenge, "account-1")).toBe(encodeBase64Url(secret));
		await expect(answerKeyChallenge(vault, challenge, "account-2")).rejects.toThrow();
		await expect(answerKeyChallenge(await unlockVault(other.registration, "master password two"), challenge, "account-1")).rejects.toThrow();
		expect(decodeBase64Url(await answerKeyChallenge(vault, challenge, "account-1"))).toHaveLength(32);
	});
});
