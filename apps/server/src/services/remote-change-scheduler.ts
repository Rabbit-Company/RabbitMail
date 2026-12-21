import type { MailAccount, MailAccountCredentials } from "../mail/types.ts";

export interface RemoteChangePusher {
	pushChanges?(ownerId: string, account: MailAccount, credentials: MailAccountCredentials): Promise<boolean>;
}

export interface RemoteChangeAccounts {
	withCredentials(ownerId: string, id: string): Promise<{ account: MailAccount; credentials: MailAccountCredentials } | null>;
}

export interface RemoteChangeSchedulerOptions {
	accounts: RemoteChangeAccounts;
	pusher: RemoteChangePusher;
	delayMs?: number;
	log?: (message: string) => void;
}

export class RemoteChangeScheduler {
	readonly #options: RemoteChangeSchedulerOptions;
	readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(options: RemoteChangeSchedulerOptions) {
		this.#options = options;
	}

	schedule(ownerId: string, accountId: string, delayMs = this.#options.delayMs ?? 3_000): void {
		const key = `${ownerId}:${accountId}`;
		clearTimeout(this.#timers.get(key));
		this.#timers.set(
			key,
			setTimeout(() => {
				this.#timers.delete(key);
				void this.#run(ownerId, accountId);
			}, delayMs),
		);
	}

	async #run(ownerId: string, accountId: string): Promise<void> {
		const stored = await this.#options.accounts.withCredentials(ownerId, accountId).catch(() => null);

		if (!stored || !this.#options.pusher.pushChanges) {
			return;
		}

		try {
			if (!(await this.#options.pusher.pushChanges(ownerId, stored.account, stored.credentials))) {
				this.schedule(ownerId, accountId, 30_000);
			}
		} catch (error) {
			this.#options.log?.(`Changes to mail account ${accountId} could not be sent: ${error instanceof Error ? error.message : "unknown error"}`);
		}
	}

	stop(): void {
		for (const timer of this.#timers.values()) {
			clearTimeout(timer);
		}

		this.#timers.clear();
	}
}
