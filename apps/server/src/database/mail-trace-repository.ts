import type { SQL } from "bun";

export type MailTraceDirection = "in" | "out";

export interface MailTraceEntry {
	id: string;
	createdAt: string;
	direction: MailTraceDirection;
	result: string;
	sender: string;
	recipients: string[];
	remote: string;
	helo: string;
	tls: boolean | null;
	via: string;
	messageId: string;
	bytes: number | null;
	rating: string;
	attempt: number | null;
	detail: string;
}

export type NewMailTraceEntry = Omit<MailTraceEntry, "id">;

export interface MailTraceQuery {
	search?: string;
	direction?: MailTraceDirection;
	problems?: boolean;
	before?: string;
	limit: number;
}

interface MailTraceRow {
	id: string;
	created_at: string;
	direction: string;
	result: string;
	sender: string;
	recipients: string;
	remote: string;
	helo: string;
	tls: number | null;
	via: string;
	message_id: string;
	bytes: number | string | null;
	rating: string;
	attempt: number | string | null;
	detail: string;
}

const RECIPIENT_SEPARATOR = ", ";

function clip(value: string, length: number): string {
	const clean = value.replace(/[\x00-\x1f\x7f]+/gu, " ");
	return clean.length > length ? clean.slice(0, length) : clean;
}

function joinRecipients(recipients: string[]): string {
	let joined = "";

	for (const recipient of recipients) {
		const next = joined ? `${joined}${RECIPIENT_SEPARATOR}${recipient}` : recipient;

		if (next.length > 2000) {
			break;
		}

		joined = next;
	}

	return joined;
}

function likePattern(search: string): string {
	return `%${search.replace(/[!%_]/gu, (character) => `!${character}`)}%`;
}

function optionalNumber(value: number | string | null): number | null {
	return value === null ? null : Number(value);
}

function fromRow(row: MailTraceRow): MailTraceEntry {
	return {
		id: row.id,
		createdAt: row.created_at,
		direction: row.direction === "out" ? "out" : "in",
		result: row.result,
		sender: row.sender,
		recipients: row.recipients ? row.recipients.split(RECIPIENT_SEPARATOR) : [],
		remote: row.remote,
		helo: row.helo,
		tls: row.tls === null ? null : Number(row.tls) === 1,
		via: row.via,
		messageId: row.message_id,
		bytes: optionalNumber(row.bytes),
		rating: row.rating,
		attempt: optionalNumber(row.attempt),
		detail: row.detail,
	};
}

export class MailTraceRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async add(entries: NewMailTraceEntry[]): Promise<void> {
		if (entries.length === 0) {
			return;
		}

		await this.#database.begin(async (transaction) => {
			for (const entry of entries) {
				await transaction`
          INSERT INTO rabbitmail_mail_trace (id, created_at, direction, result, sender, recipients, remote, helo, tls, via, message_id, bytes, rating, attempt, detail)
          VALUES (
            ${Bun.randomUUIDv7()},
            ${entry.createdAt},
            ${entry.direction},
            ${clip(entry.result, 16)},
            ${clip(entry.sender.toLowerCase(), 320)},
            ${joinRecipients(entry.recipients.map((recipient) => clip(recipient.toLowerCase(), 320)))},
            ${clip(entry.remote.toLowerCase(), 64)},
            ${clip(entry.helo, 255)},
            ${entry.tls === null ? null : entry.tls ? 1 : 0},
            ${clip(entry.via.toLowerCase(), 255)},
            ${clip(entry.messageId.toLowerCase(), 64)},
            ${entry.bytes},
            ${clip(entry.rating, 16)},
            ${entry.attempt},
            ${clip(entry.detail, 500)}
          )
        `;
			}
		});
	}

	async list(query: MailTraceQuery): Promise<MailTraceEntry[]> {
		const before = query.before ?? "";
		const direction = query.direction ?? "";
		const problems = query.problems ? 1 : 0;
		const search = (query.search ?? "").trim().toLowerCase();
		const pattern = search ? likePattern(search) : "";
		const rows = await this.#database<MailTraceRow[]>`
      SELECT id, created_at, direction, result, sender, recipients, remote, helo, tls, via, message_id, bytes, rating, attempt, detail
      FROM rabbitmail_mail_trace
      WHERE (${before} = '' OR created_at < ${before})
        AND (${direction} = '' OR direction = ${direction})
        AND (${problems} = 0 OR result IN ('rejected', 'refused', 'deferred', 'failed', 'partial', 'bounced', 'dropped', 'removed', 'over-limit'))
        AND (
          ${pattern} = ''
          OR sender LIKE ${pattern} ESCAPE '!'
          OR recipients LIKE ${pattern} ESCAPE '!'
          OR remote LIKE ${pattern} ESCAPE '!'
          OR via LIKE ${pattern} ESCAPE '!'
          OR message_id LIKE ${pattern} ESCAPE '!'
        )
      ORDER BY created_at DESC, id DESC
      LIMIT ${query.limit}
    `;
		return rows.map(fromRow);
	}

	async removeBefore(cutoff: Date): Promise<number> {
		const result = await this.#database`
      DELETE FROM rabbitmail_mail_trace WHERE created_at < ${cutoff.toISOString()}
    `;
		return result.count;
	}

	async trim(keep: number): Promise<number> {
		const rows = await this.#database<Array<{ created_at: string }>>`
      SELECT created_at FROM rabbitmail_mail_trace
      ORDER BY created_at DESC, id DESC
      LIMIT 1 OFFSET ${keep}
    `;
		const oldestKept = rows[0]?.created_at;

		if (!oldestKept) {
			return 0;
		}

		const result = await this.#database`
      DELETE FROM rabbitmail_mail_trace WHERE created_at <= ${oldestKept}
    `;
		return result.count;
	}
}
