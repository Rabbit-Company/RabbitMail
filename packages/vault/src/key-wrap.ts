import MlKem from "@rabbit-company/ml-kem";
import { X448 } from "@rabbit-company/curve448";
import type { WrappedKeyEnvelope } from "@rabbitmail/protocol";
import { KEY_WRAP_ALGORITHM } from "./constants.ts";
import { decodeBase64Url, encodeBase64Url, encodeUtf8, erase, toArrayBuffer } from "./encoding.ts";

const mlKem = MlKem.ML_KEM_1024;
const ML_KEM_SEED_LENGTH = MlKem.SECRET_KEY_LENGTH;
const ML_KEM_PUBLIC_KEY_LENGTH = mlKem.PUBLIC_KEY_LENGTH;
const ML_KEM_CIPHERTEXT_LENGTH = mlKem.CIPHERTEXT_LENGTH;
const X448_KEY_LENGTH = X448.PUBLIC_KEY_LENGTH;
const PUBLIC_KEY_LENGTH = ML_KEM_PUBLIC_KEY_LENGTH + X448_KEY_LENGTH;
const PRIVATE_KEY_LENGTH = ML_KEM_SEED_LENGTH + X448.SECRET_KEY_LENGTH;
const ENCAPSULATED_KEY_LENGTH = X448_KEY_LENGTH + ML_KEM_CIPHERTEXT_LENGTH;
const COMBINER_SALT = encodeUtf8("rabbitmail/x448-mlkem1024/v1");
const COMBINER_INFO = encodeUtf8("rabbitmail key wrap");
const WRAP_KEY_LENGTH = 32;
const WRAP_NONCE_LENGTH = 12;

export interface IngestionKeyPair {
	publicKey: Uint8Array;
	privateKey: Uint8Array;
}

export interface IngestionPrivateKey {
	mlKemSeed: Uint8Array;
	x448SecretKey: Uint8Array;
	x448PublicKey: Uint8Array;
}

function concat(...parts: Uint8Array[]): Uint8Array {
	const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;

	for (const part of parts) {
		result.set(part, offset);
		offset += part.length;
	}

	return result;
}

export async function generateIngestionKeyPair(): Promise<IngestionKeyPair> {
	const [mlKemPair, x448Pair] = await Promise.all([mlKem.generateKeyPair(), X448.generateKeyPair()]);

	try {
		return {
			publicKey: concat(mlKemPair.publicKey, x448Pair.publicKey),
			privateKey: concat(mlKemPair.secretKey, x448Pair.secretKey),
		};
	} finally {
		erase(mlKemPair.secretKey);
		erase(x448Pair.secretKey);
	}
}

export async function importIngestionPrivateKey(value: Uint8Array): Promise<IngestionPrivateKey> {
	if (value.length !== PRIVATE_KEY_LENGTH) {
		throw new TypeError("Invalid ingestion private key length");
	}

	const mlKemSeed = value.slice(0, ML_KEM_SEED_LENGTH);
	const x448SecretKey = value.slice(ML_KEM_SEED_LENGTH);

	return {
		mlKemSeed,
		x448SecretKey,
		x448PublicKey: await X448.publicKey(x448SecretKey),
	};
}

export function exportIngestionPrivateKey(key: IngestionPrivateKey): Uint8Array {
	return concat(key.mlKemSeed, key.x448SecretKey);
}

async function deriveWrapKey(
	mlKemSecret: Uint8Array,
	x448Secret: Uint8Array,
	x448Ephemeral: Uint8Array,
	x448Recipient: Uint8Array,
	mlKemCiphertext: Uint8Array,
): Promise<{ key: CryptoKey; nonce: Uint8Array }> {
	const inputKeyMaterial = concat(mlKemSecret, x448Secret, x448Ephemeral, x448Recipient, mlKemCiphertext);

	try {
		const baseKey = await crypto.subtle.importKey("raw", toArrayBuffer(inputKeyMaterial), "HKDF", false, ["deriveBits"]);
		const derived = new Uint8Array(
			await crypto.subtle.deriveBits(
				{
					name: "HKDF",
					hash: "SHA-512",
					salt: toArrayBuffer(COMBINER_SALT),
					info: toArrayBuffer(COMBINER_INFO),
				},
				baseKey,
				(WRAP_KEY_LENGTH + WRAP_NONCE_LENGTH) * 8,
			),
		);

		try {
			const key = await crypto.subtle.importKey("raw", toArrayBuffer(derived.subarray(0, WRAP_KEY_LENGTH)), { name: "AES-GCM", length: 256 }, false, [
				"encrypt",
				"decrypt",
			]);

			return { key, nonce: derived.slice(WRAP_KEY_LENGTH) };
		} finally {
			erase(derived);
		}
	} finally {
		erase(inputKeyMaterial);
	}
}

export async function sealKey(publicKey: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<WrappedKeyEnvelope> {
	if (publicKey.length !== PUBLIC_KEY_LENGTH) {
		throw new TypeError("Invalid ingestion public key length");
	}

	const mlKemPublicKey = publicKey.subarray(0, ML_KEM_PUBLIC_KEY_LENGTH);
	const x448Recipient = publicKey.subarray(ML_KEM_PUBLIC_KEY_LENGTH);
	const ephemeral = await X448.generateKeyPair();
	let x448Secret: Uint8Array | undefined;
	let mlKemSecret: Uint8Array | undefined;

	try {
		const encapsulation = await mlKem.encapsulate(mlKemPublicKey);
		mlKemSecret = encapsulation.sharedSecret;
		x448Secret = await X448.sharedSecret(ephemeral.secretKey, x448Recipient);
		const { key, nonce } = await deriveWrapKey(mlKemSecret, x448Secret, ephemeral.publicKey, x448Recipient, encapsulation.ciphertext);
		const ciphertext = await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(aad), tagLength: 128 },
			key,
			toArrayBuffer(plaintext),
		);

		return {
			algorithm: KEY_WRAP_ALGORITHM,
			encapsulatedKey: encodeBase64Url(concat(ephemeral.publicKey, encapsulation.ciphertext)),
			ciphertext: encodeBase64Url(new Uint8Array(ciphertext)),
		};
	} finally {
		erase(ephemeral.secretKey);
		if (x448Secret) {
			erase(x448Secret);
		}
		if (mlKemSecret) {
			erase(mlKemSecret);
		}
	}
}

export async function openKey(privateKey: IngestionPrivateKey, envelope: WrappedKeyEnvelope, aad: Uint8Array): Promise<Uint8Array> {
	if (envelope.algorithm !== KEY_WRAP_ALGORITHM) {
		throw new TypeError("Unsupported key wrapping algorithm");
	}

	const encapsulated = decodeBase64Url(envelope.encapsulatedKey);

	if (encapsulated.length !== ENCAPSULATED_KEY_LENGTH) {
		throw new TypeError("Invalid encapsulated key length");
	}

	const x448Ephemeral = encapsulated.subarray(0, X448_KEY_LENGTH);
	const mlKemCiphertext = encapsulated.subarray(X448_KEY_LENGTH);
	let x448Secret: Uint8Array | undefined;
	let mlKemSecret: Uint8Array | undefined;

	try {
		mlKemSecret = await mlKem.decapsulate(mlKemCiphertext, privateKey.mlKemSeed);
		x448Secret = await X448.sharedSecret(privateKey.x448SecretKey, x448Ephemeral);
		const { key, nonce } = await deriveWrapKey(mlKemSecret, x448Secret, x448Ephemeral, privateKey.x448PublicKey, mlKemCiphertext);
		const plaintext = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(aad), tagLength: 128 },
			key,
			toArrayBuffer(decodeBase64Url(envelope.ciphertext)),
		);

		return new Uint8Array(plaintext);
	} finally {
		if (x448Secret) {
			erase(x448Secret);
		}
		if (mlKemSecret) {
			erase(mlKemSecret);
		}
	}
}
