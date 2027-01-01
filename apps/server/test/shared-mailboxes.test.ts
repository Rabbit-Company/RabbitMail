import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createStandardVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { MailboxRepository } from "../src/database/mailbox-repository.ts";
import { SecurityLogRepository } from "../src/database/security-log-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { SharedMailboxRepository } from "../src/database/shared-mailbox-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { delegatedRouteAllowed } from "../src/routes/auth.ts";
import { routedPath } from "../src/services/routed-path.ts";
import type { NewMailNotice } from "../src/services/push-notifier.ts";
import { SecurityLog } from "../src/services/security-log.ts";
import { senderName, sharedMailboxNotifier, SharedMailboxService } from "../src/services/shared-mailboxes.ts";

const allowedOrigin = "https://mail.example.com";
const PASSWORD = "server authentication password";
const SLOT = "sharedslot01";

interface SharedView {
	id: string;
	email: string;
	showMemberName: boolean;
	members: Array<{ id: string; email: string; role: string }>;
}

describe("shared mailboxes", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let repository: SharedMailboxRepository;
	let sharedMailboxes: SharedMailboxService;
	let securityLog: SecurityLog;
	let ana: Account;
	let bor: Account;
	let adminCookie: string;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		repository = new SharedMailboxRepository(database);
		const vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		const mailboxes = new MailboxRepository(database);
		const administrators = new AdministratorRepository(database);
		const administratorSessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		adminCookie = `rabbitmail_admin_session=${(await administratorSessions.create(bootstrap!.administrator.id)).token}`;
		const domains = new DomainRepository(database);
		await domains.markVerified((await domains.create(bootstrap!.administrator.id, "example.com")).id);

		const standard = async (email: string) => {
			const vault = await createStandardVault();
			const account = await accounts.create({ email, authenticationPassword: PASSWORD, vaultRegistration: vault.registration });
			await vaultKeys.store(account.id, account.vaultRegistration, vault.vaultKey);
			return account;
		};

		ana = await standard("ana@example.com");
		bor = await standard("bor@example.com");
		await standard("eve@example.net");
		await accounts.create({ email: "zed@example.com", authenticationPassword: PASSWORD, vaultRegistration: (await createStandardVault()).registration });
		await accounts.setDisplayName(ana.id, "Ana Novak");
		securityLog = new SecurityLog({
			repository: new SecurityLogRepository(database),
			settings: async () => ({}),
			accounts,
			serverName: "mail.example.com",
			deliver: async () => undefined,
		});
		const accountRemoval = { remove: async () => true } as never;
		sharedMailboxes = new SharedMailboxService({ repository, accounts, mailboxes, vaultKeys, sessions, accountRemoval });
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				vaultKeys,
				securityLog,
				sharedMailboxes,
				accountRemoval,
				admin: new AdminRepository(database),
				mailboxes,
				domains,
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

	const admin = (method: string, path: string, body?: unknown) =>
		request(method, path, { headers: { Cookie: adminCookie }, ...(body !== undefined && { body }) });

	const ownCookie = async (account: Account) => `rabbitmail_session=${(await sessions.create(account.id)).token}`;

	const createSupport = async (): Promise<SharedView> => {
		const response = await admin("POST", "/api/v1/admin/shared-mailboxes", { email: "support@example.com", displayName: "Example Support" });
		expect(response.status).toBe(201);
		return ((await response.json()) as { sharedMailbox: SharedView }).sharedMailbox;
	};

	const openShared = async (member: Account, sharedId: string) => {
		const response = await request("POST", `/api/v1/shared-mailboxes/${sharedId}/session`, {
			body: { slot: SLOT },
			headers: { Cookie: await ownCookie(member) },
		});
		const cookie = response.headers.get("set-cookie") ?? "";
		return { status: response.status, cookie: cookie.split(";")[0] ?? "" };
	};

	const delegated = (cookie: string, method: string, path: string, body?: unknown) =>
		request(method, path, { headers: { Cookie: cookie, "RabbitMail-Slot": SLOT }, ...(body !== undefined && { body }) });

	test("only standard mailboxes on the same domain can join", async () => {
		const support = await createSupport();
		expect(support.email).toBe("support@example.com");

		const added = await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "ana@example.com", role: "reply" });
		expect(added.status).toBe(200);
		expect(((await added.json()) as { sharedMailbox: SharedView }).sharedMailbox.members).toEqual([
			expect.objectContaining({ email: "ana@example.com", role: "reply" }),
		]);

		expect((await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "eve@example.net", role: "read" })).status).toBe(404);
		expect((await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "zed@example.com", role: "read" })).status).toBe(400);
		expect((await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "support@example.com", role: "read" })).status).toBe(400);
		expect((await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "bor@example.com", role: "owner" })).status).toBe(400);
		expect((await admin("POST", "/api/v1/admin/shared-mailboxes", { email: "support@example.com", displayName: "" })).status).toBe(409);

		const audit = await securityLog.auditLog(10);
		expect(audit.map((entry) => [entry.action, entry.target])).toContainEqual(["Added a shared mailbox member", "support@example.com ana@example.com"]);
		expect(audit.map((entry) => [entry.action, entry.target])).toContainEqual(["Added a shared mailbox", "support@example.com"]);
	});

	test("members open the shared mailbox in its own session with role limits", async () => {
		const support = await createSupport();
		await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "ana@example.com", role: "read" });

		const list = await request("GET", "/api/v1/shared-mailboxes", { headers: { Cookie: await ownCookie(ana) } });
		expect(((await list.json()) as { sharedMailboxes: Array<{ email: string; role: string }> }).sharedMailboxes).toEqual([
			expect.objectContaining({ email: "support@example.com", role: "read", notify: true }),
		]);

		expect((await openShared(bor, support.id)).status).toBe(404);
		const opened = await openShared(ana, support.id);
		expect(opened.status).toBe(200);
		expect(opened.cookie.startsWith(`rabbitmail_session_${SLOT}=`)).toBe(true);

		const me = (await (await delegated(opened.cookie, "GET", "/api/v1/auth/me")).json()) as {
			account: { email: string; shared?: { role: string; memberEmail: string } };
		};
		expect(me.account.email).toBe("support@example.com");
		expect(me.account.shared).toEqual(expect.objectContaining({ role: "read", memberEmail: "ana@example.com" }));
		expect((await delegated(opened.cookie, "GET", "/api/v1/auth/vault-key")).status).toBe(200);
		expect((await delegated(opened.cookie, "GET", "/api/v1/auth/sign-ins")).status).toBe(401);
		expect((await delegated(opened.cookie, "GET", "/api/v1/shared-mailboxes")).status).toBe(401);
		expect((await delegated(opened.cookie, "PUT", "/api/v1/auth/vault-key", {})).status).toBe(401);

		expect(delegatedRouteAllowed("POST", "/api/v1/mail/send", "read")).toBe(false);
		expect(delegatedRouteAllowed("POST", "/api/v1/mail/send", "reply")).toBe(true);
		expect(delegatedRouteAllowed("POST", "/api/v1/mailbox/move", "read")).toBe(true);
		expect(delegatedRouteAllowed("POST", "/api/v1/mailbox/delete", "read")).toBe(false);
		expect(delegatedRouteAllowed("GET", "/api/v1/labels", "read")).toBe(true);
		expect(delegatedRouteAllowed("POST", "/api/v1/labels", "reply")).toBe(false);
		expect(delegatedRouteAllowed("DELETE", "/api/v1/labels/receipts", "manage")).toBe(true);
		expect(delegatedRouteAllowed("DELETE", "/api/v1/vault/objects/abc", "read")).toBe(false);
		expect(delegatedRouteAllowed("PUT", "/api/v1/filter-rules", "reply")).toBe(false);
		expect(delegatedRouteAllowed("PUT", "/api/v1/filter-rules", "manage")).toBe(true);
		expect(delegatedRouteAllowed("POST", "/api/v1/app-passwords", "manage")).toBe(false);
		expect(delegatedRouteAllowed("POST", "/api/v1/auth/password", "manage")).toBe(false);
		expect(delegatedRouteAllowed("GET", "/api/v1/mailboxx", "manage")).toBe(false);

		for (const path of ["/api/v1/mailbox/delete/", "/api/v1/mailbox//delete", "/api/v1/mailbox/%64elete", "/api/v1/mailbox/empty-trash/"]) {
			const routed = routedPath(new Request(`http://localhost${path}`));
			expect([path, delegatedRouteAllowed("POST", routed, "read"), delegatedRouteAllowed("POST", routed, "reply")]).toEqual([path, false, true]);
		}

		expect((await delegated(opened.cookie, "GET", "/api/v1/auth//me/")).status).toBe(200);
		expect((await delegated(opened.cookie, "GET", "/api/v1/auth/%6de")).status).toBe(200);

		await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "ana@example.com", role: "manage" });
		const upgraded = (await (await delegated(opened.cookie, "GET", "/api/v1/auth/me")).json()) as { account: { shared: { role: string } } };
		expect(upgraded.account.shared.role).toBe("manage");

		expect((await admin("DELETE", `/api/v1/admin/shared-mailboxes/${support.id}/members/${ana.id}`)).status).toBe(200);
		expect((await delegated(opened.cookie, "GET", "/api/v1/auth/me")).status).toBe(401);
	});

	test("signing out of the member's own mailbox closes the shared session", async () => {
		const support = await createSupport();
		await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "ana@example.com", role: "reply" });
		const own = await ownCookie(ana);
		const response = await request("POST", `/api/v1/shared-mailboxes/${support.id}/session`, { body: { slot: SLOT }, headers: { Cookie: own } });
		const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
		expect((await delegated(cookie, "GET", "/api/v1/auth/me")).status).toBe(200);
		expect((await request("POST", "/api/v1/auth/logout", { headers: { Cookie: own } })).status).toBe(200);
		expect((await delegated(cookie, "GET", "/api/v1/auth/me")).status).toBe(401);
	});

	test("disabling the member closes the shared session", async () => {
		const support = await createSupport();
		await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "ana@example.com", role: "reply" });
		const opened = await openShared(ana, support.id);
		expect((await delegated(opened.cookie, "GET", "/api/v1/auth/me")).status).toBe(200);
		await accounts.setEnabled(ana.id, false);
		expect((await delegated(opened.cookie, "GET", "/api/v1/auth/me")).status).toBe(401);
	});

	test("nobody signs in to the shared address directly", async () => {
		const support = await createSupport();
		expect((await admin("POST", `/api/v1/admin/mailboxes/${support.id}/password`, {})).status).toBe(409);
		const login = await request("POST", "/api/v1/auth/login", { body: { email: "support@example.com", authenticationPassword: PASSWORD } });
		expect(login.status).toBe(401);
	});

	test("replies carry the member name when the mailbox asks for it", async () => {
		const support = await createSupport();
		await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "ana@example.com", role: "reply" });
		expect(await sharedMailboxes.fromName(support.id, ana.id)).toBeNull();

		const changed = await admin("PUT", `/api/v1/admin/shared-mailboxes/${support.id}`, { showMemberName: true });
		expect(((await changed.json()) as { sharedMailbox: SharedView }).sharedMailbox.showMemberName).toBe(true);
		expect(await sharedMailboxes.fromName(support.id, ana.id)).toBe("Ana from Example Support");
		expect(await sharedMailboxes.fromName(support.id, ana.id, "Help desk")).toBe("Ana from Help desk");
		expect(senderName("", "bor@example.com", "", "billing@example.com")).toBe("bor from billing");
	});

	test("keeps activity and sends new mail alerts to members who want them", async () => {
		const support = await createSupport();
		await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "ana@example.com", role: "reply" });
		await admin("POST", `/api/v1/admin/shared-mailboxes/${support.id}/members`, { email: "bor@example.com", role: "read" });
		await sharedMailboxes.record(support.id, "ana@example.com", "sent", "message", ["<id@example.com>"]);

		const opened = await openShared(bor, support.id);
		const activity = (await (await delegated(opened.cookie, "GET", "/api/v1/shared-mailbox/activity")).json()) as {
			entries: Array<{ member: string; action: string; target: string }>;
		};
		expect(activity.entries).toEqual([expect.objectContaining({ member: "ana@example.com", action: "sent", target: "<id@example.com>" })]);
		expect((await request("GET", "/api/v1/shared-mailbox/activity", { headers: { Cookie: await ownCookie(ana) } })).status).toBe(404);

		const toggled = await request("PUT", `/api/v1/shared-mailboxes/${support.id}/notifications`, {
			body: { notify: false },
			headers: { Cookie: await ownCookie(bor) },
		});
		expect(toggled.status).toBe(200);

		const notices: NewMailNotice[] = [];
		const notifier = sharedMailboxNotifier(repository, { newMail: async (notice) => void notices.push(notice) });
		await notifier.newMail({ accountId: support.id, mailbox: "INBOX", count: 1, source: "smtp" } as NewMailNotice);
		expect(notices.map((notice) => notice.deliverTo ?? notice.accountId).sort()).toEqual([ana.id, support.id].sort());
	});
});
