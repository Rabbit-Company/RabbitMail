import type { SQL } from "bun";

export class DaneHostRepository {
	constructor(private readonly database: SQL) {}

	async enabled(hostname: string): Promise<boolean> {
		const rows = await this.database<Array<{ hostname: string }>>`
      SELECT hostname FROM rabbitmail_dane_hosts WHERE hostname = ${hostname} LIMIT 1
    `;
		return rows.length > 0;
	}

	async set(hostname: string, enabled: boolean): Promise<void> {
		if (enabled) {
			const exists = await this.enabled(hostname);
			if (!exists) {
				await this.database`
          INSERT INTO rabbitmail_dane_hosts (hostname, enabled_at) VALUES (${hostname}, ${new Date().toISOString()})
        `;
			}
		} else {
			await this.database`DELETE FROM rabbitmail_dane_hosts WHERE hostname = ${hostname}`;
		}
	}
}
