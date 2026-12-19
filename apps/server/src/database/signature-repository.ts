import type { SQL } from "bun";

interface SignatureRow {
	html: string;
}

export const MAX_SIGNATURE_LENGTH = 256_000;

export class SignatureRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async get(accountId: string): Promise<string> {
		const rows = await this.#database<SignatureRow[]>`
      SELECT html FROM rabbitmail_signatures WHERE account_id = ${accountId} LIMIT 1
    `;
		return rows[0]?.html ?? "";
	}

	async set(accountId: string, html: string, now = new Date()): Promise<void> {
		if (html.length > MAX_SIGNATURE_LENGTH) {
			throw new RangeError("The signature is too long");
		}

		await this.#database.begin(async (transaction) => {
			await transaction`DELETE FROM rabbitmail_signatures WHERE account_id = ${accountId}`;

			if (html.trim()) {
				await transaction`
          INSERT INTO rabbitmail_signatures (account_id, html, updated_at)
          VALUES (${accountId}, ${html}, ${now.toISOString()})
        `;
			}
		});
	}
}
