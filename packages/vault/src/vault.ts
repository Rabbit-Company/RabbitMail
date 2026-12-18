import {
	MAX_PREVIOUS_VAULT_KEYS,
	MAX_VAULT_PASSKEYS,
	type PasswordKdfParameters,
	type PasswordKeyEnvelope,
	type VaultRegistration,
	type WrappedKeyEnvelope,
} from "@rabbitmail/protocol";
import { decryptAead, encryptAead } from "./aead.ts";
import { PASSWORD_KDF_POLICY, RECOVERY_KEY_LENGTH, ROOT_KEY_LENGTH, VAULT_VERSION } from "./constants.ts";
import { decodeBase64Url, encodeBase64Url, erase, randomBytes } from "./encoding.ts";
import { VaultAuthenticationError } from "./errors.ts";
import { exportIngestionPrivateKey, generateIngestionKeyPair, importIngestionPrivateKey, openKey, sealKey, type IngestionPrivateKey } from "./key-wrap.ts";
import { keyChallengeAad, passkeyAad, previousKeyAad, privateKeyAad, recoveryKeyAad, rootKeyAad } from "./aad.ts";
import { derivePasswordKey } from "./kdf.ts";

export interface CreatedVault {
	recoveryCode: string;
	registration: VaultRegistration;
}

export interface UnlockedVault {
	keyId: string;
	privateIngestionKey: IngestionPrivateKey;
	previousKeys?: ReadonlyMap<string, IngestionPrivateKey>;
}

export interface CreatedStandardVault extends CreatedVault {
	vaultKey: string;
}

function createKdfParameters(): PasswordKdfParameters {
	return {
		...PASSWORD_KDF_POLICY,
		salt: encodeBase64Url(randomBytes(16)),
	};
}

async function wrapRootKeyWithPassword(rootKey: Uint8Array, keyId: string, password: string): Promise<PasswordKeyEnvelope> {
	const kdf = createKdfParameters();
	const wrappingKey = await derivePasswordKey(password, kdf);

	try {
		return {
			...(await encryptAead(rootKey, wrappingKey, rootKeyAad(keyId))),
			kdf,
		};
	} finally {
		erase(wrappingKey);
	}
}

async function unwrapRootKeyWithPassword(registration: VaultRegistration, password: string): Promise<Uint8Array> {
	const wrappingKey = await derivePasswordKey(password, registration.passwordWrappedRootKey.kdf);

	try {
		return await decryptAead(registration.passwordWrappedRootKey, wrappingKey, rootKeyAad(registration.keyId));
	} catch {
		throw new VaultAuthenticationError();
	} finally {
		erase(wrappingKey);
	}
}

export async function createVault(masterPassword: string, now = new Date()): Promise<CreatedVault> {
	const { vaultKey: _vaultKey, ...created } = await generateVault(masterPassword, now);
	return created;
}

export async function createStandardVault(now = new Date()): Promise<CreatedStandardVault> {
	const unusedPassword = randomBytes(32);

	try {
		return await generateVault(encodeBase64Url(unusedPassword), now);
	} finally {
		erase(unusedPassword);
	}
}

async function generateVault(masterPassword: string, now: Date, previous: Array<[string, IngestionPrivateKey]> = []): Promise<CreatedStandardVault> {
	const keyId = crypto.randomUUID();
	const rootKey = randomBytes(ROOT_KEY_LENGTH);
	const recoveryKey = randomBytes(RECOVERY_KEY_LENGTH);
	const keyPair = await generateIngestionKeyPair();

	try {
		const [passwordWrappedRootKey, recoveryWrappedRootKey, encryptedPrivateIngestionKey, previousKeys] = await Promise.all([
			wrapRootKeyWithPassword(rootKey, keyId, masterPassword),
			encryptAead(rootKey, recoveryKey, recoveryKeyAad(keyId)),
			encryptAead(keyPair.privateKey, rootKey, privateKeyAad(keyId)),
			Promise.all(
				previous.map(async ([previousKeyId, key]) => {
					const bytes = exportIngestionPrivateKey(key);

					try {
						return { keyId: previousKeyId, encryptedPrivateIngestionKey: await encryptAead(bytes, rootKey, previousKeyAad(keyId, previousKeyId)) };
					} finally {
						erase(bytes);
					}
				}),
			),
		]);

		return {
			vaultKey: encodeBase64Url(rootKey),
			recoveryCode: encodeBase64Url(recoveryKey),
			registration: {
				version: VAULT_VERSION,
				keyId,
				publicIngestionKey: encodeBase64Url(keyPair.publicKey),
				encryptedPrivateIngestionKey,
				passwordWrappedRootKey,
				recoveryWrappedRootKey,
				createdAt: now.toISOString(),
				...(previousKeys.length > 0 && { previousKeys }),
			},
		};
	} finally {
		erase(rootKey);
		erase(recoveryKey);
		erase(keyPair.privateKey);
	}
}

export async function unlockVault(registration: VaultRegistration, masterPassword: string): Promise<UnlockedVault> {
	const rootKey = await unwrapRootKeyWithPassword(registration, masterPassword);

	try {
		return await unlockWithRootKey(registration, rootKey);
	} finally {
		erase(rootKey);
	}
}

export async function exportVaultKey(registration: VaultRegistration, masterPassword: string): Promise<string> {
	const rootKey = await unwrapRootKeyWithPassword(registration, masterPassword);

	try {
		return encodeBase64Url(rootKey);
	} finally {
		erase(rootKey);
	}
}

export async function unlockVaultWithKey(registration: VaultRegistration, vaultKey: string): Promise<UnlockedVault> {
	let rootKey: Uint8Array;

	try {
		rootKey = decodeBase64Url(vaultKey);
	} catch {
		throw new VaultAuthenticationError();
	}

	try {
		if (rootKey.length !== ROOT_KEY_LENGTH) {
			throw new VaultAuthenticationError();
		}

		return await unlockWithRootKey(registration, rootKey);
	} finally {
		erase(rootKey);
	}
}

async function unlockPreviousKey(
	registration: VaultRegistration,
	rootKey: Uint8Array,
	keyId: string,
	envelope: VaultRegistration["encryptedPrivateIngestionKey"],
) {
	const bytes = await decryptAead(envelope, rootKey, previousKeyAad(registration.keyId, keyId));

	try {
		return [keyId, await importIngestionPrivateKey(bytes)] as const;
	} finally {
		erase(bytes);
	}
}

async function unlockWithRootKey(registration: VaultRegistration, rootKey: Uint8Array): Promise<UnlockedVault> {
	let privateKeyBytes: Uint8Array | undefined;

	try {
		privateKeyBytes = await decryptAead(registration.encryptedPrivateIngestionKey, rootKey, privateKeyAad(registration.keyId));
		const previous = await Promise.all(
			(registration.previousKeys ?? []).map((entry) => unlockPreviousKey(registration, rootKey, entry.keyId, entry.encryptedPrivateIngestionKey)),
		);

		return {
			keyId: registration.keyId,
			privateIngestionKey: await importIngestionPrivateKey(privateKeyBytes),
			...(previous.length > 0 && { previousKeys: new Map(previous) }),
		};
	} catch {
		throw new VaultAuthenticationError();
	} finally {
		if (privateKeyBytes) {
			erase(privateKeyBytes);
		}
	}
}

export async function setMasterPasswordWithKey(registration: VaultRegistration, vaultKey: string, newPassword: string): Promise<VaultRegistration> {
	await unlockVaultWithKey(registration, vaultKey);
	const rootKey = decodeBase64Url(vaultKey);

	try {
		return {
			...registration,
			passwordWrappedRootKey: await wrapRootKeyWithPassword(rootKey, registration.keyId, newPassword),
		};
	} finally {
		erase(rootKey);
	}
}

export async function changeMasterPassword(registration: VaultRegistration, currentPassword: string, newPassword: string): Promise<VaultRegistration> {
	const rootKey = await unwrapRootKeyWithPassword(registration, currentPassword);

	try {
		return {
			...registration,
			passwordWrappedRootKey: await wrapRootKeyWithPassword(rootKey, registration.keyId, newPassword),
		};
	} finally {
		erase(rootKey);
	}
}

export async function recoverVault(registration: VaultRegistration, recoveryCode: string, newPassword: string): Promise<VaultRegistration> {
	const recoveryKey = decodeBase64Url(recoveryCode);
	let rootKey: Uint8Array | undefined;

	try {
		rootKey = await decryptAead(registration.recoveryWrappedRootKey, recoveryKey, recoveryKeyAad(registration.keyId));

		return {
			...registration,
			passwordWrappedRootKey: await wrapRootKeyWithPassword(rootKey, registration.keyId, newPassword),
		};
	} catch {
		throw new VaultAuthenticationError();
	} finally {
		erase(recoveryKey);
		if (rootKey) {
			erase(rootKey);
		}
	}
}

export async function rotateVault(vault: UnlockedVault, masterPassword: string, now = new Date()): Promise<CreatedVault> {
	const previous: Array<[string, IngestionPrivateKey]> = [[vault.keyId, vault.privateIngestionKey], ...(vault.previousKeys ?? new Map())];

	if (previous.length > MAX_PREVIOUS_VAULT_KEYS) {
		throw new RangeError("Finish re-encrypting with the current key before replacing it again");
	}

	const { vaultKey: _vaultKey, ...created } = await generateVault(masterPassword, now, previous);
	return created;
}

export async function createKeyChallenge(registration: VaultRegistration, context: string): Promise<{ challenge: WrappedKeyEnvelope; secret: Uint8Array }> {
	const secret = randomBytes(32);
	return { challenge: await sealKey(decodeBase64Url(registration.publicIngestionKey), secret, keyChallengeAad(registration.keyId, context)), secret };
}

export async function answerKeyChallenge(vault: UnlockedVault, challenge: WrappedKeyEnvelope, context: string): Promise<string> {
	const secret = await openKey(vault.privateIngestionKey, challenge, keyChallengeAad(vault.keyId, context));

	try {
		return encodeBase64Url(secret);
	} finally {
		erase(secret);
	}
}

export interface PasskeyEnrollment {
	label: string;
	credentialId: string;
	salt: string;
	prfOutput: Uint8Array;
}

async function passkeyWrappingKey(prfOutput: Uint8Array, keyId: string, passkeyId: string): Promise<Uint8Array> {
	if (prfOutput.length < 32) {
		throw new VaultAuthenticationError();
	}

	const base = await crypto.subtle.importKey("raw", prfOutput.slice(), "HKDF", false, ["deriveBits"]);
	return new Uint8Array(
		await crypto.subtle.deriveBits(
			{
				name: "HKDF",
				hash: "SHA-256",
				salt: new TextEncoder().encode("rabbitmail/passkey/v1"),
				info: new TextEncoder().encode(`${keyId} ${passkeyId}`),
			},
			base,
			256,
		),
	);
}

export function newPasskeySalt(): string {
	return encodeBase64Url(randomBytes(32));
}

export async function addPasskey(
	registration: VaultRegistration,
	masterPassword: string,
	enrollment: PasskeyEnrollment,
	now = new Date(),
): Promise<VaultRegistration> {
	const existing = registration.passkeys ?? [];

	if (existing.length >= MAX_VAULT_PASSKEYS) {
		throw new RangeError(`A mailbox can have at most ${MAX_VAULT_PASSKEYS} passkeys`);
	}

	if (existing.some((passkey) => passkey.credentialId === enrollment.credentialId)) {
		throw new RangeError("This passkey is already added");
	}

	const rootKey = await unwrapRootKeyWithPassword(registration, masterPassword);
	const id = crypto.randomUUID();
	const wrappingKey = await passkeyWrappingKey(enrollment.prfOutput, registration.keyId, id);

	try {
		return {
			...registration,
			passkeys: [
				...existing,
				{
					id,
					label: enrollment.label,
					credentialId: enrollment.credentialId,
					salt: enrollment.salt,
					wrappedRootKey: await encryptAead(rootKey, wrappingKey, passkeyAad(registration.keyId, id)),
					createdAt: now.toISOString(),
				},
			],
		};
	} finally {
		erase(rootKey);
		erase(wrappingKey);
	}
}

export function removePasskey(registration: VaultRegistration, passkeyId: string): VaultRegistration {
	const { passkeys: current, ...rest } = registration;
	const passkeys = (current ?? []).filter((passkey) => passkey.id !== passkeyId);
	return passkeys.length > 0 ? { ...rest, passkeys } : rest;
}

export async function unlockVaultWithPasskey(registration: VaultRegistration, credentialId: string, prfOutput: Uint8Array): Promise<UnlockedVault> {
	const passkey = registration.passkeys?.find((entry) => entry.credentialId === credentialId);

	if (!passkey) {
		throw new VaultAuthenticationError();
	}

	const wrappingKey = await passkeyWrappingKey(prfOutput, registration.keyId, passkey.id);
	let rootKey: Uint8Array | undefined;

	try {
		rootKey = await decryptAead(passkey.wrappedRootKey, wrappingKey, passkeyAad(registration.keyId, passkey.id));
	} catch {
		throw new VaultAuthenticationError();
	} finally {
		erase(wrappingKey);
	}

	try {
		return await unlockWithRootKey(registration, rootKey);
	} finally {
		erase(rootKey);
	}
}
