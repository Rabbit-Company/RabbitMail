import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import { CredentialCipher } from "../src/auth/credential-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { MailAccountRepository, syncIsDue } from "../src/database/mail-account-repository.ts";
import type { MailAccount, MailAccountCredentials } from "../src/mail/types.ts";
import { MailAccountAutoSync } from "../src/services/mail-account-auto-sync.ts";
import { MailSyncRunningError, type MailSyncResult, type MailSyncService } from "../src/services/mail-synchronizer.ts";

class ScriptedSync implements MailSyncService {
	calls: string[] = [];
	scanned: number[] = [];
	failure: Error | null = null;

	async sync(_ownerId: string, _registration: unknown, account: MailAccount, _credentials: MailAccountCredentials): Promise<MailSyncResult> {
		this.calls.push(account.id);

		if (this.failure) {
			throw this.failure;
		}

		return { mailbox: "INBOX", imported: 0, alreadyStored: 0, scanned: this.scanned.shift() ?? 0, lastUid: 1 };
	}
}

describe("automatic mail account sync", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let mailAccounts: MailAccountRepository;
	let sync: ScriptedSync;
	let enabled: boolean;
	let autoSync: MailAccountAutoSync;
	let ownerId: string;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		mailAccounts = new MailAccountRepository(database, new CredentialCipher(crypto.getRandomValues(new Uint8Array(32))));
		sync = new ScriptedSync();
		enabled = true;
		const vault = await createVault("client-only master password");
		ownerId = (
			await accounts.create({ email: "owner@example.com", authenticationPassword: "server authentication password", vaultRegistration: vault.registration })
		).id;
		autoSync = new MailAccountAutoSync({
			accounts: mailAccounts,
			synchronizer: sync,
			owner: async () => ({ enabled, email: "owner@example.com", vaultRegistration: vault.registration }),
			maxBatches: 3,
		});
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	function connect(label: string) {
		const settings = (host: string, port: number, security: "tls" | "starttls") => ({ host, port, security, username: "mail@example.com" });
		return mailAccounts.create(ownerId, {
			label,
			email: "mail@example.com",
			displayName: "Rabbit User",
			imap: settings("imap.example.com", 993, "tls"),
			smtp: settings("smtp.example.com", 587, "starttls"),
			credentials: { imapPassword: "imap secret", smtpPassword: "smtp secret" },
		});
	}

	test("knows when an account is due", () => {
		const now = new Date("2026-12-21T10:00:00.000Z");

		expect(syncIsDue(10, null, now)).toBe(true);
		expect(syncIsDue(10, "2026-12-21T09:51:00.000Z", now)).toBe(false);
		expect(syncIsDue(10, "2026-12-21T09:50:00.000Z", now)).toBe(true);
		expect(syncIsDue(0, null, now)).toBe(false);
	});

	test("syncs due accounts in batches until the inbox is caught up", async () => {
		const account = await connect("Work");
		const off = await connect("Old");
		await mailAccounts.setSyncInterval(ownerId, off.id, 0);
		sync.scanned = [25, 25, 0];

		expect(await autoSync.runDue()).toBe(1);
		expect(sync.calls).toEqual([account.id, account.id, account.id]);
		expect((await mailAccounts.find(ownerId, account.id))?.sync.lastSyncedAt).not.toBeNull();
		expect(await mailAccounts.dueForSync()).toEqual([]);
		expect(await mailAccounts.dueForSync(new Date(Date.now() + 11 * 60_000))).toEqual([{ ownerId, id: account.id }]);
	});

	test("stops after the batch limit so one account cannot hold up the others", async () => {
		await connect("Busy");
		sync.scanned = [25, 25, 25, 25, 25];

		await autoSync.runDue();
		expect(sync.calls).toHaveLength(3);
	});

	test("records a failure and tries again after the interval", async () => {
		const account = await connect("Broken");
		sync.failure = new Error("Authentication failed");

		expect(await autoSync.runDue()).toBe(0);
		const stored = await mailAccounts.find(ownerId, account.id);
		expect(stored?.sync.lastError).toBe("Authentication failed");
		expect(stored?.sync.lastSyncedAt).not.toBeNull();
		expect(await mailAccounts.dueForSync()).toEqual([]);
	});

	test("skips suspended owners and syncs that are already running", async () => {
		const account = await connect("Paused");
		enabled = false;

		expect(await autoSync.runDue()).toBe(0);
		expect(sync.calls).toEqual([]);

		enabled = true;
		sync.failure = new MailSyncRunningError();
		expect(await autoSync.runDue()).toBe(0);
		expect((await mailAccounts.find(ownerId, account.id))?.sync.lastSyncedAt).toBeNull();
	});
});
