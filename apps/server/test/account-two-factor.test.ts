import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { generateTOTP } from "@rabbit-company/totp";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { AccountTwoFactorRepository, AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { AccountRemoval } from "../src/services/account-removal.ts";

const origin = "https://mail.example.com";
const password = "account authentication password";

function codeAt(secret: string, offsetSteps = 0): Promise<string> {
	return generateTOTP(secret, { timestamp: Date.now() + offsetSteps * 30_000 });
}

describe("account two-factor sign-in", () => {
	let database: SQL;
	let app: ReturnType<typeof createServerApp>;
	let accountId: string;
	let adminCookie: string;
	let twoFactor: AccountTwoFactorRepository;

	const call = (method: string, path: string, body?: unknown, cookie?: string) =>
		app.handle(
			new Request(`http://localhost/api/v1/${path}`, {
				method,
				headers: {
					Origin: origin,
					...(body !== undefined && { "Content-Type": "application/json" }),
					...(cookie && { Cookie: cookie }),
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);

	const signIn = async (code?: string) => {
		const response = await call("POST", "auth/login", { email: "info@example.com", authenticationPassword: password, ...(code !== undefined && { code }) });
		return { response, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "" };
	};

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		const accounts = new AccountRepository(database);
		const sessions = new SessionRepository(database);
		const vault = await createVault("master password for the vault");
		accountId = (await accounts.create({ email: "info@example.com", authenticationPassword: password, vaultRegistration: vault.registration })).id;
		const administrators = new AdministratorRepository(database);
		const administratorSessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		adminCookie = `rabbitmail_admin_session=${(await administratorSessions.create(bootstrap!.administrator.id)).token}`;
		twoFactor = new AccountTwoFactorRepository(database, cipher);
		app = createServerApp(
			{ allowedOrigins: [origin], credentialRateLimit: 100 },
			{
				accounts,
				sessions,
				accountTwoFactor: twoFactor,
				accountRemoval: {
					remove: async (id: string) => {
						await accounts.delete(id);
					},
				} as unknown as AccountRemoval,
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
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("turns on, asks for a code at sign-in, and accepts each code once", async () => {
		const first = await signIn();
		expect(first.response.status).toBe(200);
		expect(await (await call("GET", "auth/two-factor", undefined, first.cookie)).json()).toEqual({ enabled: false, recoveryCodesLeft: 0 });

		expect((await call("POST", "auth/two-factor/setup", { password: "wrong" }, first.cookie)).status).toBe(403);
		const setup = (await (await call("POST", "auth/two-factor/setup", { password }, first.cookie)).json()) as { secret: string; uri: string };
		expect(setup.uri).toStartWith("otpauth://totp/RabbitMail%3Ainfo%40example.com?");

		expect((await call("POST", "auth/two-factor/confirm", { code: "000000" }, first.cookie)).status).toBe(400);
		const confirmed = await call("POST", "auth/two-factor/confirm", { code: await codeAt(setup.secret) }, first.cookie);
		const { recoveryCodes } = (await confirmed.json()) as { recoveryCodes: string[] };
		const fresh = confirmed.headers.get("set-cookie")?.split(";")[0] ?? "";
		expect(recoveryCodes).toHaveLength(10);
		expect((await call("GET", "auth/me", undefined, first.cookie)).status).toBe(401);
		expect((await call("GET", "auth/me", undefined, fresh)).status).toBe(200);

		const missing = await signIn();
		expect(missing.response.status).toBe(401);
		expect(await missing.response.json()).toEqual({ error: "Enter the code from your authenticator app", twoFactorRequired: true });

		const code = await codeAt(setup.secret, 1);
		expect((await signIn(code)).response.status).toBe(200);
		expect((await signIn(code)).response.status).toBe(401);
		expect((await signIn(recoveryCodes[0]!.toUpperCase().replaceAll("-", " "))).response.status).toBe(200);
		expect((await signIn(recoveryCodes[0]!)).response.status).toBe(401);

		const admin = (await (await call("GET", "admin/mailboxes", undefined, adminCookie)).json()) as { mailboxes: Array<{ twoFactor: boolean }> };
		expect(admin.mailboxes[0]!.twoFactor).toBe(true);

		const regenerated = await call("POST", "auth/two-factor/recovery-codes", { password, code: recoveryCodes[1] }, fresh);
		expect(((await regenerated.json()) as { recoveryCodes: string[] }).recoveryCodes).toHaveLength(10);
		expect((await signIn(recoveryCodes[2]!)).response.status).toBe(401);
	});

	test("locks after five wrong codes and needs a code to delete the account", async () => {
		const { cookie } = await signIn();
		const setup = (await (await call("POST", "auth/two-factor/setup", { password }, cookie)).json()) as { secret: string };
		const confirmed = await call("POST", "auth/two-factor/confirm", { code: await codeAt(setup.secret) }, cookie);
		const session = confirmed.headers.get("set-cookie")?.split(";")[0] ?? "";
		const { recoveryCodes } = (await confirmed.json()) as { recoveryCodes: string[] };

		expect((await call("DELETE", "auth/account", { password }, session)).status).toBe(400);

		for (let attempt = 1; attempt <= 4; attempt += 1) {
			expect((await signIn("123456")).response.status).toBe(401);
		}

		expect((await signIn("123456")).response.status).toBe(429);
		expect((await signIn(recoveryCodes[0]!)).response.status).toBe(429);

		expect((await call("DELETE", "auth/account", { password, code: recoveryCodes[1] }, session)).status).toBe(429);
		await database`UPDATE rabbitmail_account_two_factor SET locked_until = ${new Date(Date.now() - 1000).toISOString()}`;
		expect((await call("DELETE", "auth/account", { password, code: recoveryCodes[1] }, session)).status).toBe(200);
		expect(await twoFactor.enabled(accountId)).toBe(false);
	});

	test("counts wrong codes that arrive at the same time one by one", async () => {
		const { cookie } = await signIn();
		const setup = (await (await call("POST", "auth/two-factor/setup", { password }, cookie)).json()) as { secret: string };
		await call("POST", "auth/two-factor/confirm", { code: await codeAt(setup.secret) }, cookie);

		const results = await Promise.all(Array.from({ length: 12 }, (_, index) => twoFactor.verify(accountId, String(100000 + index))));
		expect(results).not.toContain("accepted");
		expect(results.filter((result) => result === "locked").length).toBeGreaterThanOrEqual(8);
		expect(await twoFactor.verify(accountId, await codeAt(setup.secret))).toBe("locked");
	});

	test("can be turned off by the owner or by an administrator", async () => {
		const { cookie } = await signIn();
		const setup = (await (await call("POST", "auth/two-factor/setup", { password }, cookie)).json()) as { secret: string };
		const confirmed = await call("POST", "auth/two-factor/confirm", { code: await codeAt(setup.secret) }, cookie);
		const session = confirmed.headers.get("set-cookie")?.split(";")[0] ?? "";
		const { recoveryCodes } = (await confirmed.json()) as { recoveryCodes: string[] };

		expect((await call("POST", "auth/two-factor/disable", { password }, session)).status).toBe(400);
		const disabled = await call("POST", "auth/two-factor/disable", { password, code: recoveryCodes[0] }, session);
		expect(await disabled.json()).toEqual({ enabled: false, recoveryCodesLeft: 0 });
		expect((await signIn()).response.status).toBe(200);

		const again = (await (await call("POST", "auth/two-factor/setup", { password }, session)).json()) as { secret: string };
		await call("POST", "auth/two-factor/confirm", { code: await codeAt(again.secret, 1) }, session);
		expect((await signIn()).response.status).toBe(401);

		const reset = await call("POST", `admin/mailboxes/${accountId}/two-factor/disable`, undefined, adminCookie);
		expect(reset.status).toBe(200);
		expect((await signIn()).response.status).toBe(200);
	});
});
