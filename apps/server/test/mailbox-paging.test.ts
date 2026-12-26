import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createStandardVault, createVault, encryptVaultObject, type UnlockedVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository, type VaultObjectRecord } from "../src/database/vault-object-repository.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { LabelRepository } from "../src/database/label-repository.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { QuotaService } from "../src/services/quota-service.ts";

const allowedOrigin = "https://mail.example.com";

interface Overview {
	folders: Array<{ name: string; specialUse: string | null; total: number; unread: number }>;
	unindexed: VaultObjectRecord[];
}

interface Page {
	messages: Array<{ id: string; folder: string; flags: string[]; internalDate: string; size: number }>;
	records: VaultObjectRecord[];
	next: string | null;
}

describe("mailbox paging", () => {
	let database: SQL;
	let account: Account;
	let zero: Account;
	let vault: UnlockedVault;
	let store: ImapMailboxStore;
	let objects: VaultObjectRepository;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	let zeroCookie: string;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const sessions = new SessionRepository(database);
		const vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		const standard = await createStandardVault();
		account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: standard.registration,
		});
		await vaultKeys.store(account.id, account.vaultRegistration, standard.vaultKey);
		vault = (await vaultKeys.unlock(account.id))!;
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
		objects = new VaultObjectRepository(database);
		store = new ImapMailboxStore(database, objects, new EncryptedMessageStore(new MemoryBlobStore()), quota);
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{ accounts, sessions, vaultKeys, mailboxStore: store, vaultObjects: objects, labels: new LabelRepository(database) },
		);
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
		zeroCookie = `rabbitmail_session=${(await sessions.create(zero.id)).token}`;
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const get = async <T>(path: string, session = cookie): Promise<{ status: number; body: T }> => {
		const response = await app.handle(new Request(`http://localhost${path}`, { headers: { Origin: allowedOrigin, Cookie: session } }));
		return { status: response.status, body: (await response.json()) as T };
	};

	const send = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
		const response = await app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { Origin: allowedOrigin, Cookie: cookie, "Content-Type": "application/json" },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
		return { status: response.status, body: (await response.json()) as T };
	};

	const add = (folder: string, subject: string, date: string, flags: string[] = []) =>
		store.append(
			account.id,
			account.vaultRegistration,
			folder,
			Buffer.from(`From: a@example.org\r\nSubject: ${subject}\r\n\r\nbody\r\n`),
			flags,
			new Date(date),
		);

	test("counts every folder and pages through one folder newest first", async () => {
		for (let day = 1; day <= 5; day += 1) {
			await add("INBOX", `Inbox ${day}`, `2026-11-0${day}T10:00:00Z`, day % 2 === 0 ? ["\\Seen"] : []);
		}

		await store.createMailbox(account.id, "Projects/Updates");
		await add("Projects/Updates", "Project", "2026-11-03T09:00:00Z", ["\\Seen", "\\Flagged"]);
		await add("INBOX", "Last year", "2025-06-01T10:00:00Z");

		const overview = await get<Overview>("/api/v1/mailbox/overview?since=2026-01-01T00:00:00.000Z");
		expect(overview.status).toBe(200);
		expect(overview.body.folders.find((folder) => folder.name === "INBOX")).toEqual({ name: "INBOX", specialUse: null, total: 5, unread: 3 });
		expect(overview.body.folders.find((folder) => folder.name === "Projects/Updates")).toMatchObject({ total: 1, unread: 0 });
		expect(overview.body.folders.find((folder) => folder.name === "Trash")).toMatchObject({ total: 0, unread: 0 });
		expect(overview.body.unindexed).toEqual([]);

		const first = await get<Page>("/api/v1/mailbox/page?folder=INBOX&limit=2&since=2026-01-01T00:00:00.000Z");
		expect(first.body.messages.map((message) => message.internalDate.slice(0, 10))).toEqual(["2026-11-05", "2026-11-04"]);
		expect(first.body.records.map((record) => record.id)).toEqual(first.body.messages.map((message) => message.id));
		expect(first.body.messages[1]!.flags).toEqual(["\\Seen"]);

		const second = await get<Page>(`/api/v1/mailbox/page?folder=INBOX&limit=2&since=2026-01-01T00:00:00.000Z&before=${encodeURIComponent(first.body.next!)}`);
		const third = await get<Page>(`/api/v1/mailbox/page?folder=INBOX&limit=2&since=2026-01-01T00:00:00.000Z&before=${encodeURIComponent(second.body.next!)}`);
		expect(second.body.messages.map((message) => message.internalDate.slice(0, 10))).toEqual(["2026-11-03", "2026-11-02"]);
		expect(third.body.messages.map((message) => message.internalDate.slice(0, 10))).toEqual(["2026-11-01"]);
		expect(third.body.next).toBeNull();

		const everything = await get<Page>("/api/v1/mailbox/page?folder=inbox&limit=200");
		expect(everything.body.messages).toHaveLength(6);
		expect((await get<Page>("/api/v1/mailbox/page?folder=Projects/Updates&limit=10")).body.messages[0]!.flags).toEqual(["\\Seen", "\\Flagged"]);
	});

	test("keeps labels as IMAP keywords and lists them across folders", async () => {
		interface Label {
			keyword: string;
			name: string;
			color: string;
			saved: boolean;
			total: number;
			unread: number;
		}

		const created = await send<{ label: Omit<Label, "saved" | "total" | "unread"> }>("POST", "/api/v1/labels", { name: "Služba", color: "#2f6fec" });
		expect(created.status).toBe(201);
		expect(created.body.label).toEqual({ keyword: "slu&AX4-ba", name: "Služba", color: "#2f6fec" });
		expect((await send("POST", "/api/v1/labels", { name: "služba", color: "#2f6fec" })).status).toBe(409);
		expect((await send("POST", "/api/v1/labels", { name: "$Junk" })).status).toBe(400);
		expect((await send("POST", "/api/v1/labels", { name: "Bad", color: "red" })).status).toBe(400);

		await add("INBOX", "Labelled", "2026-11-02T10:00:00Z", ["slu&AX4-ba"]);
		await add("Archive", "Archived", "2026-11-01T10:00:00Z", ["\\Seen", "slu&AX4-ba", "$label1"]);
		await add("Trash", "Thrown away", "2026-11-03T10:00:00Z", ["slu&AX4-ba"]);
		await add("INBOX", "Plain", "2026-11-04T10:00:00Z", ["$Forwarded"]);

		const overview = await get<Overview & { labels: Label[] }>("/api/v1/mailbox/overview");
		expect(overview.body.labels).toEqual([
			{ keyword: "slu&AX4-ba", name: "Služba", color: "#2f6fec", saved: true, total: 2, unread: 1 },
			{ keyword: "$label1", name: "Important", color: "#d93f3f", saved: false, total: 1, unread: 0 },
		]);

		const page = await get<Page>(`/api/v1/mailbox/page?label=${encodeURIComponent("slu&AX4-ba")}&limit=10`);
		expect(page.status).toBe(200);
		expect(page.body.messages.map((message) => message.folder)).toEqual(["INBOX", "Archive"]);
		expect((await get<Page>("/api/v1/mailbox/page?label=%24Seen&limit=10")).status).toBe(400);

		const renamed = await send<{ label: Omit<Label, "saved" | "total" | "unread"> }>("PUT", `/api/v1/labels/${encodeURIComponent("$label1")}`, {
			name: "Urgent",
			color: "#d93f3f",
		});
		expect(renamed.body.label).toEqual({ keyword: "$label1", name: "Urgent", color: "#d93f3f" });

		const removed = await send<{ messages: number }>("DELETE", `/api/v1/labels/${encodeURIComponent("slu&AX4-ba")}`);
		expect(removed.body.messages).toBe(3);
		expect((await get<Page>("/api/v1/mailbox/page?folder=Archive&limit=10")).body.messages[0]!.flags).toEqual(["\\Seen", "$label1"]);
		expect((await get<{ labels: Label[] }>("/api/v1/labels")).body.labels.map((label) => label.name)).toEqual(["Urgent"]);
		expect((await send("DELETE", "/api/v1/labels/missing")).status).toBe(404);
	});

	test("lists and counts starred mail across folders except Trash and Junk", async () => {
		await add("INBOX", "Starred unread", "2026-11-04T10:00:00Z", ["\\Flagged"]);
		await add("Archive", "Starred read", "2026-11-03T10:00:00Z", ["\\Seen", "\\Flagged"]);
		await add("Trash", "Starred thrown away", "2026-11-02T10:00:00Z", ["\\Flagged"]);
		await add("Junk", "Starred junk", "2026-11-02T09:00:00Z", ["\\Flagged"]);
		await add("INBOX", "Not starred", "2026-11-01T10:00:00Z", []);

		const overview = await get<Overview & { starred: { total: number; unread: number } }>("/api/v1/mailbox/overview");
		expect(overview.body.starred).toEqual({ total: 2, unread: 1 });
		expect((await get<{ starred: { total: number } }>("/api/v1/mailbox/overview?since=2026-11-04T00:00:00.000Z")).body.starred.total).toBe(1);

		const first = await get<Page>("/api/v1/mailbox/page?view=starred&limit=1");
		expect(first.status).toBe(200);
		expect(first.body.messages.map((message) => message.folder)).toEqual(["INBOX"]);
		const second = await get<Page>(`/api/v1/mailbox/page?view=starred&limit=1&before=${encodeURIComponent(first.body.next!)}`);
		expect(second.body.messages.map((message) => message.folder)).toEqual(["Archive"]);
		expect(second.body.next).toBeNull();
		expect((await get<Page>("/api/v1/mailbox/page?view=unread&limit=10")).status).toBe(400);
	});

	test("keeps pages stable when messages share an arrival time", async () => {
		for (let index = 0; index < 5; index += 1) {
			await add("INBOX", `Same ${index}`, "2026-11-01T10:00:00Z");
		}

		const seen = new Set<string>();
		let cursor: string | null = null;

		do {
			const page: { body: Page } = await get<Page>(`/api/v1/mailbox/page?folder=INBOX&limit=2${cursor ? `&before=${encodeURIComponent(cursor)}` : ""}`);
			page.body.messages.forEach((message) => seen.add(message.id));
			cursor = page.body.next;
		} while (cursor);

		expect(seen.size).toBe(5);
	});

	test("hands a zero-access client the messages it still has to file", async () => {
		const registration = zero.vaultRegistration;
		const record = await objects.save(
			zero.id,
			await encryptVaultObject(
				registration,
				{ accountId: `native:${zero.id}`, objectId: "message-one", purpose: "message" },
				new TextEncoder().encode("sealed"),
			),
		);

		const overview = await get<Overview>("/api/v1/mailbox/overview", zeroCookie);
		expect(overview.body.unindexed.map((item) => item.id)).toEqual([record.id]);
		expect(overview.body.folders.find((folder) => folder.name === "INBOX")).toMatchObject({ total: 0 });
	});

	test("refuses bad requests and signed-out callers", async () => {
		expect((await get("/api/v1/mailbox/page?limit=2")).status).toBe(400);
		expect((await get("/api/v1/mailbox/page?folder=INBOX&limit=201")).status).toBe(400);
		expect((await get("/api/v1/mailbox/page?folder=INBOX&before=nonsense")).status).toBe(400);
		expect((await get("/api/v1/mailbox/overview?since=yesterday")).status).toBe(400);
		expect((await get("/api/v1/mailbox/overview", "rabbitmail_session=wrong")).status).toBe(401);
		expect(vault.keyId).toBe(account.vaultRegistration.keyId);
	});
});
