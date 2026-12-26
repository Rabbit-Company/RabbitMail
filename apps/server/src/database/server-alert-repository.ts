import type { SQL } from "bun";

export interface ServerAlert {
	key: string;
	event: string;
	data: Record<string, unknown>;
	startedAt: string;
}

export class ServerAlertRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async list(): Promise<ServerAlert[]> {
		const rows = await this.#database<Array<{ alert_key: string; event: string; data: string; started_at: string }>>`
      SELECT alert_key, event, data, started_at FROM rabbitmail_server_alerts ORDER BY started_at ASC, alert_key ASC
    `;
		return rows.map((row) => ({ key: row.alert_key, event: row.event, data: parseData(row.data), startedAt: row.started_at }));
	}

	async start(alert: ServerAlert): Promise<boolean> {
		const existing = await this.#database<Array<{ alert_key: string }>>`
      SELECT alert_key FROM rabbitmail_server_alerts WHERE alert_key = ${alert.key}
    `;

		if (existing.length > 0) {
			return false;
		}

		await this.#database`
      INSERT INTO rabbitmail_server_alerts (alert_key, event, data, started_at)
      VALUES (${alert.key}, ${alert.event}, ${JSON.stringify(alert.data)}, ${alert.startedAt})
    `;
		return true;
	}

	async end(key: string): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_server_alerts WHERE alert_key = ${key}
    `;
	}

	async clear(events: readonly string[]): Promise<void> {
		for (const event of events) {
			await this.#database`
        DELETE FROM rabbitmail_server_alerts WHERE event = ${event}
      `;
		}
	}
}

function parseData(value: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(value);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}
