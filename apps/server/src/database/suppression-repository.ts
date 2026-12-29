import type { SQL } from "bun";

export const SUPPRESSION_REASONS = ["bounce", "complaint", "manual"] as const;

export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export interface Suppression {
	email: string;
	reason: SuppressionReason;
	detail: string | null;
	createdAt: string;
}

export interface SuppressionPage {
	suppressions: Suppression[];
	total: number;
}

export const MAX_SUPPRESSIONS_PER_MAILBOX = 100_000;

export class SuppressionLimitError extends Error {
	constructor() {
		super(`A mailbox can hold at most ${MAX_SUPPRESSIONS_PER_MAILBOX} suppressed addresses`);
		this.name = "SuppressionLimitError";
	}
}

interface SuppressionRow {
	recipient: string;
	reason: SuppressionReason;
	detail: string | null;
	created_at: string;
}

function view(row: SuppressionRow): Suppression {
	return { email: row.recipient, reason: row.reason, detail: row.detail, createdAt: row.created_at };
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

export class SuppressionRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async add(accountId: string, email: string, reason: SuppressionReason, detail: string | null, now = new Date()): Promise<boolean> {
		const recipient = email.toLowerCase();

		return await this.#database.begin(async (transaction) => {
			const existing = await transaction<Array<{ recipient: string }>>`
        SELECT recipient FROM rabbitmail_suppressions
        WHERE account_id = ${accountId} AND recipient = ${recipient}
        LIMIT 1
      `;

			if (existing.length > 0) {
				return false;
			}

			const held = await transaction<Array<{ total: number | bigint | string }>>`
        SELECT COUNT(*) AS total FROM rabbitmail_suppressions WHERE account_id = ${accountId}
      `;

			if (Number(held[0]?.total ?? 0) >= MAX_SUPPRESSIONS_PER_MAILBOX) {
				throw new SuppressionLimitError();
			}

			await transaction`
        INSERT INTO rabbitmail_suppressions (account_id, recipient, reason, detail, created_at)
        VALUES (${accountId}, ${recipient}, ${reason}, ${detailText(detail)}, ${now.toISOString()})
      `;
			return true;
		});
	}

	async remove(accountId: string, email: string): Promise<boolean> {
		const recipient = email.toLowerCase();
		const existing = await this.#database<Array<{ recipient: string }>>`
      SELECT recipient FROM rabbitmail_suppressions
      WHERE account_id = ${accountId} AND recipient = ${recipient}
      LIMIT 1
    `;

		if (existing.length === 0) {
			return false;
		}

		await this.#database`
      DELETE FROM rabbitmail_suppressions
      WHERE account_id = ${accountId} AND recipient = ${recipient}
    `;
		return true;
	}

	async among(accountId: string, emails: string[]): Promise<Suppression[]> {
		const found: Suppression[] = [];

		for (const recipient of new Set(emails.map((email) => email.toLowerCase()))) {
			const rows = await this.#database<SuppressionRow[]>`
        SELECT recipient, reason, detail, created_at FROM rabbitmail_suppressions
        WHERE account_id = ${accountId} AND recipient = ${recipient}
        LIMIT 1
      `;

			if (rows[0]) {
				found.push(view(rows[0]));
			}
		}

		return found;
	}

	async list(accountId: string, options: { search?: string; limit?: number; offset?: number } = {}): Promise<SuppressionPage> {
		const search = (options.search ?? "").trim().toLowerCase();
		const pattern = `%${search.replace(/[!%_]/gu, "!$&")}%`;
		const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 500);
		const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
		const rows = await this.#database<SuppressionRow[]>`
      SELECT recipient, reason, detail, created_at FROM rabbitmail_suppressions
      WHERE account_id = ${accountId} AND (${search} = '' OR recipient LIKE ${pattern} ESCAPE '!')
      ORDER BY created_at DESC, recipient ASC
      LIMIT ${limit} OFFSET ${offset}
    `;
		const totals = await this.#database<Array<{ total: number | bigint | string }>>`
      SELECT COUNT(*) AS total FROM rabbitmail_suppressions
      WHERE account_id = ${accountId} AND (${search} = '' OR recipient LIKE ${pattern} ESCAPE '!')
    `;
		return { suppressions: rows.map(view), total: Number(totals[0]?.total ?? 0) };
	}

	async addedSince(accountId: string, reason: SuppressionReason, since: Date): Promise<number> {
		const rows = await this.#database<Array<{ total: number | bigint | string }>>`
      SELECT COUNT(*) AS total FROM rabbitmail_suppressions
      WHERE account_id = ${accountId} AND reason = ${reason} AND created_at >= ${since.toISOString()}
    `;
		return Number(rows[0]?.total ?? 0);
	}
}
