import { encodeLocalStoredMailMessage, type VaultObjectDescriptor, type VaultRegistration } from "@rabbitmail/protocol";
import type { VaultObjectRepository } from "../database/vault-object-repository.ts";
import type { EncryptedMessageStore } from "./encrypted-message-store.ts";
import type { StorageQuotaPolicy } from "./quota-service.ts";
import { encryptedMailSummary } from "../mail/mail-summary.ts";

export interface SentMessageArchive {
	archive(ownerId: string, registration: VaultRegistration, mailAccountId: string, raw: Uint8Array, sentAt: string): Promise<void>;
}

export class EncryptedSentMessageArchive implements SentMessageArchive {
	readonly #objects: VaultObjectRepository;
	readonly #messages: EncryptedMessageStore;
	readonly #quota: StorageQuotaPolicy | undefined;

	constructor(objects: VaultObjectRepository, messages: EncryptedMessageStore, quota?: StorageQuotaPolicy) {
		this.#objects = objects;
		this.#messages = messages;
		this.#quota = quota;
	}

	async archive(ownerId: string, registration: VaultRegistration, mailAccountId: string, raw: Uint8Array, sentAt: string): Promise<void> {
		const date = new Date(sentAt);

		if (!Number.isFinite(date.getTime())) {
			throw new TypeError("Sent message date is invalid");
		}

		const descriptor: VaultObjectDescriptor = {
			accountId: mailAccountId,
			objectId: `smtp:${crypto.randomUUID()}`,
			purpose: "message",
		};
		const plaintext = encodeLocalStoredMailMessage(
			{
				mailbox: "Sent",
				uidValidity: "0",
				uid: Math.max(1, date.getTime()),
				flags: ["\\Seen"],
				internalDate: date.toISOString(),
			},
			raw,
		);

		try {
			const reservation = this.#quota ? await this.#quota.reserveStorage(ownerId, plaintext.byteLength) : undefined;

			try {
				const encrypted = await this.#messages.put(ownerId, registration, descriptor, plaintext);
				await this.#objects.save(ownerId, encrypted, undefined, await encryptedMailSummary(registration, descriptor, plaintext));
				await reservation?.complete();
			} catch (error) {
				await reservation?.cancel().catch(() => undefined);
				throw error;
			}
		} finally {
			plaintext.fill(0);
		}
	}
}
