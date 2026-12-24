import type { SQL } from "bun";

interface SessionRow {
	account_id: string;
	expires_at: string;
	delegate_of: string | null;
	role: string | null;
	member_enabled: number | string | bigint | null;
	parent_account_id: string | null;
	parent_expires_at: string | null;
}

export type SharedRole = "read" | "reply" | "manage";

export interface ResolvedSession {
	accountId: string;
	delegate: { memberId: string; role: SharedRole } | null;
}

function sharedRole(value: string | null): SharedRole | null {
	return value === "read" || value === "reply" || value === "manage" ? value : null;
}

export interface CreatedSession {
	token: string;
	expiresAt: string;
}

const SESSION_BYTES = 32;
const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

function randomToken(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(SESSION_BYTES))).toString("base64url");
}

export async function sessionTokenHash(token: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return Buffer.from(digest).toString("hex");
}

function validToken(token: string): boolean {
	return /^[a-zA-Z0-9_-]{43}$/u.test(token);
}

export class SessionRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async create(accountId: string, now = new Date()): Promise<CreatedSession> {
		return this.#insert(accountId, now, new Date(now.valueOf() + SESSION_DURATION_MS), null);
	}

	async createDelegated(sharedAccountId: string, parentToken: string, now = new Date()): Promise<CreatedSession | null> {
		if (!validToken(parentToken)) {
			return null;
		}

		const parentHash = await sessionTokenHash(parentToken);
		const rows = await this.#database<Array<{ account_id: string; expires_at: string; delegate_of: string | null }>>`
      SELECT account_id, expires_at, delegate_of FROM rabbitmail_sessions WHERE token_hash = ${parentHash} LIMIT 1
    `;
		const parent = rows[0];

		if (!parent || parent.delegate_of || new Date(parent.expires_at).valueOf() <= now.valueOf()) {
			return null;
		}

		return this.#insert(sharedAccountId, now, new Date(parent.expires_at), { memberId: parent.account_id, parentHash });
	}

	async #insert(accountId: string, now: Date, expires: Date, delegate: { memberId: string; parentHash: string } | null): Promise<CreatedSession> {
		const token = randomToken();
		const hash = await sessionTokenHash(token);
		const expiresAt = expires.toISOString();

		await this.#database`
      INSERT INTO rabbitmail_sessions (token_hash, account_id, expires_at, created_at, delegate_of, delegate_parent)
      VALUES (${hash}, ${accountId}, ${expiresAt}, ${now.toISOString()}, ${delegate?.memberId ?? null}, ${delegate?.parentHash ?? null})
    `;

		return { token, expiresAt };
	}

	async resolveSession(token: string, now = new Date()): Promise<ResolvedSession | null> {
		if (!validToken(token)) {
			return null;
		}

		const hash = await sessionTokenHash(token);
		const rows = await this.#database<SessionRow[]>`
      SELECT session.account_id, session.expires_at, session.delegate_of, member.role, status.enabled AS member_enabled,
             parent.account_id AS parent_account_id, parent.expires_at AS parent_expires_at
      FROM rabbitmail_sessions session
      LEFT JOIN rabbitmail_shared_mailbox_members member
        ON member.shared_account_id = session.account_id AND member.member_account_id = session.delegate_of
      LEFT JOIN rabbitmail_account_status status ON status.account_id = session.delegate_of
      LEFT JOIN rabbitmail_sessions parent ON parent.token_hash = session.delegate_parent
      WHERE session.token_hash = ${hash}
      LIMIT 1
    `;
		const session = rows[0];

		if (!session) {
			return null;
		}

		const role = sharedRole(session.role);
		const delegated = session.delegate_of !== null && session.delegate_of !== undefined;
		const revoked =
			delegated &&
			(!role ||
				Number(session.member_enabled ?? 0) !== 1 ||
				session.parent_account_id !== session.delegate_of ||
				!session.parent_expires_at ||
				new Date(session.parent_expires_at).valueOf() <= now.valueOf());

		if (new Date(session.expires_at).valueOf() <= now.valueOf() || revoked) {
			await this.#database`DELETE FROM rabbitmail_sessions WHERE token_hash = ${hash}`;
			return null;
		}

		return {
			accountId: session.account_id,
			delegate: session.delegate_of && role ? { memberId: session.delegate_of, role } : null,
		};
	}

	async resolve(token: string, now = new Date()): Promise<string | null> {
		return (await this.resolveSession(token, now))?.accountId ?? null;
	}

	async deleteDelegated(sharedAccountId: string, memberId?: string): Promise<void> {
		if (memberId) {
			await this.#database`DELETE FROM rabbitmail_sessions WHERE account_id = ${sharedAccountId} AND delegate_of = ${memberId}`;
		} else {
			await this.#database`DELETE FROM rabbitmail_sessions WHERE account_id = ${sharedAccountId} AND delegate_of IS NOT NULL`;
		}
	}

	async delete(token: string): Promise<void> {
		if (!validToken(token)) {
			return;
		}

		const hash = await sessionTokenHash(token);
		await this.#database`DELETE FROM rabbitmail_sessions WHERE token_hash = ${hash}`;
	}

	async deleteForAccount(accountId: string): Promise<void> {
		await this.#database`DELETE FROM rabbitmail_sessions WHERE account_id = ${accountId} OR delegate_of = ${accountId}`;
	}
}
