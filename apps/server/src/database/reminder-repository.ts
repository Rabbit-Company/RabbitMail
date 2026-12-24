import type { SQL } from "bun";

export interface SnoozedMessage {
	accountId: string;
	recordId: string;
	wakeAt: string;
	returnMailbox: string;
	wokeAt: string | null;
}

export interface FollowUp {
	accountId: string;
	messageHash: string;
	remindAt: string;
	dueAt: string | null;
}

interface SnoozedRow {
	account_id: string;
	record_id: string;
	wake_at: string;
	return_mailbox: string;
	woke_at: string | null;
}

interface FollowUpRow {
	account_id: string;
	message_hash: string;
	remind_at: string;
	due_at: string | null;
}

function snoozedFromRow(row: SnoozedRow): SnoozedMessage {
	return { accountId: row.account_id, recordId: row.record_id, wakeAt: row.wake_at, returnMailbox: row.return_mailbox, wokeAt: row.woke_at ?? null };
}

function followUpFromRow(row: FollowUpRow): FollowUp {
	return { accountId: row.account_id, messageHash: row.message_hash, remindAt: row.remind_at, dueAt: row.due_at ?? null };
}

export class ReminderRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async snoozed(accountId: string): Promise<SnoozedMessage[]> {
		const rows = await this.#database<SnoozedRow[]>`
      SELECT account_id, record_id, wake_at, return_mailbox, woke_at
      FROM rabbitmail_snoozed_messages
      WHERE account_id = ${accountId}
      ORDER BY wake_at ASC, record_id ASC
    `;
		return rows.map(snoozedFromRow);
	}

	async findSnooze(accountId: string, recordId: string): Promise<SnoozedMessage | null> {
		const rows = await this.#database<SnoozedRow[]>`
      SELECT account_id, record_id, wake_at, return_mailbox, woke_at
      FROM rabbitmail_snoozed_messages
      WHERE account_id = ${accountId} AND record_id = ${recordId}
    `;
		return rows[0] ? snoozedFromRow(rows[0]) : null;
	}

	async pendingSnoozes(accountId: string, mailbox: string): Promise<number> {
		const rows = await this.#database<Array<{ total: number | string }>>`
      SELECT COUNT(DISTINCT snoozed.record_id) AS total
      FROM rabbitmail_snoozed_messages snoozed
      JOIN rabbitmail_imap_messages listed
        ON listed.account_id = snoozed.account_id AND listed.record_id = snoozed.record_id AND listed.mailbox = ${mailbox}
      WHERE snoozed.account_id = ${accountId} AND snoozed.woke_at IS NULL
    `;
		return Number(rows[0]?.total ?? 0);
	}

	async postpone(accountId: string, recordId: string, wakeAt: Date): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_snoozed_messages SET wake_at = ${wakeAt.toISOString()}
      WHERE account_id = ${accountId} AND record_id = ${recordId} AND woke_at IS NULL
    `;
	}

	async snooze(accountId: string, recordId: string, wakeAt: Date, returnMailbox: string, now = new Date()): Promise<void> {
		await this.#database.begin(async (transaction) => {
			await transaction`
        DELETE FROM rabbitmail_snoozed_messages WHERE account_id = ${accountId} AND record_id = ${recordId}
      `;
			await transaction`
        INSERT INTO rabbitmail_snoozed_messages (account_id, record_id, wake_at, return_mailbox, woke_at, created_at)
        VALUES (${accountId}, ${recordId}, ${wakeAt.toISOString()}, ${returnMailbox}, ${null}, ${now.toISOString()})
      `;
		});
	}

	async dueSnoozes(now: Date, limit: number): Promise<SnoozedMessage[]> {
		const rows = await this.#database<SnoozedRow[]>`
      SELECT account_id, record_id, wake_at, return_mailbox, woke_at
      FROM rabbitmail_snoozed_messages
      WHERE woke_at IS NULL AND wake_at <= ${now.toISOString()}
      ORDER BY wake_at ASC, account_id ASC, record_id ASC
      LIMIT ${limit}
    `;
		return rows.map(snoozedFromRow);
	}

	async markWoken(accountId: string, recordId: string, now: Date): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_snoozed_messages SET woke_at = ${now.toISOString()}
      WHERE account_id = ${accountId} AND record_id = ${recordId}
    `;
	}

	async removeSnooze(accountId: string, recordId: string): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_snoozed_messages WHERE account_id = ${accountId} AND record_id = ${recordId}
    `;
	}

	async pruneWoken(before: Date): Promise<number> {
		const rows = await this.#database<Array<{ record_id: string }>>`
      SELECT record_id FROM rabbitmail_snoozed_messages WHERE woke_at IS NOT NULL AND woke_at < ${before.toISOString()}
    `;
		await this.#database`
      DELETE FROM rabbitmail_snoozed_messages WHERE woke_at IS NOT NULL AND woke_at < ${before.toISOString()}
    `;
		return rows.length;
	}

	async followUps(accountId: string): Promise<FollowUp[]> {
		const rows = await this.#database<FollowUpRow[]>`
      SELECT account_id, message_hash, remind_at, due_at
      FROM rabbitmail_follow_ups
      WHERE account_id = ${accountId}
      ORDER BY remind_at ASC, message_hash ASC
    `;
		return rows.map(followUpFromRow);
	}

	async countFollowUps(accountId: string): Promise<number> {
		const rows = await this.#database<Array<{ total: number | string }>>`
      SELECT COUNT(*) AS total FROM rabbitmail_follow_ups WHERE account_id = ${accountId}
    `;
		return Number(rows[0]?.total ?? 0);
	}

	async setFollowUp(accountId: string, messageHash: string, remindAt: Date, now = new Date()): Promise<void> {
		await this.#database.begin(async (transaction) => {
			await transaction`
        DELETE FROM rabbitmail_follow_ups WHERE account_id = ${accountId} AND message_hash = ${messageHash}
      `;
			await transaction`
        INSERT INTO rabbitmail_follow_ups (account_id, message_hash, remind_at, due_at, created_at)
        VALUES (${accountId}, ${messageHash}, ${remindAt.toISOString()}, ${null}, ${now.toISOString()})
      `;
		});
	}

	async removeFollowUp(accountId: string, messageHash: string): Promise<boolean> {
		const rows = await this.#database<Array<{ message_hash: string }>>`
      SELECT message_hash FROM rabbitmail_follow_ups WHERE account_id = ${accountId} AND message_hash = ${messageHash}
    `;
		await this.#database`
      DELETE FROM rabbitmail_follow_ups WHERE account_id = ${accountId} AND message_hash = ${messageHash}
    `;
		return rows.length > 0;
	}

	async dueFollowUps(now: Date, limit: number): Promise<FollowUp[]> {
		const rows = await this.#database<FollowUpRow[]>`
      SELECT account_id, message_hash, remind_at, due_at
      FROM rabbitmail_follow_ups
      WHERE due_at IS NULL AND remind_at <= ${now.toISOString()}
      ORDER BY remind_at ASC, account_id ASC, message_hash ASC
      LIMIT ${limit}
    `;
		return rows.map(followUpFromRow);
	}

	async markDue(accountId: string, messageHash: string, now: Date): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_follow_ups SET due_at = ${now.toISOString()}
      WHERE account_id = ${accountId} AND message_hash = ${messageHash} AND due_at IS NULL
    `;
	}

	async answered(accountId: string, messageHashes: string[]): Promise<number> {
		let removed = 0;

		for (const hash of new Set(messageHashes)) {
			if (await this.removeFollowUp(accountId, hash)) {
				removed += 1;
			}
		}

		return removed;
	}
}
