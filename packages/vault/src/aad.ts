import type { VaultObjectDescriptor } from "@rabbitmail/protocol";
import { encodeBase64Url, encodeUtf8 } from "./encoding.ts";

export function rootKeyAad(keyId: string): Uint8Array {
	return encodeUtf8(JSON.stringify(["rabbitmail", "vault-root", 1, keyId]));
}

export function recoveryKeyAad(keyId: string): Uint8Array {
	return encodeUtf8(JSON.stringify(["rabbitmail", "vault-recovery", 1, keyId]));
}

export function privateKeyAad(keyId: string): Uint8Array {
	return encodeUtf8(JSON.stringify(["rabbitmail", "vault-private-key", 1, keyId]));
}

export function previousKeyAad(keyId: string, previousKeyId: string): Uint8Array {
	return encodeUtf8(JSON.stringify(["rabbitmail", "vault-previous-key", 1, keyId, previousKeyId]));
}

export function passkeyAad(keyId: string, passkeyId: string): Uint8Array {
	return encodeUtf8(JSON.stringify(["rabbitmail", "vault-passkey", 1, keyId, passkeyId]));
}

export function keyChallengeAad(keyId: string, context: string): Uint8Array {
	return encodeUtf8(JSON.stringify(["rabbitmail", "vault-key-challenge", 1, keyId, context]));
}

export function objectAad(keyId: string, descriptor: VaultObjectDescriptor): Uint8Array {
	return encodeUtf8(JSON.stringify(["rabbitmail", "vault-object", 1, keyId, descriptor.accountId, descriptor.objectId, descriptor.purpose]));
}

export function chunkAad(objectMetadata: Uint8Array, index: number, totalChunks: number, chunkSize: number, plaintextSize: number): Uint8Array {
	return encodeUtf8(JSON.stringify(["rabbitmail", "vault-object-chunk", 1, encodeBase64Url(objectMetadata), index, totalChunks, chunkSize, plaintextSize]));
}
