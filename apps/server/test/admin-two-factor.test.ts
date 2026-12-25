import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { generateTOTP } from "@rabbit-company/totp";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { PasskeyRepository } from "../src/database/passkey-repository.ts";
import { AdminTokenRepository } from "../src/database/admin-token-repository.ts";

const origin = "https://admin.example.com";

function codeAt(secret: string, time: Date): Promise<string> {
	return generateTOTP(secret, { timestamp: time.valueOf() });
}

describe("administrator two-factor sign-in", () => {
	let database: SQL;
	let administrators: AdministratorRepository;
	let sessions: AdministratorSessionRepository;
	let twoFactor: AdministratorTwoFactorRepository;
	let app: ReturnType<typeof createServerApp>;
	let administratorId: string;
	let password: string;

	const call = (path: string, body?: unknown, cookie?: string) =>
		app.handle(
			new Request(`http://localhost/api/v1/admin/${path}`, {
				method: body === undefined ? "GET" : "POST",
				headers: {
					Origin: origin,
					...(body !== undefined && { "Content-Type": "application/json" }),
					...(cookie && { Cookie: cookie }),
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);

	const signIn = async (code?: string) => {
		const response = await call("login", {
			email: "admin@example.com",
			password,
			...(code !== undefined && { code }),
		});
		const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
		return { response, cookie };
	};

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		administrators = new AdministratorRepository(database);
		sessions = new AdministratorSessionRepository(database);
		twoFactor = new AdministratorTwoFactorRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		const bootstrap = await administrators.bootstrap();
		administratorId = bootstrap!.administrator.id;
		password = bootstrap!.password;
		app = createServerApp(
			{ allowedOrigins: [origin], credentialRateLimit: 100 },
			{
				accounts: new AccountRepository(database),
				sessions: new SessionRepository(database),
				admin: new AdminRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => false },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions: sessions,
				administratorTwoFactor: twoFactor,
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

	test("loading the two-factor status does not use up sign-in attempts", async () => {
		const limited = createServerApp(
			{ allowedOrigins: [origin], credentialRateLimit: 3 },
			{
				accounts: new AccountRepository(database),
				sessions: new SessionRepository(database),
				admin: new AdminRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => false },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions: sessions,
				administratorTwoFactor: twoFactor,
				serverSettings: new ServerSettingsRepository(database),
				domainAccess: new DomainAccessRepository(database),
				licenses: new LicenseRepository(database),
				domainSetups: new DomainSetupRepository(database),
			},
		);
		const cookie = `rabbitmail_admin_session=${(await sessions.create(administratorId)).token}`;

		for (let attempt = 0; attempt < 10; attempt += 1) {
			const status = await limited.handle(new Request("http://localhost/api/v1/admin/two-factor", { headers: { Origin: origin, Cookie: cookie } }));
			expect(status.status).toBe(200);
		}

		const signIn = () =>
			limited.handle(
				new Request("http://localhost/api/v1/admin/login", {
					method: "POST",
					headers: { Origin: origin, "Content-Type": "application/json" },
					body: JSON.stringify({ email: "admin@example.com", password: "wrong password" }),
				}),
			);
		expect((await signIn()).status).toBe(401);
		expect((await signIn()).status).toBe(401);
		expect((await signIn()).status).toBe(401);
		expect((await signIn()).status).toBe(429);
	});

	test("accepts each authenticator code once and tolerates one step of drift", async () => {
		const now = new Date("2026-12-09T12:00:10Z");
		const { secret } = await twoFactor.begin(administratorId, "admin@example.com", now);

		expect(await twoFactor.confirm(administratorId, "000000", now)).toBeNull();
		expect(await twoFactor.confirm(administratorId, await codeAt(secret, now), now)).toHaveLength(10);

		const later = new Date(now.valueOf() + 30_000);
		const code = await codeAt(secret, later);

		expect(await twoFactor.verify(administratorId, code, later)).toBe("accepted");
		expect(await twoFactor.verify(administratorId, code, later)).toBe("rejected");
		expect(await twoFactor.verify(administratorId, await codeAt(secret, now), later)).toBe("rejected");

		const drifted = new Date(later.valueOf() + 60_000);
		expect(await twoFactor.verify(administratorId, await codeAt(secret, new Date(drifted.valueOf() + 30_000)), drifted)).toBe("accepted");
		expect(await twoFactor.verify(administratorId, await codeAt(secret, new Date(drifted.valueOf() + 120_000)), drifted)).toBe("rejected");
	});

	test("locks code entry after five wrong codes", async () => {
		const now = new Date("2026-12-09T12:00:00Z");
		const { secret } = await twoFactor.begin(administratorId, "admin@example.com", now);
		await twoFactor.confirm(administratorId, await codeAt(secret, now), now);
		const later = new Date(now.valueOf() + 60_000);

		for (let attempt = 0; attempt < 4; attempt += 1) {
			expect(await twoFactor.verify(administratorId, "111111", later)).toBe("rejected");
		}

		expect(await twoFactor.verify(administratorId, "111111", later)).toBe("locked");
		expect(await twoFactor.verify(administratorId, await codeAt(secret, later), later)).toBe("locked");

		const unlocked = new Date(later.valueOf() + 16 * 60_000);
		expect(await twoFactor.verify(administratorId, await codeAt(secret, unlocked), unlocked)).toBe("accepted");
	});

	test("turns on, signs in with a code or a recovery code, and turns off", async () => {
		const first = await signIn();
		expect(first.response.status).toBe(200);
		const other = await signIn();

		expect((await call("two-factor/setup", { password: "wrong password" }, first.cookie)).status).toBe(401);

		const setup = await call("two-factor/setup", { password }, first.cookie);
		expect(setup.status).toBe(200);
		const { secret, uri } = (await setup.json()) as { secret: string; uri: string };
		expect(uri).toStartWith("otpauth://totp/RabbitMail%3Aadmin%40example.com?secret=");
		expect(await (await call("two-factor", undefined, first.cookie)).json()).toEqual({ enabled: false, recoveryCodesLeft: 0 });

		const confirm = await call("two-factor/confirm", { code: await codeAt(secret, new Date()) }, first.cookie);
		expect(confirm.status).toBe(200);
		const { recoveryCodes } = (await confirm.json()) as { recoveryCodes: string[] };
		expect(recoveryCodes).toHaveLength(10);
		expect(recoveryCodes[0]).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/u);
		expect((await call("session", undefined, other.cookie)).status).toBe(401);
		expect((await call("session", undefined, first.cookie)).status).toBe(200);

		const missing = await signIn();
		expect(missing.response.status).toBe(401);
		expect(await missing.response.json()).toMatchObject({ twoFactorRequired: true });
		expect(missing.cookie).toBe("");
		expect((await signIn("123456")).response.status).toBe(401);

		const withCode = await signIn(await codeAt(secret, new Date(Date.now() + 30_000)));
		expect(withCode.response.status).toBe(200);

		const recovery = recoveryCodes[0]!.toUpperCase().replaceAll("-", " ");
		expect((await signIn(recovery)).response.status).toBe(200);
		expect((await signIn(recovery)).response.status).toBe(401);
		expect(await (await call("two-factor", undefined, first.cookie)).json()).toEqual({ enabled: true, recoveryCodesLeft: 9 });

		const regenerated = await call("two-factor/recovery-codes", { password, code: recoveryCodes[1] }, first.cookie);
		expect(regenerated.status).toBe(200);
		expect((await signIn(recoveryCodes[2]!)).response.status).toBe(401);

		expect((await call("two-factor/disable", { password, code: "000000" }, first.cookie)).status).toBe(401);
		const fresh = ((await regenerated.json()) as { recoveryCodes: string[] }).recoveryCodes;
		const disable = await call("two-factor/disable", { password, code: fresh[0] }, first.cookie);
		expect(disable.status).toBe(200);
		expect((await signIn()).response.status).toBe(200);
	});

	test("a reset from the command line clears two-factor sign-in, sessions, passkeys and API tokens", async () => {
		const now = new Date();
		const { secret } = await twoFactor.begin(administratorId, "admin@example.com", now);
		await twoFactor.confirm(administratorId, await codeAt(secret, now), now);
		const session = await sessions.create(administratorId);
		const passkeys = new PasskeyRepository(database);
		const tokens = new AdminTokenRepository(database);
		await passkeys.add(
			{ kind: "administrator", id: administratorId },
			{ credentialId: "credential", publicKey: "key", algorithm: -7, signCount: 0, transports: [], rpId: "mail.example.com", label: "Laptop", backedUp: false },
		);
		await tokens.create(administratorId, "0".repeat(64), { name: "Bot", prefix: "rma_test", scopes: ["settings:read"], allowedAddresses: [], expiresAt: null });

		const reset = await administrators.resetPassword("ADMIN@example.com");
		expect(reset?.password).not.toBe(password);
		expect(await twoFactor.enabled(administratorId)).toBe(false);
		expect(await sessions.resolve(session.token)).toBeNull();
		expect(await passkeys.list({ kind: "administrator", id: administratorId })).toEqual([]);
		expect(await tokens.list(administratorId)).toEqual([]);

		password = reset!.password;
		expect((await signIn()).response.status).toBe(200);
	});
});
