import type { SQL } from "bun";
import type { SecretCipher } from "../auth/secret-cipher.ts";
import { normalizeDomain } from "./domain-repository.ts";

export const SSO_AUDIENCES = ["mailboxes", "administrators", "both"] as const;
export type SsoAudience = (typeof SSO_AUDIENCES)[number];
export type SsoKind = "account" | "administrator";
export type SsoPurpose = "sign-in" | "link";

export const MAX_SSO_PROVIDERS = 20;
const MAX_DOMAINS = 100;
const SECRET_CONTEXT = "sso-client-secret";

export interface SsoProvider {
	id: string;
	name: string;
	issuer: string;
	clientId: string;
	hasClientSecret: boolean;
	audience: SsoAudience;
	domains: string[];
	enabled: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface SsoProviderInput {
	name: string;
	issuer: string;
	clientId: string;
	clientSecret: string | null | undefined;
	audience: SsoAudience;
	domains: string[];
	enabled: boolean;
}

export interface SsoIdentity {
	id: string;
	providerId: string;
	providerName: string;
	label: string;
	createdAt: string;
	lastUsedAt: string | null;
}

export interface SsoLogin {
	providerId: string;
	kind: SsoKind;
	purpose: SsoPurpose;
	ownerId: string | null;
	pending: string | null;
	challenge: string;
	returnTo: string;
	subject: string | null;
	providerSession: string | null;
	expiresAt: string;
}

export interface NewSsoLogin {
	idHash: string;
	providerId: string;
	kind: SsoKind;
	purpose: SsoPurpose;
	ownerId: string | null;
	pending: string;
	challenge: string;
	returnTo: string;
	expiresAt: string;
}

interface ProviderRow {
	id: string;
	name: string;
	issuer: string;
	client_id: string;
	client_secret_envelope: string | null;
	audience: string;
	domains: string;
	enabled: number | string | bigint;
	created_at: string;
	updated_at: string;
}

interface IdentityRow {
	id: string;
	provider_id: string;
	provider_name: string;
	label: string;
	created_at: string;
	last_used_at: string | null;
}

interface LoginRow {
	provider_id: string;
	kind: string;
	purpose: string;
	owner_id: string | null;
	pending: string | null;
	challenge: string;
	return_to: string;
	subject: string | null;
	provider_session: string | null;
	expires_at: string;
}

export class SsoProviderLimitError extends Error {
	constructor() {
		super(`At most ${MAX_SSO_PROVIDERS} sign-in providers can be added`);
		this.name = "SsoProviderLimitError";
	}
}

export class SsoIdentityTakenError extends Error {
	constructor(kind: SsoKind) {
		super(kind === "account" ? "This sign-in is already linked to another mailbox" : "This sign-in is already linked to another administrator");
		this.name = "SsoIdentityTakenError";
	}
}

function printable(value: unknown, field: string, max: number): string {
	if (typeof value !== "string") {
		throw new TypeError(`${field} is required`);
	}

	const trimmed = value.trim();

	if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/u.test(trimmed)) {
		throw new TypeError(`${field} must be 1 to ${max} characters`);
	}

	return trimmed;
}

function issuerUrl(value: unknown): string {
	const text = printable(value, "Issuer", 2048);
	let url: URL;

	try {
		url = new URL(text);
	} catch {
		throw new TypeError("Issuer must be a URL such as https://id.example.com/realms/main");
	}

	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

	if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password || url.search || url.hash) {
		throw new TypeError("Issuer must be a plain https URL");
	}

	return text;
}

export function ssoProviderInput(value: Record<string, unknown>): SsoProviderInput {
	const audience = value.audience;

	if (typeof audience !== "string" || !(SSO_AUDIENCES as readonly string[]).includes(audience)) {
		throw new TypeError(`Audience must be one of ${SSO_AUDIENCES.join(", ")}`);
	}

	if (typeof value.enabled !== "boolean") {
		throw new TypeError("Enabled must be true or false");
	}

	if (!Array.isArray(value.domains) || value.domains.length > MAX_DOMAINS || !value.domains.every((domain) => typeof domain === "string")) {
		throw new TypeError(`Domains must be a list of up to ${MAX_DOMAINS} domain names`);
	}

	const secret = value.clientSecret;

	if (secret !== undefined && secret !== null && (typeof secret !== "string" || secret.length > 4096 || /[\u0000-\u001f\u007f]/u.test(secret))) {
		throw new TypeError("Client secret must be up to 4096 characters");
	}

	return {
		name: printable(value.name, "Name", 64),
		issuer: issuerUrl(value.issuer),
		clientId: printable(value.clientId, "Client ID", 512),
		clientSecret: typeof secret === "string" ? secret.trim() || null : (secret as null | undefined),
		audience: audience as SsoAudience,
		domains: [...new Set((value.domains as string[]).map((domain) => normalizeDomain(domain)))].sort(),
		enabled: value.enabled,
	};
}

export function ssoProviderServes(provider: Pick<SsoProvider, "audience" | "enabled">, kind: SsoKind): boolean {
	return provider.enabled && (provider.audience === "both" || provider.audience === (kind === "account" ? "mailboxes" : "administrators"));
}

export function ssoProviderAllowsEmail(provider: Pick<SsoProvider, "domains">, email: string): boolean {
	if (provider.domains.length === 0) {
		return true;
	}

	const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
	return provider.domains.includes(domain);
}

function parseDomains(value: string): string[] {
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter((domain): domain is string => typeof domain === "string") : [];
	} catch {
		return [];
	}
}

function providerFromRow(row: ProviderRow): SsoProvider {
	return {
		id: row.id,
		name: row.name,
		issuer: row.issuer,
		clientId: row.client_id,
		hasClientSecret: row.client_secret_envelope !== null,
		audience: (SSO_AUDIENCES as readonly string[]).includes(row.audience) ? (row.audience as SsoAudience) : "mailboxes",
		domains: parseDomains(row.domains),
		enabled: Number(row.enabled) === 1,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

function ownerColumn(kind: SsoKind): "account_id" | "administrator_id" {
	return kind === "account" ? "account_id" : "administrator_id";
}

function sessionTable(kind: SsoKind): "rabbitmail_sessions" | "rabbitmail_administrator_sessions" {
	return kind === "account" ? "rabbitmail_sessions" : "rabbitmail_administrator_sessions";
}

export class SsoRepository {
	readonly #database: SQL;
	readonly #cipher: SecretCipher;

	constructor(database: SQL, cipher: SecretCipher) {
		this.#database = database;
		this.#cipher = cipher;
	}

	async listProviders(): Promise<SsoProvider[]> {
		const rows = await this.#database<ProviderRow[]>`
      SELECT * FROM rabbitmail_sso_providers ORDER BY created_at ASC, id ASC
    `;
		return rows.map(providerFromRow);
	}

	async provider(id: string): Promise<SsoProvider | null> {
		const rows = await this.#database<ProviderRow[]>`
      SELECT * FROM rabbitmail_sso_providers WHERE id = ${id} LIMIT 1
    `;
		return rows[0] ? providerFromRow(rows[0]) : null;
	}

	async clientSecret(id: string): Promise<string | null> {
		const rows = await this.#database<Array<{ client_secret_envelope: string | null }>>`
      SELECT client_secret_envelope FROM rabbitmail_sso_providers WHERE id = ${id} LIMIT 1
    `;
		const envelope = rows[0]?.client_secret_envelope;
		return envelope ? new TextDecoder().decode(await this.#cipher.decrypt(`${SECRET_CONTEXT}:${id}`, Buffer.from(envelope, "base64"))) : null;
	}

	async #envelope(id: string, secret: string): Promise<string> {
		return Buffer.from(await this.#cipher.encrypt(`${SECRET_CONTEXT}:${id}`, new TextEncoder().encode(secret))).toString("base64");
	}

	async createProvider(input: SsoProviderInput, now = new Date()): Promise<SsoProvider> {
		const id = crypto.randomUUID();
		const envelope = input.clientSecret ? await this.#envelope(id, input.clientSecret) : null;
		const at = now.toISOString();

		await this.#database.begin(async (transaction) => {
			const count = await transaction<Array<{ count: number | string | bigint }>>`SELECT COUNT(*) AS count FROM rabbitmail_sso_providers`;

			if (Number(count[0]?.count ?? 0) >= MAX_SSO_PROVIDERS) {
				throw new SsoProviderLimitError();
			}

			await transaction`
        INSERT INTO rabbitmail_sso_providers (id, name, issuer, client_id, client_secret_envelope, audience, domains, enabled, created_at, updated_at)
        VALUES (${id}, ${input.name}, ${input.issuer}, ${input.clientId}, ${envelope}, ${input.audience}, ${JSON.stringify(input.domains)},
                ${input.enabled ? 1 : 0}, ${at}, ${at})
      `;
		});

		return (await this.provider(id))!;
	}

	async updateProvider(id: string, input: SsoProviderInput, now = new Date()): Promise<SsoProvider | null> {
		const existing = await this.provider(id);

		if (!existing) {
			return null;
		}

		const at = now.toISOString();
		const changedIssuer = existing.issuer !== input.issuer || existing.clientId !== input.clientId;

		if (input.clientSecret === undefined) {
			await this.#database`
        UPDATE rabbitmail_sso_providers
        SET name = ${input.name}, issuer = ${input.issuer}, client_id = ${input.clientId}, audience = ${input.audience},
            domains = ${JSON.stringify(input.domains)}, enabled = ${input.enabled ? 1 : 0}, updated_at = ${at}
        WHERE id = ${id}
      `;
		} else {
			const envelope = input.clientSecret ? await this.#envelope(id, input.clientSecret) : null;
			await this.#database`
        UPDATE rabbitmail_sso_providers
        SET name = ${input.name}, issuer = ${input.issuer}, client_id = ${input.clientId}, client_secret_envelope = ${envelope},
            audience = ${input.audience}, domains = ${JSON.stringify(input.domains)}, enabled = ${input.enabled ? 1 : 0}, updated_at = ${at}
        WHERE id = ${id}
      `;
		}

		if (changedIssuer) {
			await this.#endSessions(await this.#sessionRows(id, null, null));
			await this.#database`DELETE FROM rabbitmail_sso_identities WHERE provider_id = ${id}`;
		}

		await this.#database`DELETE FROM rabbitmail_sso_logins WHERE provider_id = ${id}`;
		return this.provider(id);
	}

	async deleteProvider(id: string): Promise<boolean> {
		await this.#endSessions(await this.#sessionRows(id, null, null));
		const deleted = await this.#database<Array<{ id: string }>>`
      DELETE FROM rabbitmail_sso_providers WHERE id = ${id} RETURNING id
    `;
		return deleted.length > 0;
	}

	async identities(kind: SsoKind, ownerId: string): Promise<SsoIdentity[]> {
		const column = ownerColumn(kind);
		const rows = await this.#database<IdentityRow[]>`
      SELECT identity.id, identity.provider_id, provider.name AS provider_name, identity.label, identity.created_at, identity.last_used_at
      FROM rabbitmail_sso_identities identity
      JOIN rabbitmail_sso_providers provider ON provider.id = identity.provider_id
      WHERE identity.${this.#database(column)} = ${ownerId}
      ORDER BY identity.created_at ASC
    `;
		return rows.map((row) => ({
			id: row.id,
			providerId: row.provider_id,
			providerName: row.provider_name,
			label: row.label,
			createdAt: row.created_at,
			lastUsedAt: row.last_used_at,
		}));
	}

	async findOwner(kind: SsoKind, providerId: string, subject: string, now = new Date()): Promise<string | null> {
		const column = ownerColumn(kind);
		const rows = await this.#database<Array<{ id: string; owner_id: string }>>`
      SELECT id, ${this.#database(column)} AS owner_id FROM rabbitmail_sso_identities
      WHERE provider_id = ${providerId} AND subject = ${subject} AND ${this.#database(column)} IS NOT NULL
      LIMIT 1
    `;
		const row = rows[0];

		if (!row) {
			return null;
		}

		await this.#database`UPDATE rabbitmail_sso_identities SET last_used_at = ${now.toISOString()} WHERE id = ${row.id}`;
		return row.owner_id;
	}

	async link(kind: SsoKind, ownerId: string, providerId: string, subject: string, label: string, now = new Date()): Promise<void> {
		const column = ownerColumn(kind);
		const existing = await this.findOwner(kind, providerId, subject, now);

		if (existing && existing !== ownerId) {
			throw new SsoIdentityTakenError(kind);
		}

		await this.#database.begin(async (transaction) => {
			await transaction`
        DELETE FROM rabbitmail_sso_identities WHERE provider_id = ${providerId} AND ${transaction(column)} = ${ownerId}
      `;
			await transaction`
        INSERT INTO rabbitmail_sso_identities (id, provider_id, account_id, administrator_id, subject, label, created_at, last_used_at)
        VALUES (${crypto.randomUUID()}, ${providerId}, ${kind === "account" ? ownerId : null}, ${kind === "administrator" ? ownerId : null},
                ${subject}, ${label.slice(0, 320)}, ${now.toISOString()}, ${null})
      `;
		});
	}

	async unlink(kind: SsoKind, ownerId: string, identityId: string): Promise<boolean> {
		const column = ownerColumn(kind);
		const rows = await this.#database<Array<{ provider_id: string; subject: string }>>`
      DELETE FROM rabbitmail_sso_identities WHERE id = ${identityId} AND ${this.#database(column)} = ${ownerId}
      RETURNING provider_id, subject
    `;
		const removed = rows[0];

		if (!removed) {
			return false;
		}

		await this.#endSessions((await this.#sessionRows(removed.provider_id, removed.subject, null)).filter((row) => row.kind === kind));
		return true;
	}

	async removeAll(kind: SsoKind, ownerId: string): Promise<void> {
		const column = ownerColumn(kind);
		await this.#database`DELETE FROM rabbitmail_sso_identities WHERE ${this.#database(column)} = ${ownerId}`;
	}

	async startLogin(login: NewSsoLogin, now = new Date()): Promise<void> {
		const at = now.toISOString();
		await this.#database`DELETE FROM rabbitmail_sso_logins WHERE expires_at <= ${at}`;
		await this.#database`DELETE FROM rabbitmail_sso_sessions WHERE expires_at <= ${at}`;
		await this.#database`
      INSERT INTO rabbitmail_sso_logins (id_hash, provider_id, kind, purpose, owner_id, pending, challenge, return_to, handoff_hash, subject, provider_session, expires_at)
      VALUES (${login.idHash}, ${login.providerId}, ${login.kind}, ${login.purpose}, ${login.ownerId}, ${login.pending}, ${login.challenge},
              ${login.returnTo}, ${null}, ${null}, ${null}, ${login.expiresAt})
    `;
	}

	async pendingLogin(idHash: string, now = new Date()): Promise<SsoLogin | null> {
		const rows = await this.#database<LoginRow[]>`
      SELECT provider_id, kind, purpose, owner_id, pending, challenge, return_to, subject, provider_session, expires_at
      FROM rabbitmail_sso_logins WHERE id_hash = ${idHash} AND pending IS NOT NULL LIMIT 1
    `;
		return this.#live(rows[0], now);
	}

	async handoff(handoffHash: string, now = new Date()): Promise<SsoLogin | null> {
		const rows = await this.#database<LoginRow[]>`
      SELECT provider_id, kind, purpose, owner_id, pending, challenge, return_to, subject, provider_session, expires_at
      FROM rabbitmail_sso_logins WHERE handoff_hash = ${handoffHash} AND pending IS NULL LIMIT 1
    `;
		return this.#live(rows[0], now);
	}

	#live(row: LoginRow | undefined, now: Date): SsoLogin | null {
		if (!row || new Date(row.expires_at).valueOf() <= now.valueOf()) {
			return null;
		}

		return {
			providerId: row.provider_id,
			kind: row.kind === "administrator" ? "administrator" : "account",
			purpose: row.purpose === "link" ? "link" : "sign-in",
			ownerId: row.owner_id,
			pending: row.pending,
			challenge: row.challenge,
			returnTo: row.return_to,
			subject: row.subject,
			providerSession: row.provider_session,
			expiresAt: row.expires_at,
		};
	}

	async toHandoff(idHash: string, handoffHash: string, ownerId: string, subject: string, providerSession: string | null, expiresAt: string): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_sso_logins
      SET pending = ${null}, handoff_hash = ${handoffHash}, owner_id = ${ownerId}, subject = ${subject},
          provider_session = ${providerSession}, expires_at = ${expiresAt}
      WHERE id_hash = ${idHash}
    `;
	}

	async deleteLogin(idHash: string): Promise<void> {
		await this.#database`DELETE FROM rabbitmail_sso_logins WHERE id_hash = ${idHash}`;
	}

	async consumeHandoff(handoffHash: string): Promise<boolean> {
		const rows = await this.#database<Array<{ id_hash: string }>>`
      DELETE FROM rabbitmail_sso_logins WHERE handoff_hash = ${handoffHash} RETURNING id_hash
    `;
		return rows.length > 0;
	}

	async recordSession(
		sessionHash: string,
		kind: SsoKind,
		providerId: string,
		subject: string,
		providerSession: string | null,
		expiresAt: string,
	): Promise<void> {
		await this.#database`
      INSERT INTO rabbitmail_sso_sessions (session_hash, kind, provider_id, subject, provider_session, expires_at)
      VALUES (${sessionHash}, ${kind}, ${providerId}, ${subject}, ${providerSession}, ${expiresAt})
    `;
	}

	async endProviderSessions(providerId: string, subject: string | null, providerSession: string | null): Promise<number> {
		const rows = await this.#sessionRows(providerId, subject, providerSession);
		await this.#endSessions(rows);
		return rows.length;
	}

	async #sessionRows(providerId: string, subject: string | null, providerSession: string | null): Promise<Array<{ session_hash: string; kind: string }>> {
		if (providerSession !== null) {
			return subject !== null
				? this.#database`
            SELECT session_hash, kind FROM rabbitmail_sso_sessions
            WHERE provider_id = ${providerId} AND provider_session = ${providerSession} AND subject = ${subject}
          `
				: this.#database`
            SELECT session_hash, kind FROM rabbitmail_sso_sessions WHERE provider_id = ${providerId} AND provider_session = ${providerSession}
          `;
		}

		return subject !== null
			? this.#database`SELECT session_hash, kind FROM rabbitmail_sso_sessions WHERE provider_id = ${providerId} AND subject = ${subject}`
			: this.#database`SELECT session_hash, kind FROM rabbitmail_sso_sessions WHERE provider_id = ${providerId}`;
	}

	async #endSessions(rows: Array<{ session_hash: string; kind: string }>): Promise<void> {
		for (const row of rows) {
			const table = sessionTable(row.kind === "administrator" ? "administrator" : "account");
			await this.#database`DELETE FROM ${this.#database(table)} WHERE token_hash = ${row.session_hash}`;
			await this.#database`DELETE FROM rabbitmail_sso_sessions WHERE session_hash = ${row.session_hash}`;
		}
	}
}
