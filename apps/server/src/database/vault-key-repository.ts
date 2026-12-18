import type { SQL } from "bun";
import { parseVaultRegistration, type VaultRegistration } from "@rabbitmail/protocol";
import { unlockVaultWithKey, type UnlockedVault } from "@rabbitmail/vault";
import type { SecretCipher } from "../auth/secret-cipher.ts";

interface VaultKeyRow {
	encrypted_vault_key: string;
}

interface UnlockRow extends VaultKeyRow {
	vault_registration: string;
}

export type MailboxMode = "standard" | "zero-access";

export class InvalidVaultKeyError extends TypeError {
	constructor() {
		super("Vault key does not open this vault");
		this.name = "InvalidVaultKeyError";
	}
}

function context(accountId: string, registration: VaultRegistration): string {
	return `vault-key:${accountId}:${registration.keyId}`;
}

export class VaultKeyRepository {
	readonly #database: SQL;
	readonly #cipher: SecretCipher;

	constructor(database: SQL, cipher: SecretCipher) {
		this.#database = database;
		this.#cipher = cipher;
	}

	async verify(registrationValue: unknown, vaultKey: unknown): Promise<void> {
		if (typeof vaultKey !== "string" || !/^[a-zA-Z0-9_-]{43}$/u.test(vaultKey)) {
			throw new InvalidVaultKeyError();
		}

		try {
			await unlockVaultWithKey(parseVaultRegistration(registrationValue), vaultKey);
		} catch (error) {
			if (error instanceof TypeError) {
				throw error;
			}

			throw new InvalidVaultKeyError();
		}
	}

	async store(accountId: string, registration: VaultRegistration, vaultKey: string, now = new Date()): Promise<void> {
		await this.verify(registration, vaultKey);
		const encrypted = Buffer.from(await this.#cipher.encrypt(context(accountId, registration), new TextEncoder().encode(vaultKey))).toString("base64url");

		await this.#database.begin(async (transaction) => {
			await transaction`
        DELETE FROM rabbitmail_account_vault_keys WHERE account_id = ${accountId}
      `;
			await transaction`
        INSERT INTO rabbitmail_account_vault_keys (account_id, encrypted_vault_key, created_at)
        VALUES (${accountId}, ${encrypted}, ${now.toISOString()})
      `;
		});
	}

	async mode(accountId: string): Promise<MailboxMode> {
		const rows = await this.#database<VaultKeyRow[]>`
      SELECT encrypted_vault_key
      FROM rabbitmail_account_vault_keys
      WHERE account_id = ${accountId}
      LIMIT 1
    `;
		return rows.length > 0 ? "standard" : "zero-access";
	}

	async #load(accountId: string): Promise<{ key: string; registration: VaultRegistration } | null> {
		const rows = await this.#database<UnlockRow[]>`
      SELECT stored.encrypted_vault_key, account.vault_registration
      FROM rabbitmail_account_vault_keys stored
      JOIN rabbitmail_accounts account ON account.id = stored.account_id
      WHERE stored.account_id = ${accountId}
      LIMIT 1
    `;
		const row = rows[0];

		if (!row) {
			return null;
		}

		const registration = parseVaultRegistration(JSON.parse(row.vault_registration));
		const plaintext = await this.#cipher.decrypt(context(accountId, registration), Uint8Array.from(Buffer.from(row.encrypted_vault_key, "base64url")));

		try {
			return { key: new TextDecoder().decode(plaintext), registration };
		} finally {
			plaintext.fill(0);
		}
	}

	async get(accountId: string): Promise<string | null> {
		return (await this.#load(accountId))?.key ?? null;
	}

	async unlock(accountId: string): Promise<UnlockedVault | null> {
		const stored = await this.#load(accountId);
		return stored ? unlockVaultWithKey(stored.registration, stored.key) : null;
	}

	async remove(accountId: string): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_account_vault_keys WHERE account_id = ${accountId}
    `;
	}
}
