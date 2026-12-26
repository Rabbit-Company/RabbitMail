import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createStandardVault, createVault, type UnlockedVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { FilterRuleRepository } from "../src/database/filter-rule-repository.ts";
import { HostedMailboxRepository } from "../src/database/hosted-mailbox-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { applyFilterRules, FilterRuleFiler, filteredMessage, parseFilterRules, type FilterRule } from "../src/services/filter-rules.ts";
import { EncryptedInboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";
import { MailSearch, parseSearchQuery } from "../src/services/mail-search.ts";
import { QuotaService } from "../src/services/quota-service.ts";

const allowedOrigin = "https://mail.example.com";

function rule(overrides: Partial<FilterRule> & Pick<FilterRule, "conditions">): FilterRule {
	return {
		id: crypto.randomUUID(),
		name: "Rule",
		enabled: true,
		match: "all",
		stop: false,
		...overrides,
		actions: { folder: null, markRead: false, star: false, trash: false, labels: [], ...overrides.actions },
	};
}

const newsletter = new TextEncoder().encode(
	[
		"From: =?UTF-8?Q?Caf=C3=A9_News?= <news@cafe.example>",
		"To: Info <info@example.com>",
		"Subject: =?UTF-8?B?TmV3cyBmcm9tIHRoZSBjYWbDqQ==?=",
		"List-Id: Cafe updates <updates.cafe.example>",
		"",
		"Weekly news",
		"",
	].join("\r\n"),
);

describe("filter rules", () => {
	test("match decoded headers with each operator", () => {
		const message = filteredMessage(newsletter, "hello@example.com");

		expect(message.subject).toBe("news from the cafe");
		expect(message.from).toContain("cafe news <news@cafe.example>");
		expect(message.to).toContain("hello@example.com");

		const outcome = (conditions: FilterRule["conditions"], match: FilterRule["match"] = "all") =>
			applyFilterRules([rule({ conditions, match, actions: { folder: "News", markRead: false, star: false, trash: false, labels: [] } })], message).folder;

		expect(outcome([{ field: "from", operator: "is", value: "NEWS@cafe.example" }])).toBe("News");
		expect(outcome([{ field: "from", operator: "is", value: "cafe.example" }])).toBeNull();
		expect(outcome([{ field: "subject", operator: "contains", value: "Café" }])).toBe("News");
		expect(outcome([{ field: "list", operator: "contains", value: "updates.cafe.example" }])).toBe("News");
		expect(outcome([{ field: "to", operator: "contains", value: "hello@" }])).toBe("News");
		expect(
			outcome([
				{ field: "subject", operator: "not-contains", value: "news" },
				{ field: "from", operator: "contains", value: "nobody" },
			]),
		).toBeNull();
		expect(
			outcome(
				[
					{ field: "subject", operator: "not-contains", value: "news" },
					{ field: "from", operator: "contains", value: "cafe" },
				],
				"any",
			),
		).toBe("News");
	});

	test("apply rules in order, combine marks and stop when asked", () => {
		const message = filteredMessage(newsletter, "info@example.com");
		const from = [{ field: "from" as const, operator: "contains" as const, value: "cafe" }];

		expect(
			applyFilterRules(
				[
					rule({ conditions: from, actions: { folder: "News", markRead: true, star: false, trash: false, labels: [] } }),
					rule({ conditions: from, actions: { folder: null, markRead: false, star: true, trash: false, labels: [] }, stop: true }),
					rule({ conditions: from, actions: { folder: null, markRead: false, star: false, trash: true, labels: [] } }),
				],
				message,
			),
		).toMatchObject({ folder: "News", flags: ["\\Seen", "\\Flagged"] });
		expect(
			applyFilterRules([rule({ conditions: from, enabled: false, actions: { folder: null, markRead: false, star: false, trash: true, labels: [] } })], message)
				.rules,
		).toEqual([]);
		expect(
			applyFilterRules([rule({ conditions: from, actions: { folder: "News", markRead: false, star: false, trash: true, labels: [] } })], message).folder,
		).toBe("Trash");
		expect(
			applyFilterRules(
				[rule({ conditions: from, actions: { folder: null, markRead: false, star: false, trash: false, labels: ["receipts", "$label2"] } })],
				message,
			).flags,
		).toEqual(["receipts", "$label2"]);
	});

	test("refuse rules that are malformed or do nothing", () => {
		const valid = rule({
			conditions: [{ field: "from", operator: "contains", value: "x" }],
			actions: { folder: "Work/Clients", markRead: false, star: false, trash: false, labels: [] },
		});

		expect(parseFilterRules([valid])).toEqual([valid]);
		expect(() => parseFilterRules([{ ...valid, actions: { ...valid.actions, folder: null } }])).toThrow("does nothing");
		expect(parseFilterRules([{ ...valid, actions: { ...valid.actions, folder: null, labels: ["receipts"] } }])[0]?.actions.labels).toEqual(["receipts"]);
		expect(() => parseFilterRules([{ ...valid, actions: { ...valid.actions, labels: ["$Junk"] } }])).toThrow("up to 10 labels");
		expect(parseFilterRules([{ ...valid, actions: { folder: "News", markRead: false, star: false, trash: false } }])[0]?.actions.labels).toEqual([]);
		expect(() => parseFilterRules([{ ...valid, conditions: [] }])).toThrow("conditions");
		expect(() => parseFilterRules([{ ...valid, conditions: [{ field: "body", operator: "contains", value: "x" }] }])).toThrow("condition");
		expect(() => parseFilterRules([{ ...valid, actions: { ...valid.actions, folder: 'Bad"Name' } }])).toThrow("folder");
		expect(() => parseFilterRules([valid, valid])).toThrow("unique");
		expect(() => parseFilterRules(Array.from({ length: 101 }, () => valid))).toThrow("100");
	});
});

describe("filter rules and search on the server", () => {
	let database: SQL;
	let account: Account;
	let vault: UnlockedVault;
	let store: ImapMailboxStore;
	let objects: VaultObjectRepository;
	let delivery: EncryptedInboundMailDelivery;
	let filterRules: FilterRuleRepository;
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
		const zero = await accounts.create({
			email: "private@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault("private master password")).registration,
		});
		const administrator = await new AdministratorRepository(database).bootstrap();
		const domains = new DomainRepository(database);
		const domain = await domains.create(administrator!.administrator.id, "example.com", {
			maxAccounts: 5,
			storageLimitBytes: 1024 * 1024,
			monthlySendLimit: 100,
		});
		await domains.markVerified(domain.id);
		await database`
      INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
      VALUES (${domain.id}, ${account.id}, ${account.id}, ${new Date().toISOString()})
    `;
		const quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 1024 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		objects = new VaultObjectRepository(database);
		const messages = new EncryptedMessageStore(new MemoryBlobStore());
		store = new ImapMailboxStore(database, objects, messages, quota);
		filterRules = new FilterRuleRepository(database);
		delivery = new EncryptedInboundMailDelivery(new HostedMailboxRepository(database), objects, messages, quota, "mail.example.com", 1024 * 1024);
		delivery.useFiler(new FilterRuleFiler(filterRules, store));
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{ accounts, sessions, vaultKeys, mailboxStore: store, mailSearch: new MailSearch(objects, store, { pageSize: 2, maxHits: 2 }), filterRules },
		);
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
		zeroCookie = `rabbitmail_session=${(await sessions.create(zero.id)).token}`;
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const call = (method: string, path: string, body?: unknown, session = cookie) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { Origin: allowedOrigin, Cookie: session, ...(body !== undefined && { "Content-Type": "application/json" }) },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);

	test("files delivered mail into the folder a rule names, creating it, but never rescues junk", async () => {
		const saved = [
			rule({
				conditions: [{ field: "list", operator: "contains", value: "updates.cafe.example" }],
				actions: { folder: "Newsletters/Cafe", markRead: true, star: false, trash: false, labels: [] },
			}),
		];
		expect((await call("PUT", "/api/v1/filter-rules", { rules: saved })).status).toBe(200);
		expect(((await (await call("GET", "/api/v1/filter-rules")).json()) as { rules: FilterRule[] }).rules).toEqual(saved);
		expect((await call("PUT", "/api/v1/filter-rules", { rules: [{ ...saved[0], name: "" }] })).status).toBe(400);

		const envelope = { sender: "news@cafe.example", recipients: ["info@example.com"], remoteAddress: "203.0.113.5", helo: "mx.cafe.example" };
		await delivery.deliver(envelope, newsletter);
		await delivery.deliver({ ...envelope, junk: true }, new TextEncoder().encode(new TextDecoder().decode(newsletter).replace("Weekly news", "Spammy news")));
		await delivery.deliver(envelope, new TextEncoder().encode("From: friend@outside.example\r\nTo: info@example.com\r\nSubject: Hello\r\n\r\nHi\r\n"));
		await store.sync(account.id, vault);

		expect((await store.mailbox(account.id, "Newsletters/Cafe"))?.name).toBe("Newsletters/Cafe");
		expect((await store.messages(account.id, "Newsletters/Cafe")).map((message) => message.flags)).toEqual([["\\Seen"]]);
		expect(await store.messages(account.id, "Junk")).toHaveLength(1);
		expect(await store.messages(account.id, "INBOX")).toHaveLength(1);
	});

	test("a blocked sender rule sends only that address to Junk", async () => {
		const deliveredJunk: boolean[] = [];
		delivery.useRules({
			afterDelivery: async (mail) => {
				deliveredJunk.push(mail.junk);
			},
		});
		const blocked = rule({
			id: `blocked-sender-${crypto.randomUUID()}`,
			name: "Blocked: news@cafe.example",
			conditions: [{ field: "from", operator: "is", value: "news@cafe.example" }],
			actions: { folder: "Junk", markRead: false, star: false, trash: false, labels: [] },
			stop: true,
		});
		await filterRules.set(account.id, [blocked]);
		const envelope = { sender: "news@cafe.example", recipients: ["info@example.com"], remoteAddress: "203.0.113.5", helo: "mx.cafe.example" };
		await delivery.deliver(envelope, newsletter);
		await delivery.deliver(
			{ ...envelope, sender: "other@cafe.example" },
			new TextEncoder().encode("From: other@cafe.example\r\nTo: info@example.com\r\nSubject: Hello\r\n\r\nHi\r\n"),
		);
		await store.sync(account.id, vault);
		expect(await store.messages(account.id, "Junk")).toHaveLength(1);
		expect(await store.messages(account.id, "INBOX")).toHaveLength(1);
		expect(deliveredJunk).toEqual([true, false]);
	});

	test("searches decoded bodies, headers and attachment names page by page", async () => {
		const add = (raw: string, date: string) => store.append(account.id, account.vaultRegistration, "INBOX", Buffer.from(raw), [], new Date(date));
		await add("From: Ana <ana@example.org>\r\nTo: info@example.com\r\nSubject: Invoice 42\r\n\r\nPlease pay soon\r\n", "2026-12-01T10:00:00Z");
		await add(
			"From: Bob <bob@example.org>\r\nTo: info@example.com\r\nSubject: Plans\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\nVGhlIGdhcmRlbiBwbGFuIGZvciBzcHJpbmcgaXMgcmVhZHk=\r\n",
			"2026-11-01T10:00:00Z",
		);
		await add(
			'From: Ana <ana@example.org>\r\nTo: info@example.com\r\nSubject: Files\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nSee attached\r\n--b\r\nContent-Type: application/pdf; name="garden-layout.pdf"\r\nContent-Disposition: attachment; filename="garden-layout.pdf"\r\n\r\nJVBERg==\r\n--b--\r\n',
			"2026-10-01T10:00:00Z",
		);
		await add("From: Cy <cy@example.org>\r\nTo: info@example.com\r\nSubject: Old garden\r\n\r\nnothing\r\n", "2025-01-01T10:00:00Z");
		const search = async (query: string, offset = 0) =>
			(await (await call("POST", "/api/v1/mailbox/search", { query, offset })).json()) as {
				records: Array<{ id: string }>;
				next: number | null;
				scanned: number;
			};
		const subjects = async (records: Array<{ id: string }>) =>
			Promise.all(records.map(async (record) => (await store.load(account.id, vault, record.id))!.toString().match(/Subject: (.+)/u)![1]));

		const first = await search("garden");
		expect(await subjects(first.records)).toEqual(["Plans", "Files"]);
		expect(first.next).toBe(3);
		const second = await search("garden", first.next!);
		expect(await subjects(second.records)).toEqual(["Old garden"]);
		expect(second.next).toBeNull();

		expect(await subjects((await search("from:ana pay")).records)).toEqual(["Invoice 42"]);
		expect(await subjects((await search('"spring is ready"')).records)).toEqual(["Plans"]);
		expect((await search("subject:garden")).records).toHaveLength(1);
		expect((await call("POST", "/api/v1/mailbox/search", { query: "" })).status).toBe(400);
		expect((await call("POST", "/api/v1/mailbox/search", { query: "garden" }, zeroCookie)).status).toBe(409);
		expect(parseSearchQuery('from:Ána "two words" note:x')).toEqual([
			{ field: "from", text: "ana" },
			{ field: "any", text: "two words" },
			{ field: "any", text: "note:x" },
		]);
	});
});
