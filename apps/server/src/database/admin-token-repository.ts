import type { SQL } from "bun";

export const MAX_ADMIN_TOKENS = 25;

export interface AdminToken {
	id: string;
	administratorId: string;
	name: string;
	prefix: string;
	scopes: string[];
	allowedAddresses: string[];
	createdAt: string;
	expiresAt: string | null;
	lastUsedAt: string | null;
	lastUsedAddress: string | null;
}

export interface NewAdminToken {
	name: string;
	prefix: string;
	scopes: string[];
	allowedAddresses: string[];
	expiresAt: string | null;
}

interface AdminTokenRow {
	id: string;
	administrator_id: string;
	name: string;
	prefix: string;
	scopes: string;
	allowed_addresses: string;
	created_at: string;
	expires_at: string | null;
	last_used_at: string | null;
	last_used_address: string | null;
}

export class AdminTokenLimitError extends Error {
	constructor() {
		super(`At most ${MAX_ADMIN_TOKENS} API tokens can exist. Revoke one first`);
		this.name = "AdminTokenLimitError";
	}
}

export class AdminTokenNameError extends Error {
	constructor() {
		super("An API token with this name already exists");
		this.name = "AdminTokenNameError";
	}
}

function list(value: string): string[] {
	return value.split(",").filter((item) => item.length > 0);
}

function fromRow(row: AdminTokenRow): AdminToken {
	return {
		id: row.id,
		administratorId: row.administrator_id,
		name: row.name,
		prefix: row.prefix,
		scopes: list(row.scopes),
		allowedAddresses: list(row.allowed_addresses),
		createdAt: row.created_at,
		expiresAt: row.expires_at,
		lastUsedAt: row.last_used_at,
		lastUsedAddress: row.last_used_address,
	};
}

export class AdminTokenRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async list(administratorId: string): Promise<AdminToken[]> {
		const rows = await this.#database<AdminTokenRow[]>`
      SELECT id, administrator_id, name, prefix, scopes, allowed_addresses, created_at, expires_at, last_used_at, last_used_address
      FROM rabbitmail_admin_tokens
      WHERE administrator_id = ${administratorId}
      ORDER BY created_at DESC, id DESC
    `;
		return rows.map(fromRow);
	}

	async findByHash(tokenHash: string): Promise<AdminToken | null> {
		const rows = await this.#database<AdminTokenRow[]>`
      SELECT id, administrator_id, name, prefix, scopes, allowed_addresses, created_at, expires_at, last_used_at, last_used_address
      FROM rabbitmail_admin_tokens
      WHERE token_hash = ${tokenHash}
      LIMIT 1
    `;
		return rows[0] ? fromRow(rows[0]) : null;
	}

	async create(administratorId: string, tokenHash: string, token: NewAdminToken, now = new Date()): Promise<AdminToken> {
		const id = crypto.randomUUID();
		const createdAt = now.toISOString();

		await this.#database.begin(async (transaction) => {
			const existing = await transaction<Array<{ name: string }>>`
        SELECT name FROM rabbitmail_admin_tokens WHERE administrator_id = ${administratorId}
      `;

			if (existing.length >= MAX_ADMIN_TOKENS) {
				throw new AdminTokenLimitError();
			}

			if (existing.some((row) => row.name.toLowerCase() === token.name.toLowerCase())) {
				throw new AdminTokenNameError();
			}

			await transaction`
        INSERT INTO rabbitmail_admin_tokens (
          id, administrator_id, name, token_hash, prefix, scopes, allowed_addresses, created_at, expires_at, last_used_at, last_used_address
        ) VALUES (
          ${id}, ${administratorId}, ${token.name}, ${tokenHash}, ${token.prefix}, ${token.scopes.join(",")},
          ${token.allowedAddresses.join(",")}, ${createdAt}, ${token.expiresAt}, ${null}, ${null}
        )
      `;
		});

		return { id, administratorId, ...token, createdAt, lastUsedAt: null, lastUsedAddress: null };
	}

	async recordUse(id: string, address: string, now = new Date()): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_admin_tokens
      SET last_used_at = ${now.toISOString()}, last_used_address = ${address.slice(0, 64)}
      WHERE id = ${id}
    `;
	}

	async remove(administratorId: string, id: string): Promise<AdminToken | null> {
		const token = (await this.list(administratorId)).find((candidate) => candidate.id === id);

		if (!token) {
			return null;
		}

		await this.#database`DELETE FROM rabbitmail_admin_tokens WHERE id = ${id} AND administrator_id = ${administratorId}`;
		return token;
	}
}
