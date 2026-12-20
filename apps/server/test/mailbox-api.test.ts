import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createStandardVault, createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { HostedMailboxRepository } from "../src/database/hosted-mailbox-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { EncryptedInboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";
import { QuotaService } from "../src/services/quota-service.ts";

const allowedOrigin = "https://mail.example.com";

interface MailboxState {
	folders: Array<{ name: string; specialUse: string | null }>;
	messages: Array<{
		id: string;
		folder: string;
		flags: string[];
		internalDate: string;
		size: number;
	}>;
	unindexed: string[];
}

describe("mailbox state API", () => {
	let database: SQL;
	let standard: Account;
	let zeroAccess: Account;
	let sessions: SessionRepository;
	let objects: VaultObjectRepository;
	let delivery: EncryptedInboundMailDelivery;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		sessions = new SessionRepository(database);
		const standardVault = await createStandardVault();
		standard = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: standardVault.registration,
		});
		await vaultKeys.store(standard.id, standard.vaultRegistration, standardVault.vaultKey);
		zeroAccess = await accounts.create({
			email: "private@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault("client-only master password")).registration,
		});
		const administrator = await new AdministratorRepository(database).bootstrap();
		const domains = new DomainRepository(database);
		const domain = await domains.create(administrator!.administrator.id, "example.com");
		await domains.markVerified(domain.id);

		for (const account of [standard, zeroAccess]) {
			await database`
        INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
        VALUES (${domain.id}, ${account.id}, ${account.id}, ${new Date().toISOString()})
      `;
		}

		const quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 4 * 1024 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		objects = new VaultObjectRepository(database);
		const messages = new EncryptedMessageStore(new MemoryBlobStore());
		delivery = new EncryptedInboundMailDelivery(new HostedMailboxRepository(database), objects, messages, quota, "mail.example.com", 1024 * 1024);
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				vaultKeys,
				vaultObjects: objects,
				encryptedMessages: messages,
				mailboxStore: new ImapMailboxStore(database, objects, messages, quota),
				mailboxStorageUsage: (accountId) => quota.storageUsage(accountId),
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	async function receive(recipient: string, subject: string, junk = false) {
		await delivery.deliver(
			{
				sender: "sender@outside.example",
				recipients: [recipient],
				remoteAddress: "203.0.113.50",
				helo: "mx.outside.example",
				junk,
			},
			new TextEncoder().encode(`Subject: ${subject}\r\n\r\n${crypto.randomUUID()}\r\n`),
		);
	}

	async function cookieFor(account: Account) {
		return `rabbitmail_session=${(await sessions.create(account.id)).token}`;
	}

	function call(method: string, path: string, cookie: string, body?: unknown, origin = allowedOrigin) {
		return app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: {
					Origin: origin,
					Cookie: cookie,
					...(body !== undefined && { "Content-Type": "application/json" }),
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	}

	async function state(cookie: string): Promise<MailboxState> {
		return (await call("GET", "/api/v1/mailbox", cookie)).json() as Promise<MailboxState>;
	}

	test("indexes a standard mailbox on the server and applies changes", async () => {
		await receive("info@example.com", "First");
		await receive("info@example.com", "Spam", true);
		const cookie = await cookieFor(standard);
		const initial = await state(cookie);
		const inbox = initial.messages.find((message) => message.folder === "INBOX")!;
		const junk = initial.messages.find((message) => message.folder === "Junk")!;

		expect(initial.folders.map((folder) => folder.name)).toEqual(["INBOX", "Drafts", "Sent", "Archive", "Junk", "Trash"]);
		expect(initial.unindexed).toEqual([]);
		expect(initial.messages).toHaveLength(2);
		expect(inbox.flags).toEqual([]);

		expect(
			(
				await call("POST", "/api/v1/mailbox/flags", cookie, {
					ids: [inbox.id],
					add: ["\\Seen", "\\flagged"],
					remove: [],
				})
			).status,
		).toBe(200);
		expect(
			(
				await call("POST", "/api/v1/mailbox/flags", cookie, {
					ids: [inbox.id],
					add: [],
					remove: ["\\Flagged"],
				})
			).status,
		).toBe(200);
		expect(
			(
				await call("POST", "/api/v1/mailbox/move", cookie, {
					ids: [inbox.id],
					folder: "Archive",
				})
			).status,
		).toBe(200);
		expect(
			(
				await call("POST", "/api/v1/mailbox/move", cookie, {
					ids: [junk.id],
					folder: "inbox",
				})
			).status,
		).toBe(200);

		const changed = await state(cookie);
		expect(changed.messages.find((message) => message.id === inbox.id)).toMatchObject({
			folder: "Archive",
			flags: ["\\Seen"],
		});
		expect(changed.messages.find((message) => message.id === junk.id)?.folder).toBe("INBOX");

		expect((await call("POST", "/api/v1/mailbox/delete", cookie, { ids: [inbox.id] })).status).toBe(200);
		expect((await state(cookie)).messages.map((message) => message.id)).toEqual([junk.id]);
		expect((await objects.list(standard.id)).map((record) => record.id)).toEqual([junk.id]);
	});

	test("empties only the signed-in mailbox Trash and updates shared storage usage", async () => {
		await receive("info@example.com", "Delete me");
		await receive("info@example.com", "Keep me");
		await receive("private@example.com", "Other mailbox");
		const cookie = await cookieFor(standard);
		const initial = await state(cookie);
		const removedId = initial.messages[0]!.id;
		const keptId = initial.messages[1]!.id;
		const before = (await (await call("GET", "/api/v1/mailbox/storage", cookie)).json()) as { usedBytes: number; remainingBytes: number; scope: string };

		expect((await call("POST", "/api/v1/mailbox/move", cookie, { ids: [removedId], folder: "Trash" })).status).toBe(200);
		expect(await (await call("POST", "/api/v1/mailbox/empty-trash", cookie)).json()).toEqual({ deleted: 1 });
		expect((await state(cookie)).messages.map((message) => message.id)).toEqual([keptId]);
		expect((await objects.list(standard.id)).map((record) => record.id)).toEqual([keptId]);
		expect(await objects.list(zeroAccess.id)).toHaveLength(1);
		const after = (await (await call("GET", "/api/v1/mailbox/storage", cookie)).json()) as { usedBytes: number; remainingBytes: number; scope: string };
		expect(after.scope).toBe("shared");
		expect(after.usedBytes).toBeLessThan(before.usedBytes);
		expect(after.remainingBytes).toBeGreaterThan(before.remainingBytes);
	});

	test("lets a zero-access client report what the server cannot read", async () => {
		await receive("private@example.com", "Sealed");
		const cookie = await cookieFor(zeroAccess);
		const initial = await state(cookie);
		const [id] = initial.unindexed;

		expect(initial.messages).toEqual([]);
		expect(initial.unindexed).toHaveLength(1);
		expect(
			(
				await call("POST", "/api/v1/mailbox/index", cookie, {
					messages: [
						{
							id,
							folder: "INBOX",
							flags: [],
							internalDate: "2026-10-06T10:00:00.000Z",
							size: 120,
						},
					],
				})
			).status,
		).toBe(200);
		expect(
			(
				await call("POST", "/api/v1/mailbox/index", cookie, {
					messages: [{ id, folder: "Trash", flags: [], internalDate: "2026-10-06T10:00:00.000Z", size: 1 }],
				})
			).status,
		).toBe(200);

		const indexed = await state(cookie);
		expect(indexed.unindexed).toEqual([]);
		expect(indexed.messages).toEqual([
			{
				id: id!,
				folder: "INBOX",
				flags: [],
				internalDate: "2026-10-06T10:00:00.000Z",
				size: 120,
			},
		]);
	});

	test("lists only mail inside the requested dates, using the reported message date", async () => {
		await receive("private@example.com", "Old");
		await receive("private@example.com", "Recent");
		const cookie = await cookieFor(zeroAccess);
		const [oldId, recentId] = (await state(cookie)).unindexed;
		const recentDate = new Date().toISOString();

		await call("POST", "/api/v1/mailbox/index", cookie, {
			messages: [
				{ id: oldId, folder: "INBOX", flags: [], internalDate: "2020-03-01T10:00:00.000Z", size: 10 },
				{ id: recentId, folder: "INBOX", flags: [], internalDate: recentDate, size: 10 },
			],
		});
		const list = async (query: string) => {
			const response = await call("GET", `/api/v1/vault/objects${query}`, cookie);
			return {
				status: response.status,
				ids: ((await response.json()) as { records?: Array<{ id: string }> }).records?.map((record) => record.id),
			};
		};
		const mailbox = async (query: string) =>
			((await (await call("GET", `/api/v1/mailbox${query}`, cookie)).json()) as MailboxState).messages.map((message) => message.id);

		expect((await list("")).ids).toEqual([recentId!, oldId!]);
		expect((await list("?since=2025-01-01T00:00:00.000Z")).ids).toEqual([recentId!]);
		expect((await list("?until=2021-01-01T00:00:00.000Z")).ids).toEqual([oldId!]);
		expect((await list("?since=2020-01-01&until=2020-12-31")).ids).toEqual([oldId!]);
		expect((await list("?since=2021-01-01&until=2022-01-01")).ids).toEqual([]);
		expect((await list("?since=not-a-date")).status).toBe(400);
		expect((await list("?since=2022-01-01&until=2021-01-01")).status).toBe(400);
		expect(await mailbox("?since=2025-01-01T00:00:00.000Z")).toEqual([recentId!]);
		expect(await mailbox("?until=2021-01-01T00:00:00.000Z")).toEqual([oldId!]);
		expect((await call("GET", "/api/v1/mailbox?since=%27%20OR%201=1", cookie)).status).toBe(400);
	});

	test("keeps mailboxes separate and rejects malformed changes", async () => {
		await receive("info@example.com", "Mine");
		const owner = await cookieFor(standard);
		const other = await cookieFor(zeroAccess);
		const [message] = (await state(owner)).messages;
		const id = message!.id;

		expect((await call("POST", "/api/v1/mailbox/delete", other, { ids: [id] })).status).toBe(200);
		expect((await call("POST", "/api/v1/mailbox/move", other, { ids: [id], folder: "Trash" })).status).toBe(200);
		expect(
			(
				await call("POST", "/api/v1/mailbox/index", other, {
					messages: [{ id, folder: "INBOX", flags: [], internalDate: "2026-10-06T10:00:00.000Z", size: 1 }],
				})
			).status,
		).toBe(200);
		expect((await state(other)).messages).toEqual([]);
		expect((await state(owner)).messages).toMatchObject([{ id, folder: "INBOX" }]);

		expect((await call("GET", "/api/v1/mailbox", "")).status).toBe(401);
		expect((await call("POST", "/api/v1/mailbox/delete", owner, { ids: [id] }, "https://evil.example")).status).toBe(403);
		expect((await call("POST", "/api/v1/mailbox/delete", owner, { ids: [] })).status).toBe(400);
		expect((await call("POST", "/api/v1/mailbox/delete", owner, { ids: ["../../etc"] })).status).toBe(400);
		expect((await call("POST", "/api/v1/mailbox/move", owner, { ids: [id], folder: "Nowhere" })).status).toBe(400);
		expect(
			(
				await call("POST", "/api/v1/mailbox/flags", owner, {
					ids: [id],
					add: ["\\Seen\r\nX"],
					remove: [],
				})
			).status,
		).toBe(400);
		expect((await call("POST", "/api/v1/mailbox/flags", owner, { ids: [id], add: ["\\Seen"] })).status).toBe(400);
		expect((await state(owner)).messages).toMatchObject([{ id, folder: "INBOX", flags: [] }]);
	});

	test("limits sign-in attempts far more tightly than mailbox reads", async () => {
		const cookie = await cookieFor(standard);
		const statuses = new Set<number>();

		for (let attempt = 0; attempt < 150; attempt += 1) {
			statuses.add((await call("GET", "/api/v1/mailbox", cookie)).status);
		}

		const logins: number[] = [];

		for (let attempt = 0; attempt < 12; attempt += 1) {
			logins.push(
				(
					await call("POST", "/api/v1/auth/login", "", {
						email: "nobody@example.com",
						authenticationPassword: "wrong password value",
					})
				).status,
			);
		}

		expect([...statuses]).toEqual([200]);
		expect(logins.slice(0, 10).every((status) => status === 401)).toBe(true);
		expect(logins.slice(10)).toEqual([429, 429]);
	}, 30_000);
});
