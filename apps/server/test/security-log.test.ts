import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createStandardVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { AppPasswordRepository } from "../src/database/app-password-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { MailboxRepository } from "../src/database/mailbox-repository.ts";
import { SecurityLogRepository } from "../src/database/security-log-repository.ts";
import { ServerSettingsRepository, type RuntimeServerSettings } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { deviceLabel, SecurityLog, type SignInView } from "../src/services/security-log.ts";

const allowedOrigin = "https://mail.example.com";
const PASSWORD = "server authentication password";
const DAY = 24 * 60 * 60 * 1000;
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

describe("sign-in history and audit log", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let account: Account;
	let appPasswords: AppPasswordRepository;
	let repository: SecurityLogRepository;
	let securityLog: SecurityLog;
	let delivered: Array<{ recipient: string; text: string }>;
	let settings: Partial<RuntimeServerSettings>;
	let now: Date;
	let adminCookie: string;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		appPasswords = new AppPasswordRepository(database);
		const vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		const vault = await createStandardVault();
		account = await accounts.create({ email: "info@example.com", authenticationPassword: PASSWORD, vaultRegistration: vault.registration });
		await vaultKeys.store(account.id, account.vaultRegistration, vault.vaultKey);
		repository = new SecurityLogRepository(database);
		delivered = [];
		settings = {};
		now = new Date("2026-12-20T10:00:00Z");
		securityLog = new SecurityLog({
			repository,
			settings: async () => settings,
			accounts,
			serverName: "mail.example.com",
			deliver: async (recipient, raw) => void delivered.push({ recipient, text: new TextDecoder().decode(raw) }),
			now: () => now,
		});
		const administrators = new AdministratorRepository(database);
		const administratorSessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		adminCookie = `rabbitmail_admin_session=${(await administratorSessions.create(bootstrap!.administrator.id)).token}`;
		const sessions = new SessionRepository(database);
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				vaultKeys,
				appPasswords,
				securityLog,
				accountRemoval: { remove: async () => true } as never,
				admin: new AdminRepository(database),
				mailboxes: new MailboxRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => true },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions,
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32)))),
				serverSettings: new ServerSettingsRepository(database),
				domainAccess: new DomainAccessRepository(database),
				licenses: new LicenseRepository(database),
				domainSetups: new DomainSetupRepository(database),
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const request = (method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: {
					Origin: allowedOrigin,
					...(options.body !== undefined && { "Content-Type": "application/json" }),
					...options.headers,
				},
				...(options.body !== undefined && { body: JSON.stringify(options.body) }),
			}),
		);

	const signIn = async (password: string, headers: Record<string, string> = {}) => {
		const response = await request("POST", "/api/v1/auth/login", {
			body: { email: "info@example.com", authenticationPassword: password },
			headers: { "User-Agent": FIREFOX, "RabbitMail-Session": "token", ...headers },
		});
		return { status: response.status, body: (await response.json()) as { device?: string; sessionToken?: string } };
	};

	test("names browsers and apps", () => {
		expect(deviceLabel(FIREFOX)).toBe("Firefox on Linux");
		expect(deviceLabel(IPHONE)).toBe("Safari on iPhone");
		expect(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0")).toBe("Edge on Windows");
		expect(deviceLabel("")).toBe("Unknown browser");
	});

	test("emails only when a known account signs in from a new browser", async () => {
		const first = await signIn(PASSWORD);
		expect(first.status).toBe(200);
		expect(first.body.device).toMatch(/^[A-Za-z0-9_-]{43}$/u);
		expect(delivered).toHaveLength(0);

		const again = await signIn(PASSWORD, { "RabbitMail-Device": first.body.device! });
		expect(again.body.device).toBe(first.body.device!);
		expect(delivered).toHaveLength(0);

		now = new Date(now.valueOf() + 60_000);
		const phone = await signIn(PASSWORD, { "User-Agent": IPHONE });
		expect(phone.body.device).not.toBe(first.body.device!);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]!.recipient).toBe("info@example.com");
		expect(delivered[0]!.text).toContain("Subject: New sign-in to your account");
		expect(delivered[0]!.text).toContain("Auto-Submitted: auto-generated");
		expect(delivered[0]!.text).toContain("Safari on iPhone");

		await signIn(PASSWORD);
		expect(delivered).toHaveLength(1);

		settings = { signInAlerts: false };
		now = new Date(now.valueOf() + 60 * 60_000);
		await signIn(PASSWORD);
		expect(delivered).toHaveLength(1);

		const history = await request("GET", "/api/v1/auth/sign-ins", {
			headers: { Authorization: `Bearer ${phone.body.sessionToken}`, "RabbitMail-Session": "token", "RabbitMail-Device": phone.body.device! },
		});
		const view = ((await history.json()) as { signIns: SignInView }).signIns;
		expect(view.devices).toHaveLength(4);
		expect(view.devices.filter((device) => device.current).map((device) => device.label)).toEqual(["Safari on iPhone"]);
		expect(view.retentionDays).toBe(30);
	});

	test("counts wrong passwords per day without emailing anyone", async () => {
		for (let attempt = 0; attempt < 5; attempt += 1) {
			expect((await signIn("wrong password")).status).toBe(401);
		}

		securityLog.failure("nobody@example.com", "imap", "203.0.113.9");
		securityLog.failure("not an address", "smtp", "203.0.113.9");
		const guarded = securityLog.appPasswords(appPasswords, "imap", "198.51.100.7");
		expect(await guarded.authenticate("info@example.com", "rma_wrong")).toBeNull();
		await securityLog.flush();

		const view = await securityLog.signIns(account.id);
		expect(view.failures.attempts).toBe(6);
		expect(view.failures.protocols).toEqual([
			{ protocol: "imap", attempts: 1 },
			{ protocol: "web", attempts: 5 },
		]);
		expect(view.failures.address).toBe("198.51.100.7");
		expect(delivered).toHaveLength(0);
		const rows = await database<Array<{ total: number }>>`SELECT COUNT(*) AS total FROM rabbitmail_sign_in_failures`;
		expect(Number(rows[0]!.total)).toBe(2);
	});

	test("warns when the password is right but the two-factor code is wrong", async () => {
		await securityLog.webTwoFactorFailure(account, { userAgent: FIREFOX, address: "203.0.113.5" });
		await securityLog.webTwoFactorFailure(account, { userAgent: FIREFOX, address: "203.0.113.5" });
		expect(delivered).toHaveLength(1);
		expect(delivered[0]!.text).toContain("Subject: Wrong two-factor code for your account");
		await securityLog.flush();
		expect((await securityLog.signIns(account.id)).failures.attempts).toBe(2);
	});

	test("warns when the right password is entered and the two-factor code never follows", async () => {
		securityLog.webPasswordAccepted(account, { userAgent: FIREFOX, address: "203.0.113.5" });
		now = new Date(now.valueOf() + 5 * 60_000);
		await securityLog.flush();
		expect(delivered).toHaveLength(0);
		now = new Date(now.valueOf() + 6 * 60_000);
		await securityLog.flush();
		expect(delivered).toHaveLength(1);
		expect(delivered[0]!.text).toContain("Subject: Unfinished sign-in to your account");

		securityLog.webPasswordAccepted(account, { userAgent: FIREFOX, address: "203.0.113.5" });
		await securityLog.webSignIn(account, { userAgent: FIREFOX, address: "203.0.113.5" });
		now = new Date(now.valueOf() + 60 * 60_000);
		await securityLog.flush();
		expect(delivered.filter((item) => item.text.includes("Unfinished"))).toHaveLength(1);
	});

	test("emails about a new browser after older sign-ins have expired", async () => {
		const established = { ...account, createdAt: new Date(now.valueOf() - 90 * DAY).toISOString() };
		await securityLog.webSignIn(established, { userAgent: FIREFOX, address: "203.0.113.5" });
		expect(delivered).toHaveLength(1);
		expect(delivered[0]!.text).toContain("Subject: New sign-in to your account");
	});

	test("keeps one row for each app password across protocols", async () => {
		const created = await appPasswords.create(account.id, "Thunderbird");
		expect(await securityLog.appPasswords(appPasswords, "imap", "::ffff:198.51.100.7").authenticate("info@example.com", created.secret)).not.toBeNull();
		expect(await securityLog.appPasswords(appPasswords, "smtp", "198.51.100.7").authenticate("info@example.com", created.secret)).not.toBeNull();
		expect(await securityLog.appPasswords(appPasswords, "imap", "198.51.100.7").authenticate("info@example.com", created.secret)).not.toBeNull();
		const view = await securityLog.signIns(account.id);
		expect(view.devices).toEqual([
			expect.objectContaining({ kind: "app", label: "Thunderbird", protocols: ["imap", "smtp"], address: "198.51.100.7", current: false }),
		]);
		expect(delivered).toHaveLength(0);
	});

	test("forgets sign-ins after the retention period and keeps at most the row limit", async () => {
		settings = { signInHistoryDays: 7, signInHistoryRows: 5, auditLogDays: 30, auditLogRows: 100 };

		for (let index = 0; index < 8; index += 1) {
			await repository.saveDevice(account.id, {
				deviceKey: `web:${index}`,
				kind: "web",
				label: `Browser ${index}`,
				protocols: ["web"],
				address: "203.0.113.1",
				firstAt: new Date(now.valueOf() - index * DAY).toISOString(),
				lastAt: new Date(now.valueOf() - index * DAY).toISOString(),
			});
		}

		await repository.addFailures(account.id, "web", 3, "203.0.113.1", new Date(now.valueOf() - 10 * DAY));
		await repository.addFailures(account.id, "web", 4, "203.0.113.1", now);

		for (let index = 0; index < 105; index += 1) {
			await repository.audit(
				{ actorKind: "administrator", actor: "admin@example.com", action: "Changed server settings" },
				new Date(now.valueOf() - index * 60_000),
			);
		}

		await repository.audit({ actorKind: "administrator", actor: "admin@example.com", action: "Old" }, new Date(now.valueOf() - 40 * DAY));
		await securityLog.prune();

		expect((await repository.devices(account.id)).map((device) => device.label)).toEqual(["Browser 0", "Browser 1", "Browser 2", "Browser 3", "Browser 4"]);
		expect((await securityLog.signIns(account.id)).failures.attempts).toBe(4);
		const audit = await repository.auditLog(500);
		expect(audit).toHaveLength(100);
		expect(audit.some((entry) => entry.action === "Old")).toBe(false);
	});

	test("records administrator changes with their target", async () => {
		const response = await request("PUT", `/api/v1/admin/mailboxes/${account.id}/limits`, {
			body: { storageLimitBytes: null, monthlySendLimit: null, hourlySendLimit: null },
			headers: { Cookie: adminCookie },
		});
		expect(response.status).toBe(200);
		expect((await request("GET", "/api/v1/admin/mailboxes", { headers: { Cookie: adminCookie } })).status).toBe(200);
		expect(
			(
				await request("PUT", `/api/v1/admin/mailboxes/${account.id}/limits`, {
					body: { storageLimitBytes: null, monthlySendLimit: null, hourlySendLimit: null },
				})
			).status,
		).toBe(401);
		expect(
			(
				await request("POST", "/api/v1/admin/login", {
					body: { email: "admin@example.com", password: "wrong password" },
				})
			).status,
		).toBe(401);
		now = new Date(now.valueOf() + 1000);
		await securityLog.flush(true);

		const page = await request("GET", "/api/v1/admin/audit-log", { headers: { Cookie: adminCookie } });
		const body = (await page.json()) as { entries: Array<{ action: string; actor: string; target: string; actorKind: string }> };
		expect(body.entries.map((entry) => [entry.actorKind, entry.action, entry.target])).toEqual([
			["system", "Failed administrator sign-ins", "1 attempt"],
			["administrator", "Changed mailbox limits", "info@example.com"],
		]);
		expect((await request("GET", "/api/v1/admin/audit-log")).status).toBe(401);
	});

	test("records a change when its path is spelled another way", async () => {
		const limits = { storageLimitBytes: null, monthlySendLimit: null, hourlySendLimit: null };

		for (const path of [
			`/api/v1/admin/mailboxes/${account.id}/limits/`,
			`/api/v1/admin/mailboxes//${account.id}/limits`,
			`/api/v1/admin/mailboxes/${account.id}/%6cimits`,
		]) {
			expect([path, (await request("PUT", path, { body: limits, headers: { Cookie: adminCookie } })).status]).toEqual([path, 200]);
		}

		now = new Date(now.valueOf() + 1000);
		await securityLog.flush(true);
		const page = await request("GET", "/api/v1/admin/audit-log", { headers: { Cookie: adminCookie } });
		const body = (await page.json()) as { entries: Array<{ action: string; target: string }> };
		expect(body.entries.filter((entry) => entry.action === "Changed mailbox limits").map((entry) => entry.target)).toEqual([
			"info@example.com",
			"info@example.com",
			"info@example.com",
		]);
	});
});
