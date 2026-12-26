import type { SQL } from "bun";
import type { MailboxLimits } from "./mailbox-repository.ts";

type StoredAmount = number | bigint | string | null;

interface MailboxRow {
	id: string;
	email: string;
	created_at: string;
	enabled: StoredAmount;
	two_factor: StoredAmount;
	standard: StoredAmount;
	domain_id: string | null;
	domain_name: string | null;
	domain_storage_limit_bytes: StoredAmount;
	domain_monthly_send_limit: StoredAmount;
	storage_limit_bytes: StoredAmount;
	monthly_send_limit: StoredAmount;
	hourly_send_limit: StoredAmount;
	storage_used_bytes: StoredAmount;
	sent_this_month: StoredAmount;
	received_this_month: StoredAmount;
}

interface DomainSummaryRow {
	domain_id: string;
	mailboxes: StoredAmount;
	storage_used_bytes: StoredAmount;
	sent_this_month: StoredAmount;
	received_this_month: StoredAmount;
}

interface DailyRow {
	day: string;
	amount: StoredAmount;
	junk?: StoredAmount;
}

export interface LimitDefaults {
	storageLimitBytes: number;
	monthlySendLimit: number;
	hourlySendLimit: number;
}

export interface AdminMailbox {
	id: string;
	email: string;
	createdAt: string;
	enabled: boolean;
	mode: "standard" | "zero-access";
	twoFactor: boolean;
	domainId: string | null;
	domainName: string | null;
	limits: MailboxLimits;
	effectiveLimits: LimitDefaults;
	storageUsedBytes: number;
	sentThisMonth: number;
	receivedThisMonth: number;
}

export interface MailboxFilter {
	id?: string;
	domain?: string;
	search?: string;
	limit?: number;
	offset?: number;
}

const MAILBOX_LIST_ALL = 1_000_000_000;

function escapeLike(value: string): string {
	return value.replace(/[!%_]/gu, (character) => `!${character}`);
}

function filterValues(filter: MailboxFilter): { id: string; domain: string; pattern: string } {
	const domain = filter.domain?.trim().toLowerCase() ?? "";
	const search = filter.search?.trim().toLowerCase() ?? "";

	return {
		id: filter.id ?? "",
		domain: domain ? `%@${escapeLike(domain)}` : "",
		pattern: search ? `%${escapeLike(search)}%` : "",
	};
}

export interface DomainUsage {
	mailboxes: number;
	storageUsedBytes: number;
	sentThisMonth: number;
	receivedThisMonth: number;
}

export interface AdminOverview {
	mailboxes: number;
	domains: number;
	verifiedDomains: number;
	storageUsedBytes: number;
	sentThisMonth: number;
	receivedThisMonth: number;
	queuedDeliveries: number;
}

export type ActivityScope = { kind: "server" } | { kind: "domain"; id: string } | { kind: "mailbox"; id: string };

export interface ActivityDay {
	day: string;
	received: number;
	junk: number;
	sent: number;
}

export const ACTIVITY_PERIODS = [7, 30, 90, 365] as const;

export const EMPTY_DOMAIN_USAGE: DomainUsage = {
	mailboxes: 0,
	storageUsedBytes: 0,
	sentThisMonth: 0,
	receivedThisMonth: 0,
};

function amount(value: StoredAmount | undefined): number {
	const result = Number(value ?? 0);

	if (!Number.isSafeInteger(result) || result < 0) {
		throw new TypeError("Stored usage amount is invalid");
	}

	return result;
}

function optionalAmount(value: StoredAmount): number | null {
	return value === null ? null : amount(value);
}

function monthStart(now: Date): string {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

function dayStart(now: Date, daysBack: number): Date {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysBack));
}

export class AdminRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async countMailboxes(filter: MailboxFilter = {}): Promise<number> {
		const { id, domain, pattern } = filterValues(filter);
		const [row] = await this.#database<{ total: number | string }[]>`
      SELECT COUNT(*) AS total
      FROM rabbitmail_accounts account
      WHERE (${id} = '' OR account.id = ${id})
        AND (${domain} = '' OR LOWER(account.email) LIKE ${domain} ESCAPE '!')
        AND (${pattern} = ''
          OR LOWER(account.email) LIKE ${pattern} ESCAPE '!'
          OR EXISTS (SELECT 1 FROM rabbitmail_aliases alias WHERE alias.account_id = account.id AND LOWER(alias.address) LIKE ${pattern} ESCAPE '!'))
    `;

		return amount(row?.total);
	}

	async listMailboxes(defaults: LimitDefaults, filter: MailboxFilter = {}, now = new Date()): Promise<AdminMailbox[]> {
		const month = monthStart(now);
		const { id, domain, pattern } = filterValues(filter);
		const limit = filter.limit ?? MAILBOX_LIST_ALL;
		const offset = filter.offset ?? 0;
		const rows = await this.#database<MailboxRow[]>`
      SELECT account.id, account.email, account.created_at,
             status.enabled,
             CASE WHEN vault_key.account_id IS NULL THEN 0 ELSE 1 END AS standard,
             CASE WHEN two_factor.confirmed_at IS NULL THEN 0 ELSE 1 END AS two_factor,
             member.domain_id,
             hosted.name AS domain_name,
             policy.storage_limit_bytes AS domain_storage_limit_bytes,
             policy.monthly_send_limit AS domain_monthly_send_limit,
             mailbox_limit.storage_limit_bytes,
             mailbox_limit.monthly_send_limit,
             mailbox_limit.hourly_send_limit,
             storage.amount AS storage_used_bytes,
             sent.amount AS sent_this_month,
             received.amount AS received_this_month
      FROM rabbitmail_accounts account
      LEFT JOIN rabbitmail_account_status status ON status.account_id = account.id
      LEFT JOIN rabbitmail_account_vault_keys vault_key ON vault_key.account_id = account.id
      LEFT JOIN rabbitmail_account_two_factor two_factor ON two_factor.account_id = account.id
      LEFT JOIN rabbitmail_domain_accounts member ON member.account_id = account.id
      LEFT JOIN rabbitmail_domains hosted ON hosted.id = member.domain_id
      LEFT JOIN rabbitmail_domain_policies policy ON policy.domain_id = member.domain_id
      LEFT JOIN rabbitmail_mailbox_limits mailbox_limit ON mailbox_limit.account_id = account.id
      LEFT JOIN (
        SELECT owner_id, SUM(plaintext_size) AS amount
        FROM rabbitmail_vault_objects
        GROUP BY owner_id
      ) storage ON storage.owner_id = account.id
      LEFT JOIN (
        SELECT account_id, SUM(accepted_recipients) AS amount
        FROM rabbitmail_mail_send_events
        WHERE created_at >= ${month}
        GROUP BY account_id
      ) sent ON sent.account_id = account.id
      LEFT JOIN (
        SELECT account_id, COUNT(*) AS amount
        FROM rabbitmail_mail_receive_events
        WHERE created_at >= ${month}
        GROUP BY account_id
      ) received ON received.account_id = account.id
      WHERE (${id} = '' OR account.id = ${id})
        AND (${domain} = '' OR LOWER(account.email) LIKE ${domain} ESCAPE '!')
        AND (${pattern} = ''
          OR LOWER(account.email) LIKE ${pattern} ESCAPE '!'
          OR EXISTS (SELECT 1 FROM rabbitmail_aliases alias WHERE alias.account_id = account.id AND LOWER(alias.address) LIKE ${pattern} ESCAPE '!'))
      ORDER BY account.email ASC
      LIMIT ${limit} OFFSET ${offset}
    `;

		const aliasRows =
			rows.length === 0
				? []
				: id
					? await this.#database<{ account_id: string; address: string; created_by: string }[]>`
              SELECT account_id, address, created_by FROM rabbitmail_aliases WHERE account_id = ${id} ORDER BY address
            `
					: await this.#database<{ account_id: string; address: string; created_by: string }[]>`
              SELECT account_id, address, created_by FROM rabbitmail_aliases ORDER BY address
            `;
		const aliases = new Map<string, string[]>();
		const privateAliases = new Map<string, number>();

		for (const alias of aliasRows) {
			if (alias.created_by === "user") {
				privateAliases.set(alias.account_id, (privateAliases.get(alias.account_id) ?? 0) + 1);
			} else {
				aliases.set(alias.account_id, [...(aliases.get(alias.account_id) ?? []), alias.address]);
			}
		}

		return rows.map((row) => {
			const limits: MailboxLimits = {
				storageLimitBytes: optionalAmount(row.storage_limit_bytes),
				monthlySendLimit: optionalAmount(row.monthly_send_limit),
				hourlySendLimit: optionalAmount(row.hourly_send_limit),
			};
			const baseStorage = row.domain_id ? amount(row.domain_storage_limit_bytes) : defaults.storageLimitBytes;
			const baseSend = row.domain_id ? amount(row.domain_monthly_send_limit) : defaults.monthlySendLimit;

			return {
				id: row.id,
				email: row.email,
				createdAt: row.created_at,
				enabled: amount(row.enabled ?? 1) === 1,
				mode: amount(row.standard) === 1 ? "standard" : "zero-access",
				twoFactor: amount(row.two_factor) === 1,
				aliases: aliases.get(row.id) ?? [],
				privateAliases: privateAliases.get(row.id) ?? 0,
				domainId: row.domain_id,
				domainName: row.domain_name,
				limits,
				effectiveLimits: {
					storageLimitBytes: limits.storageLimitBytes ?? baseStorage,
					monthlySendLimit: limits.monthlySendLimit ?? baseSend,
					hourlySendLimit: limits.hourlySendLimit ?? defaults.hourlySendLimit,
				},
				storageUsedBytes: amount(row.storage_used_bytes),
				sentThisMonth: amount(row.sent_this_month),
				receivedThisMonth: amount(row.received_this_month),
			};
		});
	}

	async domainUsage(now = new Date()): Promise<Map<string, DomainUsage>> {
		const month = monthStart(now);
		const rows = await this.#database<DomainSummaryRow[]>`
      SELECT member.domain_id,
             COUNT(*) AS mailboxes,
             SUM(COALESCE(storage.amount, 0)) AS storage_used_bytes,
             SUM(COALESCE(sent.amount, 0)) AS sent_this_month,
             SUM(COALESCE(received.amount, 0)) AS received_this_month
      FROM rabbitmail_domain_accounts member
      LEFT JOIN (
        SELECT owner_id, SUM(plaintext_size) AS amount
        FROM rabbitmail_vault_objects
        GROUP BY owner_id
      ) storage ON storage.owner_id = member.account_id
      LEFT JOIN (
        SELECT account_id, SUM(accepted_recipients) AS amount
        FROM rabbitmail_mail_send_events
        WHERE created_at >= ${month}
        GROUP BY account_id
      ) sent ON sent.account_id = member.account_id
      LEFT JOIN (
        SELECT account_id, COUNT(*) AS amount
        FROM rabbitmail_mail_receive_events
        WHERE created_at >= ${month}
        GROUP BY account_id
      ) received ON received.account_id = member.account_id
      GROUP BY member.domain_id
    `;

		return new Map(
			rows.map((row) => [
				row.domain_id,
				{
					mailboxes: amount(row.mailboxes),
					storageUsedBytes: amount(row.storage_used_bytes),
					sentThisMonth: amount(row.sent_this_month),
					receivedThisMonth: amount(row.received_this_month),
				},
			]),
		);
	}

	async overview(now = new Date()): Promise<AdminOverview> {
		const month = monthStart(now);
		const [mailboxes, domains, storage, sent, received, queued] = await Promise.all([
			this.#database<Array<{ amount: StoredAmount }>>`
        SELECT COUNT(*) AS amount FROM rabbitmail_accounts
      `,
			this.#database<Array<{ amount: StoredAmount; verified: StoredAmount }>>`
        SELECT COUNT(*) AS amount,
               SUM(CASE WHEN verified_at IS NULL THEN 0 ELSE 1 END) AS verified
        FROM rabbitmail_domains
      `,
			this.#database<Array<{ amount: StoredAmount }>>`
        SELECT SUM(plaintext_size) AS amount FROM rabbitmail_vault_objects
      `,
			this.#database<Array<{ amount: StoredAmount }>>`
        SELECT SUM(accepted_recipients) AS amount
        FROM rabbitmail_mail_send_events
        WHERE created_at >= ${month}
      `,
			this.#database<Array<{ amount: StoredAmount }>>`
        SELECT COUNT(*) AS amount
        FROM rabbitmail_mail_receive_events
        WHERE created_at >= ${month}
      `,
			this.#database<Array<{ amount: StoredAmount }>>`
        SELECT COUNT(*) AS amount
        FROM rabbitmail_outbound_recipients
        WHERE status = 'queued'
      `,
		]);

		return {
			mailboxes: amount(mailboxes[0]?.amount),
			domains: amount(domains[0]?.amount),
			verifiedDomains: amount(domains[0]?.verified),
			storageUsedBytes: amount(storage[0]?.amount),
			sentThisMonth: amount(sent[0]?.amount),
			receivedThisMonth: amount(received[0]?.amount),
			queuedDeliveries: amount(queued[0]?.amount),
		};
	}

	async activity(scope: ActivityScope, days: number, now = new Date()): Promise<ActivityDay[]> {
		if (!ACTIVITY_PERIODS.includes(days as (typeof ACTIVITY_PERIODS)[number])) {
			throw new TypeError(`Period must be one of ${ACTIVITY_PERIODS.join(", ")} days`);
		}

		const since = dayStart(now, days - 1).toISOString();
		const [received, sent] = await Promise.all([this.#receivedByDay(scope, since), this.#sentByDay(scope, since)]);
		const series = new Map<string, ActivityDay>();

		for (let index = days - 1; index >= 0; index -= 1) {
			const day = dayStart(now, index).toISOString().slice(0, 10);
			series.set(day, { day, received: 0, junk: 0, sent: 0 });
		}

		for (const row of received) {
			const entry = series.get(row.day);

			if (entry) {
				entry.junk = amount(row.junk);
				entry.received = amount(row.amount) - entry.junk;
			}
		}

		for (const row of sent) {
			const entry = series.get(row.day);

			if (entry) {
				entry.sent = amount(row.amount);
			}
		}

		return [...series.values()];
	}

	#receivedByDay(scope: ActivityScope, since: string): Promise<DailyRow[]> {
		if (scope.kind === "mailbox") {
			return this.#database<DailyRow[]>`
        SELECT SUBSTR(created_at, 1, 10) AS day, COUNT(*) AS amount, SUM(junk) AS junk
        FROM rabbitmail_mail_receive_events
        WHERE account_id = ${scope.id} AND created_at >= ${since}
        GROUP BY SUBSTR(created_at, 1, 10)
      `;
		}

		if (scope.kind === "domain") {
			return this.#database<DailyRow[]>`
        SELECT SUBSTR(event.created_at, 1, 10) AS day, COUNT(*) AS amount,
               SUM(event.junk) AS junk
        FROM rabbitmail_mail_receive_events event
        JOIN rabbitmail_domain_accounts member ON member.account_id = event.account_id
        WHERE member.domain_id = ${scope.id} AND event.created_at >= ${since}
        GROUP BY SUBSTR(event.created_at, 1, 10)
      `;
		}

		return this.#database<DailyRow[]>`
      SELECT SUBSTR(created_at, 1, 10) AS day, COUNT(*) AS amount, SUM(junk) AS junk
      FROM rabbitmail_mail_receive_events
      WHERE created_at >= ${since}
      GROUP BY SUBSTR(created_at, 1, 10)
    `;
	}

	#sentByDay(scope: ActivityScope, since: string): Promise<DailyRow[]> {
		if (scope.kind === "mailbox") {
			return this.#database<DailyRow[]>`
        SELECT SUBSTR(created_at, 1, 10) AS day, SUM(accepted_recipients) AS amount
        FROM rabbitmail_mail_send_events
        WHERE account_id = ${scope.id} AND created_at >= ${since}
        GROUP BY SUBSTR(created_at, 1, 10)
      `;
		}

		if (scope.kind === "domain") {
			return this.#database<DailyRow[]>`
        SELECT SUBSTR(event.created_at, 1, 10) AS day,
               SUM(event.accepted_recipients) AS amount
        FROM rabbitmail_mail_send_events event
        JOIN rabbitmail_domain_accounts member ON member.account_id = event.account_id
        WHERE member.domain_id = ${scope.id} AND event.created_at >= ${since}
        GROUP BY SUBSTR(event.created_at, 1, 10)
      `;
		}

		return this.#database<DailyRow[]>`
      SELECT SUBSTR(created_at, 1, 10) AS day, SUM(accepted_recipients) AS amount
      FROM rabbitmail_mail_send_events
      WHERE created_at >= ${since}
      GROUP BY SUBSTR(created_at, 1, 10)
    `;
	}
}
