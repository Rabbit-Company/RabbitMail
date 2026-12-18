import type { SQL } from "bun";
import { generateKeyPair } from "node:crypto";
import { promisify } from "node:util";
import type { SecretCipher } from "../auth/secret-cipher.ts";

const generateKeyPairAsync = promisify(generateKeyPair);

interface DkimKeyRow {
	domain_id: string;
	selector: string;
	public_key: string;
	encrypted_private_key: string;
	created_at: string;
}

export interface DkimPublicKey {
	selector: string;
	publicKey: string;
}

export interface DkimSigningKey {
	selector: string;
	privateKey: string;
}

export interface DkimKeyProvider {
	ensure(domainId: string): Promise<DkimPublicKey>;
	signingKey(domainId: string): Promise<DkimSigningKey | null>;
}

function selectorFor(now: Date): string {
	const month = String(now.getUTCMonth() + 1).padStart(2, "0");
	return `rm${now.getUTCFullYear()}${month}`;
}

export class DkimKeyRepository implements DkimKeyProvider {
	readonly #database: SQL;
	readonly #cipher: SecretCipher;

	constructor(database: SQL, cipher: SecretCipher) {
		this.#database = database;
		this.#cipher = cipher;
	}

	async #find(domainId: string): Promise<DkimKeyRow | null> {
		const rows = await this.#database<DkimKeyRow[]>`
      SELECT domain_id, selector, public_key, encrypted_private_key, created_at
      FROM rabbitmail_domain_dkim_keys
      WHERE domain_id = ${domainId}
      LIMIT 1
    `;
		return rows[0] ?? null;
	}

	async ensure(domainId: string, now = new Date()): Promise<DkimPublicKey> {
		const existing = await this.#find(domainId);

		if (existing) {
			return { selector: existing.selector, publicKey: existing.public_key };
		}

		const selector = selectorFor(now);
		const pair = await generateKeyPairAsync("rsa", {
			modulusLength: 2048,
			publicKeyEncoding: { type: "spki", format: "der" },
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
		});
		const publicKey = Buffer.from(pair.publicKey).toString("base64");
		const encrypted = await this.#cipher.encrypt(`dkim:${domainId}:${selector}`, new TextEncoder().encode(pair.privateKey));

		try {
			await this.#database`
        INSERT INTO rabbitmail_domain_dkim_keys (
          domain_id, selector, public_key, encrypted_private_key, created_at
        ) VALUES (
          ${domainId}, ${selector}, ${publicKey},
          ${Buffer.from(encrypted).toString("base64url")}, ${now.toISOString()}
        )
      `;
		} catch (error) {
			const stored = await this.#find(domainId);

			if (!stored) {
				throw error;
			}

			return { selector: stored.selector, publicKey: stored.public_key };
		}

		return { selector, publicKey };
	}

	async signingKey(domainId: string): Promise<DkimSigningKey | null> {
		const row = await this.#find(domainId);

		if (!row) {
			return null;
		}

		const plaintext = await this.#cipher.decrypt(`dkim:${domainId}:${row.selector}`, Uint8Array.from(Buffer.from(row.encrypted_private_key, "base64url")));

		try {
			return {
				selector: row.selector,
				privateKey: new TextDecoder().decode(plaintext),
			};
		} finally {
			plaintext.fill(0);
		}
	}
}
