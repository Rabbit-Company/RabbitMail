import type { EncryptedVaultObject, VaultObjectDescriptor, VaultRegistration } from "@rabbitmail/protocol";
import { parseEncryptedVaultObject } from "@rabbitmail/protocol";
import type { BlobStore } from "@rabbitmail/storage";
import { writeVaultObject, type VaultObjectHeader } from "@rabbitmail/vault";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function digest(value: string): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", encoder.encode(value));
	return Buffer.from(hash).toString("base64url");
}

export async function vaultObjectBlobKey(ownerId: string, descriptor: Pick<VaultObjectDescriptor, "accountId" | "purpose" | "objectId">): Promise<string> {
	const [owner, account, object] = await Promise.all([digest(ownerId), digest(descriptor.accountId), digest(`${descriptor.purpose}:${descriptor.objectId}`)]);

	return `vault/u-${owner}/a-${account}/${descriptor.purpose}/o-${object}.json`;
}

export class EncryptedMessageStore {
	readonly #blobs: BlobStore;

	constructor(blobs: BlobStore) {
		this.#blobs = blobs;
	}

	#key(ownerId: string, descriptor: VaultObjectDescriptor): Promise<string> {
		return vaultObjectBlobKey(ownerId, descriptor);
	}

	async put(ownerId: string, registration: VaultRegistration, descriptor: VaultObjectDescriptor, plaintext: Uint8Array): Promise<VaultObjectHeader> {
		const writer = await this.#blobs.writer(await this.#key(ownerId, descriptor));

		try {
			const header = await writeVaultObject(registration, descriptor, plaintext, (bytes) => writer.write(bytes));
			await writer.commit();
			return header;
		} catch (error) {
			await writer.abort().catch(() => undefined);
			throw error;
		}
	}

	async putEncrypted(ownerId: string, value: unknown): Promise<EncryptedVaultObject> {
		const encrypted = parseEncryptedVaultObject(value);
		const serialized = encoder.encode(JSON.stringify(encrypted));
		await this.#blobs.put(await this.#key(ownerId, encrypted.descriptor), serialized);
		return encrypted;
	}

	async get(ownerId: string, descriptor: VaultObjectDescriptor): Promise<EncryptedVaultObject> {
		const serialized = await this.#blobs.get(await this.#key(ownerId, descriptor));
		return parseEncryptedVaultObject(JSON.parse(decoder.decode(serialized)));
	}

	async delete(ownerId: string, descriptor: VaultObjectDescriptor): Promise<void> {
		await this.#blobs.delete(await this.#key(ownerId, descriptor));
	}
}
