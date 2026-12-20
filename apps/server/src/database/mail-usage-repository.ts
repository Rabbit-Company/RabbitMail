import type { SQL } from "bun";
import { MAX_OUTGOING_RECIPIENTS } from "../mail/types.ts";

export const MAIL_EVENT_RETENTION_DAYS = 400;

export interface MailUsageRecorder {
	recordAccepted(accountId: string, recipients: number, now?: Date): Promise<void>;
}

export interface MailReceiptRecorder {
	recordReceived(accountId: string, junk: boolean, now?: Date): Promise<void>;
}

export class MailUsageRepository implements MailUsageRecorder, MailReceiptRecorder {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async recordAccepted(accountId: string, recipients: number, now = new Date()): Promise<void> {
		if (!Number.isSafeInteger(recipients) || recipients < 1 || recipients > MAX_OUTGOING_RECIPIENTS) {
			throw new TypeError("Accepted recipient count is invalid");
		}

		await this.#database`
      INSERT INTO rabbitmail_mail_send_events (
        id, account_id, accepted_recipients, created_at
      ) VALUES (
        ${crypto.randomUUID()}, ${accountId}, ${recipients}, ${now.toISOString()}
      )
    `;
	}

	async recordReceived(accountId: string, junk: boolean, now = new Date()): Promise<void> {
		await this.#database`
      INSERT INTO rabbitmail_mail_receive_events (id, account_id, junk, created_at)
      VALUES (${crypto.randomUUID()}, ${accountId}, ${junk ? 1 : 0}, ${now.toISOString()})
    `;
	}

	async prune(now = new Date()): Promise<void> {
		const cutoff = new Date(now.valueOf() - MAIL_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();

		await this.#database`
      DELETE FROM rabbitmail_mail_receive_events WHERE created_at < ${cutoff}
    `;
		await this.#database`
      DELETE FROM rabbitmail_mail_send_events
      WHERE created_at < ${cutoff}
        AND id NOT IN (SELECT event_id FROM rabbitmail_paid_send_usage)
    `;
	}
}
