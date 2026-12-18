import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault, changeMasterPassword } from "@rabbitmail/vault";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";

describe("account repository", () => {
	let database: SQL;
	let accounts: AccountRepository;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("creates and authenticates an account with Bun password hashing", async () => {
		const vault = await createVault("client-only master password");
		const account = await accounts.create({
			email: "User@Example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		const authenticated = await accounts.authenticate("user@example.com", "server authentication password");
		const rows = await database<Array<{ password_hash: string }>>`
      SELECT password_hash FROM rabbitmail_accounts WHERE id = ${account.id}
    `;

		expect(account.email).toBe("user@example.com");
		expect(authenticated?.id).toBe(account.id);
		expect(rows[0]?.password_hash).toStartWith("$argon2id$");
		expect(JSON.stringify(rows)).not.toContain("server authentication password");
	});

	test("rejects an incorrect authentication password", async () => {
		const vault = await createVault("client-only master password");
		await accounts.create({
			email: "user@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});

		expect(await accounts.authenticate("user@example.com", "incorrect password")).toBeNull();
	});

	test("updates only the password-wrapped root key during master password changes", async () => {
		const vault = await createVault("old master password");
		const account = await accounts.create({
			email: "user@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		const rotated = await changeMasterPassword(vault.registration, "old master password", "new master password");
		const updated = await accounts.updateVaultRegistration(account.id, rotated);

		expect(updated?.vaultRegistration.passwordWrappedRootKey).not.toEqual(vault.registration.passwordWrappedRootKey);
		expect(updated?.vaultRegistration.publicIngestionKey).toBe(vault.registration.publicIngestionKey);
	});
});
