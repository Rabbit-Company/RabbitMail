import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { ImapFlow } from "imapflow";
import { join } from "node:path";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createStandardVault, createVault, unlockVault } from "@rabbitmail/vault";
import { CredentialCipher } from "../src/auth/credential-cipher.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AppPasswordRepository } from "../src/database/app-password-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { ImapImportRepository } from "../src/database/imap-import-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { StandardMailboxAccess, startImapListener } from "../src/imap/listener.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { createServerApp } from "../src/app.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { connectImap, ImapImporter, importableFlags, targetFolder, type SourceConnector } from "../src/services/imap-importer.ts";
import { QuotaService } from "../src/services/quota-service.ts";

const settings = { host: "127.0.0.1", port: 0, security: "tls" as const, username: "old@example.com" };

function message(subject: string, extra = ""): Buffer {
	return Buffer.from(
		`From: Old Friend <friend@example.org>\r\nTo: old@example.com\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@example.org>\r\nDate: Mon, 01 Jun 2020 10:00:00 +0000\r\n\r\n${subject} body${extra}\r\n`,
	);
}

describe("folder mapping", () => {
	test("maps special folders and keeps the rest of the tree", () => {
		expect(targetFolder({ path: "INBOX", delimiter: ".", specialUse: "\\Inbox", selectable: true })).toBe("INBOX");
		expect(targetFolder({ path: "INBOX.Sent", delimiter: ".", specialUse: "\\Sent", selectable: true })).toBe("Sent");
		expect(targetFolder({ path: "Sent Items", delimiter: "/", specialUse: null, selectable: true })).toBe("Sent");
		expect(targetFolder({ path: "Deleted Messages", delimiter: "/", specialUse: null, selectable: true })).toBe("Trash");
		expect(targetFolder({ path: "INBOX.Spam", delimiter: ".", specialUse: null, selectable: true })).toBe("Junk");
		expect(targetFolder({ path: "INBOX.Work.Projects", delimiter: ".", specialUse: null, selectable: true })).toBe("Work/Projects");
		expect(targetFolder({ path: "Clients/Acme", delimiter: "/", specialUse: null, selectable: true })).toBe("Clients/Acme");
		expect(targetFolder({ path: 'Odd"Name*', delimiter: "/", specialUse: null, selectable: true })).toBe("Odd_Name_");
	});

	test("keeps only flags the mailbox can store", () => {
		expect(importableFlags(["\\Seen", "\\Recent", "\\flagged", "$Forwarded", "NonJunk", "bad flag", "\\Custom"])).toEqual([
			"\\Seen",
			"\\Flagged",
			"$Forwarded",
			"NonJunk",
		]);
	});
});

describe("IMAP import", () => {
	let database: SQL;
	let target: Account;
	let source: Account;
	let store: ImapMailboxStore;
	let imports: ImapImportRepository;
	let importer: ImapImporter;
	let listener: Awaited<ReturnType<typeof startImapListener>>;
	let password: string;
	let cipher: CredentialCipher;
	const clients: ImapFlow[] = [];

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		const appPasswords = new AppPasswordRepository(database);
		const standard = await createStandardVault();
		source = await accounts.create({
			email: "old@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: standard.registration,
		});
		await vaultKeys.store(source.id, source.vaultRegistration, standard.vaultKey);
		target = await accounts.create({
			email: "new@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault("target master password")).registration,
		});
		const quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 20 * 1024 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		const objects = new VaultObjectRepository(database);
		store = new ImapMailboxStore(database, objects, new EncryptedMessageStore(new MemoryBlobStore()), quota);
		const tls = {
			cert: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text(),
			key: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text(),
		};
		listener = await startImapListener(new StandardMailboxAccess(appPasswords, vaultKeys, accounts), store, {
			hostname: "127.0.0.1",
			port: 0,
			maxMessageBytes: 1024 * 1024,
			tls: () => tls,
			idlePollMs: 100,
		});
		password = (await appPasswords.create(source.id, "Import")).secret;
		cipher = new CredentialCipher(crypto.getRandomValues(new Uint8Array(32)));
		imports = new ImapImportRepository(database);
		importer = new ImapImporter({
			repository: imports,
			store,
			connect: connectImap(true, { rejectUnauthorized: false }),
			findAccount: (accountId) => accounts.findById(accountId),
			password: async (accountId, importId, secret) => (await cipher.decrypt(accountId, `import:${importId}`, secret)).imapPassword,
			maxMessageBytes: () => 64 * 1024,
		});
	});

	afterEach(async () => {
		for (const client of clients.splice(0)) {
			client.close();
		}

		listener.stop(true);
		await database.close({ timeout: 0 });
	});

	async function sourceClient() {
		const client = new ImapFlow({
			host: "127.0.0.1",
			port: listener.port,
			secure: true,
			auth: { user: "old@example.com", pass: password },
			tls: { rejectUnauthorized: false },
			logger: false,
		});
		client.on("error", () => undefined);
		clients.push(client);
		await client.connect();
		return client;
	}

	async function setUp(includeJunk = false) {
		const id = crypto.randomUUID();
		await imports.create(
			target.id,
			id,
			{ ...settings, port: listener.port },
			await cipher.encrypt(target.id, `import:${id}`, { imapPassword: password, smtpPassword: password }),
			{
				keepSyncing: false,
				includeJunk,
			},
		);
		return id;
	}

	async function targetMessages(folder: string) {
		return store.messages(target.id, folder);
	}

	test("copies every folder with flags and dates, skipping what it cannot keep", async () => {
		const client = await sourceClient();
		await client.mailboxCreate("Work");
		await client.mailboxCreate("Work/Projects");
		await client.append("INBOX", message("Unread hello"), []);
		await client.append("INBOX", message("Read hello"), ["\\Seen"]);
		await client.append("INBOX", message("Already deleted"), ["\\Seen", "\\Deleted"]);
		await client.append("INBOX", message("Too big", "x".repeat(80 * 1024)), []);
		await client.append("Sent", message("My reply"), ["\\Seen", "\\Answered"], new Date("2020-06-02T08:00:00Z"));
		await client.append("Work/Projects", message("Plan"), ["\\Flagged"]);
		await client.append("Junk", message("Spam"), []);
		await client.append("Trash", message("Old"), ["\\Seen"]);
		await setUp();

		await importer.start(target.id);
		const progress = importer.progress(target.id)!;

		expect(progress).toMatchObject({ phase: "finished", error: null, imported: 4, skipped: 2 });
		expect((await targetMessages("INBOX")).map((entry) => entry.flags)).toEqual([[], ["\\Seen"]]);
		expect(await targetMessages("Sent")).toHaveLength(1);
		expect((await targetMessages("Sent"))[0]).toMatchObject({ flags: ["\\Seen", "\\Answered"], internalDate: "2020-06-02T08:00:00.000Z" });
		expect((await targetMessages("Work/Projects"))[0]!.flags).toEqual(["\\Flagged"]);
		expect(await targetMessages("Junk")).toHaveLength(0);
		expect(await targetMessages("Trash")).toHaveLength(0);
		expect((await imports.get(target.id))!.lastStatus).toBe("done");

		const vault = await unlockVault(target.vaultRegistration, "target master password");
		const stored = await store.load(target.id, vault, (await targetMessages("Work/Projects"))[0]!.recordId);
		expect(stored!.toString()).toContain("Subject: Plan");
	});

	test("runs again without duplicates, picking up new mail and flag changes", async () => {
		const client = await sourceClient();
		await client.append("INBOX", message("First"), []);
		await client.append("INBOX", message("Second"), []);
		await setUp();
		await importer.start(target.id);
		expect(importer.progress(target.id)).toMatchObject({ imported: 2 });

		await importer.start(target.id);
		expect(importer.progress(target.id)).toMatchObject({ imported: 0, skipped: 0, flagsUpdated: 0 });

		const lock = await client.getMailboxLock("INBOX");

		try {
			await client.messageFlagsAdd("1:*", ["\\Seen"]);
		} finally {
			lock.release();
		}

		await store.changeFlags(target.id, [(await targetMessages("INBOX"))[0]!.recordId], ["\\Flagged"], []);
		await client.append("INBOX", message("Third"), []);
		await importer.start(target.id);

		expect(importer.progress(target.id)).toMatchObject({ imported: 1, flagsUpdated: 2 });
		expect((await targetMessages("INBOX")).map((entry) => entry.flags)).toEqual([["\\Flagged", "\\Seen"], ["\\Seen"], []]);
	});

	test("skips copies of messages it already imported and can include junk later", async () => {
		const client = await sourceClient();
		const raw = message("Copied");
		await client.append("INBOX", raw, []);
		await client.append("Archive", raw, []);
		await client.append("Junk", message("Spam"), []);
		await setUp();
		await importer.start(target.id);

		expect(importer.progress(target.id)).toMatchObject({ imported: 1, skipped: 1 });

		await imports.setOptions(target.id, { includeJunk: true });
		await importer.start(target.id);

		expect(importer.progress(target.id)).toMatchObject({ imported: 1 });
		expect(await targetMessages("Junk")).toHaveLength(1);
	});

	test("reports a wrong password without importing anything", async () => {
		await setUp();
		const id = (await imports.get(target.id))!.id;
		await database`UPDATE rabbitmail_imap_imports SET secret = ${await cipher.encrypt(target.id, `import:${id}`, { imapPassword: "wrong", smtpPassword: "wrong" })}`;
		await importer.start(target.id);

		expect(importer.progress(target.id)!.error).toBeTruthy();
		expect((await imports.get(target.id))!.lastStatus).toBe("failed");
	});
});

describe("IMAP import API", () => {
	const allowedOrigin = "https://mail.example.com";
	let database: SQL;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	let connector: SourceConnector;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const sessions = new SessionRepository(database);
		const quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 1024 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		const store = new ImapMailboxStore(database, new VaultObjectRepository(database), new EncryptedMessageStore(new MemoryBlobStore()), quota);
		const imports = new ImapImportRepository(database);
		const cipher = new CredentialCipher(crypto.getRandomValues(new Uint8Array(32)));
		connector = async () => ({
			folders: async () => [{ path: "INBOX", delimiter: "/", specialUse: null, selectable: true }],
			open: async () => ({ uidValidity: "1", uidNext: 1, exists: 0 }),
			messages: async () => [],
			download: async () => null,
			close: async () => undefined,
		});
		const importer = new ImapImporter({
			repository: imports,
			store,
			connect: (...args) => connector(...args),
			findAccount: (accountId) => accounts.findById(accountId),
			password: async (accountId, importId, secret) => (await cipher.decrypt(accountId, `import:${importId}`, secret)).imapPassword,
			maxMessageBytes: () => 1024 * 1024,
		});
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				imapImports: imports,
				imapImporter: importer,
				sealImportPassword: (accountId, importId, password) =>
					cipher.encrypt(accountId, `import:${importId}`, { imapPassword: password, smtpPassword: password }),
			},
		);
		const account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createStandardVault()).registration,
		});
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
		app.handle(
			new Request(`http://localhost/api/v1/import${path}`, {
				method,
				headers: { Origin: allowedOrigin, Cookie: cookie, ...(body !== undefined && { "Content-Type": "application/json" }), ...headers },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	const start = {
		server: { host: "imap.example.org", port: 993, security: "tls", username: "me@example.org" },
		password: "secret",
		keepSyncing: true,
		includeJunk: false,
	};

	test("starts an import and never returns the password", async () => {
		const response = await call("POST", "", start);
		const text = await response.text();

		expect(response.status).toBe(202);
		expect(text).not.toContain("secret");
		expect(JSON.parse(text).import).toMatchObject({ host: "imap.example.org", username: "me@example.org", keepSyncing: true, includeJunk: false });

		await Bun.sleep(20);
		const state = (await (await call("GET", "")).json()) as { import: { lastStatus: string }; folders: unknown[] };
		expect(state.import.lastStatus).toBe("done");
		expect(state.folders).toHaveLength(1);
	});

	test("explains connection problems and rejects bad input", async () => {
		connector = async () => {
			throw Object.assign(new Error("Authentication failed"), { authenticationFailed: true });
		};

		expect(await (await call("POST", "", start)).json()).toEqual({
			error: "The IMAP server refused the username or password. Gmail, Outlook and other accounts with two-step verification need an app password.",
		});
		expect((await call("POST", "", { ...start, password: "" })).status).toBe(400);
		expect((await call("POST", "", { ...start, server: { ...start.server, security: "none" } })).status).toBe(400);
		expect((await call("POST", "/run")).status).toBe(404);
	});

	test("changes options and forgets the server", async () => {
		await call("POST", "", start);
		await Bun.sleep(20);

		expect(((await (await call("PUT", "", { keepSyncing: false })).json()) as { import: { keepSyncing: boolean } }).import.keepSyncing).toBe(false);
		expect((await call("PUT", "", { other: true })).status).toBe(400);
		expect(((await (await call("DELETE", "")).json()) as { import: unknown }).import).toBeNull();
	});

	test("requires a signed in user from an allowed origin", async () => {
		expect((await call("POST", "", start, { Origin: "https://evil.example" })).status).toBe(403);
		cookie = "";
		expect((await call("GET", "")).status).toBe(401);
	});
});
