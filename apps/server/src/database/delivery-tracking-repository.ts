import type { SQL } from "bun";

export type TrackedStatus = "queued" | "deferred" | "delivered" | "bounced";

export interface TrackedRecipient {
	email: string;
	status: TrackedStatus;
	attempts: number;
	detail: string | null;
	updatedAt: string;
}

export interface TrackedMessage {
	id: string;
	messageId: string;
	createdAt: string;
	recipients: TrackedRecipient[];
}

export interface TrackedChange {
	trackingId: string;
	accountId: string;
	headerMessageId: string;
	previous: TrackedStatus;
}

export const TRACKING_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

interface RecipientRow {
	recipient: string;
	status: TrackedStatus;
	attempts: number | bigint | string;
	detail: string | null;
	updated_at: string;
}

function detailText(value: string | null): string | null {
	if (value === null) {
		return null;
	}

	return (
		value
			.replace(/[\u0000-\u001f\u007f]+/gu, " ")
			.trim()
			.slice(0, 500) || null
	);
}

export class DeliveryTrackingRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async attach(
		value: { trackingId: string; accountId: string; outboundId: string; headerMessageId: string; recipients: string[] },
		now = new Date(),
	): Promise<void> {
		const created = now.toISOString();
		const recipients = [...new Set(value.recipients.map((recipient) => recipient.toLowerCase()))];

		await this.#database.begin(async (transaction) => {
			await transaction`
        INSERT INTO rabbitmail_tracked_messages (id, account_id, outbound_id, header_message_id, created_at, expires_at)
        VALUES (${value.trackingId}, ${value.accountId}, ${value.outboundId}, ${value.headerMessageId}, ${created}, ${new Date(now.valueOf() + TRACKING_RETENTION_MS).toISOString()})
      `;

			for (const recipient of recipients) {
				await transaction`
          INSERT INTO rabbitmail_tracked_recipients (tracked_id, recipient, status, attempts, detail, updated_at)
          VALUES (${value.trackingId}, ${recipient}, 'queued', 0, ${null}, ${created})
        `;
			}
		});
	}

	async update(
		outboundId: string,
		recipientValue: string,
		status: TrackedStatus,
		attempts: number,
		detail: string | null,
		now = new Date(),
	): Promise<TrackedChange | null> {
		const recipient = recipientValue.toLowerCase();
		const rows = await this.#database<Array<{ id: string; account_id: string; header_message_id: string; status: TrackedStatus }>>`
      SELECT message.id, message.account_id, message.header_message_id, recipient.status
      FROM rabbitmail_tracked_messages message
      JOIN rabbitmail_tracked_recipients recipient ON recipient.tracked_id = message.id
      WHERE message.outbound_id = ${outboundId} AND recipient.recipient = ${recipient}
      LIMIT 1
    `;
		const row = rows[0];

		if (!row) {
			return null;
		}

		await this.#database`
      UPDATE rabbitmail_tracked_recipients
      SET status = ${status}, attempts = ${attempts}, detail = ${detailText(detail)}, updated_at = ${now.toISOString()}
      WHERE tracked_id = ${row.id} AND recipient = ${recipient}
    `;
		return { trackingId: row.id, accountId: row.account_id, headerMessageId: row.header_message_id, previous: row.status };
	}

	async find(accountId: string, id: string): Promise<TrackedMessage | null> {
		const messages = await this.#database<Array<{ id: string; header_message_id: string; created_at: string }>>`
      SELECT id, header_message_id, created_at
      FROM rabbitmail_tracked_messages
      WHERE account_id = ${accountId} AND id = ${id}
      LIMIT 1
    `;
		const message = messages[0];

		if (!message) {
			return null;
		}

		const recipients = await this.#database<RecipientRow[]>`
      SELECT recipient, status, attempts, detail, updated_at
      FROM rabbitmail_tracked_recipients
      WHERE tracked_id = ${id}
      ORDER BY recipient ASC
    `;
		return {
			id: message.id,
			messageId: message.header_message_id,
			createdAt: message.created_at,
			recipients: recipients.map((row) => ({
				email: row.recipient,
				status: row.status,
				attempts: Number(row.attempts),
				detail: row.detail,
				updatedAt: row.updated_at,
			})),
		};
	}

	async remove(id: string): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_tracked_messages WHERE id = ${id}
    `;
	}

	async prune(now = new Date()): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_tracked_messages WHERE expires_at <= ${now.toISOString()}
    `;
	}
}
