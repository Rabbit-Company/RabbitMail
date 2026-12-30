import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdminRepository, type AdminMailbox } from "../src/database/admin-repository.ts";
import { AdminTokenRepository } from "../src/database/admin-token-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { ServerAlertRepository } from "../src/database/server-alert-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { WebhookRepository } from "../src/database/webhook-repository.ts";
import { adminAuditAction } from "../src/routes/audit.ts";
import { AdminTokenService } from "../src/services/admin-tokens.ts";
import {
	ADMIN_WEBHOOK_OWNER,
	ADMIN_WEBHOOK_TABLES,
	adminWebhookGroup,
	blocklistAlerts,
	bounceRateAlerts,
	certificateAlerts,
	complaintRateAlerts,
	deliveryAlerts,
	edgeAlerts,
	sendingAlerts,
	serverAlertSources,
	ServerAlertMonitor,
	storageAlerts,
	type AlertCondition,
} from "../src/services/server-alerts.ts";
import { WebhookService } from "../src/services/webhooks.ts";

const origin = "https://mail.example.com";

function mailbox(values: Partial<AdminMailbox> & { storageUsedBytes: number; sentThisMonth: number }): AdminMailbox {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		email: "ana@example.com",
		createdAt: "2027-01-01T00:00:00.000Z",
		enabled: true,
		mode: "standard",
		twoFactor: false,
		domainId: null,
		domainName: null,
		limits: { storageLimitBytes: null, monthlySendLimit: null, hourlySendLimit: null },
		effectiveLimits: { storageLimitBytes: 1000, monthlySendLimit: 100, hourlySendLimit: 10 },
		receivedThisMonth: 0,
		...values,
	};
}

describe("server webhooks", () => {
	let database: SQL;
	let adminCookie: string;
	let administratorPassword: string;
	let accounts: AccountRepository;
	let monitor: ServerAlertMonitor;
	let posted: Array<{ url: string; body: Record<string, unknown> }>;
	let app: ReturnType<typeof createServerApp>;

	const call = (path: string, options: { method?: string; body?: unknown; cookie?: string; token?: string; origin?: string } = {}) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				method: options.method ?? (options.body === undefined ? "GET" : "POST"),
				headers: {
					"X-Forwarded-For": "203.0.113.10",
					...(options.origin && { Origin: options.origin }),
					...(options.body !== undefined && { "Content-Type": "application/json" }),
					...(options.cookie && { Cookie: options.cookie }),
					...(options.token && { Authorization: `Bearer ${options.token}` }),
				},
				...(options.body !== undefined && { body: JSON.stringify(options.body) }),
			}),
		);

	const events = () => posted.map((entry) => entry.body as { type: string; timestamp?: string; data: Record<string, unknown> });

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		posted = [];
		accounts = new AccountRepository(database);
		const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		const administrators = new AdministratorRepository(database);
		const administratorSessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		administratorPassword = bootstrap!.password;
		adminCookie = `rabbitmail_admin_session=${(await administratorSessions.create(bootstrap!.administrator.id)).token}`;
		monitor = new ServerAlertMonitor(
			new WebhookService(new WebhookRepository(database, ADMIN_WEBHOOK_TABLES), cipher, {
				group: adminWebhookGroup,
				resolve: async () => ({ address: "198.51.100.7", servername: "hooks.example.org" }),
				post: async (url, _headers, body) => {
					posted.push({ url: url.href, body: JSON.parse(body) as Record<string, unknown> });
					return 200;
				},
			}),
			new ServerAlertRepository(database),
		);
		accounts.onChange((change) => monitor.mailboxChanged(change));
		app = createServerApp(
			{ allowedOrigins: [origin], credentialRateLimit: 1000 },
			{
				accounts,
				sessions: new SessionRepository(database),
				adminTokens: new AdminTokenService(new AdminTokenRepository(database)),
				admin: new AdminRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => false },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions,
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, cipher),
				serverSettings: new ServerSettingsRepository(database),
				domainAccess: new DomainAccessRepository(database),
				licenses: new LicenseRepository(database),
				domainSetups: new DomainSetupRepository(database),
				serverAlerts: monitor,
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("are managed in the console and with tokens that have the settings scopes", async () => {
		expect((await call("/api/v1/admin/webhooks")).status).toBe(401);
		expect(
			(
				await call("/api/v1/admin/webhooks", {
					body: { url: "https://hooks.example.org/a", events: ["dns"] },
					cookie: adminCookie,
					origin: "https://evil.example",
				})
			).status,
		).toBe(403);
		expect(
			(await call("/api/v1/admin/webhooks", { body: { url: "https://hooks.example.org/a", events: ["received"] }, cookie: adminCookie, origin })).status,
		).toBe(400);
		expect((await call("/api/v1/admin/webhooks", { body: { url: "http://hooks.example.org/a", events: ["dns"] }, cookie: adminCookie, origin })).status).toBe(
			400,
		);

		const created = await call("/api/v1/admin/webhooks", {
			body: { url: "https://hooks.example.org/a", events: ["dns", "mailboxes"] },
			cookie: adminCookie,
			origin,
		});
		expect(created.status).toBe(201);
		const { webhook } = (await created.json()) as { webhook: { id: string; secret: string; events: string[] } };
		expect(webhook.secret).toMatch(/^whsec_/u);
		expect(webhook.events).toEqual(["mailboxes", "dns"]);

		const listed = (await (await call("/api/v1/admin/webhooks", { cookie: adminCookie })).json()) as {
			webhooks: Array<{ id: string; secret?: string }>;
			events: string[];
		};
		expect(listed.webhooks.map((entry) => entry.id)).toEqual([webhook.id]);
		expect(listed.webhooks[0]?.secret).toBeUndefined();
		expect(listed.events).toEqual(["mailboxes", "limits", "delivery", "blocklists", "dns", "certificates", "edges"]);

		const tested = await call(`/api/v1/admin/webhooks/${webhook.id}/test`, { method: "POST", cookie: adminCookie, origin });
		expect(await tested.json()).toEqual({ ok: true, result: "Delivered with status 200" });
		expect(events()[0]).toEqual(expect.objectContaining({ type: "webhook.test" }));

		const issued = await call("/api/v1/admin/api-tokens", {
			body: { name: "Monitor", scopes: ["settings:read"], expiresInDays: 30, allowedAddresses: [], password: administratorPassword },
			cookie: adminCookie,
			origin,
		});
		const { secret } = (await issued.json()) as { secret: string };
		expect((await call("/api/v1/admin/webhooks", { token: secret })).status).toBe(200);
		expect((await call(`/api/v1/admin/webhooks/${webhook.id}`, { method: "DELETE", token: secret })).status).toBe(403);

		expect(adminAuditAction("POST", "/api/v1/admin/webhooks")).toBe("Added a server webhook");
		expect((await call(`/api/v1/admin/webhooks/${webhook.id}`, { method: "DELETE", cookie: adminCookie, origin })).status).toBe(204);
		expect((await call(`/api/v1/admin/webhooks/${webhook.id}`, { method: "DELETE", cookie: adminCookie, origin })).status).toBe(404);
	});

	test("reports created and deleted mailboxes", async () => {
		await monitor.webhooks.create(ADMIN_WEBHOOK_OWNER, "https://hooks.example.org/a", ["mailboxes"]);
		const account = await accounts.create({
			email: "ana@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault("client-only master password")).registration,
		});
		await accounts.delete(account.id);

		const deadline = Date.now() + 5000;

		while (events().length < 2 && Date.now() < deadline) {
			await Bun.sleep(5);
			await monitor.webhooks.runOnce();
		}

		expect(
			events()
				.map((event) => [event.type, event.data.email, event.data.mailboxId])
				.toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
		).toEqual([
			["mailbox.created", "ana@example.com", account.id],
			["mailbox.deleted", "ana@example.com", account.id],
		]);
	});

	test("sends an alert once when a problem starts and once when it is gone", async () => {
		let conditions: AlertCondition[] | null = [{ key: "dns:one", data: { domain: "example.com" } }];
		monitor.add([{ event: "domain.dns_failing", everyMs: 0, collect: async () => conditions }]);

		await monitor.check(new Date("2027-01-15T09:00:00Z"));
		expect(await new ServerAlertRepository(database).list()).toEqual([]);

		await monitor.webhooks.create(ADMIN_WEBHOOK_OWNER, "https://hooks.example.org/a", ["dns"]);
		await monitor.check(new Date("2027-01-15T09:00:00Z"));
		await monitor.check(new Date("2027-01-15T09:05:00Z"));
		conditions = null;
		await monitor.check(new Date("2027-01-15T09:10:00Z"));
		conditions = [];
		await monitor.check(new Date("2027-01-15T09:15:00Z"));
		await monitor.check(new Date("2027-01-15T09:20:00Z"));
		await monitor.webhooks.runOnce(new Date("2027-01-15T09:20:00Z"));

		expect(events().toSorted((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))).toEqual([
			expect.objectContaining({
				type: "domain.dns_failing",
				data: { domain: "example.com", resolved: false, startedAt: "2027-01-15T09:00:00.000Z" },
			}),
			expect.objectContaining({
				type: "domain.dns_failing",
				data: { domain: "example.com", resolved: true, startedAt: "2027-01-15T09:00:00.000Z", resolvedAt: "2027-01-15T09:15:00.000Z" },
			}),
		]);
	});

	test("warns when a mailbox bounces or is reported too often", async () => {
		const reputation = (values: { sent: number; hardBounced?: number; complained?: number }) => ({
			days: 7,
			sent: values.sent,
			delivered: values.sent - (values.hardBounced ?? 0),
			bounced: values.hardBounced ?? 0,
			hardBounced: values.hardBounced ?? 0,
			complained: values.complained ?? 0,
			suppressed: 0,
			hardBounceRate: (values.hardBounced ?? 0) / values.sent,
			complaintRate: (values.complained ?? 0) / (values.sent - (values.hardBounced ?? 0)),
			hardBounceRateLimit: 0.01,
			complaintRateLimit: 0.003,
		});
		const mailboxes = [
			{ mailboxId: "a", email: "news@example.com", reputation: reputation({ sent: 1000, hardBounced: 25, complained: 5 }) },
			{ mailboxId: "b", email: "small@example.com", reputation: reputation({ sent: 99, hardBounced: 50, complained: 20 }) },
			{ mailboxId: "c", email: "edge@example.com", reputation: reputation({ sent: 1000, hardBounced: 10, complained: 2 }) },
			{ mailboxId: "d", email: "fine@example.com", reputation: reputation({ sent: 5000 }) },
		];

		expect(bounceRateAlerts(mailboxes)).toEqual([
			{ key: "bounce-rate:a", data: { mailboxId: "a", email: "news@example.com", days: 7, sent: 1000, hardBounced: 25, percent: 2.5, limitPercent: 1 } },
		]);
		expect(complaintRateAlerts(mailboxes)).toEqual([
			{
				key: "complaint-rate:a",
				data: { mailboxId: "a", email: "news@example.com", days: 7, delivered: 975, complained: 5, percent: 0.51, limitPercent: 0.3 },
			},
		]);
		expect(adminWebhookGroup("mailbox.bounce_rate_high")).toBe("delivery");
		expect(adminWebhookGroup("mailbox.complaint_rate_high")).toBe("delivery");

		let loads = 0;
		const sources = serverAlertSources({
			reputation: async () => {
				loads += 1;
				return mailboxes;
			},
		});
		const now = new Date("2027-01-15T09:00:00Z");
		expect(sources.map((source) => source.event)).toEqual(["mailbox.bounce_rate_high", "mailbox.complaint_rate_high"]);
		expect((await Promise.all(sources.map((source) => source.collect(now)))).map((alerts) => alerts?.map((alert) => alert.key))).toEqual([
			["bounce-rate:a"],
			["complaint-rate:a"],
		]);
		expect(loads).toBe(1);
	});

	test("finds mailboxes near their limits, stuck deliveries and blocklistings", () => {
		const now = new Date("2027-01-15T09:00:00Z");
		const near = mailbox({ storageUsedBytes: 900, sentThisMonth: 95 });
		const fine = mailbox({ id: "22222222-2222-4222-8222-222222222222", storageUsedBytes: 899, sentThisMonth: 89 });

		expect(storageAlerts([near, fine])).toEqual([
			{ key: `storage:${near.id}`, data: { mailboxId: near.id, email: near.email, usedBytes: 900, limitBytes: 1000, percent: 90 } },
		]);
		expect(sendingAlerts([near, fine], now).map((alert) => alert.key)).toEqual([`sending:${near.id}:2027-01`]);
		expect(
			deliveryAlerts(
				{
					recipients: 2,
					messages: 2,
					oldestAt: "2027-01-15T07:00:00.000Z",
					counted: 2,
					destinations: [
						{ domain: "stuck.example", recipients: 1, oldestAt: "2027-01-15T07:00:00.000Z", lastError: "421 Try later" },
						{ domain: "fresh.example", recipients: 1, oldestAt: "2027-01-15T08:30:00.000Z", lastError: "" },
					],
				},
				now,
			).map((alert) => alert.key),
		).toEqual(["delivery:stuck.example"]);
		const report = {
			enabled: true,
			checking: false,
			checkedAt: null as string | null,
			route: "direct" as const,
			relayForMailboxes: false,
			spamhausKey: false,
			lists: [],
			listed: 1,
			notes: [],
			targets: [
				{
					kind: "address" as const,
					value: "198.51.100.7",
					sources: ["mail"],
					results: [
						{ list: "spamcop", name: "SpamCop", state: "listed" as const, detail: "Listed", lookupUrl: "https://www.spamcop.net/" },
						{ list: "barracuda", name: "Barracuda", state: "clear" as const, detail: "Not listed", lookupUrl: "https://www.barracudacentral.org/" },
					],
				},
			],
		};
		expect(
			certificateAlerts(
				[
					{ hostname: "mail.example.com", kind: "automatic", notAfter: "2027-01-25T00:00:00.000Z", failed: false, error: null },
					{ hostname: "imap.example.com", kind: "automatic", notAfter: "2027-03-01T00:00:00.000Z", failed: true, error: "Challenge failed" },
					{ hostname: "smtp.example.com", kind: "own", notAfter: "2027-03-01T00:00:00.000Z", failed: false, error: null },
				],
				now,
			),
		).toEqual([
			{
				key: "certificate:automatic:mail.example.com",
				data: { hostname: "mail.example.com", kind: "automatic", notAfter: "2027-01-25T00:00:00.000Z", daysLeft: 9, error: null },
			},
			{
				key: "certificate:automatic:imap.example.com",
				data: { hostname: "imap.example.com", kind: "automatic", notAfter: "2027-03-01T00:00:00.000Z", daysLeft: 44, error: "Challenge failed" },
			},
		]);

		const offlineSince = new Map<string, number>();
		const edge = { id: "edge-1", name: "Frankfurt", hostname: "mx1.example.com", online: false, connectedBefore: true, error: "Connection refused" };
		const fresh = { ...edge, id: "edge-2", connectedBefore: false };
		expect(edgeAlerts([edge, fresh], offlineSince, now)).toEqual([]);
		expect(edgeAlerts([edge, fresh], offlineSince, new Date(now.valueOf() + 5 * 60_000))).toEqual([]);
		expect(edgeAlerts([edge, fresh], offlineSince, new Date(now.valueOf() + 10 * 60_000))).toEqual([
			{
				key: "edge:edge-1",
				data: { edgeId: "edge-1", name: "Frankfurt", hostname: "mx1.example.com", offlineSince: now.toISOString(), error: "Connection refused" },
			},
		]);
		expect(edgeAlerts([{ ...edge, online: true }], offlineSince, new Date(now.valueOf() + 11 * 60_000))).toEqual([]);
		expect(offlineSince.size).toBe(0);

		expect(blocklistAlerts(report)).toBeNull();
		expect(blocklistAlerts({ ...report, checkedAt: now.toISOString() })?.map((alert) => alert.key)).toEqual(["blocklist:198.51.100.7:spamcop"]);
	});
});
