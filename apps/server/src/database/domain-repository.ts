import type { SQL } from "bun";
import { domainToASCII } from "node:url";

interface DomainRow {
	id: string;
	name: string;
	verification_token: string;
	verified_at: string | null;
	created_by: string;
	created_at: string;
	updated_at: string;
	max_accounts: number | bigint | string;
	storage_limit_bytes: number | bigint | string;
	monthly_send_limit: number | bigint | string;
}

export interface DomainPolicy {
	maxAccounts: number;
	storageLimitBytes: number;
	monthlySendLimit: number;
}

export interface HostedDomain extends DomainPolicy {
	id: string;
	name: string;
	verificationToken: string;
	verifiedAt: string | null;
	createdBy: string;
	createdAt: string;
	updatedAt: string;
}

export class DomainAlreadyExistsError extends Error {
	constructor() {
		super("Domain already exists");
		this.name = "DomainAlreadyExistsError";
	}
}

export class DomainNotEmptyError extends Error {
	constructor() {
		super("Delete or move this domain's mailboxes before deleting the domain");
		this.name = "DomainNotEmptyError";
	}
}

export function normalizeDomain(value: string): string {
	const normalized = domainToASCII(value.trim().toLowerCase()).replace(/\.$/u, "");
	const labels = normalized.split(".");

	if (
		!normalized ||
		normalized.length > 253 ||
		labels.length < 2 ||
		labels.some((label) => label.length < 1 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label)) ||
		normalized.endsWith(".local") ||
		normalized.endsWith(".localhost")
	) {
		throw new TypeError("Domain name is invalid");
	}

	return normalized;
}

function validatePolicy(policy: DomainPolicy): DomainPolicy {
	if (!Number.isSafeInteger(policy.maxAccounts) || policy.maxAccounts < 1 || policy.maxAccounts > 100000) {
		throw new TypeError("Maximum account count must be from 1 to 100000");
	}

	if (!Number.isSafeInteger(policy.storageLimitBytes) || policy.storageLimitBytes < 1) {
		throw new TypeError("Domain storage limit is invalid");
	}

	if (!Number.isSafeInteger(policy.monthlySendLimit) || policy.monthlySendLimit < 0) {
		throw new TypeError("Monthly send limit is invalid");
	}

	return policy;
}

function numberValue(value: number | bigint | string): number {
	const result = Number(value);

	if (!Number.isSafeInteger(result) || result < 0) {
		throw new TypeError("Stored domain policy is invalid");
	}

	return result;
}

export function token(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
}

function fromRow(row: DomainRow): HostedDomain {
	return {
		id: row.id,
		name: row.name,
		verificationToken: row.verification_token,
		verifiedAt: row.verified_at,
		createdBy: row.created_by,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		maxAccounts: numberValue(row.max_accounts),
		storageLimitBytes: numberValue(row.storage_limit_bytes),
		monthlySendLimit: numberValue(row.monthly_send_limit),
	};
}

export class DomainRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async create(
		createdBy: string,
		name: string,
		policy: DomainPolicy = {
			maxAccounts: 5,
			storageLimitBytes: 5 * 1024 * 1024 * 1024,
			monthlySendLimit: 1000,
		},
		now = new Date(),
	): Promise<HostedDomain> {
		const normalized = normalizeDomain(name);
		const limits = validatePolicy(policy);

		const alternative = await this.#database`SELECT name FROM rabbitmail_alternative_domains WHERE name = ${normalized}`;

		if (alternative.length > 0 || (await this.findByName(normalized))) {
			throw new DomainAlreadyExistsError();
		}

		const id = crypto.randomUUID();
		const verificationToken = token();
		const createdAt = now.toISOString();

		await this.#database.begin(async (transaction) => {
			await transaction`
        INSERT INTO rabbitmail_domains (
          id, name, verification_token, verified_at,
          created_by, created_at, updated_at
        ) VALUES (
          ${id}, ${normalized}, ${verificationToken}, ${null},
          ${createdBy}, ${createdAt}, ${createdAt}
        )
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_policies (
          domain_id, max_accounts, storage_limit_bytes, monthly_send_limit, updated_at
        ) VALUES (
          ${id}, ${limits.maxAccounts}, ${limits.storageLimitBytes},
          ${limits.monthlySendLimit}, ${createdAt}
        )
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_quota_state (domain_id, revision)
        VALUES (${id}, 0)
      `;
		});

		return {
			id,
			name: normalized,
			verificationToken,
			verifiedAt: null,
			createdBy,
			createdAt,
			updatedAt: createdAt,
			...limits,
		};
	}

	async list(): Promise<HostedDomain[]> {
		const rows = await this.#database<DomainRow[]>`
      SELECT hosted_domain.id, hosted_domain.name, hosted_domain.verification_token,
             hosted_domain.verified_at, hosted_domain.created_by,
             hosted_domain.created_at, hosted_domain.updated_at,
             policy.max_accounts, policy.storage_limit_bytes, policy.monthly_send_limit
      FROM rabbitmail_domains hosted_domain
      JOIN rabbitmail_domain_policies policy ON policy.domain_id = hosted_domain.id
      ORDER BY hosted_domain.created_at ASC, hosted_domain.id ASC
    `;
		return rows.map(fromRow);
	}

	async findById(id: string): Promise<HostedDomain | null> {
		if (!/^[0-9a-f-]{36}$/u.test(id)) {
			return null;
		}

		const rows = await this.#database<DomainRow[]>`
      SELECT hosted_domain.id, hosted_domain.name, hosted_domain.verification_token,
             hosted_domain.verified_at, hosted_domain.created_by,
             hosted_domain.created_at, hosted_domain.updated_at,
             policy.max_accounts, policy.storage_limit_bytes, policy.monthly_send_limit
      FROM rabbitmail_domains hosted_domain
      JOIN rabbitmail_domain_policies policy ON policy.domain_id = hosted_domain.id
      WHERE hosted_domain.id = ${id}
      LIMIT 1
    `;
		const row = rows[0];
		return row ? fromRow(row) : null;
	}

	async findByName(name: string): Promise<HostedDomain | null> {
		const normalized = normalizeDomain(name);
		const rows = await this.#database<DomainRow[]>`
      SELECT hosted_domain.id, hosted_domain.name, hosted_domain.verification_token,
             hosted_domain.verified_at, hosted_domain.created_by,
             hosted_domain.created_at, hosted_domain.updated_at,
             policy.max_accounts, policy.storage_limit_bytes, policy.monthly_send_limit
      FROM rabbitmail_domains hosted_domain
      JOIN rabbitmail_domain_policies policy ON policy.domain_id = hosted_domain.id
      WHERE hosted_domain.name = ${normalized}
      LIMIT 1
    `;
		const row = rows[0];
		return row ? fromRow(row) : null;
	}

	async updatePolicy(id: string, policy: DomainPolicy, now = new Date()): Promise<HostedDomain | null> {
		const limits = validatePolicy(policy);

		if (!(await this.findById(id))) {
			return null;
		}

		const updatedAt = now.toISOString();
		await this.#database.begin(async (transaction) => {
			await transaction`
        UPDATE rabbitmail_domain_policies
        SET max_accounts = ${limits.maxAccounts},
            storage_limit_bytes = ${limits.storageLimitBytes},
            monthly_send_limit = ${limits.monthlySendLimit},
            updated_at = ${updatedAt}
        WHERE domain_id = ${id}
      `;
			await transaction`
        UPDATE rabbitmail_domains SET updated_at = ${updatedAt} WHERE id = ${id}
      `;
		});

		return this.findById(id);
	}

	async remove(id: string): Promise<boolean> {
		if (!(await this.findById(id))) {
			return false;
		}

		await this.#database.begin(async (transaction) => {
			const members = await transaction<Array<{ amount: number | bigint | string }>>`
        SELECT COUNT(*) AS amount FROM rabbitmail_domain_accounts WHERE domain_id = ${id}
      `;

			if (Number(members[0]?.amount ?? 0) > 0) {
				throw new DomainNotEmptyError();
			}

			await transaction`DELETE FROM rabbitmail_alternative_domains WHERE domain_id = ${id}`;
			await transaction`DELETE FROM rabbitmail_domains WHERE id = ${id}`;
		});

		return true;
	}

	async markVerified(id: string, now = new Date()): Promise<HostedDomain | null> {
		const current = await this.findById(id);

		if (!current) {
			return null;
		}

		const verifiedAt = current.verifiedAt ?? now.toISOString();
		const updatedAt = now.toISOString();

		await this.#database`
      UPDATE rabbitmail_domains
      SET verified_at = ${verifiedAt}, updated_at = ${updatedAt}
      WHERE id = ${id}
    `;

		return {
			...current,
			verifiedAt,
			updatedAt,
		};
	}
}
