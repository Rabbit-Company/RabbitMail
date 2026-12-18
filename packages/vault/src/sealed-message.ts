import { AES_GCM_NONCE_LENGTH, DATA_KEY_LENGTH, KEY_WRAP_ALGORITHM } from "./constants.ts";
import { decodeUtf8, encodeUtf8, erase, randomBytes, toArrayBuffer } from "./encoding.ts";
import { VaultIntegrityError } from "./errors.ts";
import { generateIngestionKeyPair, importIngestionPrivateKey, openKey, sealKey } from "./key-wrap.ts";

const MAGIC = encodeUtf8("RMS1");
const HEADER_LIMIT = 16 * 1024;

export interface SealingKeyPair {
	publicKey: Uint8Array;
	privateKey: Uint8Array;
}

export async function generateSealingKeyPair(): Promise<SealingKeyPair> {
	return await generateIngestionKeyPair();
}

async function aesKey(raw: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
	return await crypto.subtle.importKey("raw", toArrayBuffer(raw), { name: "AES-GCM", length: 256 }, false, [usage]);
}

function contextAad(context: string): Uint8Array {
	return encodeUtf8(`rabbitmail/sealed-message/v1:${context}`);
}

export async function sealMessage(publicKey: Uint8Array, plaintext: Uint8Array, context: string): Promise<Uint8Array> {
	const dataKey = randomBytes(DATA_KEY_LENGTH);
	const aad = contextAad(context);

	try {
		const wrapped = encodeUtf8(JSON.stringify(await sealKey(publicKey, dataKey, aad)));
		const nonce = randomBytes(AES_GCM_NONCE_LENGTH);
		const ciphertext = new Uint8Array(
			await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(aad), tagLength: 128 },
				await aesKey(dataKey, "encrypt"),
				toArrayBuffer(plaintext),
			),
		);
		const output = new Uint8Array(MAGIC.length + 2 + wrapped.length + nonce.length + ciphertext.length);
		let offset = 0;
		output.set(MAGIC, offset);
		offset += MAGIC.length;
		new DataView(output.buffer).setUint16(offset, wrapped.length, false);
		offset += 2;
		output.set(wrapped, offset);
		offset += wrapped.length;
		output.set(nonce, offset);
		offset += nonce.length;
		output.set(ciphertext, offset);
		return output;
	} finally {
		erase(dataKey);
	}
}

export async function openSealedMessage(privateKey: Uint8Array, sealed: Uint8Array, context: string): Promise<Uint8Array> {
	const view = new DataView(sealed.buffer, sealed.byteOffset, sealed.byteLength);

	if (sealed.length < MAGIC.length + 2 || MAGIC.some((byte, index) => sealed[index] !== byte)) {
		throw new VaultIntegrityError();
	}

	const headerLength = view.getUint16(MAGIC.length, false);
	const headerStart = MAGIC.length + 2;
	const nonceStart = headerStart + headerLength;

	if (headerLength > HEADER_LIMIT || sealed.length < nonceStart + AES_GCM_NONCE_LENGTH + 16) {
		throw new VaultIntegrityError();
	}

	let envelope: { algorithm: string; encapsulatedKey: string; ciphertext: string };

	try {
		envelope = JSON.parse(decodeUtf8(sealed.subarray(headerStart, nonceStart)));
	} catch {
		throw new VaultIntegrityError();
	}

	if (!envelope || envelope.algorithm !== KEY_WRAP_ALGORITHM || typeof envelope.encapsulatedKey !== "string" || typeof envelope.ciphertext !== "string") {
		throw new VaultIntegrityError();
	}

	const aad = contextAad(context);
	const key = await importIngestionPrivateKey(privateKey);
	let dataKey: Uint8Array | undefined;

	try {
		dataKey = await openKey(key, { algorithm: KEY_WRAP_ALGORITHM, encapsulatedKey: envelope.encapsulatedKey, ciphertext: envelope.ciphertext }, aad);
		const nonce = sealed.subarray(nonceStart, nonceStart + AES_GCM_NONCE_LENGTH);
		return new Uint8Array(
			await crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: toArrayBuffer(nonce), additionalData: toArrayBuffer(aad), tagLength: 128 },
				await aesKey(dataKey, "decrypt"),
				toArrayBuffer(sealed.subarray(nonceStart + AES_GCM_NONCE_LENGTH)),
			),
		);
	} catch (error) {
		if (error instanceof VaultIntegrityError) {
			throw error;
		}

		throw new VaultIntegrityError();
	} finally {
		if (dataKey) {
			erase(dataKey);
		}

		erase(key.mlKemSeed);
		erase(key.x448SecretKey);
	}
}
