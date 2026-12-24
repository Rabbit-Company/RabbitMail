import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import {
	createStandardVault,
	createVault,
	decryptVaultObject,
	exportVaultKey,
	setMasterPasswordWithKey,
	unlockVault,
	unlockVaultWithKey,
} from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";

const allowedOrigin = "https://mail.example.com";

describe("standard mailbox API", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let vaultKeys: VaultKeyRepository;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		app = createServerApp({ allowedOrigins: [allowedOrigin] }, { accounts, sessions: new SessionRepository(database), vaultKeys });
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	function call(method: string, path: string, body?: unknown, cookie?: string) {
		return app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: {
					Origin: allowedOrigin,
					...(body !== undefined && { "Content-Type": "application/json" }),
					...(cookie && { Cookie: cookie }),
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	}

	async function register(email: string, vaultRegistration: unknown, vaultKey?: string) {
		const response = await call("POST", "/api/v1/auth/register", {
			email,
			authenticationPassword: "server authentication password",
			vaultRegistration,
			...(vaultKey !== undefined && { vaultKey }),
		});
		const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
		const body = (await response.json()) as { account?: { id: string; mode: string }; error?: string };
		return { response, cookie, body };
	}

	test("creates a standard mailbox the server can open without a master password", async () => {
		const vault = await createStandardVault();
		const { response, cookie, body } = await register("info@example.com", vault.registration, vault.vaultKey);
		const stored = await database<Array<{ encrypted_vault_key: string }>>`
      SELECT encrypted_vault_key FROM rabbitmail_account_vault_keys
    `;
		const me = (await (await call("GET", "/api/v1/auth/me", undefined, cookie)).json()) as {
			account: { mode: string };
		};
		const fetched = await (await call("GET", "/api/v1/auth/vault-key", undefined, cookie)).json();

		expect(response.status).toBe(201);
		expect(body.account?.mode).toBe("standard");
		expect(me.account.mode).toBe("standard");
		expect(fetched).toEqual({ vaultKey: vault.vaultKey });
		expect(stored).toHaveLength(1);
		expect(stored[0]!.encrypted_vault_key).not.toContain(vault.vaultKey);

		const messages = new EncryptedMessageStore(new MemoryBlobStore());
		const descriptor = { accountId: "native:1", objectId: "smtp:1", purpose: "message" as const };
		await messages.put(body.account!.id, vault.registration, descriptor, new TextEncoder().encode("Readable by the server"));
		const encrypted = await messages.get(body.account!.id, descriptor);
		const unlocked = await vaultKeys.unlock(body.account!.id);
		expect(new TextDecoder().decode(await decryptVaultObject(unlocked!, encrypted))).toBe("Readable by the server");
		expect((await call("GET", "/api/v1/auth/vault-key")).status).toBe(401);
	});

	test("keeps zero-access mailboxes closed to the server", async () => {
		const vault = await createVault("client-only master password");
		const { cookie, body } = await register("private@example.com", vault.registration);

		expect(body.account?.mode).toBe("zero-access");
		expect((await call("GET", "/api/v1/auth/vault-key", undefined, cookie)).status).toBe(404);
		expect(await vaultKeys.unlock(body.account!.id)).toBeNull();
		expect(await vaultKeys.get(body.account!.id)).toBeNull();
	});

	test("rejects a vault key that does not open the submitted vault", async () => {
		const vault = await createStandardVault();
		const other = await createStandardVault();

		for (const key of [other.vaultKey, "short", 42, null]) {
			const { response } = await register("info@example.com", vault.registration, key as string);
			expect(response.status).toBe(400);
		}

		expect(await accounts.findByEmail("info@example.com")).toBeNull();
	});

	test("converts between modes only with proof of the vault key", async () => {
		const password = "client-only master password";
		const vault = await createVault(password);
		const { cookie, body } = await register("user@example.com", vault.registration);
		const other = await createStandardVault();
		const vaultKey = await exportVaultKey(vault.registration, password);

		expect((await call("PUT", "/api/v1/auth/vault-key", { vaultKey: other.vaultKey }, cookie)).status).toBe(400);
		expect((await call("PUT", "/api/v1/auth/vault-key", { vaultKey })).status).toBe(401);
		expect(await vaultKeys.mode(body.account!.id)).toBe("zero-access");

		const converted = await call("PUT", "/api/v1/auth/vault-key", { vaultKey }, cookie);
		expect(converted.status).toBe(200);
		expect(((await converted.json()) as { account: { mode: string } }).account.mode).toBe("standard");
		expect(await vaultKeys.unlock(body.account!.id)).not.toBeNull();

		const newPassword = "a new master password chosen later";
		const registration = await setMasterPasswordWithKey(vault.registration, vaultKey, newPassword);
		expect((await call("DELETE", "/api/v1/auth/vault-key", { vaultRegistration: other.registration }, cookie)).status).toBe(400);
		expect(await vaultKeys.mode(body.account!.id)).toBe("standard");

		const reverted = await call("DELETE", "/api/v1/auth/vault-key", { vaultRegistration: registration }, cookie);
		const account = (
			(await reverted.json()) as {
				account: { mode: string; vaultRegistration: typeof registration };
			}
		).account;
		expect(reverted.status).toBe(200);
		expect(account.mode).toBe("zero-access");
		expect(await vaultKeys.unlock(body.account!.id)).toBeNull();
		expect((await unlockVault(account.vaultRegistration, newPassword)).keyId).toBe(vault.registration.keyId);
		expect((await call("DELETE", "/api/v1/auth/vault-key", { vaultRegistration: registration }, cookie)).status).toBe(409);
		await expect(unlockVaultWithKey(vault.registration, other.vaultKey)).rejects.toThrow();
	});
});
