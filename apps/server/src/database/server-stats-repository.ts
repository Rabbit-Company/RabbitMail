import type { SQL } from "bun";

type StoredAmount = number | bigint | string | null;

export interface StatsEntry {
	name: string;
	value: number;
	stored: boolean;
}

export interface StatsSlot {
	name: string;
	slot: number;
	total: number;
	peak: number;
}

export interface MailSlot {
	slot: string;
	received: number;
	junk: number;
	sent: number;
}

function amount(value: StoredAmount | undefined): number {
	const number = Number(value ?? 0);
	return Number.isFinite(number) ? number : 0;
}

export class ServerStatsRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async bucket(bucket: number): Promise<Map<string, number>> {
		const rows = await this.#database<Array<{ name: string; value: StoredAmount }>>`
      SELECT name, value FROM rabbitmail_server_stats WHERE bucket = ${bucket}
    `;
		return new Map(rows.map((row) => [row.name, amount(row.value)]));
	}

	async write(bucket: number, entries: readonly StatsEntry[]): Promise<void> {
		if (entries.length === 0) {
			return;
		}

		await this.#database.begin(async (transaction) => {
			for (const entry of entries) {
				const value = Math.round(entry.value);

				if (entry.stored) {
					await transaction`
            UPDATE rabbitmail_server_stats SET value = ${value}
            WHERE bucket = ${bucket} AND name = ${entry.name}
          `;
				} else {
					await transaction`
            INSERT INTO rabbitmail_server_stats (bucket, name, value)
            VALUES (${bucket}, ${entry.name}, ${value})
          `;
				}
			}
		});
	}

	async slots(from: number, to: number, step: number): Promise<StatsSlot[]> {
		const rows = await this.#database<Array<{ name: string; slot: StoredAmount; total: StoredAmount; peak: StoredAmount }>>`
      SELECT name, slot, SUM(value) AS total, MAX(value) AS peak
      FROM (
        SELECT name, value, bucket - ((bucket - ${from}) % ${step}) AS slot
        FROM rabbitmail_server_stats
        WHERE bucket >= ${from} AND bucket < ${to}
      ) AS sampled
      GROUP BY name, slot
    `;
		return rows.map((row) => ({ name: row.name, slot: amount(row.slot), total: amount(row.total), peak: amount(row.peak) }));
	}

	async mail(since: string, until: string): Promise<MailSlot[]> {
		const [received, sent] = await Promise.all([
			this.#database<Array<{ slot: string; amount: StoredAmount; junk: StoredAmount }>>`
        SELECT SUBSTR(created_at, 1, 15) AS slot, COUNT(*) AS amount, SUM(junk) AS junk
        FROM rabbitmail_mail_receive_events
        WHERE created_at >= ${since} AND created_at < ${until}
        GROUP BY SUBSTR(created_at, 1, 15)
      `,
			this.#database<Array<{ slot: string; amount: StoredAmount }>>`
        SELECT SUBSTR(created_at, 1, 15) AS slot, SUM(accepted_recipients) AS amount
        FROM rabbitmail_mail_send_events
        WHERE created_at >= ${since} AND created_at < ${until}
        GROUP BY SUBSTR(created_at, 1, 15)
      `,
		]);
		const slots = new Map<string, MailSlot>();
		const entry = (slot: string): MailSlot => {
			let found = slots.get(slot);

			if (!found) {
				found = { slot, received: 0, junk: 0, sent: 0 };
				slots.set(slot, found);
			}

			return found;
		};

		for (const row of received) {
			const item = entry(row.slot);
			item.junk = amount(row.junk);
			item.received = amount(row.amount) - item.junk;
		}

		for (const row of sent) {
			entry(row.slot).sent = amount(row.amount);
		}

		return [...slots.values()];
	}

	async probe(): Promise<void> {
		await this.#database`SELECT 1 AS alive`;
	}

	async prune(before: number): Promise<void> {
		await this.#database`DELETE FROM rabbitmail_server_stats WHERE bucket < ${before}`;
	}
}
