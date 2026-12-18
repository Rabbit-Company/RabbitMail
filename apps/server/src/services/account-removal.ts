import type { BlobStore } from "@rabbitmail/storage";
import type { AccountRepository } from "../database/account-repository.ts";
import type { OutboundQueueRepository } from "../database/outbound-queue-repository.ts";
import type { SessionRepository } from "../database/session-repository.ts";
import type { VaultObjectRepository } from "../database/vault-object-repository.ts";
import type { EncryptedMessageStore } from "./encrypted-message-store.ts";
import { outboundBlobKey } from "./outbound-mail.ts";

export interface AccountRemover {
	remove(accountId: string): Promise<boolean>;
}

export class AccountRemoval implements AccountRemover {
	readonly #accounts: AccountRepository;
	readonly #sessions: SessionRepository;
	readonly #objects: VaultObjectRepository;
	readonly #messages: EncryptedMessageStore;
	readonly #queue: OutboundQueueRepository;
	readonly #blobs: BlobStore;
	readonly #scheduled: { removeAccount(accountId: string): Promise<void> } | undefined;

	constructor(
		accounts: AccountRepository,
		sessions: SessionRepository,
		objects: VaultObjectRepository,
		messages: EncryptedMessageStore,
		queue: OutboundQueueRepository,
		blobs: BlobStore,
		scheduled?: { removeAccount(accountId: string): Promise<void> },
	) {
		this.#accounts = accounts;
		this.#sessions = sessions;
		this.#objects = objects;
		this.#messages = messages;
		this.#queue = queue;
		this.#blobs = blobs;
		this.#scheduled = scheduled;
	}

	async remove(accountId: string): Promise<boolean> {
		if (!(await this.#accounts.findById(accountId))) {
			return false;
		}

		await this.#accounts.setEnabled(accountId, false);
		await this.#sessions.deleteForAccount(accountId);

		for (;;) {
			const records = await this.#objects.list(accountId, 100);

			if (records.length === 0) {
				break;
			}

			for (const record of records) {
				await this.#messages.delete(accountId, record.descriptor);
				await this.#objects.delete(accountId, record.id);
			}
		}

		for (const id of await this.#queue.messageIdsForAccount(accountId)) {
			await this.#blobs.delete(outboundBlobKey(id));
		}

		await this.#scheduled?.removeAccount(accountId);
		await this.#accounts.delete(accountId);
		return true;
	}
}
