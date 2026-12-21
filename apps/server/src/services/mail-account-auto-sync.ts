import type { VaultRegistration } from "@rabbitmail/protocol";
import type { DueMailAccount, MailAccountWithCredentials } from "../database/mail-account-repository.ts";
import type { NewMailNotifier } from "./push-notifier.ts";
import { mailConnectionMessage } from "../mail/connection-errors.ts";
import { MailSyncRunningError, type MailSyncResult, type MailSyncService } from "./mail-synchronizer.ts";

export interface AutoSyncAccounts {
	dueForSync(now?: Date): Promise<DueMailAccount[]>;
	withCredentials(ownerId: string, id: string): Promise<MailAccountWithCredentials | null>;
	recordSync(ownerId: string, id: string, error: string | null, now?: Date): Promise<void>;
}

export interface AutoSyncOwner {
	enabled: boolean;
	email: string;
	vaultRegistration: VaultRegistration;
}

export interface MailAccountAutoSyncOptions {
	accounts: AutoSyncAccounts;
	synchronizer: MailSyncService;
	owner: (ownerId: string) => Promise<AutoSyncOwner | null>;
	maxBatches?: number;
	notifier?: NewMailNotifier;
	log?: (message: string) => void;
}

const DEFAULT_MAX_BATCHES = 10;

export class MailAccountAutoSync {
	readonly #options: MailAccountAutoSyncOptions;
	#running = false;

	constructor(options: MailAccountAutoSyncOptions) {
		this.#options = options;
	}

	async runDue(now = new Date()): Promise<number> {
		if (this.#running) {
			return 0;
		}

		this.#running = true;

		try {
			let synced = 0;

			for (const due of await this.#options.accounts.dueForSync(now)) {
				if (await this.#syncOne(due)) {
					synced += 1;
				}
			}

			return synced;
		} finally {
			this.#running = false;
		}
	}

	async #syncOne(due: DueMailAccount): Promise<boolean> {
		const { accounts, synchronizer } = this.#options;
		const owner = await this.#options.owner(due.ownerId);

		if (!owner?.enabled) {
			return false;
		}

		const stored = await accounts.withCredentials(due.ownerId, due.id);

		if (!stored) {
			return false;
		}

		try {
			let result: MailSyncResult;
			let batches = 0;
			let imported = 0;

			do {
				result = await synchronizer.sync(due.ownerId, owner.vaultRegistration, stored.account, stored.credentials);
				imported += result.imported;
				batches += 1;
			} while (result.scanned > 0 && batches < (this.#options.maxBatches ?? DEFAULT_MAX_BATCHES));

			await accounts.recordSync(due.ownerId, due.id, null);

			if (imported > 0) {
				void this.#options.notifier
					?.newMail({ accountId: due.ownerId, mailbox: owner.email, count: imported, source: stored.account.label })
					.catch((error: unknown) => this.#options.log?.(`Push notification failed: ${error instanceof Error ? error.message : "unknown error"}`));
			}
			return true;
		} catch (error) {
			if (error instanceof MailSyncRunningError) {
				return false;
			}

			const message = mailConnectionMessage(error, "IMAP", "Mail synchronization failed");
			await accounts.recordSync(due.ownerId, due.id, message);
			this.#options.log?.(`Automatic sync of mail account ${due.id} failed: ${message}`);
			return false;
		}
	}
}
