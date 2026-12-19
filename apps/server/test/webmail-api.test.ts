import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { decodeMailSummary, encodeMailSummary, type EncryptedVaultObject } from "@rabbitmail/protocol";
import { createStandardVault, createVault, decryptVaultObject, encryptVaultObject, unlockVault, unlockVaultWithKey } from "@rabbitmail/vault";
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
import { SignatureRepository } from "../src/database/signature-repository.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { EncryptedInboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";
import { QuotaService } from "../src/services/quota-service.ts";

const allowedOrigin = "https://mail.example.com";

interface MailboxState {
	messages: Array<{ id: string; folder: string; flags: string[] }>;
	unindexed: string[];
}

describe("webmail API", () => {
	let database: SQL;
	let standard: Account;
	let zeroAccess: Account;
	let sessions: SessionRepository;
	let objects: VaultObjectRepository;
	let delivery: EncryptedInboundMailDelivery;
	let app: ReturnType<typeof createServerApp>;
	let standardKey: string;
	let mailboxStore: ImapMailboxStore;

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
		standardKey = standardVault.vaultKey;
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
		mailboxStore = new ImapMailboxStore(database, objects, messages, quota);
		delivery = new EncryptedInboundMailDelivery(new HostedMailboxRepository(database), objects, messages, quota, "mail.example.com", 1024 * 1024);
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				vaultKeys,
				vaultObjects: objects,
				encryptedMessages: messages,
				mailboxStore,
				signatures: new SignatureRepository(database),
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

	async function summaries(cookie: string, ids: string[]): Promise<Record<string, EncryptedVaultObject | null>> {
		const response = await call("POST", "/api/v1/vault/summaries", cookie, { ids });
		expect(response.status).toBe(200);
		return ((await response.json()) as { summaries: Record<string, EncryptedVaultObject | null> }).summaries;
	}

	test("stores an encrypted summary with every delivered message, for both mailbox types", async () => {
		await receive("info@example.com", "Standard hello");
		await receive("private@example.com", "Private hello");
		const standardRecord = (await objects.list(standard.id))[0]!;
		const privateRecord = (await objects.list(zeroAccess.id))[0]!;
		const standardSummary = (await summaries(await cookieFor(standard), [standardRecord.id]))[standardRecord.id]!;
		const privateSummary = (await summaries(await cookieFor(zeroAccess), [privateRecord.id, standardRecord.id]))[privateRecord.id]!;
		const standardVault = await unlockVaultWithKey(standard.vaultRegistration, standardKey);
		const privateVault = await unlockVault(zeroAccess.vaultRegistration, "client-only master password");

		expect(standardSummary.descriptor).toEqual({ ...standardRecord.descriptor, purpose: "summary" });
		expect(decodeMailSummary(await decryptVaultObject(standardVault, standardSummary))).toMatchObject({
			subject: "Standard hello",
			from: null,
			mailbox: "INBOX",
			flags: [],
		});
		expect(decodeMailSummary(await decryptVaultObject(privateVault, privateSummary)).subject).toBe("Private hello");
		expect(await summaries(await cookieFor(zeroAccess), [standardRecord.id])).toEqual({});
	});

	test("lets the client add a missing summary but never a foreign or second one", async () => {
		await receive("private@example.com", "Old mail");
		const record = (await objects.list(zeroAccess.id))[0]!;
		await database`UPDATE rabbitmail_vault_objects SET summary = NULL`;
		const cookie = await cookieFor(zeroAccess);
		const summary = {
			version: 1 as const,
			from: null,
			to: [],
			cc: [],
			bcc: [],
			replyTo: null,
			subject: "From the client",
			date: null,
			preview: "",
			messageId: null,
			inReplyTo: null,
			references: [],
			attachments: [],
			encrypted: false,
			source: "local" as const,
			mailbox: "INBOX",
			flags: [],
			internalDate: null,
			rawSize: 10,
		};
		const encrypt = (descriptor: typeof record.descriptor, registration = zeroAccess.vaultRegistration) =>
			encryptVaultObject(registration, descriptor, encodeMailSummary(summary));
		const put = async (value: unknown, id = record.id) => (await call("PUT", `/api/v1/vault/objects/${id}/summary`, cookie, { summary: value })).status;

		expect((await summaries(cookie, [record.id]))[record.id]).toBeNull();
		expect(await put(await encrypt({ ...record.descriptor, objectId: "other", purpose: "summary" }))).toBe(400);
		expect(await put(await encrypt({ ...record.descriptor, purpose: "message" }))).toBe(400);
		expect(await put(await encrypt({ ...record.descriptor, purpose: "summary" }, standard.vaultRegistration))).toBe(400);
		expect(await put(await encrypt({ ...record.descriptor, purpose: "summary" }), "A".repeat(43))).toBe(404);
		expect(await put(await encrypt({ ...record.descriptor, purpose: "summary" }))).toBe(204);

		summary.subject = "Second attempt";
		expect(await put(await encrypt({ ...record.descriptor, purpose: "summary" }))).toBe(204);

		const vault = await unlockVault(zeroAccess.vaultRegistration, "client-only master password");
		const stored = (await summaries(cookie, [record.id]))[record.id]!;
		expect(decodeMailSummary(await decryptVaultObject(vault, stored)).subject).toBe("From the client");
		expect(
			(await call("POST", "/api/v1/vault/objects", cookie, { object: await encrypt({ ...record.descriptor, objectId: "loose", purpose: "summary" }) })).status,
		).toBe(400);
	});

	test("saves drafts to the Drafts folder, keeps Bcc and replaces the previous version", async () => {
		await receive("info@example.com", "Keep me");
		const cookie = await cookieFor(standard);
		const inbox = (await state(cookie)).messages[0]!;
		const draft = {
			to: ["friend@remote.example"],
			bcc: ["hidden@remote.example"],
			subject: "",
			text: "First version",
			html: "<p>First <b>version</b></p>",
		};
		const save = async (body: unknown) => {
			const response = await call("POST", "/api/v1/mail/drafts", cookie, body);
			return { status: response.status, body: (await response.json()) as { draft?: { id: string } } };
		};

		const first = await save(draft);
		expect(first.status).toBe(200);
		const firstId = first.body.draft!.id;
		expect((await state(cookie)).messages.find((message) => message.id === firstId)).toMatchObject({ folder: "Drafts", flags: ["\\Draft", "\\Seen"] });

		const vault = await unlockVaultWithKey(standard.vaultRegistration, standardKey);
		const raw = new TextDecoder().decode((await mailboxStore.load(standard.id, vault, firstId))!);
		expect(raw).toContain("Bcc: hidden@remote.example");
		expect(raw).toContain("text/html");

		const second = await save({ ...draft, draftId: firstId, text: "Second version" });
		const secondId = second.body.draft!.id;
		const drafts = (await state(cookie)).messages.filter((message) => message.folder === "Drafts");
		expect(drafts.map((message) => message.id)).toEqual([secondId]);

		expect((await save({ ...draft, draftId: inbox.id })).status).toBe(200);
		expect((await state(cookie)).messages.some((message) => message.id === inbox.id)).toBe(true);

		expect((await save({ ...draft, to: ["not an address"] })).status).toBe(400);
		expect((await save({ ...draft, draftId: "../../etc" })).status).toBe(400);
		expect((await save({ to: [], subject: "", text: "" })).status).toBe(200);
	});

	test("stores one signature per account", async () => {
		const cookie = await cookieFor(standard);
		const signature = async () => ((await (await call("GET", "/api/v1/settings/signature", cookie)).json()) as { signature: string }).signature;

		expect(await signature()).toBe("");
		expect((await call("PUT", "/api/v1/settings/signature", cookie, { signature: "<b>Info</b>" })).status).toBe(200);
		expect(await signature()).toBe("<b>Info</b>");
		expect(((await (await call("GET", "/api/v1/settings/signature", await cookieFor(zeroAccess))).json()) as { signature: string }).signature).toBe("");
		expect((await call("PUT", "/api/v1/settings/signature", cookie, { signature: "x".repeat(20_001) })).status).toBe(200);
		expect((await call("PUT", "/api/v1/settings/signature", cookie, { signature: "x".repeat(256_001) })).status).toBe(400);
		expect((await call("PUT", "/api/v1/settings/signature", cookie, { signature: "" })).status).toBe(200);
		expect(await signature()).toBe("");
	});
});
