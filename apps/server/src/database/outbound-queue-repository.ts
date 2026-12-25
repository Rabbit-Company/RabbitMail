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

interface QueueStatsRow {
	recipients: number | bigint | string | null;
	messages: number | bigint | string | null;
	retrying: number | bigint | string | null;
	sending: number | bigint | string | null;
	oldest: string | null;
}

export interface QueueStats {
	recipients: number;
	messages: number;
	retrying: number;
	sending: number;
	oldestAt: string | null;
}

interface QueueRow {
	id: string;
	message_id: string;
	recipient: string;
	attempts: number | bigint | string;
	next_attempt_at: string;
	lease_until: string | null;
	last_error: string | null;
	envelope_from: string;
	header_message_id: string;
	size_bytes: number | bigint | string;
	created_at: string;
	expires_at: string;
}

interface SummaryRow {
	message_id: string;
	recipient: string;
	last_error: string | null;
	created_at: string;
	updated_at: string;
}

interface RemovedRow {
	id: string;
	message_id: string;
	recipient: string;
	attempts: number | bigint | string;
	envelope_from: string;
}

export interface QueueEntry {
	id: string;
	messageId: string;
	recipient: string;
	sender: string;
	headerMessageId: string;
	sizeBytes: number;
	attempts: number;
	createdAt: string;
	nextAttemptAt: string;
	expiresAt: string;
	lastError: string;
	sending: boolean;
}

export interface QueueDestination {
	domain: string;
	recipients: number;
	oldestAt: string;
	lastError: string;
}

export interface QueueSummary {
	recipients: number;
	messages: number;
	oldestAt: string | null;
	destinations: QueueDestination[];
	counted: number;
}

export type QueueSelection = { ids: string[] } | { domain: string } | { all: true };

export interface RemovedDelivery {
	id: string;
	messageId: string;
	recipient: string;
	attempts: number;
	envelopeFrom: string;
}

const SUMMARY_ROWS = 50_000;
const QUEUE_SELECTION_LIMIT = 500;

function likePattern(search: string): string {
	return `%${search.replace(/[!%_]/gu, (character) => `!${character}`)}%`;
}

function domainPattern(domain: string): string {
	return `%@${domain.replace(/[!%_]/gu, (character) => `!${character}`)}`;
}

function domainOf(address: string): string {
	return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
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

	async stats(now = new Date()): Promise<QueueStats> {
		const current = now.toISOString();
		const rows = await this.#database<QueueStatsRow[]>`
      SELECT COUNT(*) AS recipients,
             COUNT(DISTINCT recipient.message_id) AS messages,
             SUM(CASE WHEN recipient.attempts > 0 THEN 1 ELSE 0 END) AS retrying,
             SUM(CASE WHEN recipient.lease_until IS NOT NULL AND recipient.lease_until > ${current} THEN 1 ELSE 0 END) AS sending,
             MIN(message.created_at) AS oldest
      FROM rabbitmail_outbound_recipients recipient
      JOIN rabbitmail_outbound_messages message ON message.id = recipient.message_id
      WHERE recipient.status = 'queued'
    `;
		const row = rows[0];
		return {
			recipients: Number(row?.recipients ?? 0),
			messages: Number(row?.messages ?? 0),
			retrying: Number(row?.retrying ?? 0),
			sending: Number(row?.sending ?? 0),
			oldestAt: row?.oldest ?? null,
		};
	}

	async list(search: string, limit: number, now = new Date()): Promise<QueueEntry[]> {
		const pattern = search.trim() ? likePattern(search.trim().toLowerCase()) : "";
		const rows = await this.#database<QueueRow[]>`
      SELECT recipient.id, recipient.message_id, recipient.recipient, recipient.attempts,
             recipient.next_attempt_at, recipient.lease_until, recipient.last_error,
             message.envelope_from, message.header_message_id, message.size_bytes,
             message.created_at, message.expires_at
      FROM rabbitmail_outbound_recipients recipient
      JOIN rabbitmail_outbound_messages message ON message.id = recipient.message_id
      WHERE recipient.status = 'queued'
        AND (${pattern} = ''
          OR LOWER(recipient.recipient) LIKE ${pattern} ESCAPE '!'
          OR LOWER(message.envelope_from) LIKE ${pattern} ESCAPE '!'
          OR LOWER(message.header_message_id) LIKE ${pattern} ESCAPE '!'
          OR message.id LIKE ${pattern} ESCAPE '!')
      ORDER BY message.created_at ASC, recipient.id ASC
      LIMIT ${limit}
    `;
		const current = now.toISOString();

		return rows.map((row) => ({
			id: row.id,
			messageId: row.message_id,
			recipient: row.recipient,
			sender: row.envelope_from,
			headerMessageId: row.header_message_id,
			sizeBytes: Number(row.size_bytes),
			attempts: Number(row.attempts),
			createdAt: row.created_at,
			nextAttemptAt: row.next_attempt_at,
			expiresAt: row.expires_at,
			lastError: row.last_error ?? "",
			sending: row.lease_until !== null && row.lease_until > current,
		}));
	}

	async summary(destinations = 20): Promise<QueueSummary> {
		const rows = await this.#database<SummaryRow[]>`
      SELECT recipient.message_id, recipient.recipient, recipient.last_error,
             message.created_at, recipient.updated_at
      FROM rabbitmail_outbound_recipients recipient
      JOIN rabbitmail_outbound_messages message ON message.id = recipient.message_id
      WHERE recipient.status = 'queued'
      ORDER BY message.created_at ASC, recipient.id ASC
      LIMIT ${SUMMARY_ROWS}
    `;
		const messages = new Set<string>();
		const groups = new Map<string, QueueDestination & { errorAt: string }>();

		for (const row of rows) {
			messages.add(row.message_id);
			const domain = domainOf(row.recipient);
			const group = groups.get(domain) ?? { domain, recipients: 0, oldestAt: row.created_at, lastError: "", errorAt: "" };
			group.recipients += 1;

			if (row.created_at < group.oldestAt) {
				group.oldestAt = row.created_at;
			}

			if (row.last_error && row.updated_at >= group.errorAt) {
				group.lastError = row.last_error;
				group.errorAt = row.updated_at;
			}

			groups.set(domain, group);
		}

		const total = rows.length < SUMMARY_ROWS ? rows.length : await this.pendingRecipients();

		return {
			recipients: total,
			messages: messages.size,
			oldestAt: rows[0]?.created_at ?? null,
			destinations: [...groups.values()]
				.sort((left, right) => right.recipients - left.recipients || left.domain.localeCompare(right.domain))
				.slice(0, destinations)
				.map(({ errorAt: _, ...destination }) => destination),
			counted: rows.length,
		};
	}

	async retry(selection: QueueSelection, now = new Date()): Promise<number> {
		const current = now.toISOString();

		if ("ids" in selection) {
			let changed = 0;

			for (const id of selection.ids.slice(0, QUEUE_SELECTION_LIMIT)) {
				const result = await this.#database`
          UPDATE rabbitmail_outbound_recipients
          SET next_attempt_at = ${current}, updated_at = ${current}
          WHERE id = ${id} AND status = 'queued'
            AND (lease_until IS NULL OR lease_until <= ${current})
        `;
				changed += Number(result.count);
			}

			return changed;
		}

		const pattern = "domain" in selection ? domainPattern(selection.domain.toLowerCase()) : "";
		const result = await this.#database`
      UPDATE rabbitmail_outbound_recipients
      SET next_attempt_at = ${current}, updated_at = ${current}
      WHERE status = 'queued'
        AND next_attempt_at > ${current}
        AND (lease_until IS NULL OR lease_until <= ${current})
        AND (${pattern} = '' OR LOWER(recipient) LIKE ${pattern} ESCAPE '!')
    `;
		return Number(result.count);
	}

	async remove(selection: { ids: string[] } | { domain: string }, now = new Date()): Promise<RemovedDelivery[]> {
		const current = now.toISOString();
		const pattern = "domain" in selection ? domainPattern(selection.domain.toLowerCase()) : "";
		const ids = "ids" in selection ? selection.ids.slice(0, QUEUE_SELECTION_LIMIT) : [];
		const removed: RemovedDelivery[] = [];

		await this.#database.begin(async (transaction) => {
			const rows: RemovedRow[] = [];

			if (pattern) {
				rows.push(
					...(await transaction<RemovedRow[]>`
            SELECT recipient.id, recipient.message_id, recipient.recipient, recipient.attempts, message.envelope_from
            FROM rabbitmail_outbound_recipients recipient
            JOIN rabbitmail_outbound_messages message ON message.id = recipient.message_id
            WHERE recipient.status = 'queued' AND LOWER(recipient.recipient) LIKE ${pattern} ESCAPE '!'
              AND (recipient.lease_until IS NULL OR recipient.lease_until <= ${current})
          `),
				);
			}

			for (const id of ids) {
				rows.push(
					...(await transaction<RemovedRow[]>`
            SELECT recipient.id, recipient.message_id, recipient.recipient, recipient.attempts, message.envelope_from
            FROM rabbitmail_outbound_recipients recipient
            JOIN rabbitmail_outbound_messages message ON message.id = recipient.message_id
            WHERE recipient.id = ${id} AND recipient.status = 'queued'
              AND (recipient.lease_until IS NULL OR recipient.lease_until <= ${current})
          `),
				);
			}

			for (const row of rows) {
				const result = await transaction`
          DELETE FROM rabbitmail_outbound_recipients
          WHERE id = ${row.id} AND status = 'queued'
            AND (lease_until IS NULL OR lease_until <= ${current})
        `;

				if (Number(result.count) === 0) {
					continue;
				}

				removed.push({
					id: row.id,
					messageId: row.message_id,
					recipient: row.recipient,
					attempts: Number(row.attempts),
					envelopeFrom: row.envelope_from,
				});
			}
		});

		return removed;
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
