import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { ImapFlow } from "imapflow";
import { join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createStandardVault, createVault } from "@rabbitmail/vault";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { AppPasswordRepository } from "../src/database/app-password-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { HostedMailboxRepository } from "../src/database/hosted-mailbox-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { StandardMailboxAccess, startImapListener } from "../src/imap/listener.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { EncryptedInboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";
import { QuotaService } from "../src/services/quota-service.ts";
import { ImapMailSource, type InboundMailMessage } from "../src/mail/imap-source.ts";
import type { MailAccount } from "../src/mail/types.ts";

describe("connected account sync against a real IMAP server", () => {
	let database: SQL;
	let account: Account;
	let appPasswords: AppPasswordRepository;
	let objects: VaultObjectRepository;
	let blobs: MemoryBlobStore;
	let delivery: EncryptedInboundMailDelivery;
	let listener: Awaited<ReturnType<typeof startImapListener>>;
	let secret: string;
	let certificate: string;
	const clients: ImapFlow[] = [];

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		const vaultKeys = new VaultKeyRepository(database, cipher);
		appPasswords = new AppPasswordRepository(database);
		const vault = await createStandardVault();
		account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		await vaultKeys.store(account.id, account.vaultRegistration, vault.vaultKey);
		const administrator = await new AdministratorRepository(database).bootstrap();
		const domains = new DomainRepository(database);
		const domain = await domains.create(administrator!.administrator.id, "example.com", {
			maxAccounts: 5,
			storageLimitBytes: 200 * 1024,
			monthlySendLimit: 100,
		});
		await domains.markVerified(domain.id);
		await database`
      INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
      VALUES (${domain.id}, ${account.id}, ${account.id}, ${new Date().toISOString()})
    `;
		const quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 200 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		objects = new VaultObjectRepository(database);
		blobs = new MemoryBlobStore();
		const messages = new EncryptedMessageStore(blobs);
		delivery = new EncryptedInboundMailDelivery(new HostedMailboxRepository(database), objects, messages, quota, "mail.example.com", 1024 * 1024);
		certificate = await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text();
		const tls = {
			cert: certificate,
			key: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text(),
		};
		listener = await startImapListener(new StandardMailboxAccess(appPasswords, vaultKeys, accounts), new ImapMailboxStore(database, objects, messages, quota), {
			hostname: "127.0.0.1",
			port: 0,
			maxMessageBytes: 150 * 1024,
			tls: () => tls,
			idlePollMs: 100,
		});
		secret = (await appPasswords.create(account.id, "Laptop")).secret;
	});

	afterEach(async () => {
		for (const client of clients.splice(0)) {
			client.close();
		}

		listener.stop(true);
		await database.close({ timeout: 0 });
	});

	function receive(subject: string, body = "Hello over IMAP", junk = false) {
		return delivery.deliver(
			{
				sender: "sender@outside.example",
				recipients: ["info@example.com"],
				remoteAddress: "203.0.113.40",
				helo: "mx.outside.example",
				secure: true,
				junk,
			},
			new TextEncoder().encode(
				`From: Sender <sender@outside.example>\r\nTo: info@example.com\r\nSubject: ${subject}\r\n` +
					`Message-ID: <${crypto.randomUUID()}@outside.example>\r\n\r\n${body}\r\n`,
			),
		);
	}

	function source() {
		return new ImapMailSource(true, { ca: certificate, servername: "mail.example.test" });
	}

	function provider(): MailAccount {
		const server = { host: "127.0.0.1", port: listener.port, security: "tls" as const, username: "info@example.com" };
		return {
			id: "remote",
			label: "Provider",
			email: "info@example.com",
			displayName: "Info",
			imap: server,
			smtp: { ...server, port: 465 },
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		};
	}

	async function inspect(mailbox: string) {
		const client = new ImapFlow({
			host: "127.0.0.1",
			port: listener.port,
			secure: true,
			auth: { user: "info@example.com", pass: secret },
			tls: { rejectUnauthorized: false, servername: "mail.example.test" },
			logger: false,
		});
		client.on("error", () => undefined);
		clients.push(client);
		await client.connect();
		const lock = await client.getMailboxLock(mailbox);

		try {
			const messages = client.mailbox && client.mailbox.exists > 0 ? await client.fetchAll("1:*", { uid: true, flags: true, envelope: true }) : [];
			return messages.map((message) => ({ subject: message.envelope?.subject, flags: [...(message.flags ?? [])].sort() }));
		} finally {
			lock.release();
		}
	}

	test("reads the inbox and writes read marks, stars, moves and deletions back", async () => {
		await receive("Keep");
		await receive("File away");
		await receive("Throw out");
		const received: InboundMailMessage[] = [];
		const credentials = { imapPassword: secret, smtpPassword: secret };
		const first = await source().readInbox(provider(), credentials, null, { maxMessages: 10, maxMessageBytes: 1024 * 1024 }, async (message) => {
			received.push(message);
		});

		expect(received).toHaveLength(3);
		const [keep, file, drop] = received.map((message) => ({ mailbox: message.mailbox, uidValidity: message.uidValidity, uid: message.uid }));
		const results = await source().applyChanges(provider(), credentials, [
			{ recordId: "keep", at: keep!, folder: "INBOX", remoteFolder: "INBOX", flags: ["\\Flagged", "\\Seen"], remoteFlags: [], expunge: false },
			{ recordId: "file", at: file!, folder: "Archive", remoteFolder: "INBOX", flags: ["\\Seen"], remoteFlags: [], expunge: false },
			{ recordId: "drop", at: drop!, folder: "INBOX", remoteFolder: "INBOX", flags: [], remoteFlags: [], expunge: true },
		]);

		expect(results.map((result) => [result.recordId, result.error])).toEqual([
			["keep", undefined],
			["file", undefined],
			["drop", undefined],
		]);
		expect(results[0]!.at).toEqual(keep!);
		expect(results[1]!.at?.mailbox).toBe("Archive");
		expect(results[2]!.at).toBeNull();
		expect(await inspect("INBOX")).toEqual([{ subject: "Keep", flags: ["\\Flagged", "\\Seen"] }]);
		expect(await inspect("Archive")).toEqual([{ subject: "File away", flags: ["\\Seen"] }]);
		expect(await inspect("Trash")).toEqual([]);

		const second = await source().readInbox(
			provider(),
			credentials,
			{ uidValidity: first.uidValidity, lastUid: first.lastUid },
			{ maxMessages: 10, maxMessageBytes: 1024 * 1024, flagsFrom: keep!.uid },
			async () => undefined,
		);

		expect(second.flagsThrough).toBe(first.lastUid);
		expect([...second.flags]).toEqual([[keep!.uid, ["\\Flagged", "\\Seen"]]]);
	});

	test("reports a reset folder without touching the message", async () => {
		await receive("Stays");
		const received: InboundMailMessage[] = [];
		const credentials = { imapPassword: secret, smtpPassword: secret };
		await source().readInbox(provider(), credentials, null, { maxMessages: 10, maxMessageBytes: 1024 * 1024 }, async (message) => {
			received.push(message);
		});
		const at = { mailbox: "INBOX", uidValidity: "1", uid: received[0]!.uid };
		const [result] = await source().applyChanges(provider(), credentials, [
			{
				recordId: "stale",
				at: { ...at, uidValidity: `${received[0]!.uidValidity}0` },
				folder: "Trash",
				remoteFolder: "INBOX",
				flags: [],
				remoteFlags: [],
				expunge: false,
			},
		]);

		expect(result?.at).toBeNull();
		expect(result?.error).toContain("reset");
		expect(await inspect("INBOX")).toEqual([{ subject: "Stays", flags: [] }]);
	});
});
