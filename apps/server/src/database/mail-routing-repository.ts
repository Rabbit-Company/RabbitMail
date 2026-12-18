import type { SQL } from "bun";

const ROLE_LOCAL_PARTS = new Set(["postmaster", "abuse"]);
const FORWARDING_CODE_MS = 24 * 60 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const CODE_REQUEST_INTERVAL_MS = 2 * 60 * 1000;
const MAX_ALIASES_PER_ACCOUNT = 100;
const AUTO_REPLY_INTERVAL_MS = 4 * 24 * 60 * 60 * 1000;

export class MailRoutingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "MailRoutingError";
	}
}

export interface MailAlias {
	address: string;
	accountId: string;
	domainId: string;
	createdAt: string;
}

export interface CatchAll {
	domainId: string;
	accountId: string;
	email: string;
}

export interface Forwarding {
	target: string;
	verified: boolean;
	updatedAt: string;
}

export interface AutoReply {
	enabled: boolean;
	subject: string;
	body: string;
	startsOn: string | null;
	endsOn: string | null;
}

export type ForwardingCodeCheck = "verified" | "invalid" | "expired" | "locked" | "missing";

function localPartValid(local: string): boolean {
	return /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/u.test(local) && !local.includes("..");
}

export function normalizeAddress(value: string): string {
	const address = value.trim().toLowerCase();
	const at = address.lastIndexOf("@");

	if (at < 1 || address.length > 320 || !localPartValid(address.slice(0, at)) || !/^[a-z0-9.-]+\.[a-z0-9-]+$/u.test(address.slice(at + 1))) {
		throw new MailRoutingError("The address is invalid");
	}

	return address;
}

async function sha256(value: string): Promise<string> {
	return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toString("hex");
}

function day(value: unknown, field: string): string | null {
	if (value === null || value === undefined || value === "") {
		return null;
	}

	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
		throw new MailRoutingError(`${field} must be a date`);
	}

	return value;
}

export class AliasRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async list(accountId: string): Promise<MailAlias[]> {
		const rows = await this.#database<{ address: string; account_id: string; domain_id: string; created_at: string }[]>`
      SELECT address, account_id, domain_id, created_at FROM rabbitmail_aliases WHERE account_id = ${accountId} ORDER BY address
    `;
		return rows.map((row) => ({ address: row.address, accountId: row.account_id, domainId: row.domain_id, createdAt: row.created_at }));
	}

	async sendingAddresses(accountId: string): Promise<string[]> {
		const rows = await this.#database<{ address: string }[]>`
      SELECT alias.address
      FROM rabbitmail_aliases alias
      JOIN rabbitmail_domains hosted_domain ON hosted_domain.id = alias.domain_id
      WHERE alias.account_id = ${accountId} AND hosted_domain.verified_at IS NOT NULL
      ORDER BY alias.address
    `;
		return rows.map((row) => row.address);
	}

	async add(accountId: string, value: string, now = new Date()): Promise<MailAlias> {
		const address = normalizeAddress(value);
		const at = address.lastIndexOf("@");

		if (ROLE_LOCAL_PARTS.has(address.slice(0, at))) {
			throw new MailRoutingError("postmaster and abuse always reach the domain managers");
		}

		return this.#database.begin(async (transaction) => {
			const [domain] = await transaction<{ id: string }[]>`
        SELECT hosted_domain.id
        FROM rabbitmail_domains hosted_domain
        JOIN rabbitmail_domain_accounts member ON member.domain_id = hosted_domain.id
        WHERE hosted_domain.name = ${address.slice(at + 1)} AND member.account_id = ${accountId}
      `;

			if (!domain) {
				throw new MailRoutingError("An alias must use the mailbox's own domain");
			}

			const taken = await transaction`
        SELECT id FROM rabbitmail_accounts WHERE email = ${address}
        UNION ALL
        SELECT address FROM rabbitmail_aliases WHERE address = ${address}
      `;

			if (taken.length > 0) {
				throw new MailRoutingError("This address is already in use");
			}

			const [count] = await transaction<{ total: number | bigint | string }[]>`
        SELECT COUNT(*) AS total FROM rabbitmail_aliases WHERE account_id = ${accountId}
      `;

			if (Number(count?.total ?? 0) >= MAX_ALIASES_PER_ACCOUNT) {
				throw new MailRoutingError(`A mailbox can have at most ${MAX_ALIASES_PER_ACCOUNT} aliases`);
			}

			const createdAt = now.toISOString();
			await transaction`
        INSERT INTO rabbitmail_aliases (address, account_id, domain_id, created_at)
        VALUES (${address}, ${accountId}, ${domain.id}, ${createdAt})
      `;
			return { address, accountId, domainId: domain.id, createdAt };
		});
	}

	async remove(accountId: string, value: string): Promise<boolean> {
		const result = await this.#database`
      DELETE FROM rabbitmail_aliases WHERE account_id = ${accountId} AND address = ${value.trim().toLowerCase()}
    `;
		return result.count > 0;
	}
}

export class CatchAllRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async get(domainId: string): Promise<CatchAll | null> {
		const [row] = await this.#database<{ domain_id: string; account_id: string; email: string }[]>`
      SELECT catch_all.domain_id, catch_all.account_id, account.email
      FROM rabbitmail_catch_all catch_all
      JOIN rabbitmail_accounts account ON account.id = catch_all.account_id
      WHERE catch_all.domain_id = ${domainId}
    `;
		return row ? { domainId: row.domain_id, accountId: row.account_id, email: row.email } : null;
	}

	async set(domainId: string, accountId: string | null, now = new Date()): Promise<void> {
		await this.#database.begin(async (transaction) => {
			if (accountId) {
				const member = await transaction`
          SELECT account_id FROM rabbitmail_domain_accounts WHERE domain_id = ${domainId} AND account_id = ${accountId}
        `;

				if (member.length === 0) {
					throw new MailRoutingError("The catch-all mailbox must belong to the domain");
				}
			}

			await transaction`DELETE FROM rabbitmail_catch_all WHERE domain_id = ${domainId}`;

			if (accountId) {
				await transaction`
          INSERT INTO rabbitmail_catch_all (domain_id, account_id, created_at) VALUES (${domainId}, ${accountId}, ${now.toISOString()})
        `;
			}
		});
	}
}

interface ForwardingRow {
	target: string;
	verified_at: string | null;
	code_hash: string | null;
	code_expires_at: string | null;
	failed_attempts: number | bigint | string;
	updated_at: string;
}

export class ForwardingRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async #row(accountId: string): Promise<ForwardingRow | undefined> {
		const [row] = await this.#database<ForwardingRow[]>`
      SELECT target, verified_at, code_hash, code_expires_at, failed_attempts, updated_at
      FROM rabbitmail_forwarding WHERE account_id = ${accountId}
    `;
		return row;
	}

	async get(accountId: string): Promise<Forwarding | null> {
		const row = await this.#row(accountId);
		return row ? { target: row.target, verified: row.verified_at !== null, updatedAt: row.updated_at } : null;
	}

	async forwarderInDomain(domain: string): Promise<string | null> {
		const suffix = `@${domain.toLowerCase()}`;
		const rows = await this.#database<Array<{ account_id: string; email: string }>>`
      SELECT f.account_id, a.email FROM rabbitmail_forwarding f
      JOIN rabbitmail_accounts a ON a.id = f.account_id
      WHERE f.verified_at IS NOT NULL
      ORDER BY f.account_id
    `;
		return rows.find((row) => row.email.toLowerCase().endsWith(suffix))?.account_id ?? null;
	}

	async activeTarget(accountId: string): Promise<string | null> {
		const row = await this.#row(accountId);
		return row?.verified_at ? row.target : null;
	}

	async request(accountId: string, value: string, now = new Date()): Promise<{ target: string; code: string }> {
		const target = normalizeAddress(value);
		const previous = await this.#row(accountId);

		if (previous && !previous.verified_at && Date.parse(previous.updated_at) > now.valueOf() - CODE_REQUEST_INTERVAL_MS) {
			throw new MailRoutingError("Wait two minutes before asking for another code");
		}

		const code = Array.from(crypto.getRandomValues(new Uint32Array(2)), (part) => String(part % 10_000).padStart(4, "0")).join("");
		const updatedAt = now.toISOString();
		const expiresAt = new Date(now.valueOf() + FORWARDING_CODE_MS).toISOString();
		const hash = await sha256(`${accountId}\0${target}\0${code}`);

		await this.#database.begin(async (transaction) => {
			await transaction`DELETE FROM rabbitmail_forwarding WHERE account_id = ${accountId}`;
			await transaction`
        INSERT INTO rabbitmail_forwarding (account_id, target, verified_at, code_hash, code_expires_at, failed_attempts, updated_at)
        VALUES (${accountId}, ${target}, NULL, ${hash}, ${expiresAt}, 0, ${updatedAt})
      `;
		});

		return { target, code };
	}

	async confirm(accountId: string, code: string, now = new Date()): Promise<ForwardingCodeCheck> {
		const row = await this.#row(accountId);

		if (!row || row.verified_at || !row.code_hash || !row.code_expires_at) {
			return "missing";
		}

		if (Number(row.failed_attempts) >= MAX_CODE_ATTEMPTS) {
			return "locked";
		}

		if (row.code_expires_at < now.toISOString()) {
			return "expired";
		}

		const expected = await sha256(`${accountId}\0${row.target}\0${code.replace(/\D/gu, "")}`);

		if (expected !== row.code_hash) {
			await this.#database`
        UPDATE rabbitmail_forwarding SET failed_attempts = failed_attempts + 1 WHERE account_id = ${accountId}
      `;
			return Number(row.failed_attempts) + 1 >= MAX_CODE_ATTEMPTS ? "locked" : "invalid";
		}

		const verified = await this.#database`
      UPDATE rabbitmail_forwarding
      SET verified_at = ${now.toISOString()}, code_hash = NULL, code_expires_at = NULL, updated_at = ${now.toISOString()}
      WHERE account_id = ${accountId} AND code_hash = ${row.code_hash}
    `;
		return verified.count > 0 ? "verified" : "missing";
	}

	async remove(accountId: string): Promise<void> {
		await this.#database`DELETE FROM rabbitmail_forwarding WHERE account_id = ${accountId}`;
	}
}

interface AutoReplyRow {
	enabled: number | bigint | string;
	subject: string;
	body: string;
	starts_on: string | null;
	ends_on: string | null;
}

export class AutoReplyRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async get(accountId: string): Promise<AutoReply | null> {
		const [row] = await this.#database<AutoReplyRow[]>`
      SELECT enabled, subject, body, starts_on, ends_on FROM rabbitmail_auto_replies WHERE account_id = ${accountId}
    `;
		return row ? { enabled: Number(row.enabled) === 1, subject: row.subject, body: row.body, startsOn: row.starts_on, endsOn: row.ends_on } : null;
	}

	async active(accountId: string, now = new Date()): Promise<AutoReply | null> {
		const reply = await this.get(accountId);
		const today = now.toISOString().slice(0, 10);

		if (!reply?.enabled || (reply.startsOn && today < reply.startsOn) || (reply.endsOn && today > reply.endsOn)) {
			return null;
		}

		return reply;
	}

	async save(accountId: string, value: unknown, now = new Date()): Promise<AutoReply> {
		const source = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

		if (!source || Object.keys(source).some((key) => !["enabled", "subject", "body", "startsOn", "endsOn"].includes(key))) {
			throw new MailRoutingError("The auto-reply settings are invalid");
		}

		const subject = typeof source.subject === "string" ? source.subject.replace(/[\r\n]+/gu, " ").trim() : "";
		const body = typeof source.body === "string" ? source.body.replace(/\r\n?/gu, "\n").trim() : "";
		const reply: AutoReply = {
			enabled: source.enabled === true,
			subject: subject.slice(0, 200),
			body,
			startsOn: day(source.startsOn, "The first day"),
			endsOn: day(source.endsOn, "The last day"),
		};

		if (reply.enabled && (!reply.subject || !reply.body)) {
			throw new MailRoutingError("An auto-reply needs a subject and a message");
		}

		if (body.length > 10_000) {
			throw new MailRoutingError("The auto-reply message is too long");
		}

		if (reply.startsOn && reply.endsOn && reply.startsOn > reply.endsOn) {
			throw new MailRoutingError("The last day must not be before the first day");
		}

		await this.#database.begin(async (transaction) => {
			await transaction`DELETE FROM rabbitmail_auto_replies WHERE account_id = ${accountId}`;
			await transaction`
        INSERT INTO rabbitmail_auto_replies (account_id, enabled, subject, body, starts_on, ends_on, updated_at)
        VALUES (${accountId}, ${reply.enabled ? 1 : 0}, ${reply.subject}, ${reply.body}, ${reply.startsOn}, ${reply.endsOn}, ${now.toISOString()})
      `;

			if (!reply.enabled) {
				await transaction`DELETE FROM rabbitmail_auto_reply_log WHERE account_id = ${accountId}`;
			}
		});

		return reply;
	}

	async claimReply(accountId: string, sender: string, now = new Date()): Promise<boolean> {
		const senderHash = await sha256(sender.toLowerCase());
		const recent = new Date(now.valueOf() - AUTO_REPLY_INTERVAL_MS).toISOString();

		return this.#database.begin(async (transaction) => {
			await transaction`DELETE FROM rabbitmail_auto_reply_log WHERE replied_at < ${recent}`;
			const existing = await transaction`
        SELECT replied_at FROM rabbitmail_auto_reply_log WHERE account_id = ${accountId} AND sender_hash = ${senderHash}
      `;

			if (existing.length > 0) {
				return false;
			}

			await transaction`
        INSERT INTO rabbitmail_auto_reply_log (account_id, sender_hash, replied_at) VALUES (${accountId}, ${senderHash}, ${now.toISOString()})
      `;
			return true;
		});
	}
}
