import type { SQL } from "bun";
import { parseVaultRegistration } from "@rabbitmail/protocol";
import { hashServerPassword } from "../auth/password.ts";
import type { Account } from "./account-repository.ts";
import { DomainAlreadyExistsError, normalizeDomain, type DomainPolicy, type HostedDomain } from "./domain-repository.ts";

interface SetupRow {
	id: string;
	label: string;
	max_accounts: number | bigint | string;
	storage_limit_bytes: number | bigint | string;
	monthly_send_limit: number | bigint | string;
	expires_at: string | null;
	used_by: string | null;
	used_domain_id: string | null;
	used_at: string | null;
	revoked_at: string | null;
	created_at: string;
}

interface SecretSetupRow extends SetupRow {
	secret_hash: string;
	created_by: string;
}

export interface DomainSetupInvitation {
	id: string;
	label: string;
	maxAccounts: number;
	storageLimitBytes: number;
	monthlySendLimit: number;
	expiresAt: string | null;
	usedBy: string | null;
	usedDomainId: string | null;
	usedAt: string | null;
	revokedAt: string | null;
	createdAt: string;
}

export interface CreatedDomainSetupInvitation extends DomainSetupInvitation {
	secret: string;
}

export interface DomainSetupRegistration {
	account: Account;
	domain: HostedDomain;
}

export class InvalidDomainSetupInvitationError extends Error {
	constructor() {
		super("Domain setup invitation is invalid, expired or already used");
		this.name = "InvalidDomainSetupInvitationError";
	}
}

function safeNumber(value: number | bigint | string): number {
	const result = Number(value);

	if (!Number.isSafeInteger(result) || result < 0) {
		throw new TypeError("Stored domain setup value is invalid");
	}

	return result;
}

function validatePolicy(policy: DomainPolicy): void {
	if (!Number.isSafeInteger(policy.maxAccounts) || policy.maxAccounts < 1 || policy.maxAccounts > 100000) {
		throw new TypeError("Maximum account count must be from 1 to 100000");
	}

	if (!Number.isSafeInteger(policy.storageLimitBytes) || policy.storageLimitBytes < 1) {
		throw new TypeError("Domain storage limit is invalid");
	}

	if (!Number.isSafeInteger(policy.monthlySendLimit) || policy.monthlySendLimit < 0) {
		throw new TypeError("Monthly send limit is invalid");
	}
}

function setupFromRow(row: SetupRow): DomainSetupInvitation {
	return {
		id: row.id,
		label: row.label,
		maxAccounts: safeNumber(row.max_accounts),
		storageLimitBytes: safeNumber(row.storage_limit_bytes),
		monthlySendLimit: safeNumber(row.monthly_send_limit),
		expiresAt: row.expires_at,
		usedBy: row.used_by,
		usedDomainId: row.used_domain_id,
		usedAt: row.used_at,
		revokedAt: row.revoked_at,
		createdAt: row.created_at,
	};
}

function normalizeEmail(value: string): string {
	const email = value.trim().toLowerCase();

	if (email.length < 3 || email.length > 320 || email.includes(" ") || !/^[^@]+@[^@]+$/u.test(email)) {
		throw new TypeError("Email address is invalid");
	}

	return email;
}

function emailDomain(email: string): string {
	return normalizeDomain(email.slice(email.lastIndexOf("@") + 1));
}

async function secretHash(secret: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
	return Buffer.from(digest).toString("hex");
}

function validSecret(secret: string): boolean {
	return /^rms_[a-zA-Z0-9_-]{43}$/u.test(secret);
}

function verificationToken(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
}

export class DomainSetupRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async create(createdBy: string, labelValue: string, policy: DomainPolicy, validDays: number | null, now = new Date()): Promise<CreatedDomainSetupInvitation> {
		const label = labelValue.trim();

		if (!label || label.length > 100) {
			throw new TypeError("Domain setup label must be from 1 to 100 characters");
		}

		validatePolicy(policy);

		if (validDays !== null && (!Number.isSafeInteger(validDays) || validDays < 1 || validDays > 3650)) {
			throw new TypeError("Domain setup validity must be from 1 to 3650 days");
		}

		const id = crypto.randomUUID();
		const secret = `rms_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
		const hash = await secretHash(secret);
		const createdAt = now.toISOString();
		const expiresAt = validDays === null ? null : new Date(now.valueOf() + validDays * 24 * 60 * 60 * 1000).toISOString();

		await this.#database`
      INSERT INTO rabbitmail_domain_setup_invitations (
        id, secret_hash, label, max_accounts, storage_limit_bytes,
        monthly_send_limit, expires_at, used_by, used_domain_id,
        used_at, revoked_at, created_by, created_at
      ) VALUES (
        ${id}, ${hash}, ${label}, ${policy.maxAccounts}, ${policy.storageLimitBytes},
        ${policy.monthlySendLimit}, ${expiresAt}, ${null}, ${null}, ${null},
        ${null}, ${createdBy}, ${createdAt}
      )
    `;

		return {
			id,
			secret,
			label,
			...policy,
			expiresAt,
			usedBy: null,
			usedDomainId: null,
			usedAt: null,
			revokedAt: null,
			createdAt,
		};
	}

	async list(): Promise<DomainSetupInvitation[]> {
		const rows = await this.#database<SetupRow[]>`
      SELECT id, label, max_accounts, storage_limit_bytes, monthly_send_limit,
             expires_at, used_by, used_domain_id, used_at, revoked_at, created_at
      FROM rabbitmail_domain_setup_invitations
      ORDER BY created_at DESC, id DESC
    `;
		return rows.map(setupFromRow);
	}

	async revoke(id: string, now = new Date()): Promise<boolean> {
		const rows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_domain_setup_invitations
      WHERE id = ${id} AND used_at IS NULL AND revoked_at IS NULL
      LIMIT 1
    `;

		if (!rows[0]) {
			return false;
		}

		await this.#database`
      UPDATE rabbitmail_domain_setup_invitations
      SET revoked_at = ${now.toISOString()}
      WHERE id = ${id} AND used_at IS NULL AND revoked_at IS NULL
    `;
		return true;
	}

	async register(
		secret: string,
		input: {
			email: string;
			authenticationPassword: string;
			vaultRegistration: unknown;
		},
		now = new Date(),
	): Promise<DomainSetupRegistration> {
		if (!validSecret(secret)) {
			throw new InvalidDomainSetupInvitationError();
		}

		const email = normalizeEmail(input.email);
		const domainName = emailDomain(email);
		const registration = parseVaultRegistration(input.vaultRegistration);
		const passwordHash = await hashServerPassword(input.authenticationPassword);
		const hash = await secretHash(secret);
		const accountId = crypto.randomUUID();
		const domainId = crypto.randomUUID();
		const token = verificationToken();
		const createdAt = now.toISOString();
		let result: DomainSetupRegistration | null = null;

		await this.#database.begin(async (transaction) => {
			const rows = await transaction<SecretSetupRow[]>`
        SELECT id, secret_hash, label, max_accounts, storage_limit_bytes,
               monthly_send_limit, expires_at, used_by, used_domain_id,
               used_at, revoked_at, created_by, created_at
        FROM rabbitmail_domain_setup_invitations
        WHERE secret_hash = ${hash}
        LIMIT 1
      `;
			const invitation = rows[0];

			if (!invitation || invitation.used_at || invitation.revoked_at || (invitation.expires_at && invitation.expires_at <= createdAt)) {
				throw new InvalidDomainSetupInvitationError();
			}

			const domains = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_domains WHERE name = ${domainName} LIMIT 1
      `;

			if (domains[0]) {
				throw new DomainAlreadyExistsError();
			}

			const accounts = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_accounts WHERE email = ${email} LIMIT 1
      `;

			if (accounts[0]) {
				throw new TypeError("Account already exists");
			}

			await transaction`
        INSERT INTO rabbitmail_domains (
          id, name, verification_token, verified_at,
          created_by, created_at, updated_at
        ) VALUES (
          ${domainId}, ${domainName}, ${token}, ${null},
          ${invitation.created_by}, ${createdAt}, ${createdAt}
        )
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_policies (
          domain_id, max_accounts, storage_limit_bytes, monthly_send_limit, updated_at
        ) VALUES (
          ${domainId}, ${invitation.max_accounts}, ${invitation.storage_limit_bytes},
          ${invitation.monthly_send_limit}, ${createdAt}
        )
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_quota_state (domain_id, revision)
        VALUES (${domainId}, 0)
      `;
			await transaction`
        INSERT INTO rabbitmail_accounts (
          id, email, password_hash, vault_registration, created_at, updated_at
        ) VALUES (
          ${accountId}, ${email}, ${passwordHash}, ${JSON.stringify(registration)},
          ${createdAt}, ${createdAt}
        )
      `;
			await transaction`
        INSERT INTO rabbitmail_account_quota_state (account_id, revision)
        VALUES (${accountId}, 0)
      `;
			await transaction`
        INSERT INTO rabbitmail_account_status (account_id, enabled, updated_by, updated_at)
        VALUES (${accountId}, 1, ${null}, ${createdAt})
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
        VALUES (${domainId}, ${accountId}, ${accountId}, ${createdAt})
      `;
			await transaction`
        INSERT INTO rabbitmail_domain_managers (domain_id, account_id, created_at)
        VALUES (${domainId}, ${accountId}, ${createdAt})
      `;
			await transaction`
        UPDATE rabbitmail_domain_setup_invitations
        SET used_by = ${accountId}, used_domain_id = ${domainId}, used_at = ${createdAt}
        WHERE id = ${invitation.id} AND used_at IS NULL AND revoked_at IS NULL
      `;
			const claims = await transaction<Array<{ used_by: string | null }>>`
        SELECT used_by FROM rabbitmail_domain_setup_invitations
        WHERE id = ${invitation.id}
        LIMIT 1
      `;

			if (claims[0]?.used_by !== accountId) {
				throw new InvalidDomainSetupInvitationError();
			}

			const policy = {
				maxAccounts: safeNumber(invitation.max_accounts),
				storageLimitBytes: safeNumber(invitation.storage_limit_bytes),
				monthlySendLimit: safeNumber(invitation.monthly_send_limit),
			};
			result = {
				account: {
					id: accountId,
					email,
					vaultRegistration: registration,
					createdAt,
					updatedAt: createdAt,
				},
				domain: {
					id: domainId,
					name: domainName,
					verificationToken: token,
					verifiedAt: null,
					createdBy: invitation.created_by,
					createdAt,
					updatedAt: createdAt,
					...policy,
				},
			};
		});

		if (!result) {
			throw new InvalidDomainSetupInvitationError();
		}

		return result;
	}
}
