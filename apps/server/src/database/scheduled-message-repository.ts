import type { SQL } from "bun";

export type ScheduledMessageStatus = "scheduled" | "sending" | "failed";

interface ScheduledRow {
	id: string;
	account_id: string;
	send_at: string;
	status: string;
	summary: string;
	size_bytes: number | bigint | string;
	tracked: number | bigint | string | boolean;
	last_error: string | null;
	created_at: string;
}

interface CountRow {
	amount: number | bigint | string | null;
}

interface IdRow {
	id: string;
}

export interface ScheduledMessageRecord {
	id: string;
	accountId: string;
	sendAt: string;
	status: ScheduledMessageStatus;
	summary: string;
	sizeBytes: number;
	tracked: boolean;
	lastError: string | null;
	createdAt: string;
}

function record(row: ScheduledRow): ScheduledMessageRecord {
	return {
		id: row.id,
		accountId: row.account_id,
		sendAt: row.send_at,
		status: row.status === "sending" || row.status === "failed" ? row.status : "scheduled",
		summary: row.summary,
		sizeBytes: Number(row.size_bytes),
		tracked: Number(row.tracked) === 1,
		lastError: row.last_error,
		createdAt: row.created_at,
	};
}

function errorText(value: string): string {
	return value
		.replace(/[^\x20-\x7e]+/gu, " ")
		.trim()
		.slice(0, 500);
}

export class ScheduledMessageRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async count(accountId: string): Promise<number> {
		const rows = await this.#database<CountRow[]>`
      SELECT COUNT(*) AS amount FROM rabbitmail_scheduled_messages WHERE account_id = ${accountId}
    `;
		return Number(rows[0]?.amount ?? 0);
	}

	async insert(value: { id: string; accountId: string; sendAt: Date; summary: string; sizeBytes: number; tracked?: boolean }, now = new Date()): Promise<void> {
		await this.#database`
      INSERT INTO rabbitmail_scheduled_messages (id, account_id, send_at, status, summary, size_bytes, last_error, lease_until, created_at, tracked)
      VALUES (${value.id}, ${value.accountId}, ${value.sendAt.toISOString()}, 'scheduled', ${value.summary}, ${value.sizeBytes}, ${null}, ${null}, ${now.toISOString()}, ${value.tracked ? 1 : 0})
    `;
	}

	async list(accountId: string): Promise<ScheduledMessageRecord[]> {
		const rows = await this.#database<ScheduledRow[]>`
      SELECT id, account_id, send_at, status, summary, size_bytes, last_error, created_at, tracked
      FROM rabbitmail_scheduled_messages
      WHERE account_id = ${accountId}
      ORDER BY send_at ASC, id ASC
    `;
		return rows.map(record);
	}

	async find(accountId: string, id: string): Promise<ScheduledMessageRecord | null> {
		const rows = await this.#database<ScheduledRow[]>`
      SELECT id, account_id, send_at, status, summary, size_bytes, last_error, created_at, tracked
      FROM rabbitmail_scheduled_messages
      WHERE account_id = ${accountId} AND id = ${id}
      LIMIT 1
    `;
		return rows[0] ? record(rows[0]) : null;
	}

	async remove(accountId: string, id: string): Promise<boolean> {
		const result = await this.#database`
      DELETE FROM rabbitmail_scheduled_messages
      WHERE account_id = ${accountId} AND id = ${id} AND status <> 'sending'
    `;
		return result.count > 0;
	}

	async reschedule(accountId: string, id: string, sendAt: Date): Promise<boolean> {
		const result = await this.#database`
      UPDATE rabbitmail_scheduled_messages
      SET send_at = ${sendAt.toISOString()}, status = 'scheduled', last_error = ${null}, lease_until = ${null}
      WHERE account_id = ${accountId} AND id = ${id} AND status <> 'sending'
    `;
		return result.count > 0;
	}

	async claimDue(limit: number, leaseMs: number, now = new Date()): Promise<ScheduledMessageRecord[]> {
		const current = now.toISOString();
		const candidates = await this.#database<IdRow[]>`
      SELECT id FROM rabbitmail_scheduled_messages
      WHERE status = 'scheduled' AND send_at <= ${current}
      ORDER BY send_at ASC, id ASC
      LIMIT ${limit}
    `;
		const claimed: ScheduledMessageRecord[] = [];
		const leaseUntil = new Date(now.valueOf() + leaseMs).toISOString();

		for (const candidate of candidates) {
			const result = await this.#database`
        UPDATE rabbitmail_scheduled_messages
        SET status = 'sending', lease_until = ${leaseUntil}
        WHERE id = ${candidate.id} AND status = 'scheduled'
      `;

			if (result.count > 0) {
				const rows = await this.#database<ScheduledRow[]>`
          SELECT id, account_id, send_at, status, summary, size_bytes, last_error, created_at, tracked
          FROM rabbitmail_scheduled_messages WHERE id = ${candidate.id} LIMIT 1
        `;

				if (rows[0]) {
					claimed.push(record(rows[0]));
				}
			}
		}

		return claimed;
	}

	async abandonExpired(now = new Date()): Promise<number> {
		const result = await this.#database`
      UPDATE rabbitmail_scheduled_messages
      SET status = 'failed', lease_until = ${null},
          last_error = 'Sending was interrupted. Check Sent before you send it again'
      WHERE status = 'sending' AND lease_until <= ${now.toISOString()}
    `;
		return result.count;
	}

	async fail(id: string, error: string): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_scheduled_messages
      SET status = 'failed', lease_until = ${null}, last_error = ${errorText(error)}
      WHERE id = ${id}
    `;
	}

	async finish(id: string): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_scheduled_messages WHERE id = ${id}
    `;
	}

	async idsForAccount(accountId: string): Promise<string[]> {
		const rows = await this.#database<IdRow[]>`
      SELECT id FROM rabbitmail_scheduled_messages WHERE account_id = ${accountId}
    `;
		return rows.map((row) => row.id);
	}
}
