import type { SQL } from "bun";
import { parseFilterRules, type FilterRule } from "../services/filter-rules.ts";

export class FilterRuleRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async get(accountId: string): Promise<FilterRule[]> {
		const [row] = await this.#database<Array<{ rules: string }>>`
      SELECT rules FROM rabbitmail_mail_filters WHERE account_id = ${accountId}
    `;

		if (!row) {
			return [];
		}

		try {
			return parseFilterRules(JSON.parse(row.rules));
		} catch {
			return [];
		}
	}

	async set(accountId: string, rules: FilterRule[], now = new Date()): Promise<void> {
		await this.#database.begin(async (transaction) => {
			await transaction`DELETE FROM rabbitmail_mail_filters WHERE account_id = ${accountId}`;

			if (rules.length > 0) {
				await transaction`
          INSERT INTO rabbitmail_mail_filters (account_id, rules, updated_at)
          VALUES (${accountId}, ${JSON.stringify(rules)}, ${now.toISOString()})
        `;
			}
		});
	}
}
