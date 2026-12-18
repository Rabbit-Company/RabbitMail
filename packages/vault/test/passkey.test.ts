import { describe, expect, test } from "bun:test";
import { parseVaultRegistration } from "@rabbitmail/protocol";
import {
	addPasskey,
	changeMasterPassword,
	createVault,
	decryptVaultObject,
	encryptVaultObject,
	newPasskeySalt,
	removePasskey,
	rotateVault,
	unlockVault,
	unlockVaultWithPasskey,
	VaultAuthenticationError,
} from "../src/index.ts";
import { encodeBase64Url, randomBytes } from "../src/encoding.ts";

const password = "master password for passkeys";

function enrollment(label = "Laptop") {
	return { label, credentialId: encodeBase64Url(randomBytes(32)), salt: newPasskeySalt(), prfOutput: randomBytes(32) };
}

describe("passkey unlock", () => {
	test("opens the vault with the passkey secret and nothing else", async () => {
		const created = await createVault(password);
		const laptop = enrollment();
		const phone = enrollment("Phone");
		let registration = await addPasskey(created.registration, password, laptop);
		registration = parseVaultRegistration(JSON.parse(JSON.stringify(await addPasskey(registration, password, phone))));
		const object = await encryptVaultObject(registration, { accountId: "native:a", objectId: "m", purpose: "message" }, new Uint8Array([7, 8, 9]));

		expect(registration.passkeys?.map((passkey) => passkey.label)).toEqual(["Laptop", "Phone"]);
		expect(JSON.stringify(registration)).not.toContain(encodeBase64Url(laptop.prfOutput));
		expect(await decryptVaultObject(await unlockVaultWithPasskey(registration, laptop.credentialId, laptop.prfOutput), object)).toEqual(
			new Uint8Array([7, 8, 9]),
		);
		expect((await unlockVaultWithPasskey(registration, phone.credentialId, phone.prfOutput)).keyId).toBe(registration.keyId);

		await expect(unlockVaultWithPasskey(registration, laptop.credentialId, phone.prfOutput)).rejects.toBeInstanceOf(VaultAuthenticationError);
		await expect(unlockVaultWithPasskey(registration, "unknown", laptop.prfOutput)).rejects.toBeInstanceOf(VaultAuthenticationError);
		await expect(unlockVaultWithPasskey(registration, laptop.credentialId, laptop.prfOutput.subarray(0, 16))).rejects.toBeInstanceOf(VaultAuthenticationError);
		await expect(addPasskey(registration, "wrong master password", enrollment())).rejects.toBeInstanceOf(VaultAuthenticationError);
		await expect(addPasskey(registration, password, laptop)).rejects.toThrow("already added");

		const withoutLaptop = removePasskey(registration, registration.passkeys![0]!.id);
		await expect(unlockVaultWithPasskey(withoutLaptop, laptop.credentialId, laptop.prfOutput)).rejects.toBeInstanceOf(VaultAuthenticationError);
		expect(removePasskey(withoutLaptop, withoutLaptop.passkeys![0]!.id).passkeys).toBeUndefined();
	});

	test("survives a master password change but not a key replacement", async () => {
		const created = await createVault(password);
		const laptop = enrollment();
		const registration = await addPasskey(created.registration, password, laptop);

		const changed = await changeMasterPassword(registration, password, "another master password");
		expect((await unlockVaultWithPasskey(changed, laptop.credentialId, laptop.prfOutput)).keyId).toBe(registration.keyId);

		const rotated = (await rotateVault(await unlockVault(changed, "another master password"), "another master password")).registration;
		expect(rotated.passkeys).toBeUndefined();
		await expect(unlockVaultWithPasskey({ ...rotated, passkeys: registration.passkeys! }, laptop.credentialId, laptop.prfOutput)).rejects.toBeInstanceOf(
			VaultAuthenticationError,
		);
	});

	test("rejects malformed passkey entries", async () => {
		const registration = await addPasskey((await createVault(password)).registration, password, enrollment());
		const entry = registration.passkeys![0]!;

		expect(() => parseVaultRegistration({ ...registration, passkeys: [entry, entry] })).toThrow("each passkey once");
		expect(() => parseVaultRegistration({ ...registration, passkeys: [] })).toThrow("1 to 10");
		expect(() => parseVaultRegistration({ ...registration, passkeys: [{ ...entry, label: "" }] })).toThrow();
		expect(() => parseVaultRegistration({ ...registration, passkeys: [{ ...entry, salt: "short" }] })).toThrow();
	});
});
