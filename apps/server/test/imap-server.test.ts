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

describe("IMAP server", () => {
	let database: SQL;
	let account: Account;
	let appPasswords: AppPasswordRepository;
	let objects: VaultObjectRepository;
	let blobs: MemoryBlobStore;
	let delivery: EncryptedInboundMailDelivery;
	let listener: Awaited<ReturnType<typeof startImapListener>>;
	let secret: string;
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
		const tls = {
			cert: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text(),
			key: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text(),
		};
		listener = await startImapListener(new StandardMailboxAccess(appPasswords, vaultKeys, accounts), new ImapMailboxStore(database, objects, messages, quota), {
			hostname: "127.0.0.1",
			port: 0,
			maxMessageBytes: 150 * 1024,
			tls: () => tls,
			idlePollMs: 100,
			accessCheckMs: 0,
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

	async function connect(pass = secret, user = "info@example.com") {
		const client = new ImapFlow({
			host: "127.0.0.1",
			port: listener.port,
			secure: true,
			servername: "mail.example.test",
			auth: { user, pass },
			tls: { rejectUnauthorized: false, servername: "mail.example.test" },
			logger: false,
		});
		client.on("error", () => undefined);
		clients.push(client);
		await client.connect();
		return client;
	}

	test("lists folders and serves inbound mail decrypted on the server", async () => {
		await receive("First");
		await receive("Second", "Body of the second message");
		await receive("Offer", "Buy now", true);
		const client = await connect();
		const folders = await client.list();
		const lock = await client.getMailboxLock("INBOX");

		try {
			const mailbox = client.mailbox as { exists: number; uidValidity: bigint };
			const summaries = [];

			for await (const message of client.fetch("1:*", { envelope: true, flags: true, size: true, uid: true })) {
				summaries.push(message);
			}

			const second = await client.fetchOne("2", { source: true, bodyStructure: true });
			const headers = await client.fetchOne("2", { headers: ["subject", "to"] });
			const part = await client.download("2", "1");
			const chunks: Buffer[] = [];

			for await (const chunk of part.content!) {
				chunks.push(chunk as Buffer);
			}

			expect(folders.map((folder) => folder.path).sort()).toEqual(["Archive", "Drafts", "INBOX", "Junk", "Sent", "Trash"]);
			expect(folders.find((folder) => folder.path === "Sent")?.specialUse).toBe("\\Sent");
			expect(mailbox.exists).toBe(2);
			expect(summaries.map((message) => message.envelope?.subject)).toEqual(["First", "Second"]);
			expect(summaries.map((message) => message.uid)).toEqual([1, 2]);
			expect(summaries[0]?.envelope?.from?.[0]).toMatchObject({
				name: "Sender",
				address: "sender@outside.example",
			});
			expect(summaries[0]?.flags?.has("\\Seen")).toBe(false);
			expect(second && second.source?.toString()).toContain("Body of the second message");
			expect(second && second.source?.toString()).toContain("Return-Path: <sender@outside.example>");
			expect(second && second.source?.length).toBe(summaries[1]?.size);
			expect(second && second.bodyStructure?.type).toBe("text/plain");
			expect(headers && headers.headers?.toString()).toMatch(/^To: info@example\.com\r\nSubject: Second\r\n\r\n$/u);
			expect(Buffer.concat(chunks).toString()).toBe("Body of the second message\r\n");
		} finally {
			lock.release();
		}

		const junk = await client.status("Junk", { messages: true, unseen: true, uidNext: true });
		expect(junk).toMatchObject({ messages: 1, unseen: 1, uidNext: 2 });
		await client.logout();
	});

	test("keeps flags, searches, and notices new mail while idle", async () => {
		await receive("Alpha", "contains the needle word");
		await receive("Beta", "nothing special");
		const client = await connect();
		const lock = await client.getMailboxLock("INBOX");

		try {
			await client.messageFlagsAdd("1", ["\\Seen", "\\Flagged", "Project"]);
			await client.messageFlagsRemove("1", ["\\Flagged"]);

			expect(await client.search({ seen: true })).toEqual([1]);
			expect(await client.search({ seen: false })).toEqual([2]);
			expect(await client.search({ keyword: "Project" })).toEqual([1]);
			await client.messageFlagsAdd("2", ["slu&AX4-ba", "$label2"]);
			expect([...((await client.fetchOne("2", { flags: true })) || { flags: new Set<string>() }).flags!]).toEqual(["slu&AX4-ba", "$label2"]);
			expect(await client.search({ keyword: "slu&AX4-ba" })).toEqual([2]);
			expect(await client.search({ subject: "beta" })).toEqual([2]);
			expect(await client.search({ body: "needle" })).toEqual([1]);
			expect(await client.search({ from: "outside.example", not: { subject: "Alpha" } })).toEqual([2]);
			expect(await client.search({ or: [{ subject: "Alpha" }, { subject: "Beta" }] })).toEqual([1, 2]);
			expect(await client.search({ since: new Date(Date.now() - 86_400_000) })).toEqual([1, 2]);
			expect(await client.search({ larger: 1_000_000 })).toEqual([]);
			expect(await client.search({ uid: "2:*" }, { uid: true })).toEqual([2]);

			const arrived = new Promise<number>((resolve) => {
				client.once("exists", (event: { count: number }) => resolve(event.count));
			});
			const idle = client.idle();
			await Bun.sleep(50);
			await receive("Gamma");
			expect(await arrived).toBe(3);
			await client.noop();
			await idle.catch(() => undefined);
		} finally {
			lock.release();
		}

		const second = await connect();
		const again = await second.getMailboxLock("INBOX");

		try {
			const first = await second.fetchOne("1", { flags: true });
			expect(first && [...(first.flags ?? [])].sort()).toEqual(["Project", "\\Seen"]);
		} finally {
			again.release();
		}
	});

	test("keeps one consistent view when mail arrives during idle and commands follow at once", async () => {
		await receive("Before");
		const client = await connect();
		const lock = await client.getMailboxLock("INBOX");

		try {
			for (let round = 0; round < 4; round += 1) {
				const idle = client.idle();
				await Promise.all([receive(`During ${round} a`), receive(`During ${round} b`)]);
				await Bun.sleep(90 + round * 15);
				await client.noop();
				await idle.catch(() => undefined);
			}

			await client.noop();
			const uids: number[] = [];

			for await (const message of client.fetch("1:*", { uid: true })) {
				uids.push(message.uid);
			}

			expect(uids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
			expect((client.mailbox as { exists: number }).exists).toBe(9);
		} finally {
			lock.release();
		}
	});

	test("searches message content only within the last year unless dates are given", async () => {
		const client = await connect();
		const mail = (subject: string) => `From: a@example.org\r\nSubject: ${subject}\r\n\r\nneedle text\r\n`;
		await client.append("INBOX", mail("Old invoice"), ["\\Seen"], new Date("2020-05-05T10:00:00Z"));
		await client.append("INBOX", mail("New invoice"), ["\\Seen"]);
		const lock = await client.getMailboxLock("INBOX");

		try {
			expect(await client.search({ subject: "invoice" })).toEqual([2]);
			expect(await client.search({ body: "needle" })).toEqual([2]);
			expect(await client.search({ subject: "invoice", since: new Date("2019-01-01T00:00:00Z") })).toEqual([1, 2]);
			expect(await client.search({ subject: "invoice", before: new Date("2021-01-01T00:00:00Z") })).toEqual([1]);
			expect(await client.search({ seen: true })).toEqual([1, 2]);
			expect(await client.search({ all: true })).toEqual([1, 2]);
		} finally {
			lock.release();
		}
	});

	test("appends, copies, moves and expunges without losing shared content", async () => {
		await receive("Keep me");
		const client = await connect();
		const draft = "From: info@example.com\r\nSubject: Draft\r\n\r\nUnfinished\r\n";
		const appended = await client.append("Drafts", draft, ["\\Draft", "\\Seen"], new Date("2026-10-01T08:00:00Z"));
		await client.mailboxCreate("Projects/2026");
		const lock = await client.getMailboxLock("INBOX");

		try {
			const copied = await client.messageCopy("1", "Projects/2026");
			const moved = await client.messageMove("1", "Archive");

			expect(appended && appended.uid).toBe(1);
			expect(copied && copied.uidMap?.get(1)).toBe(1);
			expect(moved && moved.uidMap?.get(1)).toBe(1);
			expect((client.mailbox as { exists: number }).exists).toBe(0);
		} finally {
			lock.release();
		}

		expect((await client.list()).map((folder) => folder.path)).toContain("Projects/2026");
		expect(await objects.list(account.id)).toHaveLength(2);

		const archive = await client.getMailboxLock("Archive");

		try {
			await client.messageDelete("1");
			expect((client.mailbox as { exists: number }).exists).toBe(0);
		} finally {
			archive.release();
		}

		expect(await objects.list(account.id)).toHaveLength(2);
		const projects = await client.getMailboxLock("Projects/2026");

		try {
			const kept = await client.fetchOne("1", { source: true });
			expect(kept && kept.source?.toString()).toContain("Subject: Keep me");
			await client.messageDelete("1");
		} finally {
			projects.release();
		}

		expect(await objects.list(account.id)).toHaveLength(1);
		const drafts = await client.getMailboxLock("Drafts");

		try {
			const stored = await client.fetchOne("1", { source: true, flags: true, internalDate: true });
			expect(stored && stored.source?.toString()).toBe(draft);
			expect(stored && stored.flags?.has("\\Draft")).toBe(true);
			expect(stored && new Date(stored.internalDate as Date).toISOString()).toBe("2026-10-01T08:00:00.000Z");
		} finally {
			drafts.release();
		}

		await client.mailboxDelete("Projects/2026");
		await expect(client.mailboxDelete("Sent")).rejects.toThrow();
		await expect(client.append("Missing", draft)).rejects.toThrow();
	});

	test("stores appended mail encrypted and enforces storage and size limits", async () => {
		const client = await connect();
		await client.append("Sent", "Subject: Secret\r\n\r\nConfidential IMAP text\r\n");
		const [record] = await objects.list(account.id);
		const stored = JSON.stringify(await new EncryptedMessageStore(blobs).get(account.id, record!.descriptor));

		expect(stored).not.toContain("Confidential IMAP text");
		expect(record!.descriptor.accountId).toBe(`native:${account.id}`);

		const filler = `Subject: Big\r\n\r\n${"x".repeat(110 * 1024)}\r\n`;
		await client.append("Sent", filler);
		const sent = await client.getMailboxLock("Sent");

		try {
			const large = await client.fetchOne("2", { source: true });
			expect(large && large.source?.toString()).toBe(filler);
		} finally {
			sent.release();
		}

		await expect(client.append("Sent", filler)).rejects.toThrow();
		expect(await objects.list(account.id)).toHaveLength(2);

		const tooLarge = await connect();
		await expect(tooLarge.append("Sent", `Subject: Huge\r\n\r\n${"x".repeat(160 * 1024)}\r\n`)).rejects.toThrow();
	});

	test("admits only app passwords of standard mailboxes", async () => {
		const accounts = new AccountRepository(database);
		const zeroAccess = await accounts.create({
			email: "private@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault("client-only master password")).registration,
		});
		const privateSecret = (await appPasswords.create(zeroAccess.id, "Phone")).secret;

		await expect(connect("server authentication password")).rejects.toThrow();
		await expect(connect(privateSecret, "private@example.com")).rejects.toThrow();
		await expect(connect(secret, "private@example.com")).rejects.toThrow();

		const client = await connect();
		await appPasswords.delete(account.id, (await appPasswords.list(account.id))[0]!.id);
		await expect(connect()).rejects.toThrow();
		await client.logout();
	});

	test("closes an open session once its app password is removed or the mailbox is disabled", async () => {
		const removed = await connect();
		await removed.mailboxOpen("INBOX");
		await removed.noop();
		expect(removed.usable).toBe(true);
		await appPasswords.delete(account.id, (await appPasswords.list(account.id))[0]!.id);
		await removed.noop().catch(() => undefined);
		await Bun.sleep(100);
		expect(removed.usable).toBe(false);

		const again = (await appPasswords.create(account.id, "Tablet")).secret;
		const disabled = await connect(again);
		await disabled.mailboxOpen("INBOX");
		await database`UPDATE rabbitmail_account_status SET enabled = ${0} WHERE account_id = ${account.id}`;
		await disabled.noop().catch(() => undefined);
		await Bun.sleep(100);
		expect(disabled.usable).toBe(false);
	});

	describe("raw protocol", () => {
		let socket: TLSSocket;
		let received = "";
		let waiters: Array<() => void> = [];

		async function open() {
			received = "";
			socket = tlsConnect({
				host: "127.0.0.1",
				port: listener.port,
				servername: "mail.example.test",
				rejectUnauthorized: false,
			});
			socket.on("data", (chunk: Buffer) => {
				received += chunk.toString("latin1");
				waiters.splice(0).forEach((resolve) => resolve());
			});
			socket.on("close", () => waiters.splice(0).forEach((resolve) => resolve()));
			socket.on("error", () => undefined);
			await until(/\* OK \[CAPABILITY/u);
		}

		async function until(pattern: RegExp): Promise<string> {
			const deadline = Date.now() + 3000;

			while (!pattern.test(received)) {
				if (Date.now() > deadline || socket.destroyed) {
					throw new Error(`Timed out waiting for ${pattern}. Received: ${received}`);
				}

				await Promise.race([new Promise<void>((resolve) => waiters.push(resolve)), Bun.sleep(100)]);
			}

			const output = received;
			received = "";
			return output;
		}

		async function command(tag: string, text: string): Promise<string> {
			socket.write(`${tag} ${text}\r\n`);
			return until(new RegExp(`(^|\\n)${tag} (OK|NO|BAD)[^\\n]*\\r\\n`, "u"));
		}

		afterEach(() => {
			socket?.destroy();
		});

		test("refuses commands before sign-in and survives malformed input", async () => {
			await open();

			expect(await command("a1", "SELECT INBOX")).toContain("a1 NO Sign in first");
			expect(await command("a2", "FETCH 1 (FLAGS)")).toContain("a2 NO Sign in first");
			expect(await command("a3", "LOGIN ((((")).toContain("a3 BAD");
			expect(await command("a4", 'LOGIN "unterminated')).toContain("a4 BAD");
			expect(await command("a5", "")).toContain("a5 BAD");
			expect(await command("a6", "STARTTLS")).toContain("a6 BAD");
			socket.write("\r\n");
			expect(await until(/\* BAD/u)).toContain("* BAD Command tag is invalid");
			expect(await command("a7", "CAPABILITY")).toContain("AUTH=PLAIN");

			for (const tag of ["b1", "b2"]) {
				expect(await command(tag, "LOGIN info@example.com wrong")).toContain("AUTHENTICATIONFAILED");
			}

			socket.write("b3 LOGIN info@example.com wrong\r\n");
			expect(await until(/\* BYE/u)).toContain("Too many authentication failures");
		});

		test("handles literals, partial fetches, read-only access and bad arguments", async () => {
			await receive("Raw", "0123456789");
			await open();
			const user = "info@example.com";
			socket.write(`c1 LOGIN {${user.length}}\r\n`);
			await until(/\+ Ready/u);
			socket.write(`${user} {${secret.length}+}\r\n${secret}\r\n`);
			expect(await until(/c1 (OK|NO)/u)).toContain("c1 OK");

			expect(await command("c2", "FETCH 1 FLAGS")).toContain("c2 NO Select a mailbox first");
			const examined = await command("c3", "EXAMINE inbox");
			expect(examined).toContain("* 1 EXISTS");
			expect(examined).toContain("[READ-ONLY]");
			expect(await command("c4", "STORE 1 +FLAGS (\\Seen)")).toContain("c4 NO Mailbox is read-only");
			expect(await command("c5", "FETCH 1 BODY[]")).not.toContain("\\Seen");

			const selected = await command("c6", "SELECT INBOX");
			expect(selected).toContain("[UNSEEN 1]");
			expect(selected).toContain("[READ-WRITE]");
			expect(await command("c7", "FETCH 1 (BODY.PEEK[TEXT]<2.5>)")).toContain("* 1 FETCH (BODY[TEXT]<2> {5}\r\n23456)");
			expect(await command("c8", "FETCH 1 (BODY.PEEK[HEADER.FIELDS (Subject)])")).toContain("BODY[HEADER.FIELDS (Subject)] {16}\r\nSubject: Raw\r\n\r\n)");
			expect(await command("c9", "FETCH 1 (UID BODY.PEEK[5])")).toContain("* 1 FETCH (UID 1 BODY[5] NIL)");
			expect(await command("c10", "FETCH 1 BODY[TEXT]")).toContain("* 1 FETCH (BODY[TEXT] {12}\r\n0123456789\r\n FLAGS (\\Seen))");
			expect(await command("c11", "UID FETCH 50:60 FLAGS")).toBe("c11 OK FETCH completed\r\n");
			expect(await command("c12", "UID FETCH 1:* (FLAGS)")).toContain("* 1 FETCH (UID 1 FLAGS (\\Seen))");
			expect(await command("c13", "FETCH 1 BODY[NOPE]")).toContain("c13 BAD");
			expect(await command("c14", "FETCH abc FLAGS")).toContain("c14 BAD");
			expect(await command("c15", "STORE 1 +FLAGS (\\Bogus)")).toContain("c15 BAD");
			expect(await command("c16", "SEARCH NONSENSE")).toContain("c16 BAD");
			expect(await command("c17", "SEARCH OR SEEN")).toContain("c17 BAD");
			expect(await command("c18", 'CREATE "../etc\\\\passwd"')).toContain("c18 NO");
			expect(await command("c19", "FROBNICATE")).toContain("c19 BAD");
			expect(await command("c20", 'LIST "" "%"')).toContain('* LIST (\\HasNoChildren \\Trash) "/" "Trash"');
			expect(await command("c21", 'LIST (SPECIAL-USE) "" "*"')).not.toContain('"INBOX"');
			expect(await command("c22", "STATUS INBOX (MESSAGES UNSEEN UIDNEXT UIDVALIDITY)")).toMatch(
				/\* STATUS "INBOX" \(MESSAGES 1 UNSEEN 0 UIDNEXT 2 UIDVALIDITY \d+\)/u,
			);
			expect(await command("c23", "LOGOUT")).toContain("* BYE");
		});
	});
});
