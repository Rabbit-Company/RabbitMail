import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { decodeStoredMailMessage } from "@rabbitmail/protocol";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createVault, decryptVaultObject, unlockVault } from "@rabbitmail/vault";
import { CredentialCipher } from "../src/auth/credential-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { MailAccountMessageRepository } from "../src/database/mail-account-message-repository.ts";
import { MailAccountRepository } from "../src/database/mail-account-repository.ts";
import { MailSyncStateRepository } from "../src/database/mail-sync-state-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import type {
	InboundMailMessage,
	MailSource,
	MailSourceOptions,
	MailSourceResult,
	MailSyncCursor,
	RemoteChange,
	RemoteChangeResult,
} from "../src/mail/imap-source.ts";
import type { MailAccount, MailAccountCredentials } from "../src/mail/types.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { MailSynchronizer } from "../src/services/mail-synchronizer.ts";

class TestMailSource implements MailSource {
	cursors: Array<MailSyncCursor | null> = [];
	remoteFlags = new Map<number, string[]>([
		[41, ["\\Seen"]],
		[42, []],
	]);
	changes: RemoteChange[][] = [];

	async readInbox(
		_account: MailAccount,
		_credentials: MailAccountCredentials,
		cursor: MailSyncCursor | null,
		options: MailSourceOptions,
		receive: (message: InboundMailMessage) => Promise<void>,
	): Promise<MailSourceResult> {
		this.cursors.push(cursor);

		for (const uid of [41, 42]) {
			await receive({
				mailbox: "INBOX",
				uidValidity: "9001",
				uid,
				flags: this.remoteFlags.get(uid) ?? [],
				internalDate: "2026-10-05T12:00:00.000Z",
				raw: new TextEncoder().encode(`From: sender@example.com\r\nSubject: Message ${uid}\r\n\r\nSecret ${uid}`),
			});
		}

		return {
			mailbox: "INBOX",
			uidValidity: "9001",
			lastUid: 42,
			scanned: 2,
			flagsThrough: cursor && options.flagsFrom ? 42 : 0,
			flags: new Map(cursor && options.flagsFrom ? [...this.remoteFlags].filter(([uid]) => uid >= options.flagsFrom!) : []),
		};
	}

	async applyChanges(_account: MailAccount, _credentials: MailAccountCredentials, changes: RemoteChange[]): Promise<RemoteChangeResult[]> {
		this.changes.push(changes);

		for (const change of changes) {
			const flags = new Set(this.remoteFlags.get(change.at.uid) ?? []);
			change.flags.filter((flag) => !change.remoteFlags.includes(flag)).forEach((flag) => flags.add(flag));
			change.remoteFlags.filter((flag) => !change.flags.includes(flag)).forEach((flag) => flags.delete(flag));
			this.remoteFlags.set(change.at.uid, [...flags].sort());
		}

		return changes.map((change) => ({
			recordId: change.recordId,
			at: change.expunge ? null : change.folder === change.remoteFolder ? change.at : { mailbox: change.folder, uidValidity: "77", uid: change.at.uid },
		}));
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
	let tracked: MailAccountMessageRepository;
	const credentials = { imapPassword: "imap password", smtpPassword: "smtp password" };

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
		tracked = new MailAccountMessageRepository(database);
		synchronizer = new MailSynchronizer(
			source,
			new MailSyncStateRepository(database),
			objects,
			messages,
			{ maxMessages: 25, maxMessageBytes: 1024 * 1024 },
			undefined,
			tracked,
		);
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

	async function byUid() {
		const rows = await tracked.forAccount(owner.id, mailAccount.id);
		return new Map(rows.map((row) => [row.remote?.uid ?? 0, row]));
	}

	test("tracks read marks and writes local changes back to the provider", async () => {
		await synchronizer.sync(owner.id, owner.vaultRegistration, mailAccount, credentials);
		const first = await byUid();
		const read = first.get(41)!;
		const unread = first.get(42)!;

		expect(read).toMatchObject({ folder: "INBOX", flags: ["\\Seen"], remote: { mailbox: "INBOX", uidValidity: "9001", uid: 41 } });
		expect(unread.flags).toEqual([]);
		expect((await tracked.states(owner.id)).map((state) => state.accountId)).toEqual([mailAccount.id, mailAccount.id]);

		expect(await tracked.changeFlags(owner.id, [unread.id], ["\\Flagged"], [])).toEqual([mailAccount.id]);
		expect(await tracked.move(owner.id, [read.id], "Archive")).toEqual([mailAccount.id]);
		expect(await synchronizer.pushChanges(owner.id, mailAccount, credentials)).toBe(true);

		expect(source.changes).toHaveLength(1);
		expect(source.changes[0]!.map((change) => [change.recordId, change.folder, change.flags, change.expunge])).toEqual(
			expect.arrayContaining([
				[read.id, "Archive", ["\\Seen"], false],
				[unread.id, "INBOX", ["\\Flagged"], false],
			]),
		);
		expect((await tracked.find(owner.id, read.id))?.remote).toEqual({ mailbox: "Archive", uidValidity: "77", uid: 41 });

		await synchronizer.pushChanges(owner.id, mailAccount, credentials);
		expect(source.changes).toHaveLength(1);

		expect(await tracked.markDeleted(owner.id, unread.id)).toBe(mailAccount.id);
		expect(await tracked.states(owner.id)).toHaveLength(1);
		await synchronizer.pushChanges(owner.id, mailAccount, credentials);

		expect(source.changes[1]!.map((change) => [change.recordId, change.expunge])).toEqual([[unread.id, true]]);
		expect(await tracked.find(owner.id, unread.id)).toBeNull();
	});

	test("picks up read marks, stars and removals made at the provider", async () => {
		await synchronizer.sync(owner.id, owner.vaultRegistration, mailAccount, credentials);
		const { 41: removedId, 42: starredId } = Object.fromEntries([...(await byUid())].map(([uid, row]) => [uid, row.id]));
		source.remoteFlags = new Map([[42, ["\\Flagged", "\\Seen"]]]);
		await synchronizer.sync(owner.id, owner.vaultRegistration, mailAccount, credentials);

		expect(await tracked.find(owner.id, starredId!)).toMatchObject({ folder: "INBOX", flags: ["\\Flagged", "\\Seen"] });
		expect(await tracked.find(owner.id, removedId!)).toMatchObject({ folder: "Archive", remote: null });
		expect(source.changes).toEqual([]);
	});

	test("writes a local change back before merging the provider state", async () => {
		await synchronizer.sync(owner.id, owner.vaultRegistration, mailAccount, credentials);
		const message = (await byUid()).get(42)!;
		await tracked.changeFlags(owner.id, [message.id], ["\\Seen"], []);
		source.remoteFlags = new Map([
			[41, ["\\Seen"]],
			[42, ["\\Flagged"]],
		]);
		await synchronizer.sync(owner.id, owner.vaultRegistration, mailAccount, credentials);

		expect(source.changes[0]!.map((change) => [change.recordId, change.flags])).toEqual([[message.id, ["\\Seen"]]]);
		expect(await tracked.find(owner.id, message.id)).toMatchObject({ flags: ["\\Flagged", "\\Seen"], remoteFlags: ["\\Flagged", "\\Seen"] });
	});
});
