import type { SQL } from "bun";

export type SendClaim = "new" | "sent" | "busy";

const CLAIM_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const BUSY_FOR_MS = 2 * 60 * 1000;

interface ClaimRow {
	claimed_at: string;
	sent_at: string | null;
}

async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class SendClaimRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async #row(accountId: string, keyHash: string): Promise<ClaimRow | undefined> {
		const rows = await this.#database<ClaimRow[]>`
      SELECT claimed_at, sent_at FROM rabbitmail_send_claims WHERE account_id = ${accountId} AND key_hash = ${keyHash}
    `;
		return rows[0];
	}

	async claim(accountId: string, key: string, now = new Date()): Promise<SendClaim> {
		const keyHash = await sha256Hex(key);
		const claimedAt = now.toISOString();
		await this.#database`DELETE FROM rabbitmail_send_claims WHERE expires_at <= ${claimedAt}`;
		let found = await this.#row(accountId, keyHash);

		if (!found) {
			try {
				await this.#database`
          INSERT INTO rabbitmail_send_claims (account_id, key_hash, claimed_at, sent_at, expires_at)
          VALUES (${accountId}, ${keyHash}, ${claimedAt}, ${null}, ${new Date(now.valueOf() + CLAIM_TTL_MS).toISOString()})
        `;
				return "new";
			} catch (error) {
				found = await this.#row(accountId, keyHash);

				if (!found) {
					throw error;
				}
			}
		}

		if (found.sent_at !== null) {
			return "sent";
		}

		if (now.valueOf() - Date.parse(found.claimed_at) < BUSY_FOR_MS) {
			return "busy";
		}

		const taken = await this.#database<Array<{ key_hash: string }>>`
      UPDATE rabbitmail_send_claims SET claimed_at = ${claimedAt}
      WHERE account_id = ${accountId} AND key_hash = ${keyHash} AND sent_at IS NULL AND claimed_at = ${found.claimed_at}
      RETURNING key_hash
    `;
		return taken.length > 0 ? "new" : "busy";
	}

	async finish(accountId: string, key: string, now = new Date()): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_send_claims SET sent_at = ${now.toISOString()}
      WHERE account_id = ${accountId} AND key_hash = ${await sha256Hex(key)}
    `;
	}

	async release(accountId: string, key: string): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_send_claims WHERE account_id = ${accountId} AND key_hash = ${await sha256Hex(key)} AND sent_at IS NULL
    `;
	}
}
