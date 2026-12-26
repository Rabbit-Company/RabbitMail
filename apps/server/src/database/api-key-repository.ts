import type { SQL } from "bun";

export const API_KEY_SCOPES = ["send", "aliases"] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export interface ApiKey {
	id: string;
	label: string;
	scopes: ApiKeyScope[];
	createdAt: string;
	lastUsedAt: string | null;
}

export interface CreatedApiKey extends ApiKey {
	secret: string;
}

export interface ApiKeyIdentity {
	keyId: string;
	accountId: string;
}

export type ApiKeyCheck = { status: "ok"; identity: ApiKeyIdentity } | { status: "invalid" } | { status: "scope" };

export type IdempotencyStart =
	{ state: "new"; keyHash: string } | { state: "replay"; status: number; body: unknown } | { state: "pending" } | { state: "mismatch" };

interface ApiKeyRow {
	id: string;
	label: string;
	scopes: string;
	created_at: string;
	last_used_at: string | null;
}

interface IdempotencyRow {
	request_hash: string;
	response_status: number | bigint | string | null;
	response_json: string | null;
}

export class ApiKeyLimitError extends Error {
	constructor() {
		super(`You can have at most ${MAX_API_KEYS} API keys. Remove one first`);
		this.name = "ApiKeyLimitError";
	}
}

export const MAX_API_KEYS = 20;
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const SECRET = /^rmk_[A-Za-z0-9_-]{43}$/u;

export async function sha256Hex(value: string): Promise<string> {
	return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toString("hex");
}

export function apiKeyScopes(value: unknown): ApiKeyScope[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > API_KEY_SCOPES.length) {
		return null;
	}

	if (!value.every((scope) => typeof scope === "string" && (API_KEY_SCOPES as readonly string[]).includes(scope)) || new Set(value).size !== value.length) {
		return null;
	}

	return API_KEY_SCOPES.filter((scope) => value.includes(scope));
}

function storedScopes(value: string): ApiKeyScope[] {
	return API_KEY_SCOPES.filter((scope) => value.split(",").includes(scope));
}

function fromRow(row: ApiKeyRow): ApiKey {
	return { id: row.id, label: row.label, scopes: storedScopes(row.scopes), createdAt: row.created_at, lastUsedAt: row.last_used_at };
}

export class ApiKeyRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async create(accountId: string, labelValue: string, scopeValue: readonly ApiKeyScope[] = ["send"], now = new Date()): Promise<CreatedApiKey> {
		const label = labelValue.trim();
		const scopes = apiKeyScopes(scopeValue);

		if (!scopes) {
			throw new TypeError("Choose what the API key can do: send, aliases or both");
		}

		if (label.length < 1 || label.length > 100 || /[\u0000-\u001f\u007f]/u.test(label)) {
			throw new TypeError("API key name must be from 1 to 100 characters on one line");
		}

		const existing = await this.#database<Array<{ amount: number | bigint | string }>>`
      SELECT COUNT(*) AS amount FROM rabbitmail_api_keys WHERE account_id = ${accountId}
    `;

		if (Number(existing[0]?.amount ?? 0) >= MAX_API_KEYS) {
			throw new ApiKeyLimitError();
		}

		const id = crypto.randomUUID();
		const secret = `rmk_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
		const createdAt = now.toISOString();

		await this.#database`
      INSERT INTO rabbitmail_api_keys (id, account_id, label, scopes, secret_hash, created_at, last_used_at)
      VALUES (${id}, ${accountId}, ${label}, ${scopes.join(",")}, ${await sha256Hex(secret)}, ${createdAt}, ${null})
    `;
		return { id, label, scopes, createdAt, lastUsedAt: null, secret };
	}

	async list(accountId: string): Promise<ApiKey[]> {
		const rows = await this.#database<ApiKeyRow[]>`
      SELECT id, label, scopes, created_at, last_used_at
      FROM rabbitmail_api_keys
      WHERE account_id = ${accountId}
      ORDER BY created_at DESC, id DESC
    `;
		return rows.map(fromRow);
	}

	async delete(accountId: string, id: string): Promise<boolean> {
		const rows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_api_keys WHERE account_id = ${accountId} AND id = ${id} LIMIT 1
    `;

		if (rows.length === 0) {
			return false;
		}

		await this.#database`
      DELETE FROM rabbitmail_api_keys WHERE account_id = ${accountId} AND id = ${id}
    `;
		return true;
	}

	async authenticate(secret: string, scope: ApiKeyScope, now = new Date()): Promise<ApiKeyCheck> {
		if (!SECRET.test(secret)) {
			return { status: "invalid" };
		}

		const rows = await this.#database<Array<{ id: string; account_id: string; scopes: string }>>`
      SELECT api_key.id, api_key.scopes, account.id AS account_id
      FROM rabbitmail_api_keys api_key
      JOIN rabbitmail_accounts account ON account.id = api_key.account_id
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      WHERE api_key.secret_hash = ${await sha256Hex(secret)}
        AND status.enabled = 1
      LIMIT 1
    `;
		const row = rows[0];

		if (!row) {
			return { status: "invalid" };
		}

		if (!storedScopes(row.scopes).includes(scope)) {
			return { status: "scope" };
		}

		await this.#database`
      UPDATE rabbitmail_api_keys SET last_used_at = ${now.toISOString()} WHERE id = ${row.id}
    `;
		return { status: "ok", identity: { keyId: row.id, accountId: row.account_id } };
	}

	async #idempotencyRow(keyId: string, keyHash: string): Promise<IdempotencyRow | undefined> {
		const rows = await this.#database<IdempotencyRow[]>`
      SELECT request_hash, response_status, response_json
      FROM rabbitmail_api_idempotency
      WHERE api_key_id = ${keyId} AND key_hash = ${keyHash}
      LIMIT 1
    `;
		return rows[0];
	}

	#existing(row: IdempotencyRow, requestHash: string): IdempotencyStart {
		if (row.request_hash !== requestHash) {
			return { state: "mismatch" };
		}

		if (row.response_status === null || row.response_json === null) {
			return { state: "pending" };
		}

		return { state: "replay", status: Number(row.response_status), body: JSON.parse(row.response_json) as unknown };
	}

	async beginIdempotent(keyId: string, idempotencyKey: string, requestHash: string, now = new Date()): Promise<IdempotencyStart> {
		const keyHash = await sha256Hex(idempotencyKey);

		await this.pruneIdempotency(now);

		const found = await this.#idempotencyRow(keyId, keyHash);

		if (found) {
			return this.#existing(found, requestHash);
		}

		try {
			await this.#database`
        INSERT INTO rabbitmail_api_idempotency (api_key_id, key_hash, request_hash, response_status, response_json, created_at, expires_at)
        VALUES (${keyId}, ${keyHash}, ${requestHash}, ${null}, ${null}, ${now.toISOString()}, ${new Date(now.valueOf() + IDEMPOTENCY_TTL_MS).toISOString()})
      `;
		} catch (error) {
			const raced = await this.#idempotencyRow(keyId, keyHash);

			if (raced) {
				return this.#existing(raced, requestHash);
			}

			throw error;
		}

		return { state: "new", keyHash };
	}

	async completeIdempotent(keyId: string, keyHash: string, status: number, body: unknown): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_api_idempotency
      SET response_status = ${status}, response_json = ${JSON.stringify(body)}
      WHERE api_key_id = ${keyId} AND key_hash = ${keyHash}
    `;
	}

	async pruneIdempotency(now = new Date()): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_api_idempotency WHERE expires_at <= ${now.toISOString()}
    `;
	}

	async releaseIdempotent(keyId: string, keyHash: string): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_api_idempotency WHERE api_key_id = ${keyId} AND key_hash = ${keyHash}
    `;
	}
}
