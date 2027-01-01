import type { SQL } from "bun";
import { hashServerPassword, verifyServerPassword } from "../auth/password.ts";
import { DUMMY_PASSWORD_HASH } from "./account-repository.ts";

interface AdministratorRow {
	id: string;
	email: string;
	password_hash: string;
	created_at: string;
	updated_at: string;
}

interface AdministratorSessionRow {
	administrator_id: string;
	expires_at: string;
}

export interface Administrator {
	id: string;
	email: string;
	createdAt: string;
	updatedAt: string;
}

export interface BootstrappedAdministrator {
	administrator: Administrator;
	password: string;
}

const SESSION_DURATION_MS = 12 * 60 * 60 * 1000;

function normalizeEmail(value: string): string {
	const email = value.trim().toLowerCase();

	if (email.length < 3 || email.length > 320 || email.includes(" ") || !/^[^@]+@[^@]+$/u.test(email)) {
		throw new TypeError("Administrator email is invalid");
	}

	return email;
}

function fromRow(row: AdministratorRow): Administrator {
	return {
		id: row.id,
		email: row.email,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function randomSecret(bytes: number): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

async function tokenHash(token: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return Buffer.from(digest).toString("hex");
}

export class AdministratorRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async bootstrap(emailValue = "admin@example.com", now = new Date()): Promise<BootstrappedAdministrator | null> {
		const existing = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_administrators LIMIT 1
    `;

		if (existing.length > 0) {
			return null;
		}

		const id = crypto.randomUUID();
		const email = normalizeEmail(emailValue);
		const password = randomSecret(24);
		const passwordHash = await hashServerPassword(password);
		const createdAt = now.toISOString();

		await this.#database`
      INSERT INTO rabbitmail_administrators (
        id, email, password_hash, created_at, updated_at
      ) VALUES (
        ${id}, ${email}, ${passwordHash}, ${createdAt}, ${createdAt}
      )
    `;

		return {
			administrator: {
				id,
				email,
				createdAt,
				updatedAt: createdAt,
			},
			password,
		};
	}

	async findById(id: string): Promise<Administrator | null> {
		const rows = await this.#database<AdministratorRow[]>`
      SELECT id, email, password_hash, created_at, updated_at
      FROM rabbitmail_administrators
      WHERE id = ${id}
      LIMIT 1
    `;
		return rows[0] ? fromRow(rows[0]) : null;
	}

	async authenticate(emailValue: string, password: string): Promise<Administrator | null> {
		let email: string;

		try {
			email = normalizeEmail(emailValue);
		} catch {
			return null;
		}

		const rows = await this.#database<AdministratorRow[]>`
      SELECT id, email, password_hash, created_at, updated_at
      FROM rabbitmail_administrators
      WHERE email = ${email}
      LIMIT 1
    `;
		const row = rows[0];

		if (!row) {
			await verifyServerPassword(password, DUMMY_PASSWORD_HASH);
			return null;
		}

		if (!(await verifyServerPassword(password, row.password_hash))) {
			return null;
		}

		return fromRow(row);
	}

	async checkPassword(id: string, password: string): Promise<boolean> {
		const rows = await this.#database<Array<{ password_hash: string }>>`
      SELECT password_hash FROM rabbitmail_administrators
      WHERE id = ${id}
      LIMIT 1
    `;
		return Boolean(rows[0] && (await verifyServerPassword(password, rows[0].password_hash)));
	}

	async resetPassword(emailValue: string, now = new Date()): Promise<BootstrappedAdministrator | null> {
		const email = normalizeEmail(emailValue);
		const rows = await this.#database<AdministratorRow[]>`
      SELECT id, email, password_hash, created_at, updated_at
      FROM rabbitmail_administrators
      WHERE email = ${email}
      LIMIT 1
    `;
		const row = rows[0];

		if (!row) {
			return null;
		}

		const password = randomSecret(24);
		const updatedAt = now.toISOString();

		const passwordHash = await hashServerPassword(password);

		await this.#database.begin(async (transaction) => {
			await transaction`
        UPDATE rabbitmail_administrators
        SET password_hash = ${passwordHash}, updated_at = ${updatedAt}
        WHERE id = ${row.id}
      `;
			await transaction`
        DELETE FROM rabbitmail_administrator_recovery_codes WHERE administrator_id = ${row.id}
      `;
			await transaction`
        DELETE FROM rabbitmail_administrator_two_factor WHERE administrator_id = ${row.id}
      `;
			await transaction`
        DELETE FROM rabbitmail_administrator_sessions WHERE administrator_id = ${row.id}
      `;
			await transaction`
        DELETE FROM rabbitmail_passkeys WHERE administrator_id = ${row.id}
      `;
			await transaction`
        DELETE FROM rabbitmail_admin_tokens WHERE administrator_id = ${row.id}
      `;
			await transaction`
        DELETE FROM rabbitmail_sso_identities WHERE administrator_id = ${row.id}
      `;
		});
		return { administrator: { ...fromRow(row), updatedAt }, password };
	}

	async list(): Promise<Administrator[]> {
		const rows = await this.#database<AdministratorRow[]>`
      SELECT id, email, password_hash, created_at, updated_at
      FROM rabbitmail_administrators
      ORDER BY created_at
    `;
		return rows.map(fromRow);
	}

	async updateCredentials(id: string, currentPassword: string, emailValue: string, newPassword: string, now = new Date()): Promise<Administrator | null> {
		if (newPassword.length < 12) {
			throw new TypeError("New administrator password must contain at least 12 characters");
		}

		const rows = await this.#database<AdministratorRow[]>`
      SELECT id, email, password_hash, created_at, updated_at
      FROM rabbitmail_administrators
      WHERE id = ${id}
      LIMIT 1
    `;
		const current = rows[0];

		if (!current || !(await verifyServerPassword(currentPassword, current.password_hash))) {
			return null;
		}

		const email = normalizeEmail(emailValue);
		const passwordHash = await hashServerPassword(newPassword);
		const updatedAt = now.toISOString();

		await this.#database`
      UPDATE rabbitmail_administrators
      SET email = ${email}, password_hash = ${passwordHash}, updated_at = ${updatedAt}
      WHERE id = ${id}
    `;

		return {
			id,
			email,
			createdAt: current.created_at,
			updatedAt,
		};
	}
}

export class AdministratorSessionRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async create(administratorId: string, now = new Date()): Promise<{ token: string; expiresAt: string }> {
		const token = randomSecret(32);
		const hash = await tokenHash(token);
		const createdAt = now.toISOString();
		const expiresAt = new Date(now.valueOf() + SESSION_DURATION_MS).toISOString();

		await this.#database`
      INSERT INTO rabbitmail_administrator_sessions (
        token_hash, administrator_id, expires_at, created_at
      ) VALUES (${hash}, ${administratorId}, ${expiresAt}, ${createdAt})
    `;

		return { token, expiresAt };
	}

	async resolve(token: string, now = new Date()): Promise<string | null> {
		if (!/^[a-zA-Z0-9_-]{43}$/u.test(token)) {
			return null;
		}

		const hash = await tokenHash(token);
		const rows = await this.#database<AdministratorSessionRow[]>`
      SELECT administrator_id, expires_at
      FROM rabbitmail_administrator_sessions
      WHERE token_hash = ${hash}
      LIMIT 1
    `;
		const session = rows[0];

		if (!session || new Date(session.expires_at).valueOf() <= now.valueOf()) {
			if (session) {
				await this.#database`DELETE FROM rabbitmail_administrator_sessions WHERE token_hash = ${hash}`;
			}
			return null;
		}

		return session.administrator_id;
	}

	async delete(token: string): Promise<void> {
		if (/^[a-zA-Z0-9_-]{43}$/u.test(token)) {
			await this.#database`
        DELETE FROM rabbitmail_administrator_sessions
        WHERE token_hash = ${await tokenHash(token)}
      `;
		}
	}

	async deleteOthers(administratorId: string, keepToken: string): Promise<void> {
		const keep = /^[a-zA-Z0-9_-]{43}$/u.test(keepToken) ? await tokenHash(keepToken) : "";

		await this.#database`
      DELETE FROM rabbitmail_administrator_sessions
      WHERE administrator_id = ${administratorId} AND token_hash <> ${keep}
    `;
	}

	async deleteForAdministrator(administratorId: string): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_administrator_sessions
      WHERE administrator_id = ${administratorId}
    `;
	}
}
