import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AliasRepository, CatchAllRepository } from "../src/database/mail-routing-repository.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository, type HostedDomain } from "../src/database/domain-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { MailboxRepository } from "../src/database/mailbox-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { SECURITY_LOG_DEFAULTS, ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { MtaStsSettingsRepository, TlsReportRepository } from "../src/database/transport-security-repository.ts";
import { AlternativeDomainRepository } from "../src/database/alternative-domain-repository.ts";
import type { DomainDnsVerifier } from "../src/services/domain-dns.ts";
import { PublicEndpointRepository } from "../src/database/public-endpoint-repository.ts";
import { PublicEndpointMonitor } from "../src/services/public-endpoints.ts";

const allowedOrigin = "https://admin.example.com";

class TestDnsVerifier implements DomainDnsVerifier {
	verifiedTokens = new Set<string>();

	async verifyOwnership(domain: Pick<HostedDomain, "verificationToken">): Promise<boolean> {
		return this.verifiedTokens.has(domain.verificationToken);
	}
}

describe("server administration API", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let domainRepository: DomainRepository;
	let dns: TestDnsVerifier;
	let invitations: InvitationRepository;
	let administrators: AdministratorRepository;
	let administratorSessions: AdministratorSessionRepository;
	let serverSettings: ServerSettingsRepository;
	let domainAccess: DomainAccessRepository;
	let licenses: LicenseRepository;
	let domainSetups: DomainSetupRepository;
	let app: ReturnType<typeof createServerApp>;
	let adminCookie: string;
	let bootstrapPassword: string;
	let administratorId: string;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		domainRepository = new DomainRepository(database);
		dns = new TestDnsVerifier();
		invitations = new InvitationRepository(database);
		administrators = new AdministratorRepository(database);
		administratorSessions = new AdministratorSessionRepository(database);
		serverSettings = new ServerSettingsRepository(database);
		domainAccess = new DomainAccessRepository(database);
		licenses = new LicenseRepository(database);
		domainSetups = new DomainSetupRepository(database);
		const bootstrap = await administrators.bootstrap();

		if (!bootstrap) {
			throw new Error("Administrator bootstrap failed");
		}
		bootstrapPassword = bootstrap.password;
		administratorId = bootstrap.administrator.id;
		const vault = await createVault("client master password");
		const admin = await accounts.create({
			email: "admin@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		const session = await administratorSessions.create(bootstrap.administrator.id);
		adminCookie = `rabbitmail_admin_session=${session.token}`;
		app = createServerApp(
			{
				allowedOrigins: [allowedOrigin],
				defaultStorageLimitBytes: 2_147_483_648,
				freeMonthlySendLimit: 100,
				registrationRequiresInvite: true,
				mailPublicIpv4: "203.0.113.10",
			},
			{
				accounts,
				sessions,
				admin: new AdminRepository(database),
				mailboxes: new MailboxRepository(database),
				domains: domainRepository,
				domainDns: dns,
				invitations,
				administrators,
				administratorSessions,
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32)))),
				serverSettings,
				domainAccess,
				licenses,
				domainSetups,
				mtaStsSettings: new MtaStsSettingsRepository(database),
				tlsReports: new TlsReportRepository(database),
				aliases: new AliasRepository(database),
				catchAll: new CatchAllRepository(database),
				alternativeDomains: new AlternativeDomainRepository(database),
				accountRemoval: { remove: async (id: string) => accounts.delete(id).then(() => true) },
				publicEndpoints: new PublicEndpointRepository(database),
				endpointMonitor: new PublicEndpointMonitor(
					domainRepository,
					new PublicEndpointRepository(database),
					async (domain) => ({
						domain: domain.name,
						mailHost: "mail.rabbit.example",
						mtaSts: { mode: "enforce", mx: ["mail.rabbit.example"] },
						autoconfig: false,
						openpgpkey: false,
					}),
					{
						fetch: async () => ({ status: 421, headers: new Map(), body: new Uint8Array() }),
						addresses: async () => ["203.0.113.10"],
						txt: async () => ["v=STSv1; id=1"],
						srv: async () => [],
					},
				),
			},
		);
	});

	test("checks the public addresses of a verified domain on request", async () => {
		const pending = await domainRepository.create(administratorId, "proxy.example");
		const check = (id: string, cookie = adminCookie) =>
			app.handle(
				new Request(`http://localhost/api/v1/admin/domains/${id}/endpoint-check`, { method: "POST", headers: { Cookie: cookie, Origin: allowedOrigin } }),
			);

		expect((await check(pending.id, "")).status).toBe(401);
		expect((await check(pending.id)).status).toBe(409);
		expect((await check("missing")).status).toBe(404);

		await domainRepository.markVerified(pending.id);
		const response = await check(pending.id);
		const body = (await response.json()) as { domain: { publicEndpoints: { results: { name: string; host: string; status: string; detail: string }[] } } };

		expect(response.status).toBe(200);
		expect(body.domain.publicEndpoints.results).toEqual([
			{
				name: "mta-sts",
				host: "mta-sts.proxy.example",
				status: "failed",
				detail: expect.stringContaining("Your reverse proxy probably has no site for mta-sts.proxy.example"),
			},
		]);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("changes the MTA-STS mode of a domain and shows its TLS reports", async () => {
		const domain = await domainRepository.create(administratorId, "policy.example");
		const change = (mode: string, cookie = adminCookie) =>
			app.handle(
				new Request(`http://localhost/api/v1/admin/domains/${domain.id}/mta-sts`, {
					method: "PUT",
					headers: { "Content-Type": "application/json", Cookie: cookie, Origin: allowedOrigin },
					body: JSON.stringify({ mode }),
				}),
			);

		expect((await change("enforce", "")).status).toBe(401);
		expect((await change("strict")).status).toBe(400);

		const response = await change("enforce");
		const body = (await response.json()) as {
			domain: { dns: { mtaStsMode: string; records: { host: string; phase: string }[] }; tlsReports: { reports: unknown[] } };
		};

		expect(response.status).toBe(200);
		expect(body.domain.dns.mtaStsMode).toBe("enforce");
		expect(body.domain.dns.records.some((record) => record.host === "_mta-sts.policy.example" && record.phase === "extras")).toBe(true);
		expect(body.domain.tlsReports.reports).toEqual([]);
	});

	test("manages mailbox aliases and the domain catch-all", async () => {
		const domain = await domainRepository.create(administratorId, "example.com");
		const [account] = await database<{ id: string }[]>`SELECT id FROM rabbitmail_accounts WHERE email = 'admin@example.com'`;
		await database`
      INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
      VALUES (${domain.id}, ${account!.id}, ${account!.id}, ${new Date().toISOString()})
    `;
		const request = (method: string, path: string, body?: unknown, cookie = adminCookie) =>
			app.handle(
				new Request(`http://localhost/api/v1/admin${path}`, {
					method,
					headers: { Cookie: cookie, Origin: allowedOrigin, ...(body !== undefined && { "Content-Type": "application/json" }) },
					...(body !== undefined && { body: JSON.stringify(body) }),
				}),
			);

		expect((await request("POST", `/mailboxes/${account!.id}/aliases`, { address: "sales@example.com" }, "")).status).toBe(401);
		expect((await request("POST", `/mailboxes/${account!.id}/aliases`, { address: "sales@other.example" })).status).toBe(400);

		const added = await request("POST", `/mailboxes/${account!.id}/aliases`, { address: "Sales@Example.com" });
		expect(added.status).toBe(201);
		expect(await added.json()).toEqual({ aliases: ["sales@example.com"] });

		const listed = (await (await request("GET", "/mailboxes")).json()) as { mailboxes: Array<{ email: string; aliases: string[] }> };
		expect(listed.mailboxes.find((mailbox) => mailbox.email === "admin@example.com")?.aliases).toEqual(["sales@example.com"]);

		expect(await (await request("DELETE", `/mailboxes/${account!.id}/aliases/sales%40example.com`)).json()).toEqual({ aliases: [] });
		expect((await request("DELETE", `/mailboxes/${account!.id}/aliases/sales%40example.com`)).status).toBe(404);

		expect((await request("PUT", `/domains/${domain.id}/catch-all`, { accountId: crypto.randomUUID() })).status).toBe(400);
		const caught = await request("PUT", `/domains/${domain.id}/catch-all`, { accountId: account!.id });
		expect(caught.status).toBe(200);
		expect(((await caught.json()) as { domain: { catchAll: string | null } }).domain.catchAll).toBe(account!.id);
		expect(
			((await (await request("PUT", `/domains/${domain.id}/catch-all`, { accountId: null })).json()) as { domain: { catchAll: string | null } }).domain
				.catchAll,
		).toBeNull();

		type Alternatives = {
			domain: { alternatives: Array<{ name: string; verifiedAt: string | null; records: Array<{ type: string; host: string; value: string }> }> };
		};
		expect((await request("POST", `/domains/${domain.id}/alternatives`, { name: "example.net" }, "")).status).toBe(401);
		expect((await request("POST", `/domains/${domain.id}/alternatives`, { name: "example.com" })).status).toBe(409);
		expect((await request("POST", `/domains/${domain.id}/alternatives`, { name: "bad name" })).status).toBe(400);
		const alternative = (await (await request("POST", `/domains/${domain.id}/alternatives`, { name: "Example.NET" })).json()) as Alternatives;
		const records = alternative.domain.alternatives[0]!.records;
		expect(alternative.domain.alternatives[0]).toMatchObject({ name: "example.net", verifiedAt: null });
		expect(records.map((record) => `${record.type} ${record.host}`)).toEqual([
			"TXT _rabbitmail-challenge.example.net",
			"MX example.net",
			"TXT example.net",
			"TXT _dmarc.example.net",
		]);
		expect(records[2]!.value).toBe("v=spf1 -all");
		expect((await request("POST", `/domains/${domain.id}/alternatives/example.net/verify`)).status).toBe(422);
		dns.verifiedTokens.add(records[0]!.value);
		const verified = (await (await request("POST", `/domains/${domain.id}/alternatives/example.net/verify`)).json()) as Alternatives;
		expect(verified.domain.alternatives[0]!.verifiedAt).not.toBeNull();
		expect((await request("DELETE", `/domains/${domain.id}/alternatives/example.net`)).status).toBe(200);
		expect((await request("DELETE", `/domains/${domain.id}/alternatives/example.net`)).status).toBe(404);
	});

	test("requires an authenticated administrator", async () => {
		const unauthenticated = await app.handle(new Request("http://localhost/api/v1/admin/overview"));

		expect(unauthenticated.status).toBe(401);

		const mailboxSession = await sessions.create((await accounts.findByEmail("admin@example.com"))!.id);
		const forbidden = await app.handle(
			new Request("http://localhost/api/v1/admin/session", {
				headers: { Cookie: `rabbitmail_session=${mailboxSession.token}` },
			}),
		);

		expect(forbidden.status).toBe(401);
	});

	test("signs in with dedicated credentials and rotates both values", async () => {
		const login = await app.handle(
			new Request("http://localhost/api/v1/admin/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "admin@example.com",
					password: bootstrapPassword,
				}),
			}),
		);
		const cookie = login.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
		const update = await app.handle(
			new Request("http://localhost/api/v1/admin/credentials", {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Cookie: cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "owner@example.com",
					currentPassword: bootstrapPassword,
					newPassword: "a new long administration password",
				}),
			}),
		);
		const oldSession = await app.handle(
			new Request("http://localhost/api/v1/admin/session", {
				headers: { Cookie: cookie },
			}),
		);
		const newLogin = await app.handle(
			new Request("http://localhost/api/v1/admin/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "owner@example.com",
					password: "a new long administration password",
				}),
			}),
		);

		expect(login.status).toBe(200);
		expect(cookie).toStartWith("rabbitmail_admin_session=");
		expect(update.status).toBe(200);
		expect(update.headers.get("set-cookie")).toContain("Max-Age=0");
		expect(oldSession.status).toBe(401);
		expect(newLogin.status).toBe(200);
	});

	test("reports server usage with configured account limits", async () => {
		const response = await app.handle(
			new Request("http://localhost/api/v1/admin/mailboxes", {
				headers: { Cookie: adminCookie },
			}),
		);
		const body = (await response.json()) as { mailboxes: unknown[] };

		expect(response.status).toBe(200);
		expect(body.mailboxes).toEqual([
			expect.objectContaining({
				email: "admin@example.com",
				mode: "zero-access",
				domainName: null,
				limits: { storageLimitBytes: null, monthlySendLimit: null, hourlySendLimit: null },
				effectiveLimits: {
					storageLimitBytes: 2_147_483_648,
					monthlySendLimit: 100,
					hourlySendLimit: 0,
				},
				receivedThisMonth: 0,
			}),
		]);
	});

	test("persists runtime limits and registration policy", async () => {
		const update = await app.handle(
			new Request("http://localhost/api/v1/admin/settings", {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					defaultStorageLimitBytes: 5_368_709_120,
					freeMonthlySendLimit: 250,
					registrationRequiresInvite: false,
					requireOutboundTls: true,
				}),
			}),
		);
		const invalid = await app.handle(
			new Request("http://localhost/api/v1/admin/settings", {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					defaultStorageLimitBytes: 5_368_709_120,
					freeMonthlySendLimit: 250,
					registrationRequiresInvite: false,
					requireOutboundTls: "yes",
				}),
			}),
		);
		expect(invalid.status).toBe(400);
		const response = await app.handle(
			new Request("http://localhost/api/v1/admin/settings", {
				headers: { Cookie: adminCookie },
			}),
		);
		const body = (await response.json()) as {
			settings: {
				defaultStorageLimitBytes: number;
				freeMonthlySendLimit: number;
				registrationRequiresInvite: boolean;
				requireOutboundTls?: boolean;
			};
		};

		expect(update.status).toBe(200);
		expect(response.status).toBe(200);
		expect(body.settings).toEqual({
			defaultStorageLimitBytes: 5_368_709_120,
			freeMonthlySendLimit: 250,
			registrationRequiresInvite: false,
			requireOutboundTls: true,
			...SECURITY_LOG_DEFAULTS,
		});
	});

	test("generates domain-independent license batches and redeems storage", async () => {
		const generated = await app.handle(
			new Request("http://localhost/api/v1/admin/licenses", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					kind: "storage",
					storageMegabytes: 10_000,
					durationDays: 30,
					sendCredits: null,
					quantity: 3,
					label: "Store batch",
				}),
			}),
		);
		const generatedBody = (await generated.json()) as {
			licenses: Array<{ key: string; storageBytes: number; durationDays: number }>;
		};
		const mailbox = await accounts.findByEmail("admin@example.com");
		const mailboxSession = await sessions.create(mailbox!.id);
		const redeemed = await app.handle(
			new Request("http://localhost/api/v1/licenses/redeem", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: `rabbitmail_session=${mailboxSession.token}`,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({ licenseKey: generatedBody.licenses[0]!.key }),
			}),
		);
		const redeemedBody = (await redeemed.json()) as {
			entitlements: { activeStorageBytes: number; storageGrants: Array<{ expiresAt: string }> };
		};

		expect(generated.status).toBe(201);
		expect(generatedBody.licenses).toHaveLength(3);
		expect(new Set(generatedBody.licenses.map((license) => license.key)).size).toBe(3);
		expect(generatedBody.licenses[0]).toEqual(
			expect.objectContaining({
				storageBytes: 10_000_000_000,
				durationDays: 30,
			}),
		);
		expect(generatedBody.licenses[0]!.key).toMatch(/^rml_[a-zA-Z0-9_-]{43}$/u);
		expect(redeemed.status).toBe(200);
		expect(redeemedBody.entitlements.activeStorageBytes).toBe(10_000_000_000);
		expect(redeemedBody.entitlements.storageGrants).toHaveLength(1);
	});

	test("lets an invited customer create and verify a new domain", async () => {
		const created = await app.handle(
			new Request("http://localhost/api/v1/admin/domain-setups", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					label: "New customer",
					maxAccounts: 5,
					storageLimitBytes: 1_000_000_000,
					monthlySendLimit: 100,
					validDays: 30,
				}),
			}),
		);
		const createdBody = (await created.json()) as { invitation: { secret: string } };
		const vault = await createVault("new customer master password");
		const registration = await app.handle(
			new Request("http://localhost/api/v1/auth/register", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "owner@newcustomer.com",
					authenticationPassword: "new customer authentication password",
					vaultRegistration: vault.registration,
					invitationCode: createdBody.invitation.secret,
				}),
			}),
		);
		const mailboxCookie = registration.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
		const managed = await app.handle(
			new Request("http://localhost/api/v1/domains", {
				headers: { Cookie: mailboxCookie },
			}),
		);
		const managedBody = (await managed.json()) as {
			domains: Array<{ id: string; name: string; verifiedAt: string | null }>;
		};
		const domain = managedBody.domains[0]!;
		const dnsGuide = await app.handle(
			new Request(`http://localhost/api/v1/domains/${domain.id}/dns`, {
				headers: { Cookie: mailboxCookie },
			}),
		);
		const stored = await domainRepository.findById(domain.id);
		dns.verifiedTokens.add(stored!.verificationToken);
		const verification = await app.handle(
			new Request(`http://localhost/api/v1/domains/${domain.id}/verify`, {
				method: "POST",
				headers: { Cookie: mailboxCookie, Origin: allowedOrigin },
			}),
		);

		expect(created.status).toBe(201);
		expect(createdBody.invitation.secret).toMatch(/^rms_[a-zA-Z0-9_-]{43}$/u);
		expect(registration.status).toBe(201);
		expect(managed.status).toBe(200);
		expect(domain).toEqual(
			expect.objectContaining({
				name: "newcustomer.com",
				verifiedAt: null,
			}),
		);
		expect(dnsGuide.status).toBe(200);
		expect(verification.status).toBe(200);
		expect((await domainRepository.findById(domain.id))?.verifiedAt).not.toBeNull();
	});

	test("creates a domain manager invitation that an account redeems only once", async () => {
		const domain = await domainRepository.create(administratorId, "customer1.com", { maxAccounts: 3, storageLimitBytes: 5_000_000, monthlySendLimit: 1000 });
		const created = await app.handle(
			new Request(`http://localhost/api/v1/admin/domains/${domain.id}/manager-invitations`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({ label: "Customer 1", validDays: null }),
			}),
		);
		const createdBody = (await created.json()) as { license: { key: string } };
		const managerVault = await createVault("manager master password");
		const registered = await app.handle(
			new Request("http://localhost/api/v1/auth/register", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "admin@customer1.com",
					authenticationPassword: "manager authentication password",
					vaultRegistration: managerVault.registration,
					managerInvitationCode: createdBody.license.key,
				}),
			}),
		);
		const registeredBody = (await registered.json()) as { account: { id: string } };
		const mailboxCookie = registered.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
		const repeated = await app.handle(
			new Request("http://localhost/api/v1/domain-manager-invitations/redeem", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: mailboxCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({ invitationCode: createdBody.license.key }),
			}),
		);
		const mailboxVault = await createVault("info mailbox master password");
		const createMailbox = (email: string) =>
			app.handle(
				new Request(`http://localhost/api/v1/domains/${domain.id}/accounts`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Cookie: mailboxCookie,
						Origin: allowedOrigin,
					},
					body: JSON.stringify({
						email,
						authenticationPassword: "temporary mailbox authentication password",
						vaultRegistration: mailboxVault.registration,
					}),
				}),
			);
		const mailbox = await createMailbox("info@customer1.com");
		const invitationResponse = await app.handle(
			new Request(`http://localhost/api/v1/domains/${domain.id}/invitations`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: mailboxCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "ziga@customer1.com",
					validDays: 7,
					storageLimitBytes: 1_000_000,
					monthlySendLimit: 10,
				}),
			}),
		);
		const invitationBody = (await invitationResponse.json()) as {
			invitation: { secret: string };
		};
		const overLimit = await createMailbox("support@customer1.com");
		const invitedVault = await createVault("invited mailbox master password");
		const invitedRegistration = await app.handle(
			new Request("http://localhost/api/v1/auth/register", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "ziga@customer1.com",
					authenticationPassword: "invited mailbox authentication password",
					vaultRegistration: invitedVault.registration,
					invitationCode: invitationBody.invitation.secret,
				}),
			}),
		);
		const invitedBody = (await invitedRegistration.json()) as { account: { id: string } };
		const invitedCookie = invitedRegistration.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
		const mailboxesAfterRegistration = await app.handle(
			new Request(`http://localhost/api/v1/domains/${domain.id}/accounts`, {
				headers: { Cookie: mailboxCookie },
			}),
		);
		const mailboxesAfterRegistrationBody = (await mailboxesAfterRegistration.json()) as {
			accounts: Array<{
				id: string;
				storageLimitBytes: number | null;
				monthlySendLimit: number | null;
			}>;
		};
		const invitedMailbox = mailboxesAfterRegistrationBody.accounts.find((account) => account.id === invitedBody.account.id);
		const updateLimits = await app.handle(
			new Request(`http://localhost/api/v1/domains/${domain.id}/accounts/${invitedBody.account.id}/limits`, {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Cookie: mailboxCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					storageLimitBytes: 2_000_000,
					monthlySendLimit: 20,
				}),
			}),
		);
		const updateLimitsBody = (await updateLimits.json()) as {
			account: { storageLimitBytes: number | null; monthlySendLimit: number | null };
		};
		const suspend = await app.handle(
			new Request(`http://localhost/api/v1/domains/${domain.id}/accounts/${invitedBody.account.id}/status`, {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Cookie: mailboxCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({ enabled: false }),
			}),
		);
		const suspendedSession = await app.handle(
			new Request("http://localhost/api/v1/auth/me", {
				headers: { Cookie: invitedCookie },
			}),
		);
		const domainUsage = await app.handle(
			new Request(`http://localhost/api/v1/domains/${domain.id}/usage`, {
				headers: { Cookie: mailboxCookie },
			}),
		);
		const domainUsageBody = (await domainUsage.json()) as {
			usage: {
				accountCount: number;
				activeInvitations: number;
				storageUsedBytes: number;
				sentThisMonth: number;
			};
		};
		const mailboxLogin = await accounts.authenticate("info@customer1.com", "temporary mailbox authentication password");
		const licenses = await app.handle(
			new Request("http://localhost/api/v1/admin/domain-manager-invitations", {
				headers: { Cookie: adminCookie },
			}),
		);
		const licensesBody = (await licenses.json()) as {
			licenses: Array<{ domainId: string; redeemedBy: string | null }>;
		};

		expect(created.status).toBe(201);
		expect(createdBody.license.key).toMatch(/^rmd_[a-zA-Z0-9_-]{43}$/u);
		expect(registered.status).toBe(201);
		expect(repeated.status).toBe(400);
		expect(mailbox.status).toBe(201);
		expect(invitationResponse.status).toBe(201);
		expect(invitationBody.invitation.secret).toMatch(/^rmm_[a-zA-Z0-9_-]{43}$/u);
		expect(overLimit.status).toBe(409);
		expect(invitedRegistration.status).toBe(201);
		expect(mailboxesAfterRegistration.status).toBe(200);
		expect(invitedMailbox).toEqual(
			expect.objectContaining({
				storageLimitBytes: 1_000_000,
				monthlySendLimit: 10,
			}),
		);
		expect(updateLimits.status).toBe(200);
		expect(updateLimitsBody.account).toEqual(
			expect.objectContaining({
				storageLimitBytes: 2_000_000,
				monthlySendLimit: 20,
			}),
		);
		expect(suspend.status).toBe(200);
		expect(suspendedSession.status).toBe(401);
		expect(domainUsage.status).toBe(200);
		expect(domainUsageBody.usage).toEqual({
			accountCount: 3,
			activeInvitations: 0,
			storageUsedBytes: 0,
			sentThisMonth: 0,
		});
		expect(await accounts.authenticate("ziga@customer1.com", "invited mailbox authentication password")).toBeNull();
		expect(mailboxLogin?.email).toBe("info@customer1.com");
		expect(licensesBody.licenses).toEqual([expect.objectContaining({ domainId: domain.id, redeemedBy: registeredBody.account.id })]);
	});

	test("creates a single-use zero-access invitation without handling vault keys", async () => {
		const limits = { storageLimitBytes: 1_000_000, monthlySendLimit: 3, hourlySendLimit: null };
		const domain = await domainRepository.create(administratorId, "example.com");
		const create = await app.handle(
			new Request("http://localhost/api/v1/admin/mailboxes", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({ email: "new@example.com", mode: "zero-access", validDays: 7, limits }),
			}),
		);
		const created = (await create.json()) as {
			invitation: { id: string; email: string; secret: string };
		};
		const vault = await createVault("new account master password");
		const register = await app.handle(
			new Request("http://localhost/api/v1/auth/register", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "new@example.com",
					authenticationPassword: "new server authentication password",
					vaultRegistration: vault.registration,
					invitationCode: created.invitation.secret,
				}),
			}),
		);
		const listed = await app.handle(
			new Request("http://localhost/api/v1/admin/invitations", {
				headers: { Cookie: adminCookie },
			}),
		);
		const listBody = (await listed.json()) as {
			invitations: Array<{ id: string; usedAt: string | null; secret?: string }>;
		};

		expect(create.status).toBe(201);
		expect(created.invitation.email).toBe("new@example.com");
		expect(created.invitation.secret).toMatch(/^rmi_[a-zA-Z0-9_-]{43}$/u);
		expect(register.status).toBe(201);
		expect(listBody.invitations[0]?.id).toBe(created.invitation.id);
		expect(listBody.invitations[0]?.usedAt).not.toBeNull();
		expect(listBody.invitations[0]?.secret).toBeUndefined();

		const mailboxes = (await (
			await app.handle(
				new Request("http://localhost/api/v1/admin/mailboxes", {
					headers: { Cookie: adminCookie },
				}),
			)
		).json()) as { mailboxes: Array<{ email: string; domainId: string | null; limits: unknown }> };

		expect(mailboxes.mailboxes.find((entry) => entry.email === "new@example.com")).toEqual(expect.objectContaining({ domainId: domain.id, limits }));
	});

	test("revokes an unused invitation", async () => {
		const created = await invitations.create(administratorId, "later@example.com", 7, {
			storageLimitBytes: null,
			monthlySendLimit: null,
			hourlySendLimit: null,
		});
		const revoke = (id: string) =>
			app.handle(
				new Request(`http://localhost/api/v1/admin/invitations/${id}`, {
					method: "DELETE",
					headers: { Cookie: adminCookie, Origin: allowedOrigin },
				}),
			);

		expect((await revoke(created.id)).status).toBe(204);
		expect((await revoke(created.id)).status).toBe(404);
		expect(await invitations.list()).toEqual([]);
	});

	test("deletes an empty domain", async () => {
		const domain = await domainRepository.create(administratorId, "empty.example");
		const response = await app.handle(
			new Request(`http://localhost/api/v1/admin/domains/${domain.id}`, {
				method: "DELETE",
				headers: { Cookie: adminCookie, Origin: allowedOrigin },
			}),
		);

		expect(response.status).toBe(204);
		expect(await domainRepository.findById(domain.id)).toBeNull();
	});

	test("creates, lists, and verifies a hosted domain", async () => {
		const create = await app.handle(
			new Request("http://localhost/api/v1/admin/domains", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					name: "Bücher.Example",
					maxAccounts: 5,
					storageLimitBytes: 5_368_709_120,
					monthlySendLimit: 1000,
				}),
			}),
		);
		const created = (await create.json()) as {
			domain: {
				id: string;
				name: string;
				dns: {
					nativeMailAvailable: boolean;
					records: Array<{ host: string; value: string; phase: string }>;
				};
			};
		};
		const ownership = created.domain.dns.records.find((record) => record.phase === "verification");

		expect(create.status).toBe(201);
		expect(created.domain.name).toBe("xn--bcher-kva.example");
		expect(created.domain.dns.nativeMailAvailable).toBe(false);
		expect(ownership?.host).toBe("_rabbitmail-challenge.xn--bcher-kva.example");

		const missing = await app.handle(
			new Request(`http://localhost/api/v1/admin/domains/${created.domain.id}/verify`, {
				method: "POST",
				headers: { Cookie: adminCookie, Origin: allowedOrigin },
			}),
		);
		expect(missing.status).toBe(422);

		dns.verifiedTokens.add(ownership?.value ?? "");
		const verified = await app.handle(
			new Request(`http://localhost/api/v1/admin/domains/${created.domain.id}/verify`, {
				method: "POST",
				headers: { Cookie: adminCookie, Origin: allowedOrigin },
			}),
		);
		const verifiedBody = (await verified.json()) as { domain: { verifiedAt: string | null } };

		expect(verified.status).toBe(200);
		expect(verifiedBody.domain.verifiedAt).not.toBeNull();

		const duplicate = await app.handle(
			new Request("http://localhost/api/v1/admin/domains", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					name: "xn--bcher-kva.example",
					maxAccounts: 5,
					storageLimitBytes: 5_368_709_120,
					monthlySendLimit: 1000,
				}),
			}),
		);
		expect(duplicate.status).toBe(409);
	});

	test("rejects domain mutations from an untrusted origin", async () => {
		const response = await app.handle(
			new Request("http://localhost/api/v1/admin/domains", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: adminCookie,
					Origin: "https://untrusted.example",
				},
				body: JSON.stringify({ name: "example.com" }),
			}),
		);

		expect(response.status).toBe(403);
	});
});
