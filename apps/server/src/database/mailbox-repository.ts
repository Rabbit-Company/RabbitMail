import type { SQL } from "bun";
import { parseVaultRegistration } from "@rabbitmail/protocol";
import { hashServerPassword } from "../auth/password.ts";
import type { Account } from "./account-repository.ts";
import { DomainAccountExistsError, DomainAccountLimitError } from "./domain-access-repository.ts";

const MAX_LIMIT = Number.MAX_SAFE_INTEGER;

type StoredAmount = number | bigint | string;

export interface MailboxLimits {
	storageLimitBytes: number | null;
	monthlySendLimit: number | null;
	hourlySendLimit: number | null;
}

export const NO_MAILBOX_LIMITS: MailboxLimits = {
	storageLimitBytes: null,
	monthlySendLimit: null,
	hourlySendLimit: null,
};

export interface CreateMailboxInput {
	email: string;
	authenticationPassword: string;
	vaultRegistration: unknown;
	limits: unknown;
	requireHostedDomain: boolean;
}

export class HostedDomainRequiredError extends Error {
	constructor() {
		super("Add the mailbox's domain on the Domains page first");
		this.name = "HostedDomainRequiredError";
	}
}

function limitValue(value: unknown, name: string): number | null {
	if (value === null) {
		return null;
	}

	if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_LIMIT) {
		throw new TypeError(`${name} must be empty or a whole number of at least 0`);
	}

	return value as number;
}

export function parseMailboxLimits(value: unknown): MailboxLimits {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new TypeError("Mailbox limits are invalid");
	}

	const source = value as Record<string, unknown>;
	const keys = Object.keys(source);

	if (keys.length !== 3 || !keys.every((key) => ["storageLimitBytes", "monthlySendLimit", "hourlySendLimit"].includes(key))) {
		throw new TypeError("Mailbox limits are invalid");
	}

	return {
		storageLimitBytes: limitValue(source.storageLimitBytes, "Storage limit"),
		monthlySendLimit: limitValue(source.monthlySendLimit, "Monthly send limit"),
		hourlySendLimit: limitValue(source.hourlySendLimit, "Hourly send limit"),
	};
}

export function normalizeMailboxEmail(value: string): string {
	const email = value.trim().toLowerCase();

	if (email.length < 3 || email.length > 320 || /\s/u.test(email) || !/^[^@]+@[^@]+$/u.test(email)) {
		throw new TypeError("Email address is invalid");
	}

	return email;
}

export class MailboxRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async create(input: CreateMailboxInput, now = new Date()): Promise<Account> {
		const email = normalizeMailboxEmail(input.email);
		const domainName = email.slice(email.lastIndexOf("@") + 1);
		const registration = parseVaultRegistration(input.vaultRegistration);
		const passwordHash = await hashServerPassword(input.authenticationPassword);
		const limits = parseMailboxLimits(input.limits);
		const id = crypto.randomUUID();
		const createdAt = now.toISOString();

		await this.#database.begin(async (transaction) => {
			const domains = await transaction<Array<{ id: string; max_accounts: StoredAmount }>>`
        SELECT hosted.id, policy.max_accounts
        FROM rabbitmail_domains hosted
        JOIN rabbitmail_domain_policies policy ON policy.domain_id = hosted.id
        WHERE hosted.name = ${domainName}
        LIMIT 1
      `;
			const domain = domains[0];

			if (!domain && input.requireHostedDomain) {
				throw new HostedDomainRequiredError();
			}

			if (domain) {
				await transaction`
          UPDATE rabbitmail_domain_quota_state
          SET revision = revision + 1
          WHERE domain_id = ${domain.id}
        `;
				const counts = await transaction<Array<{ amount: StoredAmount }>>`
          SELECT COUNT(*) AS amount
          FROM rabbitmail_domain_accounts
          WHERE domain_id = ${domain.id}
        `;

				if (Number(counts[0]?.amount ?? 0) >= Number(domain.max_accounts)) {
					throw new DomainAccountLimitError();
				}
			}

			const existing = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_accounts WHERE email = ${email}
        UNION ALL
        SELECT address FROM rabbitmail_aliases WHERE address = ${email}
        UNION ALL
        SELECT address FROM rabbitmail_retired_addresses WHERE address = ${email}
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
        VALUES (${id}, 1, ${null}, ${createdAt})
      `;
			await transaction`
        INSERT INTO rabbitmail_mailbox_limits (
          account_id, storage_limit_bytes, monthly_send_limit, hourly_send_limit, updated_at
        ) VALUES (
          ${id}, ${limits.storageLimitBytes}, ${limits.monthlySendLimit},
          ${limits.hourlySendLimit}, ${createdAt}
        )
      `;

			if (domain) {
				await transaction`
          INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
          VALUES (${domain.id}, ${id}, ${null}, ${createdAt})
        `;
			}
		});

		return {
			id,
			email,
			vaultRegistration: registration,
			createdAt,
			updatedAt: createdAt,
		};
	}

	async setLimits(accountId: string, value: unknown, now = new Date()): Promise<MailboxLimits> {
		const limits = parseMailboxLimits(value);
		const updatedAt = now.toISOString();

		await this.#database.begin(async (transaction) => {
			const existing = await transaction<Array<{ account_id: string }>>`
        SELECT account_id FROM rabbitmail_mailbox_limits
        WHERE account_id = ${accountId}
        LIMIT 1
      `;

			if (existing[0]) {
				await transaction`
          UPDATE rabbitmail_mailbox_limits
          SET storage_limit_bytes = ${limits.storageLimitBytes},
              monthly_send_limit = ${limits.monthlySendLimit},
              hourly_send_limit = ${limits.hourlySendLimit},
              updated_at = ${updatedAt}
          WHERE account_id = ${accountId}
        `;
			} else {
				await transaction`
          INSERT INTO rabbitmail_mailbox_limits (
            account_id, storage_limit_bytes, monthly_send_limit, hourly_send_limit, updated_at
          ) VALUES (
            ${accountId}, ${limits.storageLimitBytes}, ${limits.monthlySendLimit},
            ${limits.hourlySendLimit}, ${updatedAt}
          )
        `;
			}
		});

		return limits;
	}
}
