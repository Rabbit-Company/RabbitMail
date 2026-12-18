import type { SQL } from "bun";
import { parseMailboxLimits, type MailboxLimits } from "./mailbox-repository.ts";

type StoredAmount = number | bigint | string | null;

interface InvitationRow {
	id: string;
	email: string;
	expires_at: string;
	storage_limit_bytes: StoredAmount;
	monthly_send_limit: StoredAmount;
	hourly_send_limit: StoredAmount;
	used_by: string | null;
	used_at: string | null;
	created_at: string;
}

interface SecretRow extends InvitationRow {
	secret_hash: string;
}

export interface AccountInvitation {
	id: string;
	email: string;
	expiresAt: string;
	limits: MailboxLimits;
	usedBy: string | null;
	usedAt: string | null;
	createdAt: string;
}

export interface CreatedAccountInvitation extends AccountInvitation {
	secret: string;
}

function normalizeEmail(value: string): string {
	const email = value.trim().toLowerCase();

	if (email.length < 3 || email.length > 320 || email.includes(" ") || !/^[^@]+@[^@]+$/u.test(email)) {
		throw new TypeError("Email address is invalid");
	}

	return email;
}

function optionalAmount(value: StoredAmount): number | null {
	return value === null ? null : Number(value);
}

function fromRow(row: InvitationRow): AccountInvitation {
	return {
		id: row.id,
		email: row.email,
		expiresAt: row.expires_at,
		limits: {
			storageLimitBytes: optionalAmount(row.storage_limit_bytes),
			monthlySendLimit: optionalAmount(row.monthly_send_limit),
			hourlySendLimit: optionalAmount(row.hourly_send_limit),
		},
		usedBy: row.used_by,
		usedAt: row.used_at,
		createdAt: row.created_at,
	};
}

async function secretHash(secret: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
	return Buffer.from(digest).toString("hex");
}

function validSecret(secret: string): boolean {
	return /^rmi_[a-zA-Z0-9_-]{43}$/u.test(secret);
}

export class InvitationRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async create(createdBy: string, emailValue: string, validDays: number, limitsValue: unknown, now = new Date()): Promise<CreatedAccountInvitation> {
		const email = normalizeEmail(emailValue);
		const limits = parseMailboxLimits(limitsValue);

		if (!Number.isSafeInteger(validDays) || validDays < 1 || validDays > 30) {
			throw new TypeError("Invitation validity must be from 1 to 30 days");
		}

		const id = crypto.randomUUID();
		const secret = `rmi_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
		const hash = await secretHash(secret);
		const createdAt = now.toISOString();
		const expiresAt = new Date(now.valueOf() + validDays * 24 * 60 * 60 * 1000).toISOString();

		await this.#database`
      INSERT INTO rabbitmail_account_invitations (
        id, email, secret_hash, created_by, expires_at, storage_limit_bytes,
        monthly_send_limit, hourly_send_limit, used_by, used_at, created_at
      ) VALUES (
        ${id}, ${email}, ${hash}, ${createdBy}, ${expiresAt}, ${limits.storageLimitBytes},
        ${limits.monthlySendLimit}, ${limits.hourlySendLimit}, ${null}, ${null}, ${createdAt}
      )
    `;

		return {
			id,
			email,
			secret,
			expiresAt,
			limits,
			usedBy: null,
			usedAt: null,
			createdAt,
		};
	}

	async list(): Promise<AccountInvitation[]> {
		const rows = await this.#database<InvitationRow[]>`
      SELECT id, email, expires_at, storage_limit_bytes, monthly_send_limit,
             hourly_send_limit, used_by, used_at, created_at
      FROM rabbitmail_account_invitations
      ORDER BY created_at DESC, id DESC
    `;
		return rows.map(fromRow);
	}

	async validFor(secret: string, emailValue: string, now = new Date()): Promise<AccountInvitation | null> {
		if (!validSecret(secret)) {
			return null;
		}

		let email: string;

		try {
			email = normalizeEmail(emailValue);
		} catch {
			return null;
		}

		const hash = await secretHash(secret);
		const rows = await this.#database<SecretRow[]>`
      SELECT id, email, secret_hash, expires_at, storage_limit_bytes, monthly_send_limit,
             hourly_send_limit, used_by, used_at, created_at
      FROM rabbitmail_account_invitations
      WHERE secret_hash = ${hash}
      LIMIT 1
    `;
		const invitation = rows[0];

		if (!invitation || invitation.email !== email || invitation.used_at !== null || new Date(invitation.expires_at).valueOf() <= now.valueOf()) {
			return null;
		}

		return fromRow(invitation);
	}

	async markUsed(id: string, accountId: string, now = new Date()): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_account_invitations
      SET used_by = ${accountId}, used_at = ${now.toISOString()}
      WHERE id = ${id} AND used_at IS NULL
    `;
	}

	async revoke(id: string): Promise<boolean> {
		const rows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_account_invitations
      WHERE id = ${id} AND used_at IS NULL
      LIMIT 1
    `;

		if (!rows[0]) {
			return false;
		}

		await this.#database`
      DELETE FROM rabbitmail_account_invitations WHERE id = ${id} AND used_at IS NULL
    `;
		return true;
	}
}
