import type { SQL } from "bun";
import { parseVaultRegistration, type VaultRegistration } from "@rabbitmail/protocol";
import { hashServerPassword, verifyServerPassword } from "../auth/password.ts";

interface AccountRow {
	id: string;
	email: string;
	display_name: string;
	password_hash: string;
	vault_registration: string;
	created_at: string;
	updated_at: string;
}

export const DUMMY_PASSWORD_HASH = "$argon2id$v=19$m=65536,t=2,p=1$tFq+9AVr1bfPxQdh6E8DQRhEXg/M/SqYCNu6gVdRRNs$GzJ8PuBi+K+BVojzPfS5mjnC8OpLGtv8KJqF99eP6a4";

export interface Account {
	id: string;
	email: string;
	displayName?: string;
	vaultRegistration: VaultRegistration;
	createdAt: string;
	updatedAt: string;
}

export interface CreateAccountInput {
	email: string;
	authenticationPassword: string;
	vaultRegistration: unknown;
}

function normalizeEmail(value: string): string {
	const email = value.trim().toLowerCase();

	if (email.length < 3 || email.length > 320 || email.includes(" ") || !/^[^@]+@[^@]+$/u.test(email)) {
		throw new TypeError("Email address is invalid");
	}

	return email;
}

function normalizeDisplayName(value: string): string {
	const name = value.trim().normalize("NFC");

	if (name.length > 120 || /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name)) {
		throw new TypeError("Display name must be at most 120 characters and contain no control characters");
	}

	return name;
}

function accountFromRow(row: AccountRow): Account {
	return {
		id: row.id,
		email: row.email,
		displayName: row.display_name,
		vaultRegistration: parseVaultRegistration(JSON.parse(row.vault_registration)),
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export class AddressInUseError extends Error {
	constructor() {
		super("Account already exists");
		this.name = "AddressInUseError";
	}
}

export type AccountChange = { type: "created"; id: string; email: string; createdAt: string } | { type: "deleted"; id: string; email: string };

export class AccountRepository {
	readonly #database: SQL;
	readonly #listeners = new Set<(change: AccountChange) => void>();

	constructor(database: SQL) {
		this.#database = database;
	}

	onChange(listener: (change: AccountChange) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#notify(change: AccountChange): void {
		for (const listener of this.#listeners) {
			try {
				listener(change);
			} catch (error) {
				console.error("Account change listener failed", error);
			}
		}
	}

	async create(input: CreateAccountInput, now = new Date()): Promise<Account> {
		const id = crypto.randomUUID();
		const email = normalizeEmail(input.email);
		const registration = parseVaultRegistration(input.vaultRegistration);
		const passwordHash = await hashServerPassword(input.authenticationPassword);
		const createdAt = now.toISOString();

		await this.#database.begin(async (transaction) => {
			const alias = await transaction`
        SELECT address FROM rabbitmail_aliases WHERE address = ${email}
        UNION ALL
        SELECT address FROM rabbitmail_retired_addresses WHERE address = ${email}
      `;

			if (alias.length > 0) {
				throw new AddressInUseError();
			}

			await transaction`
        INSERT INTO rabbitmail_accounts (
          id,
          email,
          password_hash,
          vault_registration,
          created_at,
          updated_at
        ) VALUES (
          ${id},
          ${email},
          ${passwordHash},
          ${JSON.stringify(registration)},
          ${createdAt},
          ${createdAt}
        )
      `;
			await transaction`
        INSERT INTO rabbitmail_account_quota_state (account_id, revision)
        VALUES (${id}, 0)
      `;
			await transaction`
        INSERT INTO rabbitmail_account_status (account_id, enabled, updated_by, updated_at)
        VALUES (${id}, 1, ${null}, ${createdAt})
      `;
		});

		this.#notify({ type: "created", id, email, createdAt });

		return {
			id,
			email,
			displayName: "",
			vaultRegistration: registration,
			createdAt,
			updatedAt: createdAt,
		};
	}

	async findById(id: string): Promise<Account | null> {
		const rows = await this.#database<AccountRow[]>`
			SELECT id, email, display_name, password_hash, vault_registration, created_at, updated_at
      FROM rabbitmail_accounts
      WHERE id = ${id}
      LIMIT 1
    `;
		const row = rows[0];
		return row ? accountFromRow(row) : null;
	}

	async setDisplayName(accountId: string, value: string, now = new Date()): Promise<Account | null> {
		const displayName = normalizeDisplayName(value);
		await this.#database`
      UPDATE rabbitmail_accounts
      SET display_name = ${displayName}, updated_at = ${now.toISOString()}
      WHERE id = ${accountId}
    `;
		return this.findById(accountId);
	}

	async addressInUse(email: string): Promise<boolean> {
		const normalized = email.trim().toLowerCase();
		const rows = await this.#database`
      SELECT id FROM rabbitmail_accounts WHERE email = ${normalized}
      UNION ALL
      SELECT address FROM rabbitmail_aliases WHERE address = ${normalized}
      UNION ALL
      SELECT address FROM rabbitmail_retired_addresses WHERE address = ${normalized}
    `;
		return rows.length > 0;
	}

	async findByEmail(email: string): Promise<Account | null> {
		let normalized: string;

		try {
			normalized = normalizeEmail(email);
		} catch {
			return null;
		}

		const rows = await this.#database<AccountRow[]>`
			SELECT id, email, display_name, password_hash, vault_registration, created_at, updated_at
      FROM rabbitmail_accounts
      WHERE email = ${normalized}
      LIMIT 1
    `;
		const row = rows[0];
		return row ? accountFromRow(row) : null;
	}

	async authenticate(email: string, password: string): Promise<Account | null> {
		let normalized: string;

		try {
			normalized = normalizeEmail(email);
		} catch {
			return null;
		}

		const rows = await this.#database<AccountRow[]>`
			SELECT account.id, account.email, account.display_name, account.password_hash,
             account.vault_registration, account.created_at, account.updated_at
      FROM rabbitmail_accounts account
      JOIN rabbitmail_account_status status ON status.account_id = account.id
      WHERE account.email = ${normalized} AND status.enabled = 1
      LIMIT 1
    `;
		const row = rows[0];

		if (!row) {
			await verifyServerPassword(password, DUMMY_PASSWORD_HASH);
			return null;
		}

		if (!(await verifyServerPassword(password, row.password_hash))) {
			return null;
		}

		return accountFromRow(row);
	}

	async isEnabled(accountId: string): Promise<boolean> {
		const rows = await this.#database<Array<{ enabled: number | bigint | string }>>`
      SELECT enabled FROM rabbitmail_account_status
      WHERE account_id = ${accountId}
      LIMIT 1
    `;
		return Number(rows[0]?.enabled ?? 0) === 1;
	}

	async updateVaultRegistration(accountId: string, value: unknown, now = new Date()): Promise<Account | null> {
		const current = await this.findById(accountId);

		if (!current) {
			return null;
		}

		const registration = parseVaultRegistration(value);

		if (
			registration.keyId !== current.vaultRegistration.keyId ||
			registration.publicIngestionKey !== current.vaultRegistration.publicIngestionKey ||
			registration.createdAt !== current.vaultRegistration.createdAt ||
			JSON.stringify(registration.previousKeys ?? []) !== JSON.stringify(current.vaultRegistration.previousKeys ?? [])
		) {
			throw new TypeError("Vault identity cannot change during password rotation");
		}

		return this.#storeRegistration(current, registration, now);
	}

	async replaceVaultKey(accountId: string, value: unknown, keysInUse: string[], now = new Date()): Promise<Account | null> {
		const current = await this.findById(accountId);

		if (!current) {
			return null;
		}

		const registration = parseVaultRegistration(value);
		const earlier = new Set([current.vaultRegistration.keyId, ...(current.vaultRegistration.previousKeys ?? []).map((key) => key.keyId)]);
		const kept = new Set((registration.previousKeys ?? []).map((key) => key.keyId));

		if (earlier.has(registration.keyId) || registration.publicIngestionKey === current.vaultRegistration.publicIngestionKey) {
			throw new TypeError("The new vault key must be new");
		}

		if (![current.vaultRegistration.keyId, ...keysInUse].every((keyId) => kept.has(keyId))) {
			throw new TypeError("The new vault must keep every key that stored mail still uses");
		}

		if ([...kept].some((keyId) => !earlier.has(keyId))) {
			throw new TypeError("The new vault names a key this account never had");
		}

		return this.#storeRegistration(current, registration, now);
	}

	async retireVaultKey(accountId: string, keyId: string, now = new Date()): Promise<Account | null> {
		const current = await this.findById(accountId);

		if (!current) {
			return null;
		}

		const previousKeys = (current.vaultRegistration.previousKeys ?? []).filter((key) => key.keyId !== keyId);
		const { previousKeys: _dropped, ...rest } = current.vaultRegistration;
		return this.#storeRegistration(current, previousKeys.length > 0 ? { ...rest, previousKeys } : rest, now);
	}

	async #storeRegistration(current: Account, registration: VaultRegistration, now: Date): Promise<Account> {
		const updatedAt = now.toISOString();
		const accountId = current.id;

		await this.#database`
      UPDATE rabbitmail_accounts
      SET vault_registration = ${JSON.stringify(registration)}, updated_at = ${updatedAt}
      WHERE id = ${accountId}
    `;

		return {
			...current,
			vaultRegistration: registration,
			updatedAt,
		};
	}

	async verifyPassword(accountId: string, password: string): Promise<boolean> {
		const rows = await this.#database<AccountRow[]>`
		SELECT id, email, display_name, password_hash, vault_registration, created_at, updated_at
      FROM rabbitmail_accounts
      WHERE id = ${accountId}
      LIMIT 1
    `;
		const row = rows[0];

		if (!row) {
			await verifyServerPassword(password, DUMMY_PASSWORD_HASH);
			return false;
		}

		return verifyServerPassword(password, row.password_hash);
	}

	async setPassword(accountId: string, password: string, now = new Date()): Promise<void> {
		const passwordHash = await hashServerPassword(password);
		await this.#database`
      UPDATE rabbitmail_accounts
      SET password_hash = ${passwordHash}, updated_at = ${now.toISOString()}
      WHERE id = ${accountId}
    `;
	}

	async setEnabled(accountId: string, enabled: boolean, now = new Date()): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_account_status
      SET enabled = ${enabled ? 1 : 0}, updated_by = ${null}, updated_at = ${now.toISOString()}
      WHERE account_id = ${accountId}
    `;
	}

	async delete(accountId: string, now = new Date()): Promise<void> {
		const [row] = await this.#database<Array<{ email: string }>>`SELECT email FROM rabbitmail_accounts WHERE id = ${accountId}`;
		await this.#database.begin(async (transaction) => {
			await transaction`
        INSERT INTO rabbitmail_retired_addresses (address, account_id, retired_at)
        SELECT address, ${null}, ${now.toISOString()} FROM rabbitmail_aliases
        WHERE account_id = ${accountId} AND created_by = 'user'
      `;
			await transaction`UPDATE rabbitmail_retired_addresses SET account_id = ${null} WHERE account_id = ${accountId}`;
			await transaction`DELETE FROM rabbitmail_accounts WHERE id = ${accountId}`;
		});

		if (row) {
			this.#notify({ type: "deleted", id: accountId, email: row.email });
		}
	}
}
