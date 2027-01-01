import type { SQL } from "bun";

interface AppPasswordRow {
	id: string;
	label: string;
	created_at: string;
	last_used_at: string | null;
}

interface AuthenticationRow {
	id: string;
	label: string;
	account_id: string;
	email: string;
}

interface CountRow {
	amount: number | bigint | string | null;
}

export interface AppPassword {
	id: string;
	label: string;
	createdAt: string;
	lastUsedAt: string | null;
}

export interface CreatedAppPassword extends AppPassword {
	secret: string;
}

export interface AppPasswordIdentity {
	accountId: string;
	email: string;
	passwordId?: string;
	label?: string;
}

export class AppPasswordLimitError extends Error {
	constructor() {
		super("App password limit has been reached");
		this.name = "AppPasswordLimitError";
	}
}

const MAX_APP_PASSWORDS = 20;

async function secretHash(secret: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
	return Buffer.from(digest).toString("hex");
}

function fromRow(row: AppPasswordRow): AppPassword {
	return {
		id: row.id,
		label: row.label,
		createdAt: row.created_at,
		lastUsedAt: row.last_used_at,
	};
}

export class AppPasswordRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async create(accountId: string, labelValue: string, now = new Date()): Promise<CreatedAppPassword> {
		const label = labelValue.trim();

		if (label.length < 1 || label.length > 100 || /[\r\n\0]/u.test(label)) {
			throw new TypeError("App password label must be from 1 to 100 characters");
		}

		const existing = await this.#database<CountRow[]>`
      SELECT COUNT(*) AS amount FROM rabbitmail_app_passwords WHERE account_id = ${accountId}
    `;

		if (Number(existing[0]?.amount ?? 0) >= MAX_APP_PASSWORDS) {
			throw new AppPasswordLimitError();
		}

		const id = crypto.randomUUID();
		const secret = `rma_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
		const createdAt = now.toISOString();

		await this.#database`
      INSERT INTO rabbitmail_app_passwords (
        id, account_id, label, secret_hash, created_at, last_used_at
      ) VALUES (
        ${id}, ${accountId}, ${label}, ${await secretHash(secret)}, ${createdAt}, ${null}
      )
    `;

		return { id, label, createdAt, lastUsedAt: null, secret };
	}

	async list(accountId: string): Promise<AppPassword[]> {
		const rows = await this.#database<AppPasswordRow[]>`
      SELECT id, label, created_at, last_used_at
      FROM rabbitmail_app_passwords
      WHERE account_id = ${accountId}
      ORDER BY created_at DESC, id DESC
    `;
		return rows.map(fromRow);
	}

	async delete(accountId: string, id: string): Promise<boolean> {
		const rows = await this.#database<AppPasswordRow[]>`
      SELECT id, label, created_at, last_used_at
      FROM rabbitmail_app_passwords
      WHERE account_id = ${accountId} AND id = ${id}
      LIMIT 1
    `;

		if (rows.length === 0) {
			return false;
		}

		await this.#database`
      DELETE FROM rabbitmail_app_passwords WHERE account_id = ${accountId} AND id = ${id}
    `;
		return true;
	}

	async authenticate(username: string, secret: string, now = new Date()): Promise<AppPasswordIdentity | null> {
		if (!/^rma_[a-zA-Z0-9_-]{43}$/u.test(secret)) {
			return null;
		}

		const rows = await this.#database<AuthenticationRow[]>`
      SELECT app_password.id, app_password.label, account.id AS account_id, account.email
      FROM rabbitmail_app_passwords app_password
      JOIN rabbitmail_accounts account ON account.id = app_password.account_id
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      JOIN rabbitmail_account_vault_keys vault_key ON vault_key.account_id = account.id
      WHERE app_password.secret_hash = ${await secretHash(secret)}
        AND status.enabled = 1
      LIMIT 1
    `;
		const row = rows[0];

		if (!row || row.email !== username.trim().toLowerCase()) {
			return null;
		}

		await this.#database`
      UPDATE rabbitmail_app_passwords
      SET last_used_at = ${now.toISOString()}
      WHERE id = ${row.id}
    `;
		return { accountId: row.account_id, email: row.email, passwordId: row.id, label: row.label };
	}

	async active(passwordId: string): Promise<boolean> {
		const rows = await this.#database<Array<{ id: string }>>`
      SELECT app_password.id
      FROM rabbitmail_app_passwords app_password
      JOIN rabbitmail_account_status status ON status.account_id = app_password.account_id
      JOIN rabbitmail_account_vault_keys vault_key ON vault_key.account_id = app_password.account_id
      WHERE app_password.id = ${passwordId}
        AND status.enabled = 1
      LIMIT 1
    `;
		return rows.length > 0;
	}
}
