import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { generateTOTP } from "@rabbit-company/totp";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { AdminTokenRepository, MAX_ADMIN_TOKENS } from "../src/database/admin-token-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { PasskeyRepository } from "../src/database/passkey-repository.ts";
import { SecurityLogRepository } from "../src/database/security-log-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { adminAuditAction } from "../src/routes/audit.ts";
import {
	ADMIN_TOKEN_ROUTES,
	AdminTokenService,
	adminTokenRoute,
	addressAllowed,
	normalizeAddresses,
	normalizeScopes,
	scopeAllows,
} from "../src/services/admin-tokens.ts";
import { PasskeyService } from "../src/services/passkeys.ts";
import { SecurityLog } from "../src/services/security-log.ts";

const origin = "https://mail.example.com";

describe("admin API tokens", () => {
	let database: SQL;
	let administratorId: string;
	let administratorPassword: string;
	let administratorTwoFactor: AdministratorTwoFactorRepository;
	let adminCookie: string;
	let securityLog: SecurityLog;
	let now: number;
	let failures: string[];
	let app: ReturnType<typeof createServerApp>;

	const call = (
		path: string,
		options: { method?: string; body?: unknown; cookie?: string; token?: string; origin?: string | null; address?: string; authorization?: string } = {},
	) =>
		// Requests arrive from a reverse proxy at 10.0.0.1, which names the caller in X-Forwarded-For
		app.handleBun(
			new Request(`http://localhost${path}`, {
				method: options.method ?? (options.body === undefined ? "GET" : "POST"),
				headers: {
					"X-Forwarded-For": options.address ?? "203.0.113.10",
					...(options.origin !== undefined && options.origin !== null && { Origin: options.origin }),
					...(options.body !== undefined && { "Content-Type": "application/json" }),
					...(options.cookie && { Cookie: options.cookie }),
					...(options.token && { Authorization: `Bearer ${options.token}` }),
					...(options.authorization && { Authorization: options.authorization }),
				},
				...(options.body !== undefined && { body: JSON.stringify(options.body) }),
			}),
			{ requestIP: () => ({ address: "10.0.0.1" }) },
		);

	const json = async <T = Record<string, unknown>>(response: Response): Promise<T> => (await response.json()) as T;

	const create = (body: Record<string, unknown>) =>
		call("/api/v1/admin/api-tokens", {
			body: { name: "Backup bot", scopes: ["settings:read"], expiresInDays: 90, allowedAddresses: [], password: administratorPassword, ...body },
			cookie: adminCookie,
			origin,
		});

	const token = async (body: Record<string, unknown> = {}) => {
		const response = await create(body);
		expect(response.status).toBe(201);
		return json<{ secret: string; token: { id: string; name: string; prefix: string; scopes: string[]; expiresAt: string | null } }>(response);
	};

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		now = Date.now();
		failures = [];
		const accounts = new AccountRepository(database);
		const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		administratorTwoFactor = new AdministratorTwoFactorRepository(database, cipher);
		const administrators = new AdministratorRepository(database);
		const administratorSessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		administratorId = bootstrap!.administrator.id;
		administratorPassword = bootstrap!.password;
		adminCookie = `rabbitmail_admin_session=${(await administratorSessions.create(administratorId)).token}`;
		securityLog = new SecurityLog({
			repository: new SecurityLogRepository(database),
			settings: async () => ({}),
			accounts,
			serverName: "mail.example.com",
			deliver: async () => undefined,
		});
		app = createServerApp(
			{ allowedOrigins: [origin], credentialRateLimit: 1000, trustedProxies: ["10.0.0.0/8", "fd00::/8"] },
			{
				accounts,
				sessions: new SessionRepository(database),
				securityLog,
				passkeys: new PasskeyService(new PasskeyRepository(database)),
				adminTokens: new AdminTokenService(new AdminTokenRepository(database), {
					now: () => new Date(now),
					onFailure: (address) => void failures.push(address),
				}),
				admin: new AdminRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => false },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions,
				administratorTwoFactor,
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

	test("creates a token only after the password and shows the secret once", async () => {
		expect((await create({ password: "wrong password" })).status).toBe(401);
		expect((await call("/api/v1/admin/api-tokens", { body: { name: "x" }, origin })).status).toBe(401);

		const created = await token({ name: "  Backup   bot ", scopes: ["settings:read", "mailboxes:write", "mailboxes:read"] });
		expect(created.secret).toMatch(/^rma_[A-Za-z0-9_-]{43}$/u);
		expect(created.token).toMatchObject({ name: "Backup bot", prefix: created.secret.slice(0, 12), scopes: ["mailboxes:write", "settings:read"] });
		expect(Date.parse(created.token.expiresAt ?? "") - now).toBe(90 * 24 * 60 * 60 * 1000);

		const listed = await call("/api/v1/admin/api-tokens", { cookie: adminCookie });
		const body = await listed.text();
		expect(listed.status).toBe(200);
		expect(body).toContain("Backup bot");
		expect(body).not.toContain(created.secret);

		const stored = await database<Array<{ token_hash: string }>>`SELECT token_hash FROM rabbitmail_admin_tokens`;
		expect(stored[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/u);
		expect(JSON.stringify(stored)).not.toContain(created.secret);

		expect((await create({ name: "backup BOT" })).status).toBe(409);
		expect((await create({ name: "Other", scopes: ["everything:read"] })).status).toBe(400);
		expect((await create({ name: "Other", scopes: [] })).status).toBe(400);
		expect((await create({ name: "Other", expiresInDays: 12 })).status).toBe(400);
		expect((await create({ name: "Other", allowedAddresses: ["10.0.0.0/40"] })).status).toBe(400);
		expect((await create({ name: "Other", extra: true })).status).toBe(400);
	});

	test("asks for the authenticator code when two-factor sign-in is on", async () => {
		const enrollment = await administratorTwoFactor.begin(administratorId, "admin@example.com");
		await administratorTwoFactor.confirm(administratorId, await generateTOTP(enrollment.secret));

		const missing = await create({});
		expect(missing.status).toBe(401);
		expect(await json(missing)).toMatchObject({ twoFactorRequired: true });
		expect((await create({ code: "000000" })).status).toBe(401);
		expect((await create({ code: await generateTOTP(enrollment.secret, { timestamp: Date.now() + 30_000 }) })).status).toBe(201);
	});

	test("reads and writes only within its scopes", async () => {
		const reader = (await token({ name: "Reader", scopes: ["settings:read", "monitoring:read"] })).secret;
		const writer = (await token({ name: "Writer", scopes: ["settings:write"] })).secret;

		expect((await call("/api/v1/admin/settings", { token: reader })).status).toBe(200);
		expect((await call("/api/v1/admin/overview", { token: reader })).status).toBe(200);

		const current = await json<{ settings: Record<string, unknown> }>(await call("/api/v1/admin/settings", { token: writer }));
		const denied = await call("/api/v1/admin/settings", { method: "PUT", body: current.settings, token: reader });
		expect(denied.status).toBe(403);
		expect((await json<{ error: string }>(denied)).error).toBe("This API token needs the settings:write scope");

		expect(
			(await call("/api/v1/admin/settings", { method: "PUT", body: { ...current.settings, registrationRequiresInvite: false }, token: writer })).status,
		).toBe(200);
		expect((await call("/api/v1/admin/mailboxes", { token: writer })).status).toBe(403);
		expect((await call("/api/v1/admin/overview", { token: writer })).status).toBe(403);

		const session = await json<{ admin: { email: string }; token: { name: string; scopes: string[] } }>(await call("/api/v1/admin/session", { token: reader }));
		expect(session.token).toMatchObject({ name: "Reader", scopes: ["monitoring:read", "settings:read"] });
	});

	test("never reaches what belongs to the console", async () => {
		const all = (
			await token({
				name: "Everything",
				scopes: ["mailboxes:write", "domains:write", "delivery:write", "monitoring:write", "settings:write"],
			})
		).secret;

		for (const [method, path, body] of [
			["GET", "/api/v1/admin/api-tokens", undefined],
			["POST", "/api/v1/admin/api-tokens", { name: "Escalated", scopes: ["settings:write"], expiresInDays: null, allowedAddresses: [], password: "x" }],
			["DELETE", "/api/v1/admin/api-tokens/anything", undefined],
			["PUT", "/api/v1/admin/credentials", { email: "evil@example.com", currentPassword: "x", newPassword: "y".repeat(20) }],
			["POST", "/api/v1/admin/two-factor/disable", { password: "x", code: "000000" }],
			["POST", "/api/v1/admin/passkeys/options", { password: "x" }],
			["GET", "/api/v1/admin/passkeys", undefined],
			["GET", "/api/v1/admin/licenses", undefined],
			["GET", "/api/v1/admin/settings/", undefined],
		] as const) {
			const response = await call(path, { method, ...(body !== undefined && { body }), token: all });
			expect([path, response.status]).toEqual([path, 403]);
		}

		expect((await new AdminTokenRepository(database).list(administratorId)).map((item) => item.name)).toEqual(["Everything"]);
	});

	test("logs every change with the token name and records the last use of reads", async () => {
		const created = await token({ name: "Provisioning", scopes: ["settings:write"] });
		const current = await json<{ settings: Record<string, unknown> }>(await call("/api/v1/admin/settings", { token: created.secret, address: "198.51.100.7" }));
		expect((await call("/api/v1/admin/settings", { method: "PUT", body: current.settings, token: created.secret })).status).toBe(200);

		const entries = await securityLog.auditLog(100);
		expect(entries.map((entry) => [entry.actor, entry.action, entry.target]).sort()).toEqual([
			["API token Provisioning", "Changed server settings", ""],
			["admin@example.com", "Created an API token", "Provisioning"],
		]);

		const [stored] = await new AdminTokenRepository(database).list(administratorId);
		expect(stored?.lastUsedAddress).toBe("203.0.113.10");
		expect(stored?.lastUsedAt).not.toBeNull();

		const revoked = await call(`/api/v1/admin/api-tokens/${created.token.id}`, { method: "DELETE", cookie: adminCookie, origin });
		expect(revoked.status).toBe(200);
		expect((await securityLog.auditLog(100)).find((entry) => entry.action === "Revoked an API token")).toMatchObject({
			actor: "admin@example.com",
			target: "Provisioning",
		});
		expect((await call("/api/v1/admin/settings", { token: created.secret })).status).toBe(401);
	});

	test("stops working after it expires and only from the allowed networks", async () => {
		const short = (await token({ name: "Short", expiresInDays: 7 })).secret;
		const fenced = (await token({ name: "Fenced", allowedAddresses: ["198.51.100.0/24", "2001:db8::/32"] })).secret;

		expect((await call("/api/v1/admin/settings", { token: fenced, address: "198.51.100.200" })).status).toBe(200);
		expect((await call("/api/v1/admin/settings", { token: fenced, address: "2001:db8::5" })).status).toBe(200);
		expect((await call("/api/v1/admin/settings", { token: fenced, address: "203.0.113.10" })).status).toBe(403);

		expect((await call("/api/v1/admin/settings", { token: short })).status).toBe(200);
		now += 7 * 24 * 60 * 60 * 1000;
		const expired = await call("/api/v1/admin/settings", { token: short });
		expect(expired.status).toBe(401);
		expect(expired.headers.get("www-authenticate")).toContain("Bearer");
	});

	test("locks out an address after ten wrong tokens and reports each failure", async () => {
		const valid = (await token({})).secret;

		for (let attempt = 0; attempt < 10; attempt += 1) {
			expect((await call("/api/v1/admin/settings", { token: `rma_${"A".repeat(43)}`, address: "192.0.2.50" })).status).toBe(401);
		}

		expect((await call("/api/v1/admin/settings", { token: valid, address: "192.0.2.50" })).status).toBe(429);
		expect((await call("/api/v1/admin/settings", { token: valid, address: "192.0.2.51" })).status).toBe(200);
		expect(failures).toHaveLength(10);
		expect((await call("/api/v1/admin/settings", { authorization: "Bearer", address: "192.0.2.52" })).status).toBe(401);
		expect((await call("/api/v1/admin/settings", { method: "PUT", body: {}, token: `rma_${"B".repeat(43)}`, address: "192.0.2.53" })).status).toBe(401);
		expect(failures).toHaveLength(11);
	});

	test("keeps console sessions working and ignores the cookie when a token is sent", async () => {
		const reader = (await token({ scopes: ["monitoring:read"] })).secret;
		expect((await call("/api/v1/admin/settings", { cookie: adminCookie })).status).toBe(200);
		expect((await call("/api/v1/admin/settings", { cookie: adminCookie, token: reader })).status).toBe(403);
		expect((await call("/api/v1/admin/settings", { method: "PUT", body: {}, cookie: adminCookie, origin: "https://evil.example" })).status).toBe(403);
	});

	test("limits how many tokens exist", async () => {
		for (let index = 0; index < MAX_ADMIN_TOKENS; index += 1) {
			await token({ name: `Token ${index}` });
		}

		expect((await create({ name: "One too many" })).status).toBe(409);
	});
});

describe("admin token rules", () => {
	test("every change a token can make lands in the audit log", () => {
		const checks = new Set([
			"POST /api/v1/admin/spam/test",
			"POST /api/v1/admin/relay/test",
			"POST /api/v1/admin/blocklists/check",
			"POST /api/v1/admin/domains/x/endpoint-check",
			"POST /api/v1/admin/webhooks/x/test",
		]);

		for (const route of ADMIN_TOKEN_ROUTES.filter((candidate) => candidate.method !== "GET")) {
			const path = route.path.replace(/:[a-zA-Z]+/gu, "x");
			const key = `${route.method} ${path}`;
			expect([key, checks.has(key) || adminAuditAction(route.method, path) !== null]).toEqual([key, true]);
		}
	});

	test("keeps console sign-in, tokens, edges and licenses out of reach", () => {
		for (const [method, path] of [
			["POST", "/api/v1/admin/login"],
			["POST", "/api/v1/admin/edges"],
			["PUT", "/api/v1/admin/edges/settings"],
			["DELETE", "/api/v1/admin/edges/x"],
			["POST", "/api/v1/admin/licenses"],
			["POST", "/api/v1/admin/metrics/token"],
			["PUT", "/api/v1/admin/relay"],
			["POST", "/api/v1/admin/relay/test"],
			["PUT", "/api/v1/admin/spam"],
			["POST", "/api/v1/admin/spam/test"],
			["POST", "/api/v1/admin/passkeys/sign-in"],
			["POST", "/api/v1/admin/two-factor/setup"],
			["GET", "/api/v1/admin/api-tokens"],
			["GET", "/api/v1/admin/mailboxes/x/../../api-tokens"],
		]) {
			expect([method, path, adminTokenRoute(method!, path!)]).toEqual([method, path, null]);
		}

		expect(adminTokenRoute("HEAD", "/api/v1/admin/mailboxes")).toEqual({ scope: "mailboxes:read" });
	});

	test("write scopes include reading and scopes are normalized", () => {
		expect(scopeAllows(["mailboxes:write"], "mailboxes:read")).toBe(true);
		expect(scopeAllows(["mailboxes:read"], "mailboxes:write")).toBe(false);
		expect(scopeAllows(["domains:write"], "mailboxes:read")).toBe(false);
		expect(scopeAllows([], null)).toBe(true);
		expect(normalizeScopes(["settings:read", "domains:write", "domains:read"])).toEqual(["domains:write", "settings:read"]);
		expect(() => normalizeScopes(["domains:admin"])).toThrow();
		expect(() => normalizeScopes(["domains:read:extra"])).toThrow();
	});

	test("matches addresses and networks", () => {
		expect(normalizeAddresses(["10.0.0.0/8", " 192.0.2.4 ", "2001:DB8::/32", "10.0.0.0/8"])).toEqual(["10.0.0.0/8", "192.0.2.4", "2001:db8::/32"]);
		expect(() => normalizeAddresses(["example.com"])).toThrow();
		expect(() => normalizeAddresses(["10.0.0.0/0"])).toThrow();
		expect(() => normalizeAddresses(["10.0.0.0/8/1"])).toThrow();
		expect(addressAllowed([], "")).toBe(true);
		expect(addressAllowed(["10.0.0.0/8"], "10.9.9.9")).toBe(true);
		expect(addressAllowed(["10.0.0.0/8"], "::ffff:10.9.9.9")).toBe(true);
		expect(addressAllowed(["10.0.0.0/8"], "11.0.0.1")).toBe(false);
		expect(addressAllowed(["192.0.2.4"], "192.0.2.4")).toBe(true);
		expect(addressAllowed(["2001:db8::/32"], "2001:db8:1::1")).toBe(true);
		expect(addressAllowed(["10.0.0.0/8"], "")).toBe(false);
	});
});
