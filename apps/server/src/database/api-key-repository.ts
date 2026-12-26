import type { SQL } from "bun";
import { addressAllowed, normalizeAddresses, normalizeExpiry } from "../services/admin-tokens.ts";

export const API_KEY_SCOPES = ["send", "aliases", "mail:read", "mail:write", "webhooks"] as const;
export const API_KEY_EXPIRY_DAYS = [7, 30, 90, 365] as const;
export const DEFAULT_API_KEY_EXPIRY_DAYS = 90;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

export interface ApiKey {
	id: string;
	label: string;
	scopes: ApiKeyScope[];
	allowedAddresses: string[];
	createdAt: string;
	expiresAt: string | null;
	expired: boolean;
	lastUsedAt: string | null;
	lastUsedAddress: string | null;
}

export interface ApiKeyOptions {
	expiresInDays?: number | null;
	allowedAddresses?: unknown;
}

export interface CreatedApiKey extends ApiKey {
	secret: string;
}

export interface ApiKeyIdentity {
	keyId: string;
	accountId: string;
}

export type ApiKeyCheck =
	{ status: "ok"; identity: ApiKeyIdentity } | { status: "invalid" } | { status: "expired" } | { status: "address" } | { status: "scope" };

export type IdempotencyStart =
	{ state: "new"; keyHash: string } | { state: "replay"; status: number; body: unknown } | { state: "pending" } | { state: "mismatch" };

interface ApiKeyRow {
	id: string;
	label: string;
	scopes: string;
	allowed_addresses: string | null;
	created_at: string;
	expires_at: string | null;
	last_used_at: string | null;
	last_used_address: string | null;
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

function storedAddresses(value: string | null): string[] {
	return (value ?? "").split(",").filter(Boolean);
}

function fromRow(row: ApiKeyRow, now: Date): ApiKey {
	return {
		id: row.id,
		label: row.label,
		scopes: storedScopes(row.scopes),
		allowedAddresses: storedAddresses(row.allowed_addresses),
		createdAt: row.created_at,
		expiresAt: row.expires_at,
		expired: row.expires_at !== null && row.expires_at <= now.toISOString(),
		lastUsedAt: row.last_used_at,
		lastUsedAddress: row.last_used_address,
	};
}

export function apiKeyExpiry(value: unknown, now: Date): string | null {
	if (value !== null && !(API_KEY_EXPIRY_DAYS as readonly unknown[]).includes(value)) {
		throw new TypeError(`Choose an expiry of ${API_KEY_EXPIRY_DAYS.join(", ")} days or never`);
	}

	return normalizeExpiry(value, now);
}

export function apiKeyAddresses(value: unknown): string[] {
	try {
		return normalizeAddresses(value);
	} catch (error) {
		throw new TypeError(error instanceof Error ? error.message : "The allowed addresses are invalid");
	}
}

export class ApiKeyRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async create(
		accountId: string,
		labelValue: string,
		scopeValue: readonly ApiKeyScope[] = ["send"],
		options: ApiKeyOptions = {},
		now = new Date(),
	): Promise<CreatedApiKey> {
		const label = labelValue.trim();
		const scopes = apiKeyScopes(scopeValue);

		if (!scopes) {
			throw new TypeError(`Choose what the API key can do: ${API_KEY_SCOPES.join(", ")}`);
		}

		const expiresAt = apiKeyExpiry(options.expiresInDays === undefined ? DEFAULT_API_KEY_EXPIRY_DAYS : options.expiresInDays, now);
		const allowedAddresses = apiKeyAddresses(options.allowedAddresses);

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
      INSERT INTO rabbitmail_api_keys (id, account_id, label, scopes, allowed_addresses, secret_hash, created_at, expires_at, last_used_at, last_used_address)
      VALUES (${id}, ${accountId}, ${label}, ${scopes.join(",")}, ${allowedAddresses.join(",")}, ${await sha256Hex(secret)}, ${createdAt}, ${expiresAt}, ${null}, ${null})
    `;
		return { id, label, scopes, allowedAddresses, createdAt, expiresAt, expired: false, lastUsedAt: null, lastUsedAddress: null, secret };
	}

	async list(accountId: string, now = new Date()): Promise<ApiKey[]> {
		const rows = await this.#database<ApiKeyRow[]>`
      SELECT id, label, scopes, allowed_addresses, created_at, expires_at, last_used_at, last_used_address
      FROM rabbitmail_api_keys
      WHERE account_id = ${accountId}
      ORDER BY created_at DESC, id DESC
    `;
		return rows.map((row) => fromRow(row, now));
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

	async authenticate(secret: string, scope: ApiKeyScope, address = "", now = new Date()): Promise<ApiKeyCheck> {
		if (!SECRET.test(secret)) {
			return { status: "invalid" };
		}

		const rows = await this.#database<
			Array<{ id: string; account_id: string; scopes: string; allowed_addresses: string | null; expires_at: string | null; last_used_address: string | null }>
		>`
      SELECT api_key.id, api_key.scopes, api_key.allowed_addresses, api_key.expires_at, api_key.last_used_address, account.id AS account_id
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

		if (row.expires_at !== null && row.expires_at <= now.toISOString()) {
			return { status: "expired" };
		}

		if (!addressAllowed(storedAddresses(row.allowed_addresses), address)) {
			return { status: "address" };
		}

		if (!storedScopes(row.scopes).includes(scope)) {
			return { status: "scope" };
		}

		const usedFrom = address.slice(0, 64) || null;
		await this.#database`
      UPDATE rabbitmail_api_keys SET last_used_at = ${now.toISOString()}, last_used_address = ${usedFrom ?? row.last_used_address} WHERE id = ${row.id}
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
