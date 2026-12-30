import type { BinaryEnvelope, PasswordKdfParameters } from "@rabbitmail/protocol";
import { decryptAead, encryptAead } from "./aead.ts";
import { PASSWORD_KDF_POLICY } from "./constants.ts";
import { encodeBase64Url, encodeUtf8, randomBytes } from "./encoding.ts";
import { VaultAuthenticationError } from "./errors.ts";
import { derivePasswordKey } from "./kdf.ts";

export const PASSPHRASE_KEY_LENGTH = 32;

export interface PassphraseEnvelope {
	version: 1;
	kdf: PasswordKdfParameters;
	payload: BinaryEnvelope;
}

function aad(purpose: string, kdf: PasswordKdfParameters): Uint8Array {
	return encodeUtf8(
		JSON.stringify(["rabbitmail passphrase v1", purpose, kdf.algorithm, kdf.iterations, kdf.memoryExponent, kdf.parallelism, kdf.outputLength, kdf.salt]),
	);
}

function checkedKdf(kdf: PasswordKdfParameters): PasswordKdfParameters {
	const whole = (value: unknown, minimum: number, maximum: number) => Number.isInteger(value) && (value as number) >= minimum && (value as number) <= maximum;

	if (
		kdf?.algorithm !== "Argon2id" ||
		kdf.outputLength !== PASSPHRASE_KEY_LENGTH ||
		typeof kdf.salt !== "string" ||
		!/^[A-Za-z0-9_-]{16,64}$/u.test(kdf.salt) ||
		!whole(kdf.iterations, 1, 10) ||
		!whole(kdf.memoryExponent, 16, 20) ||
		!whole(kdf.parallelism, 1, 4)
	) {
		throw new TypeError("Unsupported passphrase derivation parameters");
	}

	return kdf;
}

export function passphraseKdf(): PasswordKdfParameters {
	return { ...PASSWORD_KDF_POLICY, salt: encodeBase64Url(randomBytes(16)) };
}

export function isPassphraseEnvelope(value: unknown): value is PassphraseEnvelope {
	const envelope = value as Partial<PassphraseEnvelope> | null;

	if (
		typeof envelope !== "object" ||
		envelope === null ||
		envelope.version !== 1 ||
		typeof envelope.kdf !== "object" ||
		envelope.kdf === null ||
		typeof envelope.payload !== "object" ||
		envelope.payload === null ||
		typeof envelope.payload.nonce !== "string" ||
		typeof envelope.payload.ciphertext !== "string"
	) {
		return false;
	}

	try {
		checkedKdf(envelope.kdf);
		return true;
	} catch {
		return false;
	}
}

export async function derivePassphraseKey(passphrase: string, kdf: PasswordKdfParameters): Promise<Uint8Array> {
	return derivePasswordKey(passphrase, checkedKdf(kdf));
}

export async function sealWithPassphraseKey(plaintext: Uint8Array, key: Uint8Array, kdf: PasswordKdfParameters, purpose: string): Promise<PassphraseEnvelope> {
	if (key.length !== PASSPHRASE_KEY_LENGTH) {
		throw new TypeError("The passphrase key is invalid");
	}

	const checked = checkedKdf(kdf);
	return { version: 1, kdf: checked, payload: await encryptAead(plaintext, key, aad(purpose, checked)) };
}

export async function openWithPassphraseKey(envelope: PassphraseEnvelope, key: Uint8Array, purpose: string): Promise<Uint8Array> {
	if (envelope.version !== 1) {
		throw new TypeError("Unsupported passphrase envelope version");
	}

	if (key.length !== PASSPHRASE_KEY_LENGTH) {
		throw new VaultAuthenticationError();
	}

	try {
		return await decryptAead(envelope.payload, key, aad(purpose, checkedKdf(envelope.kdf)));
	} catch {
		throw new VaultAuthenticationError();
	}
}
