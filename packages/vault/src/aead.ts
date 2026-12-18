import type { BinaryEnvelope } from "@rabbitmail/protocol";
import { AES_GCM_NONCE_LENGTH } from "./constants.ts";
import { decodeBase64Url, encodeBase64Url, randomBytes, toArrayBuffer } from "./encoding.ts";

async function importKey(key: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", toArrayBuffer(key), { name: "AES-GCM", length: 256 }, false, [usage]);
}

export async function encryptAead(plaintext: Uint8Array, key: Uint8Array, aad: Uint8Array, nonce = randomBytes(AES_GCM_NONCE_LENGTH)): Promise<BinaryEnvelope> {
	if (nonce.length !== AES_GCM_NONCE_LENGTH) {
		throw new TypeError("Invalid AES-GCM nonce length");
	}

	const cryptoKey = await importKey(key, "encrypt");
	const ciphertext = await crypto.subtle.encrypt(
		{
			name: "AES-GCM",
			iv: toArrayBuffer(nonce),
			additionalData: toArrayBuffer(aad),
			tagLength: 128,
		},
		cryptoKey,
		toArrayBuffer(plaintext),
	);

	return {
		algorithm: "AES-256-GCM",
		nonce: encodeBase64Url(nonce),
		ciphertext: encodeBase64Url(new Uint8Array(ciphertext)),
	};
}

export async function decryptAead(envelope: BinaryEnvelope, key: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
	if (envelope.algorithm !== "AES-256-GCM") {
		throw new TypeError("Unsupported vault encryption algorithm");
	}

	const cryptoKey = await importKey(key, "decrypt");
	const plaintext = await crypto.subtle.decrypt(
		{
			name: "AES-GCM",
			iv: toArrayBuffer(decodeBase64Url(envelope.nonce)),
			additionalData: toArrayBuffer(aad),
			tagLength: 128,
		},
		cryptoKey,
		toArrayBuffer(decodeBase64Url(envelope.ciphertext)),
	);

	return new Uint8Array(plaintext);
}
