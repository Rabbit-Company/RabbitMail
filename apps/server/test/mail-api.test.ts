import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createStandardVault, createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { ApiKeyRepository } from "../src/database/api-key-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { QuotaService } from "../src/services/quota-service.ts";

interface Listed {
	id: string;
	folder: string;
	read: boolean;
	starred: boolean;
	labels: string[];
	subject: string;
	from: { name: string; address: string } | null;
	attachments: Array<{ filename: string; size: number }>;
}

const multipart = [
	"From: Ana Novak <ana@example.org>",
	"To: info@example.com",
	"Subject: Invoice 42",
	"Message-ID: <invoice-42@example.org>",
	"MIME-Version: 1.0",
	'Content-Type: multipart/mixed; boundary="b"',
	"",
	"--b",
	"Content-Type: text/plain; charset=utf-8",
	"",
	"Please find the invoice attached.",
	"--b",
	'Content-Type: text/csv; name="invoice.csv"',
	'Content-Disposition: attachment; filename="invoice.csv"',
	"",
	"item,price",
	"--b--",
	"",
].join("\r\n");

describe("mail API", () => {
	let database: SQL;
	let account: Account;
	let zero: Account;
	let store: ImapMailboxStore;
	let keys: ApiKeyRepository;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		const standard = await createStandardVault();
		account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: standard.registration,
		});
		await vaultKeys.store(account.id, account.vaultRegistration, standard.vaultKey);
		zero = await accounts.create({
			email: "private@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault("private master password")).registration,
		});
		const quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 10 * 1024 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		const objects = new VaultObjectRepository(database);
		store = new ImapMailboxStore(database, objects, new EncryptedMessageStore(new MemoryBlobStore()), quota);
		keys = new ApiKeyRepository(database);
		app = createServerApp(
			{ allowedOrigins: ["https://mail.example.com"] },
			{ accounts, sessions: new SessionRepository(database), vaultKeys, mailboxStore: store, vaultObjects: objects, apiKeys: keys },
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const call = async <T>(key: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: T; response: Response }> => {
		const response = await app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { Authorization: `Bearer ${key}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
		const type = response.headers.get("content-type") ?? "";
		return { status: response.status, body: (type.includes("json") ? await response.json() : await response.text()) as T, response };
	};

	const add = (folder: string, raw: string, date: string, flags: string[] = []) =>
		store.append(account.id, account.vaultRegistration, folder, Buffer.from(raw), flags, new Date(date));

	test("lists folders and messages, opens a message and downloads its parts", async () => {
		const key = (await keys.create(account.id, "Reader", ["mail:read"])).secret;
		const invoice = await add("INBOX", multipart, "2026-11-04T10:00:00Z", ["\\Flagged"]);
		await add("INBOX", "From: b@example.org\r\nSubject: Older\r\n\r\nhello\r\n", "2026-11-03T10:00:00Z", ["\\Seen"]);
		await add("Archive", "From: c@example.org\r\nSubject: Filed\r\n\r\nfiled\r\n", "2026-11-02T10:00:00Z", ["\\Seen", "$label1"]);

		const folders = await call<{ folders: Array<{ name: string; total: number; unread: number }>; starred: { total: number } }>(
			key,
			"GET",
			"/api/v1/mail/folders",
		);
		expect(folders.status).toBe(200);
		expect(folders.body.folders.find((folder) => folder.name === "INBOX")).toMatchObject({ total: 2, unread: 1 });
		expect(folders.body.starred.total).toBe(1);

		const first = await call<{ messages: Listed[]; next: string | null }>(key, "GET", "/api/v1/mail/messages?limit=1");
		expect(first.body.messages).toHaveLength(1);
		expect(first.body.messages[0]).toMatchObject({ id: invoice.recordId, folder: "INBOX", read: false, starred: true, subject: "Invoice 42" });
		expect(first.body.messages[0]!.from).toEqual({ name: "Ana Novak", address: "ana@example.org" });
		expect(first.body.messages[0]!.attachments).toEqual([{ filename: "invoice.csv", size: 10 }]);
		const second = await call<{ messages: Listed[]; next: string | null }>(
			key,
			"GET",
			`/api/v1/mail/messages?limit=1&before=${encodeURIComponent(first.body.next!)}`,
		);
		expect(second.body.messages.map((message) => message.subject)).toEqual(["Older"]);
		expect(second.body.next).toBeNull();

		const starred = await call<{ messages: Listed[] }>(key, "GET", "/api/v1/mail/messages?starred=true");
		expect(starred.body.messages.map((message) => message.subject)).toEqual(["Invoice 42"]);
		const labelled = await call<{ messages: Listed[] }>(key, "GET", "/api/v1/mail/messages?label=%24label1");
		expect(labelled.body.messages.map((message) => message.folder)).toEqual(["Archive"]);
		expect((await call(key, "GET", "/api/v1/mail/messages?label=%5CSeen")).status).toBe(400);
		expect((await call(key, "GET", "/api/v1/mail/messages?limit=101")).status).toBe(400);

		const opened = await call<{ message: { text: string; messageId: string; attachments: Array<{ index: number; filename: string; contentType: string }> } }>(
			key,
			"GET",
			`/api/v1/mail/messages/${invoice.recordId}`,
		);
		expect(opened.status).toBe(200);
		expect(opened.body.message.text.trim()).toBe("Please find the invoice attached.");
		expect(opened.body.message.messageId).toBe("<invoice-42@example.org>");
		expect(opened.body.message.attachments).toMatchObject([{ index: 0, filename: "invoice.csv", contentType: "text/csv" }]);

		const attachment = await call<string>(key, "GET", `/api/v1/mail/messages/${invoice.recordId}/attachments/0`);
		expect(attachment.status).toBe(200);
		expect(attachment.body.trim()).toBe("item,price");
		expect(attachment.response.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''invoice.csv");
		expect(attachment.response.headers.get("content-security-policy")).toContain("sandbox");
		expect((await call(key, "GET", `/api/v1/mail/messages/${invoice.recordId}/attachments/1`)).status).toBe(404);

		const raw = await call<string>(key, "GET", `/api/v1/mail/messages/${invoice.recordId}/raw`);
		expect(raw.response.headers.get("content-type")).toBe("message/rfc822");
		expect(raw.body).toContain("Subject: Invoice 42");
		expect((await call(key, "GET", `/api/v1/mail/messages/${"a".repeat(43)}`)).status).toBe(404);
	});

	test("changes and deletes messages only with mail:write", async () => {
		const reader = (await keys.create(account.id, "Reader", ["mail:read"])).secret;
		const writer = (await keys.create(account.id, "Filer", ["mail:write"])).secret;
		const added = await add("INBOX", "From: b@example.org\r\nSubject: File me\r\n\r\nhello\r\n", "2026-11-03T10:00:00Z");
		const path = `/api/v1/mail/messages/${added.recordId}`;

		const refused = await call<{ error: string }>(reader, "PATCH", path, { read: true });
		expect(refused.status).toBe(403);
		expect(refused.body.error).toBe("This API key cannot change mail");
		expect((await call(writer, "GET", path)).status).toBe(403);

		const changed = await call<{ message: Listed }>(writer, "PATCH", path, { read: true, starred: true, folder: "Archive", addLabels: ["$label2"] });
		expect(changed.status).toBe(200);
		expect(changed.body.message).toMatchObject({ folder: "Archive", read: true, starred: true, labels: ["$label2"] });
		expect((await call(writer, "PATCH", path, { folder: "Nowhere" })).status).toBe(400);
		expect((await call(writer, "PATCH", path, { addLabels: ["\\Deleted"] })).status).toBe(400);
		expect((await call(writer, "PATCH", path, { unknown: true })).status).toBe(400);

		expect((await call<{ result: string }>(writer, "DELETE", path)).body.result).toBe("trash");
		expect((await store.recordEntries(account.id, added.recordId)).map((entry) => entry.mailbox)).toEqual(["Trash"]);
		expect((await call<{ result: string }>(writer, "DELETE", path)).body.result).toBe("deleted");
		expect(await store.recordEntries(account.id, added.recordId)).toEqual([]);
	});

	test("changes and deletes many messages at once", async () => {
		const reader = (await keys.create(account.id, "Reader", ["mail:read"])).secret;
		const writer = (await keys.create(account.id, "Filer", ["mail:write"])).secret;
		const first = await add("INBOX", "From: b@example.org\r\nSubject: One\r\n\r\nhello\r\n", "2026-11-03T10:00:00Z");
		const second = await add("INBOX", "From: b@example.org\r\nSubject: Two\r\n\r\nhello\r\n", "2026-11-03T11:00:00Z");
		const binned = await add("Trash", "From: b@example.org\r\nSubject: Old\r\n\r\nhello\r\n", "2026-11-03T12:00:00Z");
		const missing = "A".repeat(43);
		const ids = [first.recordId, second.recordId, missing];

		expect((await call(reader, "PATCH", "/api/v1/mail/messages", { ids, read: true })).status).toBe(403);
		expect((await call(writer, "PATCH", "/api/v1/mail/messages", { ids })).status).toBe(400);
		expect((await call(writer, "PATCH", "/api/v1/mail/messages", { ids: [], read: true })).status).toBe(400);
		expect((await call(writer, "PATCH", "/api/v1/mail/messages", { ids: Array.from({ length: 501 }, () => missing), read: true })).status).toBe(400);
		expect((await call(writer, "PATCH", "/api/v1/mail/messages", { ids, folder: "Nowhere" })).status).toBe(400);

		const changed = await call<{ updated: string[]; missing: string[] }>(writer, "PATCH", "/api/v1/mail/messages", { ids, read: true, folder: "Archive" });
		expect(changed.status).toBe(200);
		expect(changed.body.updated.sort()).toEqual([first.recordId, second.recordId].sort());
		expect(changed.body.missing).toEqual([missing]);
		for (const id of [first.recordId, second.recordId]) {
			expect((await store.recordEntries(account.id, id)).map((entry) => [entry.mailbox, entry.flags.includes("\\Seen")])).toEqual([["Archive", true]]);
		}

		const removed = await call<{ trash: string[]; deleted: string[]; missing: string[] }>(writer, "POST", "/api/v1/mail/messages/delete", {
			ids: [first.recordId, binned.recordId, missing],
		});
		expect(removed.body).toEqual({ trash: [first.recordId], deleted: [binned.recordId], missing: [missing] });
		expect((await store.recordEntries(account.id, first.recordId)).map((entry) => entry.mailbox)).toEqual(["Trash"]);
		expect(await store.recordEntries(account.id, binned.recordId)).toEqual([]);
		expect((await call(writer, "POST", "/api/v1/mail/messages/delete", { ids: [first.recordId], read: true })).status).toBe(400);
	});

	test("refuses zero-access mailboxes and keys that expired, came from elsewhere or lack the scope", async () => {
		const zeroKey = (await keys.create(zero.id, "Reader", ["mail:read"])).secret;
		const refused = await call<{ error: string }>(zeroKey, "GET", "/api/v1/mail/folders");
		expect(refused.status).toBe(403);
		expect(refused.body.error).toContain("zero-access");

		const expired = (await keys.create(account.id, "Old", ["mail:read"], { expiresInDays: 7 }, new Date("2020-01-01T00:00:00Z"))).secret;
		const expiredReply = await call<{ error: string }>(expired, "GET", "/api/v1/mail/folders");
		expect(expiredReply.status).toBe(401);
		expect(expiredReply.body.error).toBe("This API key has expired");

		const pinned = (await keys.create(account.id, "Office", ["mail:read"], { allowedAddresses: ["203.0.113.7"] })).secret;
		const pinnedReply = await call<{ error: string }>(pinned, "GET", "/api/v1/mail/folders");
		expect(pinnedReply.status).toBe(403);
		expect(pinnedReply.body.error).toBe("This API key cannot be used from this address");

		const sender = (await keys.create(account.id, "Sender", ["send"])).secret;
		expect((await call<{ error: string }>(sender, "GET", "/api/v1/mail/folders")).body.error).toBe("This API key cannot read mail");
		expect((await call(sender, "GET", "/api/v1/mail/folders")).status).toBe(403);

		const listed = await keys.list(account.id, new Date("2026-12-26T00:00:00Z"));
		expect(listed.find((key) => key.label === "Old")).toMatchObject({ expired: true, expiresAt: "2020-01-08T00:00:00.000Z" });
		expect(listed.find((key) => key.label === "Office")).toMatchObject({ allowedAddresses: ["203.0.113.7"], expired: false });
		expect(listed.find((key) => key.label === "Sender")!.expiresAt).not.toBeNull();
		await expect(keys.create(account.id, "Bad", ["send"], { expiresInDays: 3 })).rejects.toThrow("Choose an expiry");
		await expect(keys.create(account.id, "Bad", ["send"], { allowedAddresses: ["not an address"] })).rejects.toThrow("is not an IP address");
		expect((await keys.create(account.id, "Forever", ["send"], { expiresInDays: null })).expiresAt).toBeNull();
	});
});
