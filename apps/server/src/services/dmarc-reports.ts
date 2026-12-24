import type { SQL } from "bun";
import type { DmarcReportRepository } from "../database/dmarc-report-repository.ts";
import { DmarcReportError, reportsInMessage } from "../mail/dmarc-report.ts";

export const DMARC_REPORT_LOCAL_PART = "dmarc-reports";

export interface ReportCollector {
	accepts(address: string): Promise<boolean>;
	collect(address: string, raw: Uint8Array): Promise<boolean>;
}

export function dmarcReportAddress(domain: string): string {
	return `${DMARC_REPORT_LOCAL_PART}@${domain.toLowerCase()}`;
}

export function isReportAddress(address: string): boolean {
	return address.toLowerCase().startsWith(`${DMARC_REPORT_LOCAL_PART}@`);
}

export class DmarcReportCollector implements ReportCollector {
	readonly #database: SQL;
	readonly #reports: DmarcReportRepository;
	readonly #log: (message: string) => void;

	constructor(database: SQL, reports: DmarcReportRepository, log: (message: string) => void = () => undefined) {
		this.#database = database;
		this.#reports = reports;
		this.#log = log;
	}

	async #domain(address: string): Promise<{ id: string; name: string } | null> {
		const normalized = address.trim().toLowerCase();

		if (!isReportAddress(normalized)) {
			return null;
		}

		const owned = await this.#database`
      SELECT id FROM rabbitmail_accounts WHERE email = ${normalized}
      UNION ALL
      SELECT address FROM rabbitmail_aliases WHERE address = ${normalized}
    `;

		if (owned.length > 0) {
			return null;
		}

		const rows = await this.#database<Array<{ id: string; name: string }>>`
      SELECT id, name FROM rabbitmail_domains
      WHERE name = ${normalized.slice(normalized.indexOf("@") + 1)} AND verified_at IS NOT NULL
      LIMIT 1
    `;
		return rows[0] ?? null;
	}

	async accepts(address: string): Promise<boolean> {
		return (await this.#domain(address)) !== null;
	}

	async addresses(): Promise<string[]> {
		const rows = await this.#database<Array<{ name: string }>>`
      SELECT name FROM rabbitmail_domains WHERE verified_at IS NOT NULL
    `;
		const candidates = rows.map((row) => dmarcReportAddress(row.name));
		const owned = new Set(
			(
				await this.#database<Array<{ address: string }>>`
          SELECT email AS address FROM rabbitmail_accounts WHERE email LIKE ${`${DMARC_REPORT_LOCAL_PART}@%`}
          UNION ALL
          SELECT address FROM rabbitmail_aliases WHERE address LIKE ${`${DMARC_REPORT_LOCAL_PART}@%`}
        `
			).map((row) => row.address),
		);
		return candidates.filter((candidate) => !owned.has(candidate));
	}

	async collect(address: string, raw: Uint8Array): Promise<boolean> {
		const domain = await this.#domain(address);

		if (!domain) {
			return true;
		}

		let reports;

		try {
			reports = await reportsInMessage(raw);
		} catch (error) {
			this.#log(`DMARC report for ${domain.name} was ignored: ${error instanceof DmarcReportError ? error.message : "it could not be read"}`);
			return true;
		}

		for (const report of reports) {
			if (report.domain !== domain.name) {
				this.#log(`DMARC report from ${report.orgName} for ${report.domain} was sent to ${domain.name} and ignored`);
				continue;
			}

			try {
				const result = await this.#reports.add(domain.id, report);

				if (result === "limited") {
					this.#log(`DMARC report from ${report.orgName} for ${domain.name} was ignored because the daily limit was reached`);
				}
			} catch (error) {
				console.error("DMARC report could not be stored", error);
				return false;
			}
		}

		return true;
	}
}
