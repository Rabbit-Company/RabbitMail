import type { SQL } from "bun";
import type { CachedMtaStsPolicy, MtaStsMode, MtaStsPolicyStore } from "@rabbitmail/smtp";

export const MTA_STS_MODES: readonly MtaStsMode[] = ["testing", "enforce", "none"];
export type MtaStsSetting = MtaStsMode | "automatic";

export interface MtaStsDecision {
	mode: MtaStsMode;
	automatic: boolean;
	detail: string | null;
}

export interface MxCertificateCheck {
	check(domain: string, hosts: string[]): Promise<{ valid: boolean; detail: string | null }>;
}
const REPORT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const MAX_FAILURES_PER_REPORT = 20;

export interface TlsReportFailure {
	resultType: string;
	sendingMtaIp: string;
	receivingMxHostname: string;
	failedSessions: number;
	reason: string;
}

export interface TlsReport {
	organization: string;
	reportId: string;
	startAt: string;
	endAt: string;
	policyType: string;
	successful: number;
	failed: number;
	failures: TlsReportFailure[];
}

export interface StoredTlsReport extends TlsReport {
	receivedAt: string;
}

export interface TlsReportSummary {
	successful: number;
	failed: number;
	reports: StoredTlsReport[];
}

interface ReportRow {
	organization: string;
	report_id: string;
	start_at: string;
	end_at: string;
	policy_type: string;
	successful: number | bigint | string;
	failed: number | bigint | string;
	failures: string;
	received_at: string;
}

interface PolicyRow {
	domain: string;
	policy_id: string;
	mode: string;
	mx: string;
	max_age: number | bigint | string;
	fetched_at: number | bigint | string;
	expires_at: number | bigint | string;
}

function count(value: number | bigint | string): number {
	return Number(value);
}

function isMode(value: unknown): value is MtaStsMode {
	return typeof value === "string" && (MTA_STS_MODES as readonly string[]).includes(value);
}

export class MtaStsSettingsRepository {
	readonly #database: SQL;
	readonly #certificates: MxCertificateCheck | undefined;

	constructor(database: SQL, certificates?: MxCertificateCheck) {
		this.#database = database;
		this.#certificates = certificates;
	}

	async setting(domainId: string): Promise<MtaStsSetting> {
		const [row] = await this.#database<{ mode: string }[]>`
      SELECT mode FROM rabbitmail_domain_mta_sts WHERE domain_id = ${domainId}
    `;
		return isMode(row?.mode) ? row.mode : "automatic";
	}

	async decide(domain: { id: string; name: string }, hosts: string[]): Promise<MtaStsDecision> {
		const setting = await this.setting(domain.id);

		if (setting !== "automatic") {
			return { mode: setting, automatic: false, detail: null };
		}

		if (!this.#certificates || hosts.length === 0) {
			return { mode: "testing", automatic: true, detail: "The certificates of the MX hosts are not checked on this server" };
		}

		const result = await this.#certificates.check(domain.name, hosts);
		return { mode: result.valid ? "enforce" : "testing", automatic: true, detail: result.detail };
	}

	async mode(domain: { id: string; name: string }, hosts: string[]): Promise<MtaStsMode> {
		return (await this.decide(domain, hosts)).mode;
	}

	async setMode(domainId: string, mode: MtaStsSetting, now = new Date()): Promise<void> {
		if (mode === "automatic") {
			await this.#database`DELETE FROM rabbitmail_domain_mta_sts WHERE domain_id = ${domainId}`;
			return;
		}

		if (!isMode(mode)) {
			throw new TypeError("MTA-STS mode must be automatic, testing, enforce or none");
		}

		await this.#database.begin(async (transaction) => {
			const updated = await transaction`
        UPDATE rabbitmail_domain_mta_sts SET mode = ${mode}, updated_at = ${now.toISOString()} WHERE domain_id = ${domainId}
      `;

			if (updated.count === 0) {
				await transaction`
          INSERT INTO rabbitmail_domain_mta_sts (domain_id, mode, updated_at) VALUES (${domainId}, ${mode}, ${now.toISOString()})
        `;
			}
		});
	}
}

export class TlsReportRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async add(domainId: string, report: TlsReport, now = new Date()): Promise<boolean> {
		const existing = await this.#database`
      SELECT id FROM rabbitmail_tls_reports
      WHERE domain_id = ${domainId} AND organization = ${report.organization} AND report_id = ${report.reportId}
    `;

		if (existing.length > 0) {
			return false;
		}

		await this.#database`
      DELETE FROM rabbitmail_tls_reports WHERE received_at < ${new Date(now.valueOf() - REPORT_RETENTION_MS).toISOString()}
    `;

		try {
			await this.#database`
        INSERT INTO rabbitmail_tls_reports (
          id, domain_id, organization, report_id, start_at, end_at, policy_type, successful, failed, failures, received_at
        ) VALUES (
          ${crypto.randomUUID()}, ${domainId}, ${report.organization}, ${report.reportId}, ${report.startAt}, ${report.endAt},
          ${report.policyType}, ${report.successful}, ${report.failed},
          ${JSON.stringify(report.failures.slice(0, MAX_FAILURES_PER_REPORT))}, ${now.toISOString()}
        )
      `;
			return true;
		} catch {
			return false;
		}
	}

	async summary(domainId: string, since: Date, limit = 20): Promise<TlsReportSummary> {
		const rows = await this.#database<ReportRow[]>`
      SELECT organization, report_id, start_at, end_at, policy_type, successful, failed, failures, received_at
      FROM rabbitmail_tls_reports
      WHERE domain_id = ${domainId} AND end_at >= ${since.toISOString()}
      ORDER BY end_at DESC
    `;
		const reports = rows.map((row) => ({
			organization: row.organization,
			reportId: row.report_id,
			startAt: row.start_at,
			endAt: row.end_at,
			policyType: row.policy_type,
			successful: count(row.successful),
			failed: count(row.failed),
			failures: JSON.parse(row.failures) as TlsReportFailure[],
			receivedAt: row.received_at,
		}));

		return {
			successful: reports.reduce((total, report) => total + report.successful, 0),
			failed: reports.reduce((total, report) => total + report.failed, 0),
			reports: reports.slice(0, limit),
		};
	}
}

export class DatabaseMtaStsPolicyStore implements MtaStsPolicyStore {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async get(domain: string): Promise<CachedMtaStsPolicy | null> {
		const [row] = await this.#database<PolicyRow[]>`
      SELECT domain, policy_id, mode, mx, max_age, fetched_at, expires_at FROM rabbitmail_mta_sts_policies WHERE domain = ${domain}
    `;

		if (!row || !isMode(row.mode)) {
			return null;
		}

		return {
			domain: row.domain,
			id: row.policy_id,
			mode: row.mode,
			mx: JSON.parse(row.mx) as string[],
			maxAge: count(row.max_age),
			fetchedAt: count(row.fetched_at),
			expiresAt: count(row.expires_at),
		};
	}

	async put(policy: CachedMtaStsPolicy): Promise<void> {
		await this.#database.begin(async (transaction) => {
			await transaction`DELETE FROM rabbitmail_mta_sts_policies WHERE domain = ${policy.domain} OR expires_at < ${policy.fetchedAt}`;
			await transaction`
        INSERT INTO rabbitmail_mta_sts_policies (domain, policy_id, mode, mx, max_age, fetched_at, expires_at)
        VALUES (${policy.domain}, ${policy.id}, ${policy.mode}, ${JSON.stringify(policy.mx)}, ${policy.maxAge}, ${policy.fetchedAt}, ${policy.expiresAt})
      `;
		});
	}
}
