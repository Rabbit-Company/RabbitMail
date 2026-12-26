import type { SQL } from "bun";
import { MAX_LABELS, type MailLabel } from "@rabbitmail/protocol";

interface LabelRow {
	keyword: string;
	name: string;
	color: string;
}

export class LabelError extends Error {}

export class LabelRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async list(accountId: string): Promise<MailLabel[]> {
		const rows = await this.#database<LabelRow[]>`
      SELECT keyword, name, color FROM rabbitmail_labels
      WHERE account_id = ${accountId}
      ORDER BY created_at ASC, keyword ASC
    `;
		return rows.map((row) => ({ keyword: row.keyword, name: row.name, color: row.color }));
	}

	async save(accountId: string, label: MailLabel, now = new Date()): Promise<MailLabel> {
		const current = await this.list(accountId);
		const taken = current.find((item) => item.keyword !== label.keyword && item.name.toLowerCase() === label.name.toLowerCase());

		if (taken) {
			throw new LabelError(`There is already a label called ${taken.name}`);
		}

		if (current.some((item) => item.keyword === label.keyword)) {
			await this.#database`
        UPDATE rabbitmail_labels SET name = ${label.name}, color = ${label.color}, updated_at = ${now.toISOString()}
        WHERE account_id = ${accountId} AND keyword = ${label.keyword}
      `;
			return label;
		}

		if (current.length >= MAX_LABELS) {
			throw new LabelError(`A mailbox can have up to ${MAX_LABELS} labels`);
		}

		await this.#database`
      INSERT INTO rabbitmail_labels (account_id, keyword, name, color, created_at, updated_at)
      VALUES (${accountId}, ${label.keyword}, ${label.name}, ${label.color}, ${now.toISOString()}, ${now.toISOString()})
    `;
		return label;
	}

	async remove(accountId: string, keyword: string): Promise<boolean> {
		const rows = await this.#database<Array<{ keyword: string }>>`
      SELECT keyword FROM rabbitmail_labels WHERE account_id = ${accountId} AND keyword = ${keyword}
    `;
		await this.#database`DELETE FROM rabbitmail_labels WHERE account_id = ${accountId} AND keyword = ${keyword}`;
		return rows.length > 0;
	}
}
