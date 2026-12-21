import type { SQL } from "bun";

interface SessionRow {
	account_id: string;
	expires_at: string;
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
		const token = randomToken();
		const hash = await sessionTokenHash(token);
		const createdAt = now.toISOString();
		const expiresAt = new Date(now.valueOf() + SESSION_DURATION_MS).toISOString();

		await this.#database`
      INSERT INTO rabbitmail_sessions (token_hash, account_id, expires_at, created_at)
      VALUES (${hash}, ${accountId}, ${expiresAt}, ${createdAt})
    `;

		return { token, expiresAt };
	}

	async resolve(token: string, now = new Date()): Promise<string | null> {
		if (!validToken(token)) {
			return null;
		}

		const hash = await sessionTokenHash(token);
		const rows = await this.#database<SessionRow[]>`
      SELECT account_id, expires_at
      FROM rabbitmail_sessions
      WHERE token_hash = ${hash}
      LIMIT 1
    `;
		const session = rows[0];

		if (!session) {
			return null;
		}

		if (new Date(session.expires_at).valueOf() <= now.valueOf()) {
			await this.#database`DELETE FROM rabbitmail_sessions WHERE token_hash = ${hash}`;
			return null;
		}

		return session.account_id;
	}

	async delete(token: string): Promise<void> {
		if (!validToken(token)) {
			return;
		}

		const hash = await sessionTokenHash(token);
		await this.#database`DELETE FROM rabbitmail_sessions WHERE token_hash = ${hash}`;
	}

	async deleteForAccount(accountId: string): Promise<void> {
		await this.#database`DELETE FROM rabbitmail_sessions WHERE account_id = ${accountId}`;
	}
}
