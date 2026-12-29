import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryBlobStore, type BlobWriter } from "@rabbitmail/storage";
import { createStandardVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { AppPasswordRepository } from "../src/database/app-password-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { HostedMailboxRepository } from "../src/database/hosted-mailbox-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { MailboxRepository } from "../src/database/mailbox-repository.ts";
import { MailUsageRepository } from "../src/database/mail-usage-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { OutboundQueueRepository } from "../src/database/outbound-queue-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { AccountRemoval } from "../src/services/account-removal.ts";
import { DeliveryTrackingRepository } from "../src/database/delivery-tracking-repository.ts";
import { SuppressionRepository } from "../src/database/suppression-repository.ts";
import { DeliveryTracking } from "../src/services/delivery-tracking.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { EncryptedInboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";
import { QuotaService } from "../src/services/quota-service.ts";

const allowedOrigin = "https://mail.example.com";
const PASSWORD = "server authentication password";

class CountingBlobStore extends MemoryBlobStore {
	keys = new Set<string>();

	override async put(key: string, value: Uint8Array): Promise<void> {
		this.keys.add(key);
		await super.put(key, value);
	}

	override async writer(key: string): Promise<BlobWriter> {
		const writer = await super.writer(key);
		return {
			...writer,
			commit: async () => {
				await writer.commit();
				this.keys.add(key);
			},
		};
	}

	override async delete(key: string): Promise<void> {
		this.keys.delete(key);
		await super.delete(key);
	}
}

describe("account management", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let appPasswords: AppPasswordRepository;
	let blobs: CountingBlobStore;
	let account: Account;
	let other: Account;
	let delivery: EncryptedInboundMailDelivery;
	let mailboxStore: ImapMailboxStore;
	let vaultKeys: VaultKeyRepository;
	let adminCookie: string;
	let domainId: string;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		appPasswords = new AppPasswordRepository(database);
		vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		const administrators = new AdministratorRepository(database);
		const administratorSessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		adminCookie = `rabbitmail_admin_session=${(await administratorSessions.create(bootstrap!.administrator.id)).token}`;
		const domains = new DomainRepository(database);
		const domain = await domains.create(bootstrap!.administrator.id, "example.com");
		await domains.markVerified(domain.id);
		domainId = domain.id;

		const create = async (email: string) => {
			const vault = await createStandardVault();
			const created = await accounts.create({
				email,
				authenticationPassword: PASSWORD,
				vaultRegistration: vault.registration,
			});
			await vaultKeys.store(created.id, created.vaultRegistration, vault.vaultKey);
			await database`
        INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
        VALUES (${domain.id}, ${created.id}, ${created.id}, ${new Date().toISOString()})
      `;
			return created;
		};

		account = await create("info@example.com");
		other = await create("team@example.com");
		const serverSettings = new ServerSettingsRepository(database);
		const quota = new QuotaService(database, serverSettings, {
			defaultStorageLimitBytes: 4 * 1024 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		const objects = new VaultObjectRepository(database);
		blobs = new CountingBlobStore();
		const messages = new EncryptedMessageStore(blobs);
		mailboxStore = new ImapMailboxStore(database, objects, messages, quota);
		delivery = new EncryptedInboundMailDelivery(
			new HostedMailboxRepository(database),
			objects,
			messages,
			quota,
			"mail.example.com",
			1024 * 1024,
			new MailUsageRepository(database),
		);
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				vaultKeys,
				appPasswords,
				mailboxStore,
				accountRemoval: new AccountRemoval(accounts, sessions, objects, messages, new OutboundQueueRepository(database), blobs),
				admin: new AdminRepository(database),
				mailboxes: new MailboxRepository(database),
				domains,
				domainDns: { verifyOwnership: async () => true },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions,
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32)))),
				serverSettings,
				domainAccess: new DomainAccessRepository(database),
				licenses: new LicenseRepository(database),
				domainSetups: new DomainSetupRepository(database),
				deliveryTracking: new DeliveryTracking(new DeliveryTrackingRepository(database), undefined, new SuppressionRepository(database)),
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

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

	async function cookieFor(target: Account) {
		return `rabbitmail_session=${(await sessions.create(target.id)).token}`;
	}

	async function receive(recipient: string) {
		await delivery.deliver(
			{
				sender: "sender@outside.example",
				recipients: [recipient],
				remoteAddress: "203.0.113.60",
				helo: "mx.outside.example",
			},
			new TextEncoder().encode(`Subject: Hello\r\n\r\n${crypto.randomUUID()}\r\n`),
		);
	}

	async function rows(table: string, column: string, id: string): Promise<number> {
		const result = (await database.unsafe(`SELECT COUNT(*) AS amount FROM ${table} WHERE ${column} = ?`, [id])) as Array<{ amount: number }>;
		return Number(result[0]?.amount ?? 0);
	}

	test("changes the password, signs other sessions out and keeps the new one", async () => {
		const cookie = await cookieFor(account);
		const elsewhere = await cookieFor(account);
		const next = "a brand new account password";

		expect(
			(
				await call("PUT", "/api/v1/auth/password", cookie, {
					currentPassword: "wrong password value",
					newPassword: next,
				})
			).status,
		).toBe(403);
		expect(
			(
				await call("PUT", "/api/v1/auth/password", cookie, {
					currentPassword: PASSWORD,
					newPassword: "short",
				})
			).status,
		).toBe(400);
		expect(
			(
				await call(
					"PUT",
					"/api/v1/auth/password",
					cookie,
					{
						currentPassword: PASSWORD,
						newPassword: next,
					},
					"https://evil.example",
				)
			).status,
		).toBe(403);
		expect(await accounts.authenticate("info@example.com", PASSWORD)).not.toBeNull();

		const changed = await call("PUT", "/api/v1/auth/password", cookie, {
			currentPassword: PASSWORD,
			newPassword: next,
		});
		const fresh = changed.headers.get("set-cookie")?.split(";", 1)[0] ?? "";

		expect(changed.status).toBe(200);
		expect((await call("GET", "/api/v1/auth/me", cookie)).status).toBe(401);
		expect((await call("GET", "/api/v1/auth/me", elsewhere)).status).toBe(401);
		expect((await call("GET", "/api/v1/auth/me", fresh)).status).toBe(200);
		expect(await accounts.authenticate("info@example.com", PASSWORD)).toBeNull();
		expect(await accounts.authenticate("info@example.com", next)).not.toBeNull();
		expect(await accounts.authenticate("team@example.com", PASSWORD)).not.toBeNull();
	});

	test("deletes an account with its mail, keys and index but nothing else", async () => {
		await receive("info@example.com");
		await receive("info@example.com");
		await receive("team@example.com");
		await appPasswords.create(account.id, "Phone");
		await mailboxStore.sync(account.id, (await vaultKeys.unlock(account.id))!);
		await mailboxStore.sync(other.id, (await vaultKeys.unlock(other.id))!);
		const cookie = await cookieFor(account);

		expect(blobs.keys.size).toBe(3);
		expect(await rows("rabbitmail_imap_messages", "account_id", account.id)).toBe(2);
		expect((await call("DELETE", "/api/v1/auth/account", cookie, { password: "wrong password value" })).status).toBe(403);
		expect(await accounts.findById(account.id)).not.toBeNull();
		expect((await call("DELETE", "/api/v1/auth/account", cookie, { password: PASSWORD })).status).toBe(200);

		expect(await accounts.findById(account.id)).toBeNull();
		expect((await call("GET", "/api/v1/auth/me", cookie)).status).toBe(401);
		expect(blobs.keys.size).toBe(1);

		for (const [table, column] of [
			["rabbitmail_vault_objects", "owner_id"],
			["rabbitmail_imap_messages", "account_id"],
			["rabbitmail_imap_mailboxes", "account_id"],
			["rabbitmail_account_vault_keys", "account_id"],
			["rabbitmail_app_passwords", "account_id"],
			["rabbitmail_sessions", "account_id"],
			["rabbitmail_account_status", "account_id"],
			["rabbitmail_domain_accounts", "account_id"],
		] as const) {
			expect(await rows(table, column, account.id)).toBe(0);
		}

		expect(await rows("rabbitmail_vault_objects", "owner_id", other.id)).toBe(1);
		expect(await rows("rabbitmail_imap_messages", "account_id", other.id)).toBe(1);
		expect(await delivery.acceptsRecipient("info@example.com")).toBe(false);
		expect(await delivery.acceptsRecipient("team@example.com")).toBe(true);
	});

	test("lets the administrator suspend, reset and delete accounts", async () => {
		const cookie = await cookieFor(account);
		const path = `/api/v1/admin/mailboxes/${account.id}`;
		const listed = async () =>
			(
				(await (await call("GET", "/api/v1/admin/mailboxes", adminCookie)).json()) as {
					mailboxes: Array<{ id: string; enabled: boolean }>;
				}
			).mailboxes;

		expect((await call("PUT", `${path}/status`, cookie, { enabled: false })).status).toBe(401);
		expect((await call("DELETE", path, "")).status).toBe(401);
		expect((await call("PUT", `${path}/status`, adminCookie, { enabled: false }, "https://evil.example")).status).toBe(403);
		expect((await call("PUT", `${path}/status`, adminCookie, { enabled: "no" })).status).toBe(400);
		expect((await call("DELETE", "/api/v1/admin/mailboxes/missing", adminCookie)).status).toBe(404);

		expect((await call("PUT", `${path}/status`, adminCookie, { enabled: false })).status).toBe(200);
		expect((await listed()).find((entry) => entry.id === account.id)?.enabled).toBe(false);
		expect((await call("GET", "/api/v1/auth/me", cookie)).status).toBe(401);
		expect(await accounts.authenticate("info@example.com", PASSWORD)).toBeNull();
		expect(await delivery.acceptsRecipient("info@example.com")).toBe(false);

		expect((await call("PUT", `${path}/status`, adminCookie, { enabled: true })).status).toBe(200);
		const reset = await call("POST", `${path}/password`, adminCookie);
		const { password } = (await reset.json()) as { password: string };

		expect(reset.status).toBe(200);
		expect(password.length).toBeGreaterThanOrEqual(20);
		expect(await accounts.authenticate("info@example.com", PASSWORD)).toBeNull();
		expect(await accounts.authenticate("info@example.com", password)).not.toBeNull();

		expect((await call("DELETE", path, adminCookie)).status).toBe(204);
		expect(await accounts.findById(account.id)).toBeNull();
		expect((await listed()).map((entry) => entry.id)).toEqual([other.id]);
	});

	test("creates a working standard mailbox with its own limits", async () => {
		const limits = { storageLimitBytes: 5_000_000, monthlySendLimit: 40, hourlySendLimit: 5 };
		const create = (email: string, extra: Record<string, unknown> = {}) =>
			call("POST", "/api/v1/admin/mailboxes", adminCookie, {
				email,
				mode: "standard",
				password: "new mailbox password",
				limits,
				...extra,
			});
		const created = await create("New@Example.com");
		const { mailbox } = (await created.json()) as { mailbox: { id: string; email: string } };

		expect(created.status).toBe(201);
		expect(mailbox.email).toBe("new@example.com");
		expect((await create("new@example.com")).status).toBe(409);
		expect((await create("someone@elsewhere.example")).status).toBe(400);
		expect(
			(
				await create("bad@example.com", {
					limits: { ...limits, hourlySendLimit: -1 },
				})
			).status,
		).toBe(400);
		expect(await accounts.authenticate("new@example.com", "new mailbox password")).not.toBeNull();
		expect(await delivery.acceptsRecipient("new@example.com")).toBe(true);

		await receive("new@example.com");
		await receive("new@example.com");

		const listed = (await (await call("GET", "/api/v1/admin/mailboxes", adminCookie)).json()) as {
			mailboxes: Array<{
				id: string;
				mode: string;
				domainName: string | null;
				limits: typeof limits;
				receivedThisMonth: number;
			}>;
		};
		const entry = listed.mailboxes.find((candidate) => candidate.id === mailbox.id);

		expect(entry).toEqual(
			expect.objectContaining({
				mode: "standard",
				domainName: "example.com",
				limits,
				receivedThisMonth: 2,
			}),
		);

		const today = new Date().toISOString().slice(0, 10);
		const activity = async (query: string) =>
			(
				(await (await call("GET", `/api/v1/admin/activity?${query}`, adminCookie)).json()) as {
					activity: Array<{ day: string; received: number; junk: number; sent: number }>;
				}
			).activity;

		const mailboxActivity = await activity(`scope=mailbox&id=${mailbox.id}&days=7`);
		expect(mailboxActivity).toHaveLength(7);
		expect(mailboxActivity.at(-1)).toEqual({ day: today, received: 2, junk: 0, sent: 0 });
		expect((await activity(`scope=domain&id=${domainId}&days=30`)).at(-1)?.received).toBe(2);
		expect((await activity("scope=server&days=90")).at(-1)?.received).toBe(2);
		expect((await call("GET", "/api/v1/admin/activity?days=12", adminCookie)).status).toBe(400);

		const unlimited = { storageLimitBytes: null, monthlySendLimit: null, hourlySendLimit: null };
		expect((await call("PUT", `/api/v1/admin/mailboxes/${mailbox.id}/limits`, adminCookie, unlimited)).status).toBe(200);
		const relisted = (await (await call("GET", "/api/v1/admin/mailboxes", adminCookie)).json()) as {
			mailboxes: Array<{ id: string; limits: typeof unlimited }>;
		};
		expect(relisted.mailboxes.find((candidate) => candidate.id === mailbox.id)?.limits).toEqual(unlimited);

		const page = async (query: string) =>
			(await (await call("GET", `/api/v1/admin/mailboxes${query}`, adminCookie)).json()) as { mailboxes: Array<{ email: string }>; total: number };
		const emails = (result: { mailboxes: Array<{ email: string }> }) => result.mailboxes.map((entry) => entry.email);

		expect(emails(await page(""))).toEqual(["info@example.com", "new@example.com", "team@example.com"]);
		expect(await page("?limit=2")).toEqual(expect.objectContaining({ total: 3 }));
		expect(emails(await page("?limit=2"))).toEqual(["info@example.com", "new@example.com"]);
		expect(emails(await page("?limit=2&offset=2"))).toEqual(["team@example.com"]);
		expect(emails(await page("?search=NEW"))).toEqual(["new@example.com"]);
		expect((await page("?search=%25")).total).toBe(0);
		expect((await page("?domain=elsewhere.example")).total).toBe(0);
		expect((await page("?domain=Example.com")).total).toBe(3);
		expect((await call("GET", "/api/v1/admin/mailboxes?limit=0", adminCookie)).status).toBe(400);
		expect((await call("GET", "/api/v1/admin/mailboxes?offset=-1", adminCookie)).status).toBe(400);

		const single = await call("GET", `/api/v1/admin/mailboxes/${mailbox.id}`, adminCookie);
		expect(single.status).toBe(200);
		const detail = (await single.json()) as { mailbox: { email: string; limits: typeof unlimited }; reputation: Record<string, number> };
		expect(detail.mailbox).toEqual(expect.objectContaining({ email: "new@example.com", limits: unlimited }));
		expect(detail.reputation).toEqual({
			days: 7,
			sent: 0,
			delivered: 0,
			bounced: 0,
			hardBounced: 0,
			complained: 0,
			suppressed: 0,
			hardBounceRate: 0,
			complaintRate: 0,
			hardBounceRateLimit: 0.01,
			complaintRateLimit: 0.003,
		});
		expect((await call("GET", "/api/v1/admin/mailboxes/missing", adminCookie)).status).toBe(404);
		expect((await call("GET", `/api/v1/admin/mailboxes/${mailbox.id}`, "")).status).toBe(401);

		expect((await call("DELETE", `/api/v1/admin/domains/${domainId}`, adminCookie)).status).toBe(409);
	});

	test("opens file databases with write-ahead logging, waiting and foreign keys", async () => {
		const directory = await mkdtemp(join(tmpdir(), "rabbitmail-db-"));
		const file = await createDatabase(`sqlite://${join(directory, "test.db")}`);

		try {
			const value = async (name: string) => Object.values(((await file.unsafe(`PRAGMA ${name}`)) as Array<Record<string, unknown>>)[0]!)[0];

			expect(await value("journal_mode")).toBe("wal");
			expect(await value("foreign_keys")).toBe(1);
			expect(Number(await value("busy_timeout"))).toBeGreaterThanOrEqual(5000);
		} finally {
			await file.close({ timeout: 0 });
			await rm(directory, { recursive: true, force: true });
		}
	});
});
