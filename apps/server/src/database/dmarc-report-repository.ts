import type { SQL } from "bun";
import type { DmarcReport } from "../mail/dmarc-report.ts";

export const DMARC_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
export const MAX_DMARC_REPORTS_PER_DAY = 500;

export interface DmarcDay {
	day: string;
	passed: number;
	failed: number;
}

export interface DmarcSource {
	sourceIp: string;
	headerFrom: string;
	messages: number;
	passed: number;
	failed: number;
	dkimPassed: number;
	spfPassed: number;
	dkimDomains: string[];
	reporters: string[];
	lastSeen: string;
}

export interface DmarcSummary {
	reports: number;
	messages: number;
	passed: number;
	failed: number;
	policy: string | null;
	days: DmarcDay[];
	sources: DmarcSource[];
}

export type DmarcAddResult = "added" | "duplicate" | "limited";

interface RecordRow {
	organization: string;
	end_at: string;
	source_ip: string;
	message_count: number | bigint | string;
	dkim: string;
	spf: string;
	header_from: string;
	dkim_domains: string;
}

export class DmarcReportRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async add(domainId: string, report: DmarcReport, now = new Date()): Promise<DmarcAddResult> {
		const existing = await this.#database`
      SELECT id FROM rabbitmail_dmarc_reports
      WHERE domain_id = ${domainId} AND organization = ${report.orgName} AND report_id = ${report.reportId}
    `;

		if (existing.length > 0) {
			return "duplicate";
		}

		const recent = await this.#database<Array<{ amount: number | bigint | string }>>`
      SELECT COUNT(*) AS amount FROM rabbitmail_dmarc_reports
      WHERE domain_id = ${domainId} AND received_at >= ${new Date(now.valueOf() - 24 * 60 * 60 * 1000).toISOString()}
    `;

		if (Number(recent[0]?.amount ?? 0) >= MAX_DMARC_REPORTS_PER_DAY) {
			return "limited";
		}

		const id = crypto.randomUUID();

		try {
			await this.#database.begin(async (transaction) => {
				await transaction`
          INSERT INTO rabbitmail_dmarc_reports (id, domain_id, organization, report_id, policy, begin_at, end_at, received_at)
          VALUES (${id}, ${domainId}, ${report.orgName}, ${report.reportId}, ${report.policy}, ${report.beginAt}, ${report.endAt}, ${now.toISOString()})
        `;

				for (const [position, record] of report.records.entries()) {
					await transaction`
            INSERT INTO rabbitmail_dmarc_records (report_id, position, source_ip, message_count, disposition, dkim, spf, header_from, dkim_domains, spf_domain)
            VALUES (${id}, ${position}, ${record.sourceIp}, ${record.count}, ${record.disposition}, ${record.dkim}, ${record.spf}, ${record.headerFrom}, ${record.dkimDomains.join(" ")}, ${record.spfDomain})
          `;
				}
			});
		} catch (error) {
			const raced = await this.#database`
        SELECT id FROM rabbitmail_dmarc_reports
        WHERE domain_id = ${domainId} AND organization = ${report.orgName} AND report_id = ${report.reportId}
      `;

			if (raced.length > 0) {
				return "duplicate";
			}

			throw error;
		}

		return "added";
	}

	async prune(now = new Date()): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_dmarc_reports WHERE received_at < ${new Date(now.valueOf() - DMARC_RETENTION_MS).toISOString()}
    `;
	}

	async summary(domainId: string, since: Date, sourceLimit = 25): Promise<DmarcSummary> {
		const reports = await this.#database<Array<{ id: string; policy: string; end_at: string }>>`
      SELECT id, policy, end_at FROM rabbitmail_dmarc_reports
      WHERE domain_id = ${domainId} AND end_at >= ${since.toISOString()}
      ORDER BY end_at DESC
    `;
		const rows = await this.#database<RecordRow[]>`
      SELECT report.organization, report.end_at, record.source_ip, record.message_count, record.dkim, record.spf, record.header_from, record.dkim_domains
      FROM rabbitmail_dmarc_records record
      JOIN rabbitmail_dmarc_reports report ON report.id = record.report_id
      WHERE report.domain_id = ${domainId} AND report.end_at >= ${since.toISOString()}
    `;
		const days = new Map<string, DmarcDay>();
		const sources = new Map<string, DmarcSource & { reporterSet: Set<string>; dkimSet: Set<string> }>();
		let passed = 0;
		let failed = 0;

		for (const row of rows) {
			const messages = Number(row.message_count);
			const ok = row.dkim === "pass" || row.spf === "pass";
			const dayKey = row.end_at.slice(0, 10);
			const day = days.get(dayKey) ?? { day: dayKey, passed: 0, failed: 0 };
			day[ok ? "passed" : "failed"] += messages;
			days.set(dayKey, day);
			passed += ok ? messages : 0;
			failed += ok ? 0 : messages;

			const key = `${row.source_ip} ${row.header_from}`;
			const source = sources.get(key) ?? {
				sourceIp: row.source_ip,
				headerFrom: row.header_from,
				messages: 0,
				passed: 0,
				failed: 0,
				dkimPassed: 0,
				spfPassed: 0,
				dkimDomains: [],
				reporters: [],
				lastSeen: row.end_at,
				reporterSet: new Set<string>(),
				dkimSet: new Set<string>(),
			};
			source.messages += messages;
			source[ok ? "passed" : "failed"] += messages;
			source.dkimPassed += row.dkim === "pass" ? messages : 0;
			source.spfPassed += row.spf === "pass" ? messages : 0;
			source.reporterSet.add(row.organization);

			for (const domain of row.dkim_domains.split(" ").filter(Boolean)) {
				source.dkimSet.add(domain);
			}

			if (row.end_at > source.lastSeen) {
				source.lastSeen = row.end_at;
			}

			sources.set(key, source);
		}

		return {
			reports: reports.length,
			messages: passed + failed,
			passed,
			failed,
			policy: reports[0]?.policy ?? null,
			days: [...days.values()].sort((left, right) => left.day.localeCompare(right.day)),
			sources: [...sources.values()]
				.sort((left, right) => right.failed - left.failed || right.messages - left.messages)
				.slice(0, sourceLimit)
				.map(({ reporterSet, dkimSet, ...source }) => ({ ...source, reporters: [...reporterSet].sort(), dkimDomains: [...dkimSet].sort() })),
		};
	}
}
