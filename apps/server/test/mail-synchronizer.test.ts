import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { decodeStoredMailMessage } from "@rabbitmail/protocol";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createVault, decryptVaultObject, unlockVault } from "@rabbitmail/vault";
import { CredentialCipher } from "../src/auth/credential-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { MailAccountRepository } from "../src/database/mail-account-repository.ts";
import { MailSyncStateRepository } from "../src/database/mail-sync-state-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import type { InboundMailMessage, MailSource, MailSourceOptions, MailSourceResult, MailSyncCursor } from "../src/mail/imap-source.ts";
import type { MailAccount, MailAccountCredentials } from "../src/mail/types.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { MailSynchronizer } from "../src/services/mail-synchronizer.ts";

class TestMailSource implements MailSource {
	cursors: Array<MailSyncCursor | null> = [];

	async readInbox(
		_account: MailAccount,
		_credentials: MailAccountCredentials,
		cursor: MailSyncCursor | null,
		_options: MailSourceOptions,
		receive: (message: InboundMailMessage) => Promise<void>,
	): Promise<MailSourceResult> {
		this.cursors.push(cursor);

		for (const uid of [41, 42]) {
			await receive({
				mailbox: "INBOX",
				uidValidity: "9001",
				uid,
				flags: uid === 41 ? ["\\Seen"] : [],
				internalDate: "2026-10-05T12:00:00.000Z",
				raw: new TextEncoder().encode(`From: sender@example.com\r\nSubject: Message ${uid}\r\n\r\nSecret ${uid}`),
			});
		}

		return {
			mailbox: "INBOX",
			uidValidity: "9001",
			lastUid: 42,
			scanned: 2,
		};
	}
}

describe("mail synchronization", () => {
	let database: SQL;
	let owner: Account;
	let mailAccount: MailAccount;
	let vault: Awaited<ReturnType<typeof createVault>>;
	let source: TestMailSource;
	let objects: VaultObjectRepository;
	let messages: EncryptedMessageStore;
	let synchronizer: MailSynchronizer;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		vault = await createVault("client-only master password");
		owner = await new AccountRepository(database).create({
			email: "owner@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		const mailAccounts = new MailAccountRepository(database, new CredentialCipher(crypto.getRandomValues(new Uint8Array(32))));
		mailAccount = await mailAccounts.create(owner.id, {
			label: "Personal",
			email: "mail@example.com",
			displayName: "Rabbit User",
			imap: {
				host: "imap.example.com",
				port: 993,
				security: "tls",
				username: "mail@example.com",
			},
			smtp: {
				host: "smtp.example.com",
				port: 587,
				security: "starttls",
				username: "mail@example.com",
			},
			credentials: {
				imapPassword: "imap password",
				smtpPassword: "smtp password",
			},
		});
		source = new TestMailSource();
		objects = new VaultObjectRepository(database);
		messages = new EncryptedMessageStore(new MemoryBlobStore());
		synchronizer = new MailSynchronizer(source, new MailSyncStateRepository(database), objects, messages, { maxMessages: 25, maxMessageBytes: 1024 * 1024 });
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("encrypts imported messages and resumes idempotently", async () => {
		const credentials = {
			imapPassword: "imap password",
			smtpPassword: "smtp password",
		};
		const first = await synchronizer.sync(owner.id, owner.vaultRegistration, mailAccount, credentials);
		const second = await synchronizer.sync(owner.id, owner.vaultRegistration, mailAccount, credentials);
		const records = await objects.list(owner.id);
		const unlocked = await unlockVault(vault.registration, "client-only master password");
		const stored = await messages.get(owner.id, records[0]!.descriptor);
		const decrypted = await decryptVaultObject(unlocked, stored);
		const decoded = decodeStoredMailMessage(decrypted);

		expect(first).toMatchObject({ imported: 2, alreadyStored: 0, lastUid: 42 });
		expect(second).toMatchObject({ imported: 0, alreadyStored: 2, lastUid: 42 });
		expect(records).toHaveLength(2);
		expect(source.cursors).toEqual([null, { uidValidity: "9001", lastUid: 42 }]);
		expect(new TextDecoder().decode(decoded.raw)).toContain("Secret");
		expect(JSON.stringify(stored)).not.toContain("Secret");
	});
});
