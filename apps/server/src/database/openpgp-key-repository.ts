import type { SQL } from "bun";

interface OpenPgpKeyRow {
	email: string;
	account_id: string;
	domain: string;
	wkd_hash: string;
	fingerprint: string;
	public_key: string;
	updated_at: string;
}

export interface PublishedOpenPgpKey {
	email: string;
	accountId: string;
	domain: string;
	wkdHash: string;
	fingerprint: string;
	publicKey: Uint8Array;
	updatedAt: string;
}

export const MAX_PUBLISHED_KEY_BYTES = 64 * 1024;

export class OpenPgpKeyTakenError extends Error {
	constructor(email: string) {
		super(`Another account already publishes a key for ${email}`);
		this.name = "OpenPgpKeyTakenError";
	}
}

function fromRow(row: OpenPgpKeyRow): PublishedOpenPgpKey {
	return {
		email: row.email,
		accountId: row.account_id,
		domain: row.domain,
		wkdHash: row.wkd_hash,
		fingerprint: row.fingerprint,
		publicKey: Uint8Array.from(Buffer.from(row.public_key, "base64")),
		updatedAt: row.updated_at,
	};
}

export class OpenPgpKeyRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async list(accountId: string): Promise<PublishedOpenPgpKey[]> {
		const rows = await this.#database<OpenPgpKeyRow[]>`
      SELECT email, account_id, domain, wkd_hash, fingerprint, public_key, updated_at
      FROM rabbitmail_openpgp_keys
      WHERE account_id = ${accountId}
      ORDER BY email ASC
    `;
		return rows.map(fromRow);
	}

	async find(email: string): Promise<PublishedOpenPgpKey | null> {
		const rows = await this.#database<OpenPgpKeyRow[]>`
      SELECT email, account_id, domain, wkd_hash, fingerprint, public_key, updated_at
      FROM rabbitmail_openpgp_keys
      WHERE email = ${email.trim().toLowerCase()}
    `;
		return rows[0] ? fromRow(rows[0]) : null;
	}

	async findByHash(domain: string, wkdHash: string): Promise<PublishedOpenPgpKey[]> {
		const rows = await this.#database<OpenPgpKeyRow[]>`
      SELECT email, account_id, domain, wkd_hash, fingerprint, public_key, updated_at
      FROM rabbitmail_openpgp_keys
      WHERE domain = ${domain.trim().toLowerCase()} AND wkd_hash = ${wkdHash}
      ORDER BY email ASC
    `;
		return rows.map(fromRow);
	}

	async publish(accountId: string, addresses: Array<{ email: string; wkdHash: string }>, fingerprint: string, publicKey: Uint8Array): Promise<void> {
		if (publicKey.byteLength > MAX_PUBLISHED_KEY_BYTES) {
			throw new RangeError("The public key is too large to publish");
		}

		const encoded = Buffer.from(publicKey).toString("base64");
		const now = new Date().toISOString();

		await this.#database.begin(async (transaction) => {
			for (const address of addresses) {
				const email = address.email.trim().toLowerCase();
				const domain = email.slice(email.lastIndexOf("@") + 1);
				const existing = await transaction<OpenPgpKeyRow[]>`
          SELECT account_id FROM rabbitmail_openpgp_keys WHERE email = ${email}
        `;

				if (existing[0] && existing[0].account_id !== accountId) {
					throw new OpenPgpKeyTakenError(email);
				}

				if (existing[0]) {
					await transaction`
            UPDATE rabbitmail_openpgp_keys
            SET domain = ${domain}, wkd_hash = ${address.wkdHash}, fingerprint = ${fingerprint}, public_key = ${encoded}, updated_at = ${now}
            WHERE email = ${email}
          `;
				} else {
					await transaction`
            INSERT INTO rabbitmail_openpgp_keys (email, account_id, domain, wkd_hash, fingerprint, public_key, updated_at)
            VALUES (${email}, ${accountId}, ${domain}, ${address.wkdHash}, ${fingerprint}, ${encoded}, ${now})
          `;
				}
			}
		});
	}

	async remove(accountId: string, fingerprint: string): Promise<number> {
		const rows = await this.#database<Array<{ email: string }>>`
      SELECT email FROM rabbitmail_openpgp_keys WHERE account_id = ${accountId} AND fingerprint = ${fingerprint}
    `;
		await this.#database`
      DELETE FROM rabbitmail_openpgp_keys WHERE account_id = ${accountId} AND fingerprint = ${fingerprint}
    `;
		return rows.length;
	}

	async removeAddress(accountId: string, email: string): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_openpgp_keys WHERE account_id = ${accountId} AND email = ${email.trim().toLowerCase()}
    `;
	}
}
