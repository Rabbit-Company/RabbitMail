import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createVault, decryptVaultObject, unlockVault } from "@rabbitmail/vault";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { createBackup, restoreBackup, RestoreRefusedError, verifyBackup } from "../src/backup/backup.ts";
import type { KdfParameters } from "../src/backup/backup-file.ts";
import { latestSchemaVersion, schemaLayout } from "../src/backup/schema-layout.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { appliedSchemaVersions, createDatabase, initializeDatabase, MIGRATIONS } from "../src/database/database.ts";
import { OutboundQueueRepository } from "../src/database/outbound-queue-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { AccountTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { EncryptedMessageStore, vaultObjectBlobKey } from "../src/services/encrypted-message-store.ts";
import { outboundBlobKey } from "../src/services/outbound-mail.ts";

const passphrase = "correct horse battery staple";
const masterPassword = "master password for the vault";
const fastKdf: KdfParameters = { memory: 8192, passes: 1, parallelism: 1 };
const credentialKey = crypto.getRandomValues(new Uint8Array(32));

function concat(chunks: Uint8Array[]): Uint8Array {
	const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
	let offset = 0;

	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.length;
	}

	return result;
}

async function* pieces(bytes: Uint8Array, size = 7777): AsyncGenerator<Uint8Array> {
	for (let offset = 0; offset < bytes.length; offset += size) {
		yield bytes.slice(offset, offset + size);
	}
}

async function backupOf(database: SQL, blobs: MemoryBlobStore): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	await createBackup({ database, blobs, credentialKey }, { write: async (bytes) => void chunks.push(Uint8Array.from(bytes)) }, passphrase, fastKdf);
	return concat(chunks);
}

async function tableRows(database: SQL, table: string, order: string[]): Promise<unknown[]> {
	return database.unsafe(`SELECT * FROM ${table} ORDER BY ${order.join(", ")}`);
}

describe("backup and restore", () => {
	let source: SQL;
	let blobs: MemoryBlobStore;
	let accountId: string;
	let blobKeys: string[];
	let target: SQL;
	let restoredBlobs: MemoryBlobStore;
	let restoredKey: Uint8Array | null;

	const restoreInto = (bytes: Uint8Array, secret = passphrase) =>
		restoreBackup(
			{
				database: target,
				blobs: restoredBlobs,
				acceptCredentialKey: async (key) => {
					restoredKey = Uint8Array.from(key);
				},
			},
			pieces(bytes),
			secret,
		);

	const populate = async (database: SQL) => {
		const accounts = new AccountRepository(database);
		const vault = await createVault(masterPassword);
		accountId = (await accounts.create({ email: "info@example.com", authenticationPassword: "account password", vaultRegistration: vault.registration })).id;
		await new AdministratorRepository(database).bootstrap();
		await new SessionRepository(database).create(accountId);
		const messages = new EncryptedMessageStore(blobs);
		const objects = new VaultObjectRepository(database);
		blobKeys = [];

		for (let index = 0; index < 3; index += 1) {
			const descriptor = { accountId: "info@example.com", objectId: `message-${index}`, purpose: "message" as const };
			await objects.save(accountId, await messages.put(accountId, vault.registration, descriptor, new TextEncoder().encode(`Message number ${index}`)));
			blobKeys.push(await vaultObjectBlobKey(accountId, descriptor));
		}

		const outboundId = crypto.randomUUID();
		await blobs.put(outboundBlobKey(outboundId), new Uint8Array([1, 2, 3, 4]));
		await new OutboundQueueRepository(database).enqueue({
			id: outboundId,
			accountId,
			envelopeFrom: "info@example.com",
			headerMessageId: "<one@example.com>",
			sizeBytes: 4,
			recipients: ["friend@example.org"],
			expiresAt: new Date(Date.now() + 60_000),
		});
		blobKeys.push(outboundBlobKey(outboundId));

		const imapRows = Array.from({ length: 2600 }, (_, index) => ({
			account_id: accountId,
			mailbox: index % 2 === 0 ? "INBOX" : "Archive",
			uid: Math.floor(index / 2) + 1,
			record_id: `record-${index}`,
			flags: "[]",
			internal_date: new Date(0).toISOString(),
			size: 5_000_000_000 + index,
		}));

		for (let start = 0; start < imapRows.length; start += 200) {
			await database`INSERT INTO rabbitmail_imap_messages ${database(imapRows.slice(start, start + 200))}`;
		}
	};

	beforeEach(async () => {
		source = await createDatabase(":memory:");
		await initializeDatabase(source);
		blobs = new MemoryBlobStore();
		target = await createDatabase(":memory:");
		restoredBlobs = new MemoryBlobStore();
		restoredKey = null;
	});

	afterEach(async () => {
		await source.close({ timeout: 0 });
		await target.close({ timeout: 0 });
	});

	test("restores every row, stored message and the credential key", async () => {
		await populate(source);
		await new AccountTwoFactorRepository(source, new SecretCipher(credentialKey)).begin(accountId, "info@example.com");
		const backup = await backupOf(source, blobs);

		expect(new TextDecoder().decode(backup)).not.toContain("info@example.com");

		const verified = await verifyBackup(pieces(backup), passphrase);
		expect(verified.tables.rabbitmail_imap_messages).toBe(2600);
		expect(verified.blobs).toBe(4);

		const restored = await restoreInto(backup);
		expect(restored.tables.rabbitmail_accounts).toBe(1);
		expect(restoredKey).toEqual(credentialKey);
		expect(await appliedSchemaVersions(target)).toEqual(MIGRATIONS.map((migration) => migration.version));

		for (const table of await schemaLayout(latestSchemaVersion())) {
			expect({ table: table.name, rows: await tableRows(target, table.name, table.primaryKey) }).toEqual({
				table: table.name,
				rows: await tableRows(source, table.name, table.primaryKey),
			});
		}

		expect(await target`SELECT * FROM rabbitmail_sessions`).toHaveLength(0);

		for (const key of blobKeys) {
			expect(await restoredBlobs.get(key)).toEqual(await blobs.get(key));
		}

		const registration = (await new AccountRepository(target).findByEmail("info@example.com"))!.vaultRegistration;
		const stored = await new EncryptedMessageStore(restoredBlobs).get(accountId, { accountId: "info@example.com", objectId: "message-2", purpose: "message" });
		const plaintext = await decryptVaultObject(await unlockVault(registration, masterPassword), stored);
		expect(new TextDecoder().decode(plaintext)).toBe("Message number 2");
	});

	test("refuses a database that already holds data", async () => {
		await populate(source);
		const backup = await backupOf(source, blobs);
		await restoreInto(backup);

		await expect(restoreInto(backup)).rejects.toBeInstanceOf(RestoreRefusedError);
	});

	test("leaves an older database that holds data untouched", async () => {
		await populate(source);
		const backup = await backupOf(source, blobs);
		const older = MIGRATIONS.filter((migration) => migration.version < latestSchemaVersion());
		await initializeDatabase(target, older);
		await new AdministratorRepository(target).bootstrap();

		await expect(restoreInto(backup)).rejects.toThrow("already holds data");
		expect(await appliedSchemaVersions(target)).toEqual(older.map((migration) => migration.version));
	});

	test("restores a backup from an older schema and migrates it", async () => {
		await populate(source);
		const older = new Set((await schemaLayout(latestSchemaVersion() - 1)).map((table) => table.name));
		const newest = (await schemaLayout(latestSchemaVersion())).map((table) => table.name).filter((name) => !older.has(name));

		for (const name of newest.reverse()) {
			await source`DROP TABLE ${source(name)}`;
		}

		await source`DELETE FROM rabbitmail_schema_migrations WHERE version = ${latestSchemaVersion()}`;
		await restoreInto(await backupOf(source, blobs));

		expect(Math.max(...(await appliedSchemaVersions(target)))).toBe(latestSchemaVersion());
		expect(await target`SELECT id FROM rabbitmail_accounts`).toEqual([{ id: accountId }]);
	});

	test("rejects a wrong passphrase and any damage", async () => {
		await populate(source);
		await blobs.put(blobKeys[3]!, new Uint8Array(3 * 1024 * 1024).fill(7));
		const backup = await backupOf(source, blobs);
		const flipped = Uint8Array.from(backup);
		flipped[Math.floor(backup.length / 2)]! ^= 1;

		await expect(verifyBackup(pieces(backup), "a different passphrase")).rejects.toThrow("The passphrase is wrong or the backup is damaged");
		await expect(verifyBackup(pieces(flipped), passphrase)).rejects.toThrow("damaged");
		await expect(verifyBackup(pieces(backup.slice(0, backup.length - 10)), passphrase)).rejects.toThrow();
		await expect(verifyBackup(pieces(concat([backup, new Uint8Array(4)])), passphrase)).rejects.toThrow("unexpected data after its end");
		await expect(verifyBackup(pieces(new TextEncoder().encode("not a backup at all, just some text")), passphrase)).rejects.toThrow(
			"This is not a RabbitMail backup",
		);

		expect(backup.length).toBeGreaterThan(3 * 1024 * 1024);
		const cut = 8 + 2 + 12 + 16 + 7 + 4 + 1024 * 1024 + 16;
		await expect(verifyBackup(pieces(backup.slice(0, cut)), passphrase)).rejects.toThrow("The backup is incomplete");
	});
});
