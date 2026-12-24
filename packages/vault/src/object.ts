import type { ChunkedPayloadEnvelope, EncryptedVaultObject, VaultObjectDescriptor, VaultRegistration } from "@rabbitmail/protocol";
import { decryptAead, encryptAead } from "./aead.ts";
import { chunkAad, objectAad } from "./aad.ts";
import { AES_GCM_NONCE_LENGTH, DATA_KEY_LENGTH, MAX_PAYLOAD_CHUNKS, PAYLOAD_CHUNK_SIZE, VAULT_VERSION } from "./constants.ts";
import { decodeBase64Url, erase, randomBytes } from "./encoding.ts";
import { VaultIntegrityError } from "./errors.ts";
import { openKey, sealKey } from "./key-wrap.ts";
import type { UnlockedVault } from "./vault.ts";

export async function encryptVaultObject(
	registration: VaultRegistration,
	descriptor: VaultObjectDescriptor,
	plaintext: Uint8Array,
): Promise<EncryptedVaultObject> {
	const dataKey = randomBytes(DATA_KEY_LENGTH);
	const aad = objectAad(registration.keyId, descriptor);
	const totalChunks = Math.max(1, Math.ceil(plaintext.length / PAYLOAD_CHUNK_SIZE));

	if (totalChunks > MAX_PAYLOAD_CHUNKS) {
		erase(dataKey);
		throw new RangeError("Vault object exceeds the supported chunk count");
	}

	try {
		const noncePrefix = randomBytes(AES_GCM_NONCE_LENGTH - 4);
		const chunks = await Promise.all(
			Array.from({ length: totalChunks }, async (_, index) => {
				const start = index * PAYLOAD_CHUNK_SIZE;
				const end = Math.min(start + PAYLOAD_CHUNK_SIZE, plaintext.length);
				const nonce = new Uint8Array(AES_GCM_NONCE_LENGTH);
				nonce.set(noncePrefix);
				new DataView(nonce.buffer).setUint32(AES_GCM_NONCE_LENGTH - 4, index, false);
				const encrypted = await encryptAead(
					plaintext.subarray(start, end),
					dataKey,
					chunkAad(aad, index, totalChunks, PAYLOAD_CHUNK_SIZE, plaintext.length),
					nonce,
				);

				return {
					index,
					nonce: encrypted.nonce,
					ciphertext: encrypted.ciphertext,
				};
			}),
		);
		const wrappedDataKey = await sealKey(decodeBase64Url(registration.publicIngestionKey), dataKey, aad);

		return {
			version: VAULT_VERSION,
			keyId: registration.keyId,
			descriptor,
			wrappedDataKey,
			payload: {
				algorithm: "AES-256-GCM-CHUNKED",
				chunkSize: PAYLOAD_CHUNK_SIZE,
				plaintextSize: plaintext.length,
				chunks,
			},
		};
	} finally {
		erase(dataKey);
	}
}

export interface VaultObjectHeader extends Omit<EncryptedVaultObject, "payload"> {
	payload: Omit<ChunkedPayloadEnvelope, "chunks">;
}

export async function writeVaultObject(
	registration: VaultRegistration,
	descriptor: VaultObjectDescriptor,
	plaintext: Uint8Array,
	write: (bytes: Uint8Array) => Promise<void>,
): Promise<VaultObjectHeader> {
	const totalChunks = Math.max(1, Math.ceil(plaintext.length / PAYLOAD_CHUNK_SIZE));

	if (totalChunks > MAX_PAYLOAD_CHUNKS) {
		throw new RangeError("Vault object exceeds the supported chunk count");
	}

	const dataKey = randomBytes(DATA_KEY_LENGTH);
	const encoder = new TextEncoder();

	try {
		const aad = objectAad(registration.keyId, descriptor);
		const header: VaultObjectHeader = {
			version: VAULT_VERSION,
			keyId: registration.keyId,
			descriptor,
			wrappedDataKey: await sealKey(decodeBase64Url(registration.publicIngestionKey), dataKey, aad),
			payload: { algorithm: "AES-256-GCM-CHUNKED", chunkSize: PAYLOAD_CHUNK_SIZE, plaintextSize: plaintext.length },
		};
		const opening = JSON.stringify({ ...header, payload: { ...header.payload, chunks: [] } });

		if (!opening.endsWith("[]}}")) {
			throw new Error("Vault object header could not be serialized");
		}

		await write(encoder.encode(opening.slice(0, -3)));
		const noncePrefix = randomBytes(AES_GCM_NONCE_LENGTH - 4);

		for (let index = 0; index < totalChunks; index += 1) {
			const start = index * PAYLOAD_CHUNK_SIZE;
			const nonce = new Uint8Array(AES_GCM_NONCE_LENGTH);
			nonce.set(noncePrefix);
			new DataView(nonce.buffer).setUint32(AES_GCM_NONCE_LENGTH - 4, index, false);
			const encrypted = await encryptAead(
				plaintext.subarray(start, Math.min(start + PAYLOAD_CHUNK_SIZE, plaintext.length)),
				dataKey,
				chunkAad(aad, index, totalChunks, PAYLOAD_CHUNK_SIZE, plaintext.length),
				nonce,
			);
			await write(encoder.encode(`${index > 0 ? "," : ""}{"index":${index},"nonce":"${encrypted.nonce}","ciphertext":"${encrypted.ciphertext}"}`));
		}

		await write(encoder.encode("]}}"));
		return header;
	} finally {
		erase(dataKey);
	}
}

export async function decryptVaultObject(vault: UnlockedVault, object: EncryptedVaultObject): Promise<Uint8Array> {
	const privateKey = object.keyId === vault.keyId ? vault.privateIngestionKey : vault.previousKeys?.get(object.keyId);

	if (object.version !== VAULT_VERSION || !privateKey) {
		throw new VaultIntegrityError();
	}

	const aad = objectAad(object.keyId, object.descriptor);
	let dataKey: Uint8Array | undefined;

	try {
		const { payload } = object;

		if (
			payload.algorithm !== "AES-256-GCM-CHUNKED" ||
			payload.chunkSize !== PAYLOAD_CHUNK_SIZE ||
			!Number.isSafeInteger(payload.plaintextSize) ||
			payload.plaintextSize < 0
		) {
			throw new VaultIntegrityError();
		}

		const expectedChunks = Math.max(1, Math.ceil(payload.plaintextSize / payload.chunkSize));

		if (expectedChunks > MAX_PAYLOAD_CHUNKS || payload.chunks.length !== expectedChunks || payload.chunks.some((chunk, index) => chunk.index !== index)) {
			throw new VaultIntegrityError();
		}

		dataKey = await openKey(privateKey, object.wrappedDataKey, aad);
		const plaintext = new Uint8Array(payload.plaintextSize);
		let offset = 0;

		for (const chunk of payload.chunks) {
			const decrypted = await decryptAead(
				{
					algorithm: "AES-256-GCM",
					nonce: chunk.nonce,
					ciphertext: chunk.ciphertext,
				},
				dataKey,
				chunkAad(aad, chunk.index, expectedChunks, payload.chunkSize, payload.plaintextSize),
			);
			const expectedLength = Math.min(payload.chunkSize, payload.plaintextSize - offset);

			if (decrypted.length !== expectedLength) {
				erase(decrypted);
				throw new VaultIntegrityError();
			}

			plaintext.set(decrypted, offset);
			offset += decrypted.length;
			erase(decrypted);
		}

		if (offset !== payload.plaintextSize) {
			throw new VaultIntegrityError();
		}

		return plaintext;
	} catch {
		throw new VaultIntegrityError();
	} finally {
		if (dataKey) {
			erase(dataKey);
		}
	}
}
