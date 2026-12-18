import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { decodeStoredMailMessage } from "@rabbitmail/protocol";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createVault, decryptVaultObject, unlockVault } from "@rabbitmail/vault";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { EncryptedSentMessageArchive } from "../src/services/sent-message-archive.ts";

describe("sent message archive", () => {
	let database: SQL;
	let owner: Account;
	let vault: Awaited<ReturnType<typeof createVault>>;
	let objects: VaultObjectRepository;
	let messages: EncryptedMessageStore;
	let archive: EncryptedSentMessageArchive;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		vault = await createVault("client-only master password");
		owner = await new AccountRepository(database).create({
			email: "owner@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		objects = new VaultObjectRepository(database);
		messages = new EncryptedMessageStore(new MemoryBlobStore());
		archive = new EncryptedSentMessageArchive(objects, messages);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("encrypts the exact sent RFC 822 message as a local Sent item", async () => {
		const raw = new TextEncoder().encode(
			"From: Rabbit User <mail@example.com>\r\nTo: recipient@example.com\r\nSubject: Archived delivery\r\n\r\nSecret sent body",
		);

		await archive.archive(owner.id, owner.vaultRegistration, "mail-account-1", raw, "2026-10-05T12:00:00.000Z");

		const records = await objects.list(owner.id);
		const record = records[0]!;
		const stored = await messages.get(owner.id, record.descriptor);
		const unlocked = await unlockVault(vault.registration, "client-only master password");
		const decrypted = await decryptVaultObject(unlocked, stored);
		const decoded = decodeStoredMailMessage(decrypted);

		expect(records).toHaveLength(1);
		expect(record.descriptor.objectId).toStartWith("smtp:");
		expect(decoded.metadata.source).toBe("local");
		expect(decoded.metadata.mailbox).toBe("Sent");
		expect(decoded.metadata.flags).toEqual(["\\Seen"]);
		expect(decoded.raw).toEqual(raw);
		expect(JSON.stringify(stored)).not.toContain("Secret sent body");
	});
});
