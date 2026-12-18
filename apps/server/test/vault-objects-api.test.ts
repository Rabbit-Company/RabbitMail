import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createVault, decryptVaultObject, encryptVaultObject, unlockVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";

const allowedOrigin = "https://mail.example.com";

describe("vault object API", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				vaultObjects: new VaultObjectRepository(database),
				encryptedMessages: new EncryptedMessageStore(new MemoryBlobStore()),
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	async function createUser(email: string, masterPassword: string) {
		const vault = await createVault(masterPassword);
		const account = await accounts.create({
			email,
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		const session = await sessions.create(account.id);

		return {
			account,
			vault,
			cookie: `rabbitmail_session=${session.token}`,
		};
	}

	test("uploads, lists, retrieves, and decrypts a vault object", async () => {
		const user = await createUser("first@example.com", "first master password");
		const plaintext = new TextEncoder().encode("From: sender@example.com\r\n\r\nPrivate mail");
		const encrypted = await encryptVaultObject(
			user.vault.registration,
			{
				accountId: "mailbox@example.com",
				objectId: "message-1",
				purpose: "message",
			},
			plaintext,
		);
		const upload = await app.handle(
			new Request("http://localhost/api/v1/vault/objects", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({ object: encrypted }),
			}),
		);
		const uploadBody = (await upload.json()) as { record: { id: string } };
		const list = await app.handle(
			new Request("http://localhost/api/v1/vault/objects", {
				headers: { Cookie: user.cookie },
			}),
		);
		const listBody = (await list.json()) as { records: Array<{ id: string }> };
		const download = await app.handle(
			new Request(`http://localhost/api/v1/vault/objects/${uploadBody.record.id}`, {
				headers: { Cookie: user.cookie },
			}),
		);
		const downloadBody = (await download.json()) as { object: typeof encrypted };
		const unlocked = await unlockVault(user.vault.registration, "first master password");
		const decrypted = await decryptVaultObject(unlocked, downloadBody.object);

		expect(upload.status).toBe(200);
		expect(list.status).toBe(200);
		expect(listBody.records).toHaveLength(1);
		expect(listBody.records[0]?.id).toBe(uploadBody.record.id);
		expect(download.status).toBe(200);
		expect(decrypted).toEqual(plaintext);
	});

	test("isolates ciphertext records between server accounts", async () => {
		const first = await createUser("first@example.com", "first master password");
		const second = await createUser("second@example.com", "second master password");
		const encrypted = await encryptVaultObject(
			first.vault.registration,
			{
				accountId: "shared@example.com",
				objectId: "same-message-id",
				purpose: "message",
			},
			new TextEncoder().encode("only the first user may retrieve this"),
		);
		const upload = await app.handle(
			new Request("http://localhost/api/v1/vault/objects", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: first.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({ object: encrypted }),
			}),
		);
		const body = (await upload.json()) as { record: { id: string } };
		const forbiddenRead = await app.handle(
			new Request(`http://localhost/api/v1/vault/objects/${body.record.id}`, {
				headers: { Cookie: second.cookie },
			}),
		);

		expect(upload.status).toBe(200);
		expect(forbiddenRead.status).toBe(404);
	});

	test("rejects an object encrypted to a different vault", async () => {
		const first = await createUser("first@example.com", "first master password");
		const otherVault = await createVault("other master password");
		const encrypted = await encryptVaultObject(
			otherVault.registration,
			{
				accountId: "mailbox@example.com",
				objectId: "message-1",
				purpose: "message",
			},
			new TextEncoder().encode("wrong vault"),
		);
		const response = await app.handle(
			new Request("http://localhost/api/v1/vault/objects", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: first.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({ object: encrypted }),
			}),
		);

		expect(response.status).toBe(409);
	});

	test("deletes only the authenticated account's vault object", async () => {
		const user = await createUser("first@example.com", "first master password");
		const encrypted = await encryptVaultObject(
			user.vault.registration,
			{
				accountId: "mailbox@example.com",
				objectId: "message-delete",
				purpose: "message",
			},
			new TextEncoder().encode("delete this"),
		);
		const upload = await app.handle(
			new Request("http://localhost/api/v1/vault/objects", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({ object: encrypted }),
			}),
		);
		const body = (await upload.json()) as { record: { id: string } };
		const deletion = await app.handle(
			new Request(`http://localhost/api/v1/vault/objects/${body.record.id}`, {
				method: "DELETE",
				headers: {
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
			}),
		);
		const read = await app.handle(
			new Request(`http://localhost/api/v1/vault/objects/${body.record.id}`, {
				headers: { Cookie: user.cookie },
			}),
		);

		expect(deletion.status).toBe(204);
		expect(read.status).toBe(404);
	});
});
