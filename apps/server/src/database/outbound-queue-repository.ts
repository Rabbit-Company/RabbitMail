import type { SQL } from "bun";

interface ClaimedRow {
	id: string;
	message_id: string;
	recipient: string;
	attempts: number | bigint | string;
	account_id: string;
	envelope_from: string;
	header_message_id: string;
	created_at: string;
	expires_at: string;
}

interface CandidateRow {
	id: string;
}

interface CountRow {
	amount: number | bigint | string | null;
}

interface MessageIdRow {
	id: string;
}

export interface QueuedOutboundMessage {
	id: string;
	accountId: string;
	envelopeFrom: string;
	headerMessageId: string;
	sizeBytes: number;
	recipients: string[];
	expiresAt: Date;
}

export interface ClaimedOutboundDelivery {
	id: string;
	messageId: string;
	recipient: string;
	attempts: number;
	accountId: string;
	envelopeFrom: string;
	headerMessageId: string;
	createdAt: string;
	expiresAt: string;
	leaseToken: string;
}

function errorText(value: string): string {
	return value
		.replace(/[^\x20-\x7e]+/gu, " ")
		.trim()
		.slice(0, 500);
}

export class OutboundQueueRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async enqueue(message: QueuedOutboundMessage, now = new Date()): Promise<void> {
		const createdAt = now.toISOString();

		await this.#database.begin(async (transaction) => {
			await transaction`
        INSERT INTO rabbitmail_outbound_messages (
          id, account_id, envelope_from, header_message_id,
          size_bytes, created_at, expires_at
        ) VALUES (
          ${message.id}, ${message.accountId}, ${message.envelopeFrom},
          ${message.headerMessageId.slice(0, 998)}, ${message.sizeBytes},
          ${createdAt}, ${message.expiresAt.toISOString()}
        )
      `;

			for (const recipient of message.recipients) {
				await transaction`
          INSERT INTO rabbitmail_outbound_recipients (
            id, message_id, recipient, status, attempts, next_attempt_at,
            lease_token, lease_until, last_error, updated_at
          ) VALUES (
            ${crypto.randomUUID()}, ${message.id}, ${recipient}, 'queued', 0,
            ${createdAt}, ${null}, ${null}, ${null}, ${createdAt}
          )
        `;
			}
		});
	}

	async claimDue(limit: number, leaseMs: number, now = new Date()): Promise<ClaimedOutboundDelivery[]> {
		const current = now.toISOString();
		const candidates = await this.#database<CandidateRow[]>`
      SELECT id
      FROM rabbitmail_outbound_recipients
      WHERE status = 'queued'
        AND next_attempt_at <= ${current}
        AND (lease_until IS NULL OR lease_until <= ${current})
      ORDER BY next_attempt_at ASC, id ASC
      LIMIT ${limit}
    `;

		if (candidates.length === 0) {
			return [];
		}

		const leaseToken = crypto.randomUUID();
		const leaseUntil = new Date(now.valueOf() + leaseMs).toISOString();

		for (const candidate of candidates) {
			await this.#database`
        UPDATE rabbitmail_outbound_recipients
        SET lease_token = ${leaseToken}, lease_until = ${leaseUntil}
        WHERE id = ${candidate.id}
          AND status = 'queued'
          AND (lease_until IS NULL OR lease_until <= ${current})
      `;
		}

		const rows = await this.#database<ClaimedRow[]>`
      SELECT recipient.id, recipient.message_id, recipient.recipient, recipient.attempts,
             message.account_id, message.envelope_from, message.header_message_id,
             message.created_at, message.expires_at
      FROM rabbitmail_outbound_recipients recipient
      JOIN rabbitmail_outbound_messages message ON message.id = recipient.message_id
      WHERE recipient.lease_token = ${leaseToken}
      ORDER BY recipient.message_id ASC, recipient.id ASC
    `;

		return rows.map((row) => ({
			id: row.id,
			messageId: row.message_id,
			recipient: row.recipient,
			attempts: Number(row.attempts),
			accountId: row.account_id,
			envelopeFrom: row.envelope_from,
			headerMessageId: row.header_message_id,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			leaseToken,
		}));
	}

	async markDelivered(delivery: ClaimedOutboundDelivery, now = new Date()): Promise<void> {
		await this.#finish(delivery, "delivered", null, now);
	}

	async markFailed(delivery: ClaimedOutboundDelivery, error: string, now = new Date()): Promise<void> {
		await this.#finish(delivery, "failed", errorText(error), now);
	}

	async #finish(delivery: ClaimedOutboundDelivery, status: "delivered" | "failed", error: string | null, now: Date): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_outbound_recipients
      SET status = ${status}, attempts = attempts + 1, last_error = ${error},
          lease_token = ${null}, lease_until = ${null}, updated_at = ${now.toISOString()}
      WHERE id = ${delivery.id} AND lease_token = ${delivery.leaseToken}
    `;
	}

	async reschedule(delivery: ClaimedOutboundDelivery, nextAttemptAt: Date, error: string, now = new Date()): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_outbound_recipients
      SET attempts = attempts + 1, next_attempt_at = ${nextAttemptAt.toISOString()},
          last_error = ${errorText(error)}, lease_token = ${null}, lease_until = ${null},
          updated_at = ${now.toISOString()}
      WHERE id = ${delivery.id} AND lease_token = ${delivery.leaseToken}
    `;
	}

	async removeIfFinished(messageId: string): Promise<boolean> {
		const rows = await this.#database<CountRow[]>`
      SELECT COUNT(*) AS amount
      FROM rabbitmail_outbound_recipients
      WHERE message_id = ${messageId} AND status = 'queued'
    `;

		if (Number(rows[0]?.amount ?? 0) > 0) {
			return false;
		}

		await this.#database.begin(async (transaction) => {
			await transaction`
        DELETE FROM rabbitmail_outbound_recipients WHERE message_id = ${messageId}
      `;
			await transaction`
        DELETE FROM rabbitmail_outbound_messages WHERE id = ${messageId}
      `;
		});
		return true;
	}

	async pendingRecipients(): Promise<number> {
		const rows = await this.#database<CountRow[]>`
      SELECT COUNT(*) AS amount
      FROM rabbitmail_outbound_recipients
      WHERE status = 'queued'
    `;
		return Number(rows[0]?.amount ?? 0);
	}

	async messageIds(): Promise<string[]> {
		const rows = await this.#database<MessageIdRow[]>`
      SELECT id FROM rabbitmail_outbound_messages
    `;
		return rows.map((row) => row.id);
	}

	async messageIdsForAccount(accountId: string): Promise<string[]> {
		const rows = await this.#database<MessageIdRow[]>`
      SELECT id FROM rabbitmail_outbound_messages WHERE account_id = ${accountId}
    `;
		return rows.map((row) => row.id);
	}
}
