import type { SQL } from "bun";
import { parseVaultRegistration, type VaultRegistration } from "@rabbitmail/protocol";
import { hashServerPassword } from "../auth/password.ts";
import type { Account } from "./account-repository.ts";
import type { HostedDomain } from "./domain-repository.ts";

interface LicenseRow {
	id: string;
	domain_id: string;
	label: string;
	expires_at: string | null;
	redeemed_by: string | null;
	redeemed_at: string | null;
	revoked_at: string | null;
	created_at: string;
}

interface SecretLicenseRow extends LicenseRow {
	secret_hash: string;
}

interface InvitationRow {
	id: string;
	domain_id: string;
	email: string;
	expires_at: string;
	used_by: string | null;
	used_at: string | null;
	revoked_at: string | null;
	created_by: string;
	created_at: string;
}

interface SecretInvitationRow extends InvitationRow {
	secret_hash: string;
	storage_limit_bytes: number | bigint | string | null;
	monthly_send_limit: number | bigint | string | null;
}

interface InvitationViewRow extends InvitationRow {
	storage_limit_bytes: number | bigint | string | null;
	monthly_send_limit: number | bigint | string | null;
}

interface AccountRow {
	id: string;
	email: string;
	vault_registration: string;
	created_at: string;
	updated_at: string;
}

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

export interface DomainLicenseKey {
	id: string;
	domainId: string;
	label: string;
	expiresAt: string | null;
	redeemedBy: string | null;
	redeemedAt: string | null;
	revokedAt: string | null;
	createdAt: string;
}

export interface CreatedDomainLicenseKey extends DomainLicenseKey {
	key: string;
}

export interface DomainMailbox {
	id: string;
	email: string;
	createdAt: string;
	manager: boolean;
	enabled: boolean;
	storageLimitBytes: number | null;
	monthlySendLimit: number | null;
	storageUsedBytes: number;
	sentThisMonth: number;
}

export interface DomainMailboxInvitation {
	id: string;
	domainId: string;
	email: string;
	expiresAt: string;
	usedBy: string | null;
	usedAt: string | null;
	revokedAt: string | null;
	createdBy: string;
	createdAt: string;
	storageLimitBytes: number | null;
	monthlySendLimit: number | null;
}

export interface CreatedDomainMailboxInvitation extends DomainMailboxInvitation {
	secret: string;
}

export interface DomainUsage {
	accountCount: number;
	activeInvitations: number;
	storageUsedBytes: number;
	sentThisMonth: number;
}

export interface CreateDomainMailboxInput {
	email: string;
	authenticationPassword: string;
	vaultRegistration: unknown;
}

export interface RegisteredDomainManager {
	account: Account;
	domain: HostedDomain;
}

export class InvalidDomainLicenseError extends Error {
	constructor(message = "Domain manager invitation is invalid, expired or already used") {
		super(message);
		this.name = "InvalidDomainLicenseError";
	}
}

export class DomainAccountLimitError extends Error {
	constructor() {
		super("The domain account limit has been reached");
		this.name = "DomainAccountLimitError";
	}
}

export class DomainAccountExistsError extends Error {
	constructor() {
		super("An account with this email address already exists");
		this.name = "DomainAccountExistsError";
	}
}

export class DomainManagerRequiredError extends Error {
	constructor() {
		super("Domain manager access is required");
		this.name = "DomainManagerRequiredError";
	}
}

export class InvalidDomainInvitationError extends Error {
	constructor(message = "Mailbox invitation is invalid, expired or already used") {
		super(message);
		this.name = "InvalidDomainInvitationError";
	}
}

export class DomainInvitationExistsError extends Error {
	constructor() {
		super("An active invitation already exists for this email address");
		this.name = "DomainInvitationExistsError";
	}
}

export class DomainMailboxProtectedError extends Error {
	constructor() {
		super("Domain manager accounts cannot be suspended");
		this.name = "DomainMailboxProtectedError";
	}
}

function safeNumber(value: number | bigint | string): number {
	const result = Number(value);

	if (!Number.isSafeInteger(result) || result < 0) {
		throw new TypeError("Stored domain value is invalid");
	}

	return result;
}

function licenseFromRow(row: LicenseRow): DomainLicenseKey {
	return {
		id: row.id,
		domainId: row.domain_id,
		label: row.label,
		expiresAt: row.expires_at,
		redeemedBy: row.redeemed_by,
		redeemedAt: row.redeemed_at,
		revokedAt: row.revoked_at,
		createdAt: row.created_at,
	};
}

function invitationFromRow(row: InvitationRow): DomainMailboxInvitation {
	const limits = row as InvitationViewRow;
	return {
		id: row.id,
		domainId: row.domain_id,
		email: row.email,
		expiresAt: row.expires_at,
		usedBy: row.used_by,
		usedAt: row.used_at,
		revokedAt: row.revoked_at,
		createdBy: row.created_by,
		createdAt: row.created_at,
		storageLimitBytes: limits.storage_limit_bytes === null ? null : safeNumber(limits.storage_limit_bytes),
		monthlySendLimit: limits.monthly_send_limit === null ? null : safeNumber(limits.monthly_send_limit),
	};
}

function validMailboxLimits(
	storageLimitBytes: number | null,
	monthlySendLimit: number | null,
	domain: { storage_limit_bytes: number | bigint | string; monthly_send_limit: number | bigint | string },
): void {
	if (
		storageLimitBytes !== null &&
		(!Number.isSafeInteger(storageLimitBytes) || storageLimitBytes < 1 || storageLimitBytes > safeNumber(domain.storage_limit_bytes))
	) {
		throw new TypeError("Mailbox storage limit must fit within the domain storage limit");
	}

	if (
		monthlySendLimit !== null &&
		(!Number.isSafeInteger(monthlySendLimit) || monthlySendLimit < 0 || monthlySendLimit > safeNumber(domain.monthly_send_limit))
	) {
		throw new TypeError("Mailbox send limit must fit within the domain monthly send limit");
	}
}

function domainFromRow(row: DomainRow): HostedDomain {
	return {
		id: row.id,
		name: row.name,
		verificationToken: row.verification_token,
		verifiedAt: row.verified_at,
		createdBy: row.created_by,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		maxAccounts: safeNumber(row.max_accounts),
		storageLimitBytes: safeNumber(row.storage_limit_bytes),
		monthlySendLimit: safeNumber(row.monthly_send_limit),
	};
}

function accountFromRow(row: AccountRow): Account {
	return {
		id: row.id,
		email: row.email,
		vaultRegistration: parseVaultRegistration(JSON.parse(row.vault_registration)),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function normalizeEmail(value: string): string {
	const email = value.trim().toLowerCase();

	if (email.length < 3 || email.length > 320 || email.includes(" ") || !/^[^@]+@[^@]+$/u.test(email)) {
		throw new TypeError("Email address is invalid");
	}

	return email;
}

function monthStart(now: Date): string {
	return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

function emailDomain(email: string): string {
	return email.slice(email.lastIndexOf("@") + 1);
}

async function secretHash(secret: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
	return Buffer.from(digest).toString("hex");
}

function validSecret(secret: string): boolean {
	return /^rmd_[a-zA-Z0-9_-]{43}$/u.test(secret);
}

function validInvitationSecret(secret: string): boolean {
	return /^rmm_[a-zA-Z0-9_-]{43}$/u.test(secret);
}

export class DomainAccessRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async createLicense(createdBy: string, domainId: string, labelValue: string, validDays: number | null, now = new Date()): Promise<CreatedDomainLicenseKey> {
		const label = labelValue.trim();

		if (!label || label.length > 100) {
			throw new TypeError("Manager invitation label must be from 1 to 100 characters");
		}

		if (validDays !== null && (!Number.isSafeInteger(validDays) || validDays < 1 || validDays > 3650)) {
			throw new TypeError("Manager invitation validity must be from 1 to 3650 days");
		}

		const domainRows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_domains WHERE id = ${domainId} LIMIT 1
    `;

		if (!domainRows[0]) {
			throw new TypeError("Domain not found");
		}

		const id = crypto.randomUUID();
		const key = `rmd_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
		const hash = await secretHash(key);
		const createdAt = now.toISOString();
		const expiresAt = validDays === null ? null : new Date(now.valueOf() + validDays * 24 * 60 * 60 * 1000).toISOString();

		await this.#database`
      INSERT INTO rabbitmail_domain_license_keys (
        id, domain_id, secret_hash, label, expires_at, redeemed_by,
        redeemed_at, revoked_at, created_by, created_at
      ) VALUES (
        ${id}, ${domainId}, ${hash}, ${label}, ${expiresAt}, ${null},
        ${null}, ${null}, ${createdBy}, ${createdAt}
      )
    `;

		return {
			id,
			domainId,
			key,
			label,
			expiresAt,
			redeemedBy: null,
			redeemedAt: null,
			revokedAt: null,
			createdAt,
		};
	}

	async listLicenses(domainId?: string): Promise<DomainLicenseKey[]> {
		const rows = domainId
			? await this.#database<LicenseRow[]>`
          SELECT id, domain_id, label, expires_at, redeemed_by, redeemed_at, revoked_at, created_at
          FROM rabbitmail_domain_license_keys
          WHERE domain_id = ${domainId}
          ORDER BY created_at DESC, id DESC
        `
			: await this.#database<LicenseRow[]>`
          SELECT id, domain_id, label, expires_at, redeemed_by, redeemed_at, revoked_at, created_at
          FROM rabbitmail_domain_license_keys
          ORDER BY created_at DESC, id DESC
        `;

		return rows.map(licenseFromRow);
	}

	async revokeLicense(id: string, now = new Date()): Promise<boolean> {
		const rows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_domain_license_keys
      WHERE id = ${id} AND redeemed_at IS NULL AND revoked_at IS NULL
      LIMIT 1
    `;

		if (!rows[0]) {
			return false;
		}

		await this.#database`
      UPDATE rabbitmail_domain_license_keys
      SET revoked_at = ${now.toISOString()}
      WHERE id = ${id} AND redeemed_at IS NULL AND revoked_at IS NULL
    `;
		return true;
	}

	async redeem(secret: string, accountId: string, now = new Date()): Promise<HostedDomain> {
		if (!validSecret(secret)) {
			throw new InvalidDomainLicenseError();
		}

		const hash = await secretHash(secret);
		const currentTime = now.toISOString();
		let result: HostedDomain | null = null;

		await this.#database.begin(async (transaction) => {
			const licenses = await transaction<SecretLicenseRow[]>`
        SELECT id, domain_id, secret_hash, label, expires_at, redeemed_by,
               redeemed_at, revoked_at, created_at
        FROM rabbitmail_domain_license_keys
        WHERE secret_hash = ${hash}
        LIMIT 1
      `;
			const license = licenses[0];

			if (!license || license.redeemed_at || license.revoked_at || (license.expires_at && license.expires_at <= currentTime)) {
				throw new InvalidDomainLicenseError();
			}

			await transaction`
        UPDATE rabbitmail_domain_quota_state
        SET revision = revision + 1
        WHERE domain_id = ${license.domain_id}
      `;
			const accounts = await transaction<Array<{ email: string }>>`
        SELECT email FROM rabbitmail_accounts WHERE id = ${accountId} LIMIT 1
      `;
			const account = accounts[0];
			const domains = await transaction<DomainRow[]>`
        SELECT hosted_domain.id, hosted_domain.name, hosted_domain.verification_token,
               hosted_domain.verified_at, hosted_domain.created_by,
               hosted_domain.created_at, hosted_domain.updated_at,
               policy.max_accounts, policy.storage_limit_bytes, policy.monthly_send_limit
        FROM rabbitmail_domains hosted_domain
        JOIN rabbitmail_domain_policies policy ON policy.domain_id = hosted_domain.id
        WHERE hosted_domain.id = ${license.domain_id}
        LIMIT 1
      `;
			const domain = domains[0];

			if (!account || !domain) {
				throw new InvalidDomainLicenseError();
			}

			if (emailDomain(account.email) !== domain.name) {
				throw new InvalidDomainLicenseError(`Sign in with an @${domain.name} account to redeem this key`);
			}

			const existingLinks = await transaction<Array<{ domain_id: string }>>`
        SELECT domain_id FROM rabbitmail_domain_accounts WHERE account_id = ${accountId} LIMIT 1
      `;

			if (existingLinks[0] && existingLinks[0].domain_id !== domain.id) {
				throw new InvalidDomainLicenseError("This account already belongs to another domain");
			}

			const counts = await transaction<Array<{ amount: number | bigint | string }>>`
        SELECT COUNT(*) AS amount FROM rabbitmail_domain_accounts WHERE domain_id = ${domain.id}
      `;

			if (!existingLinks[0] && safeNumber(counts[0]?.amount ?? 0) >= safeNumber(domain.max_accounts)) {
				throw new DomainAccountLimitError();
			}

			if (!existingLinks[0]) {
				await transaction`
          INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
          VALUES (${domain.id}, ${accountId}, ${accountId}, ${currentTime})
        `;
			}

			await transaction`
        UPDATE rabbitmail_license_keys
        SET redeemed_domain_id = ${domain.id}
        WHERE redeemed_by = ${accountId} AND redeemed_domain_id IS NULL
      `;

			await transaction`
        INSERT INTO rabbitmail_domain_managers (domain_id, account_id, created_at)
        VALUES (${domain.id}, ${accountId}, ${currentTime})
      `;
			await transaction`
        UPDATE rabbitmail_domain_license_keys
        SET redeemed_by = ${accountId}, redeemed_at = ${currentTime}
        WHERE id = ${license.id} AND redeemed_at IS NULL AND revoked_at IS NULL
      `;
			result = domainFromRow(domain);
		});

		if (!result) {
			throw new InvalidDomainLicenseError();
		}

		return result;
	}

	async registerManager(secret: string, input: CreateDomainMailboxInput, now = new Date()): Promise<RegisteredDomainManager> {
		if (!validSecret(secret)) {
			throw new InvalidDomainLicenseError();
		}

		const email = normalizeEmail(input.email);
		const registration = parseVaultRegistration(input.vaultRegistration);
		const passwordHash = await hashServerPassword(input.authenticationPassword);
		const hash = await secretHash(secret);
		const id = crypto.randomUUID();
		const createdAt = now.toISOString();
		let result: RegisteredDomainManager | null = null;

		await this.#database.begin(async (transaction) => {
			const licenses = await transaction<SecretLicenseRow[]>`
        SELECT id, domain_id, secret_hash, label, expires_at, redeemed_by,
               redeemed_at, revoked_at, created_at
        FROM rabbitmail_domain_license_keys
        WHERE secret_hash = ${hash}
        LIMIT 1
      `;
			const license = licenses[0];

			if (!license || license.redeemed_at || license.revoked_at || (license.expires_at && license.expires_at <= createdAt)) {
				throw new InvalidDomainLicenseError();
			}

			await transaction`
        UPDATE rabbitmail_domain_quota_state
        SET revision = revision + 1
        WHERE domain_id = ${license.domain_id}
      `;
			const domains = await transaction<DomainRow[]>`
        SELECT hosted_domain.id, hosted_domain.name, hosted_domain.verification_token,
               hosted_domain.verified_at, hosted_domain.created_by,
               hosted_domain.created_at, hosted_domain.updated_at,
               policy.max_accounts, policy.storage_limit_bytes, policy.monthly_send_limit
        FROM rabbitmail_domains hosted_domain
        JOIN rabbitmail_domain_policies policy ON policy.domain_id = hosted_domain.id
        WHERE hosted_domain.id = ${license.domain_id}
        LIMIT 1
      `;
			const domain = domains[0];

			if (!domain || emailDomain(email) !== domain.name) {
				throw new InvalidDomainLicenseError(`The first account must end with @${domain?.name ?? "the licensed domain"}`);
			}

			const existing = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_accounts WHERE email = ${email} LIMIT 1
      `;

			if (existing[0]) {
				throw new DomainAccountExistsError();
			}

			const counts = await transaction<Array<{ amount: number | bigint | string }>>`
        SELECT COUNT(*) AS amount FROM rabbitmail_domain_accounts WHERE domain_id = ${domain.id}
      `;

			if (safeNumber(counts[0]?.amount ?? 0) >= safeNumber(domain.max_accounts)) {
				throw new DomainAccountLimitError();
			}

			await transaction`
        INSERT INTO rabbitmail_accounts (
          id, email, password_hash, vault_registration, created_at, updated_at
        ) VALUES (
          ${id}, ${email}, ${passwordHash}, ${JSON.stringify(registration)},
          ${createdAt}, ${createdAt}
        )
      `;
			await transaction`
        INSERT INTO rabbitmail_account_quota_state (account_id, revision)
        VALUES (${id}, 0)
      `;
			await transaction`
        INSERT INTO rabbitmail_account_status (account_id, enabled, updated_by, updated_at)
        VALUES (${id}, 1, ${null}, ${createdAt})
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
        VALUES (${domain.id}, ${id}, ${id}, ${createdAt})
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_managers (domain_id, account_id, created_at)
        VALUES (${domain.id}, ${id}, ${createdAt})
      `;
			await transaction`
        UPDATE rabbitmail_domain_license_keys
        SET redeemed_by = ${id}, redeemed_at = ${createdAt}
        WHERE id = ${license.id} AND redeemed_at IS NULL AND revoked_at IS NULL
      `;

			const account = accountFromRow({
				id,
				email,
				vault_registration: JSON.stringify(registration),
				created_at: createdAt,
				updated_at: createdAt,
			});
			result = { account, domain: domainFromRow(domain) };
		});

		if (!result) {
			throw new Error("Domain manager registration did not complete");
		}

		return result;
	}

	async managedDomains(accountId: string): Promise<HostedDomain[]> {
		const rows = await this.#database<DomainRow[]>`
      SELECT hosted_domain.id, hosted_domain.name, hosted_domain.verification_token,
             hosted_domain.verified_at, hosted_domain.created_by,
             hosted_domain.created_at, hosted_domain.updated_at,
             policy.max_accounts, policy.storage_limit_bytes, policy.monthly_send_limit
      FROM rabbitmail_domain_managers manager
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = manager.domain_id
      JOIN rabbitmail_domain_policies policy ON policy.domain_id = hosted_domain.id
      WHERE manager.account_id = ${accountId}
      ORDER BY hosted_domain.name ASC
    `;
		return rows.map(domainFromRow);
	}

	async isManager(domainId: string, accountId: string): Promise<boolean> {
		const rows = await this.#database<Array<{ domain_id: string }>>`
      SELECT domain_id FROM rabbitmail_domain_managers
      WHERE domain_id = ${domainId} AND account_id = ${accountId}
      LIMIT 1
    `;
		return Boolean(rows[0]);
	}

	async listAccounts(domainId: string, managerId: string, now = new Date()): Promise<DomainMailbox[]> {
		if (!(await this.isManager(domainId, managerId))) {
			throw new DomainManagerRequiredError();
		}

		const rows = await this.#database<
			Array<
				AccountRow & {
					manager: number | bigint | string;
					enabled: number | bigint | string;
					storage_limit_bytes: number | bigint | string | null;
					monthly_send_limit: number | bigint | string | null;
					storage_used_bytes: number | bigint | string | null;
					sent_this_month: number | bigint | string | null;
				}
			>
		>`
      SELECT account.id, account.email, account.vault_registration,
             account.created_at, account.updated_at,
             CASE WHEN manager.account_id IS NULL THEN 0 ELSE 1 END AS manager,
             status.enabled,
             mailbox_limit.storage_limit_bytes,
             mailbox_limit.monthly_send_limit,
             storage_usage.storage_used_bytes,
             send_usage.sent_this_month
      FROM rabbitmail_domain_accounts member
      JOIN rabbitmail_accounts account ON account.id = member.account_id
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      LEFT JOIN rabbitmail_domain_managers manager
        ON manager.domain_id = member.domain_id AND manager.account_id = member.account_id
      LEFT JOIN rabbitmail_mailbox_limits mailbox_limit
        ON mailbox_limit.account_id = member.account_id
      LEFT JOIN (
        SELECT owner_id, SUM(plaintext_size) AS storage_used_bytes
        FROM rabbitmail_vault_objects
        GROUP BY owner_id
      ) storage_usage ON storage_usage.owner_id = member.account_id
      LEFT JOIN (
        SELECT account_id, SUM(accepted_recipients) AS sent_this_month
        FROM rabbitmail_mail_send_events
        WHERE created_at >= ${monthStart(now)}
        GROUP BY account_id
      ) send_usage ON send_usage.account_id = member.account_id
      WHERE member.domain_id = ${domainId}
      ORDER BY account.email ASC
    `;

		return rows.map((row) => ({
			id: row.id,
			email: row.email,
			createdAt: row.created_at,
			manager: safeNumber(row.manager) === 1,
			enabled: safeNumber(row.enabled) === 1,
			storageLimitBytes: row.storage_limit_bytes === null ? null : safeNumber(row.storage_limit_bytes),
			monthlySendLimit: row.monthly_send_limit === null ? null : safeNumber(row.monthly_send_limit),
			storageUsedBytes: safeNumber(row.storage_used_bytes ?? 0),
			sentThisMonth: safeNumber(row.sent_this_month ?? 0),
		}));
	}

	async setAccountLimits(
		domainId: string,
		managerId: string,
		accountId: string,
		storageLimitBytes: number | null,
		monthlySendLimit: number | null,
		now = new Date(),
	): Promise<DomainMailbox> {
		await this.#database.begin(async (transaction) => {
			await transaction`
        UPDATE rabbitmail_domain_quota_state
        SET revision = revision + 1
        WHERE domain_id = ${domainId}
      `;
			const managers = await transaction<Array<{ account_id: string }>>`
        SELECT account_id FROM rabbitmail_domain_managers
        WHERE domain_id = ${domainId} AND account_id = ${managerId}
        LIMIT 1
      `;

			if (!managers[0]) {
				throw new DomainManagerRequiredError();
			}

			const domains = await transaction<
				Array<{
					storage_limit_bytes: number | bigint | string;
					monthly_send_limit: number | bigint | string;
				}>
			>`
        SELECT policy.storage_limit_bytes + COALESCE((
                 SELECT SUM(storage_bytes)
                 FROM rabbitmail_license_keys license
                 WHERE license.redeemed_domain_id = policy.domain_id
                   AND license.kind = 'storage'
                   AND license.entitlement_expires_at > ${now.toISOString()}
               ), 0) AS storage_limit_bytes,
               policy.monthly_send_limit
        FROM rabbitmail_domain_policies policy
        WHERE policy.domain_id = ${domainId}
        LIMIT 1
      `;
			const members = await transaction<Array<{ account_id: string }>>`
        SELECT account_id FROM rabbitmail_domain_accounts
        WHERE domain_id = ${domainId} AND account_id = ${accountId}
        LIMIT 1
      `;

			if (!domains[0] || !members[0]) {
				throw new TypeError("Mailbox account not found");
			}

			validMailboxLimits(storageLimitBytes, monthlySendLimit, domains[0]);

			const existing = await transaction<Array<{ account_id: string }>>`
        SELECT account_id FROM rabbitmail_mailbox_limits
        WHERE account_id = ${accountId}
        LIMIT 1
      `;

			if (existing[0]) {
				await transaction`
          UPDATE rabbitmail_mailbox_limits
          SET storage_limit_bytes = ${storageLimitBytes},
              monthly_send_limit = ${monthlySendLimit},
              updated_at = ${now.toISOString()}
          WHERE account_id = ${accountId}
        `;
			} else {
				await transaction`
          INSERT INTO rabbitmail_mailbox_limits (
            account_id, storage_limit_bytes, monthly_send_limit, hourly_send_limit, updated_at
          ) VALUES (
            ${accountId}, ${storageLimitBytes}, ${monthlySendLimit}, ${null}, ${now.toISOString()}
          )
        `;
			}
		});

		const account = (await this.listAccounts(domainId, managerId, now)).find((candidate) => candidate.id === accountId);

		if (!account) {
			throw new TypeError("Mailbox account not found");
		}

		return account;
	}

	async usage(domainId: string, managerId: string, now = new Date()): Promise<DomainUsage> {
		if (!(await this.isManager(domainId, managerId))) {
			throw new DomainManagerRequiredError();
		}

		const currentTime = now.toISOString();
		const [accountRows, invitationRows, storageRows, sendRows] = await Promise.all([
			this.#database<Array<{ amount: number | bigint | string }>>`
        SELECT COUNT(*) AS amount
        FROM rabbitmail_domain_accounts
        WHERE domain_id = ${domainId}
      `,
			this.#database<Array<{ amount: number | bigint | string }>>`
        SELECT COUNT(*) AS amount
        FROM rabbitmail_domain_account_invitations
        WHERE domain_id = ${domainId}
          AND used_at IS NULL
          AND revoked_at IS NULL
          AND expires_at > ${currentTime}
      `,
			this.#database<Array<{ amount: number | bigint | string | null }>>`
        SELECT SUM(object.plaintext_size) AS amount
        FROM rabbitmail_vault_objects object
        JOIN rabbitmail_domain_accounts member ON member.account_id = object.owner_id
        WHERE member.domain_id = ${domainId}
      `,
			this.#database<Array<{ amount: number | bigint | string | null }>>`
        SELECT SUM(event.accepted_recipients) AS amount
        FROM rabbitmail_mail_send_events event
        JOIN rabbitmail_domain_accounts member ON member.account_id = event.account_id
        WHERE member.domain_id = ${domainId}
          AND event.created_at >= ${monthStart(now)}
      `,
		]);

		return {
			accountCount: safeNumber(accountRows[0]?.amount ?? 0),
			activeInvitations: safeNumber(invitationRows[0]?.amount ?? 0),
			storageUsedBytes: safeNumber(storageRows[0]?.amount ?? 0),
			sentThisMonth: safeNumber(sendRows[0]?.amount ?? 0),
		};
	}

	async createInvitation(
		domainId: string,
		managerId: string,
		emailValue: string,
		validDays: number,
		storageLimitBytes: number | null = null,
		monthlySendLimit: number | null = null,
		now = new Date(),
	): Promise<CreatedDomainMailboxInvitation> {
		const email = normalizeEmail(emailValue);

		if (!Number.isSafeInteger(validDays) || validDays < 1 || validDays > 30) {
			throw new TypeError("Invitation validity must be from 1 to 30 days");
		}

		const id = crypto.randomUUID();
		const secret = `rmm_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
		const hash = await secretHash(secret);
		const createdAt = now.toISOString();
		const expiresAt = new Date(now.valueOf() + validDays * 24 * 60 * 60 * 1000).toISOString();

		await this.#database.begin(async (transaction) => {
			await transaction`
        UPDATE rabbitmail_domain_quota_state
        SET revision = revision + 1
        WHERE domain_id = ${domainId}
      `;
			const managers = await transaction<Array<{ account_id: string }>>`
        SELECT account_id FROM rabbitmail_domain_managers
        WHERE domain_id = ${domainId} AND account_id = ${managerId}
        LIMIT 1
      `;

			if (!managers[0]) {
				throw new DomainManagerRequiredError();
			}

			const domains = await transaction<
				Array<{
					name: string;
					max_accounts: number | bigint | string;
					storage_limit_bytes: number | bigint | string;
					monthly_send_limit: number | bigint | string;
				}>
			>`
        SELECT hosted_domain.name, policy.max_accounts,
               policy.storage_limit_bytes + COALESCE((
                 SELECT SUM(storage_bytes)
                 FROM rabbitmail_license_keys license
                 WHERE license.redeemed_domain_id = hosted_domain.id
                   AND license.kind = 'storage'
                   AND license.entitlement_expires_at > ${createdAt}
               ), 0) AS storage_limit_bytes,
               policy.monthly_send_limit
        FROM rabbitmail_domains hosted_domain
        JOIN rabbitmail_domain_policies policy ON policy.domain_id = hosted_domain.id
        WHERE hosted_domain.id = ${domainId}
        LIMIT 1
      `;
			const domain = domains[0];

			if (!domain || emailDomain(email) !== domain.name) {
				throw new TypeError(`Invited email must end with @${domain?.name ?? "the managed domain"}`);
			}

			validMailboxLimits(storageLimitBytes, monthlySendLimit, domain);

			const existing = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_accounts WHERE email = ${email} LIMIT 1
      `;

			if (existing[0]) {
				throw new DomainAccountExistsError();
			}

			const activeInvitations = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_domain_account_invitations
        WHERE domain_id = ${domainId}
          AND email = ${email}
          AND used_at IS NULL
          AND revoked_at IS NULL
          AND expires_at > ${createdAt}
        LIMIT 1
      `;

			if (activeInvitations[0]) {
				throw new DomainInvitationExistsError();
			}

			const counts = await transaction<
				Array<{
					accounts: number | bigint | string;
					invitations: number | bigint | string;
				}>
			>`
        SELECT
          (SELECT COUNT(*) FROM rabbitmail_domain_accounts WHERE domain_id = ${domainId}) AS accounts,
          (SELECT COUNT(*) FROM rabbitmail_domain_account_invitations
            WHERE domain_id = ${domainId}
              AND used_at IS NULL
              AND revoked_at IS NULL
              AND expires_at > ${createdAt}) AS invitations
      `;
			const count = safeNumber(counts[0]?.accounts ?? 0) + safeNumber(counts[0]?.invitations ?? 0);

			if (count >= safeNumber(domain.max_accounts)) {
				throw new DomainAccountLimitError();
			}

			await transaction`
        INSERT INTO rabbitmail_domain_account_invitations (
          id, domain_id, email, secret_hash, expires_at, used_by,
          used_at, revoked_at, created_by, created_at
        ) VALUES (
          ${id}, ${domainId}, ${email}, ${hash}, ${expiresAt}, ${null},
          ${null}, ${null}, ${managerId}, ${createdAt}
        )
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_invitation_limits (
          invitation_id, storage_limit_bytes, monthly_send_limit
        ) VALUES (${id}, ${storageLimitBytes}, ${monthlySendLimit})
      `;
		});

		return {
			id,
			domainId,
			email,
			secret,
			expiresAt,
			usedBy: null,
			usedAt: null,
			revokedAt: null,
			createdBy: managerId,
			createdAt,
			storageLimitBytes,
			monthlySendLimit,
		};
	}

	async listInvitations(domainId: string, managerId: string): Promise<DomainMailboxInvitation[]> {
		if (!(await this.isManager(domainId, managerId))) {
			throw new DomainManagerRequiredError();
		}

		const rows = await this.#database<InvitationViewRow[]>`
      SELECT invitation.id, invitation.domain_id, invitation.email,
             invitation.expires_at, invitation.used_by, invitation.used_at,
             invitation.revoked_at, invitation.created_by, invitation.created_at,
             invitation_limit.storage_limit_bytes, invitation_limit.monthly_send_limit
      FROM rabbitmail_domain_account_invitations invitation
      LEFT JOIN rabbitmail_domain_invitation_limits invitation_limit
        ON invitation_limit.invitation_id = invitation.id
      WHERE invitation.domain_id = ${domainId}
      ORDER BY invitation.created_at DESC, invitation.id DESC
    `;
		return rows.map(invitationFromRow);
	}

	async revokeInvitation(domainId: string, managerId: string, invitationId: string, now = new Date()): Promise<boolean> {
		if (!(await this.isManager(domainId, managerId))) {
			throw new DomainManagerRequiredError();
		}

		const rows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_domain_account_invitations
      WHERE id = ${invitationId}
        AND domain_id = ${domainId}
        AND used_at IS NULL
        AND revoked_at IS NULL
      LIMIT 1
    `;

		if (!rows[0]) {
			return false;
		}

		await this.#database`
      UPDATE rabbitmail_domain_account_invitations
      SET revoked_at = ${now.toISOString()}
      WHERE id = ${invitationId}
        AND domain_id = ${domainId}
        AND used_at IS NULL
        AND revoked_at IS NULL
    `;
		return true;
	}

	async registerInvitedMailbox(secret: string, input: CreateDomainMailboxInput, now = new Date()): Promise<Account> {
		if (!validInvitationSecret(secret)) {
			throw new InvalidDomainInvitationError();
		}

		const email = normalizeEmail(input.email);
		const registration = parseVaultRegistration(input.vaultRegistration);
		const passwordHash = await hashServerPassword(input.authenticationPassword);
		const hash = await secretHash(secret);
		const id = crypto.randomUUID();
		const createdAt = now.toISOString();
		let created: Account | null = null;

		await this.#database.begin(async (transaction) => {
			const invitations = await transaction<SecretInvitationRow[]>`
        SELECT invitation.id, invitation.domain_id, invitation.email,
               invitation.secret_hash, invitation.expires_at, invitation.used_by,
               invitation.used_at, invitation.revoked_at, invitation.created_by,
               invitation.created_at, invitation_limit.storage_limit_bytes,
               invitation_limit.monthly_send_limit
        FROM rabbitmail_domain_account_invitations invitation
        LEFT JOIN rabbitmail_domain_invitation_limits invitation_limit
          ON invitation_limit.invitation_id = invitation.id
        WHERE invitation.secret_hash = ${hash}
        LIMIT 1
      `;
			const invitation = invitations[0];

			if (!invitation || invitation.email !== email || invitation.used_at || invitation.revoked_at || invitation.expires_at <= createdAt) {
				throw new InvalidDomainInvitationError();
			}

			await transaction`
        UPDATE rabbitmail_domain_quota_state
        SET revision = revision + 1
        WHERE domain_id = ${invitation.domain_id}
      `;
			const policies = await transaction<Array<{ max_accounts: number | bigint | string }>>`
        SELECT max_accounts FROM rabbitmail_domain_policies
        WHERE domain_id = ${invitation.domain_id}
        LIMIT 1
      `;
			const counts = await transaction<Array<{ amount: number | bigint | string }>>`
        SELECT COUNT(*) AS amount
        FROM rabbitmail_domain_accounts
        WHERE domain_id = ${invitation.domain_id}
      `;

			if (!policies[0] || safeNumber(counts[0]?.amount ?? 0) >= safeNumber(policies[0].max_accounts)) {
				throw new DomainAccountLimitError();
			}

			const existing = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_accounts WHERE email = ${email} LIMIT 1
      `;

			if (existing[0]) {
				throw new DomainAccountExistsError();
			}

			await transaction`
        INSERT INTO rabbitmail_accounts (
          id, email, password_hash, vault_registration, created_at, updated_at
        ) VALUES (
          ${id}, ${email}, ${passwordHash}, ${JSON.stringify(registration)},
          ${createdAt}, ${createdAt}
        )
      `;
			await transaction`
        INSERT INTO rabbitmail_account_quota_state (account_id, revision)
        VALUES (${id}, 0)
      `;
			await transaction`
        INSERT INTO rabbitmail_account_status (account_id, enabled, updated_by, updated_at)
        VALUES (${id}, 1, ${invitation.created_by}, ${createdAt})
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
        VALUES (${invitation.domain_id}, ${id}, ${invitation.created_by}, ${createdAt})
      `;
			await transaction`
        INSERT INTO rabbitmail_mailbox_limits (
          account_id, storage_limit_bytes, monthly_send_limit, hourly_send_limit, updated_at
        ) VALUES (
          ${id}, ${invitation.storage_limit_bytes}, ${invitation.monthly_send_limit},
          ${null}, ${createdAt}
        )
      `;
			await transaction`
        UPDATE rabbitmail_domain_account_invitations
        SET used_by = ${id}, used_at = ${createdAt}
        WHERE id = ${invitation.id} AND used_at IS NULL AND revoked_at IS NULL
      `;
			created = accountFromRow({
				id,
				email,
				vault_registration: JSON.stringify(registration),
				created_at: createdAt,
				updated_at: createdAt,
			});
		});

		if (!created) {
			throw new Error("Invited mailbox registration did not complete");
		}

		return created;
	}

	async setAccountEnabled(domainId: string, managerId: string, accountId: string, enabled: boolean, now = new Date()): Promise<DomainMailbox> {
		if (!(await this.isManager(domainId, managerId))) {
			throw new DomainManagerRequiredError();
		}

		const accounts = await this.#database<
			Array<{
				id: string;
				email: string;
				created_at: string;
				manager: number | bigint | string;
			}>
		>`
      SELECT account.id, account.email, account.created_at,
             CASE WHEN manager.account_id IS NULL THEN 0 ELSE 1 END AS manager
      FROM rabbitmail_domain_accounts member
      JOIN rabbitmail_accounts account ON account.id = member.account_id
      LEFT JOIN rabbitmail_domain_managers manager
        ON manager.domain_id = member.domain_id AND manager.account_id = member.account_id
      WHERE member.domain_id = ${domainId} AND member.account_id = ${accountId}
      LIMIT 1
    `;
		const account = accounts[0];

		if (!account) {
			throw new TypeError("Mailbox account not found");
		}

		if (safeNumber(account.manager) === 1) {
			throw new DomainMailboxProtectedError();
		}

		await this.#database`
      UPDATE rabbitmail_account_status
      SET enabled = ${enabled ? 1 : 0}, updated_by = ${managerId}, updated_at = ${now.toISOString()}
      WHERE account_id = ${accountId}
    `;

		const updated = (await this.listAccounts(domainId, managerId, now)).find((candidate) => candidate.id === accountId);

		if (!updated) {
			throw new TypeError("Mailbox account not found");
		}

		return updated;
	}

	async createAccount(domainId: string, managerId: string, input: CreateDomainMailboxInput, now = new Date()): Promise<Account> {
		const email = normalizeEmail(input.email);
		const registration: VaultRegistration = parseVaultRegistration(input.vaultRegistration);
		const passwordHash = await hashServerPassword(input.authenticationPassword);
		const createdAt = now.toISOString();
		const id = crypto.randomUUID();
		let created: Account | null = null;

		await this.#database.begin(async (transaction) => {
			await transaction`
        UPDATE rabbitmail_domain_quota_state
        SET revision = revision + 1
        WHERE domain_id = ${domainId}
      `;
			const managers = await transaction<Array<{ account_id: string }>>`
        SELECT account_id FROM rabbitmail_domain_managers
        WHERE domain_id = ${domainId} AND account_id = ${managerId}
        LIMIT 1
      `;

			if (!managers[0]) {
				throw new DomainManagerRequiredError();
			}

			const domains = await transaction<Array<{ name: string; max_accounts: number | bigint | string }>>`
        SELECT hosted_domain.name, policy.max_accounts
        FROM rabbitmail_domains hosted_domain
        JOIN rabbitmail_domain_policies policy ON policy.domain_id = hosted_domain.id
        WHERE hosted_domain.id = ${domainId}
        LIMIT 1
      `;
			const domain = domains[0];

			if (!domain || emailDomain(email) !== domain.name) {
				throw new TypeError(`Account email must end with @${domain?.name ?? "the managed domain"}`);
			}

			const existing = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_accounts WHERE email = ${email} LIMIT 1
      `;

			if (existing[0]) {
				throw new DomainAccountExistsError();
			}

			const counts = await transaction<
				Array<{
					accounts: number | bigint | string;
					invitations: number | bigint | string;
				}>
			>`
        SELECT
          (SELECT COUNT(*) FROM rabbitmail_domain_accounts WHERE domain_id = ${domainId}) AS accounts,
          (SELECT COUNT(*) FROM rabbitmail_domain_account_invitations
            WHERE domain_id = ${domainId}
              AND used_at IS NULL
              AND revoked_at IS NULL
              AND expires_at > ${createdAt}) AS invitations
      `;

			const reservedAccounts = safeNumber(counts[0]?.accounts ?? 0) + safeNumber(counts[0]?.invitations ?? 0);

			if (reservedAccounts >= safeNumber(domain.max_accounts)) {
				throw new DomainAccountLimitError();
			}

			await transaction`
        INSERT INTO rabbitmail_accounts (
          id, email, password_hash, vault_registration, created_at, updated_at
        ) VALUES (
          ${id}, ${email}, ${passwordHash}, ${JSON.stringify(registration)},
          ${createdAt}, ${createdAt}
        )
      `;
			await transaction`
        INSERT INTO rabbitmail_account_quota_state (account_id, revision)
        VALUES (${id}, 0)
      `;
			await transaction`
        INSERT INTO rabbitmail_account_status (account_id, enabled, updated_by, updated_at)
        VALUES (${id}, 1, ${managerId}, ${createdAt})
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
        VALUES (${domainId}, ${id}, ${managerId}, ${createdAt})
      `;
			created = accountFromRow({
				id,
				email,
				vault_registration: JSON.stringify(registration),
				created_at: createdAt,
				updated_at: createdAt,
			});
		});

		if (!created) {
			throw new Error("Account creation did not complete");
		}

		return created;
	}
}
