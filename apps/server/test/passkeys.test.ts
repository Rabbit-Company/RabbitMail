import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { generateTOTP } from "@rabbit-company/totp";
import type { CreationOptionsJSON, RequestOptionsJSON } from "@rabbit-company/webauthn";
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
import { PasskeyRepository } from "../src/database/passkey-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { AccountTwoFactorRepository, AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { PasskeyService } from "../src/services/passkeys.ts";
import { SoftwareAuthenticator } from "./fixtures/software-authenticator.ts";

const origin = "https://mail.example.com";
const otherOrigin = "https://webmail.example.net";
const password = "server authentication password";

describe("passkeys", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let accountTwoFactor: AccountTwoFactorRepository;
	let administratorSessions: AdministratorSessionRepository;
	let administratorTwoFactor: AdministratorTwoFactorRepository;
	let administratorId: string;
	let administratorPassword: string;
	let accountId: string;
	let cookie: string;
	let adminCookie: string;
	let now: number;
	let app: ReturnType<typeof createServerApp>;

	const call = (path: string, options: { method?: string; body?: unknown; cookie?: string; origin?: string | null } = {}) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				method: options.method ?? (options.body === undefined ? "GET" : "POST"),
				headers: {
					...(options.origin !== null && { Origin: options.origin ?? origin }),
					...(options.body !== undefined && { "Content-Type": "application/json" }),
					...(options.cookie && { Cookie: options.cookie }),
				},
				...(options.body !== undefined && { body: JSON.stringify(options.body) }),
			}),
		);

	const json = async <T = Record<string, unknown>>(response: Response): Promise<T> => (await response.json()) as T;

	const addPasskey = async (authenticator: SoftwareAuthenticator, label = "Laptop", base = "/api/v1/auth/passkeys", session = cookie, secret = password) => {
		const started = await call(`${base}/options`, { body: { password: secret }, cookie: session, origin: authenticator.origin });
		expect(started.status).toBe(200);
		const { options } = await json<{ options: CreationOptionsJSON }>(started);
		return call(base, { body: { label, credential: await authenticator.register(options) }, cookie: session, origin: authenticator.origin });
	};

	const signIn = async (authenticator: SoftwareAuthenticator, base = "/api/v1/auth/passkeys", tamper = {}) => {
		const started = await call(`${base}/sign-in/options`, { body: {}, origin: authenticator.origin });
		expect(started.status).toBe(200);
		const { options } = await json<{ options: RequestOptionsJSON }>(started);
		return call(`${base}/sign-in`, { body: { credential: await authenticator.authenticate(options, tamper) }, origin: authenticator.origin });
	};

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		now = Date.now();
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		accountTwoFactor = new AccountTwoFactorRepository(database, cipher);
		administratorTwoFactor = new AdministratorTwoFactorRepository(database, cipher);
		const administrators = new AdministratorRepository(database);
		administratorSessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		administratorId = bootstrap!.administrator.id;
		administratorPassword = bootstrap!.password;
		const vault = await createVault("master password for the vault");
		accountId = (await accounts.create({ email: "ana@example.com", authenticationPassword: password, vaultRegistration: vault.registration })).id;
		cookie = `rabbitmail_session=${(await sessions.create(accountId)).token}`;
		adminCookie = `rabbitmail_admin_session=${(await administratorSessions.create(administratorId)).token}`;
		app = createServerApp(
			{ allowedOrigins: [origin, otherOrigin, "tauri://localhost", "https://203.0.113.9"], credentialRateLimit: 1000 },
			{
				accounts,
				sessions,
				accountTwoFactor,
				passkeys: new PasskeyService(new PasskeyRepository(database), { now: () => now }),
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
				accountRemoval: { remove: async () => true } as never,
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("adds a passkey only after the password and signs in with it without one", async () => {
		const authenticator = await SoftwareAuthenticator.create(origin);

		expect((await call("/api/v1/auth/passkeys/options", { body: { password: "wrong" }, cookie })).status).toBe(403);
		expect((await call("/api/v1/auth/passkeys/options", { body: { password } })).status).toBe(401);

		const added = await addPasskey(authenticator, "  Work   laptop ");
		expect(added.status).toBe(201);
		const body = await json<{ passkey: { label: string; rpId: string; credentialId: string } }>(added);
		expect(body.passkey).toMatchObject({ label: "Work laptop", rpId: "mail.example.com", credentialId: authenticator.id });

		const listed = await json<{ passkeys: Array<{ label: string }> }>(await call("/api/v1/auth/passkeys", { cookie }));
		expect(listed.passkeys.map((passkey) => passkey.label)).toEqual(["Work laptop"]);

		const signedIn = await signIn(authenticator);
		expect(signedIn.status).toBe(200);
		expect(signedIn.headers.get("set-cookie")).toContain("rabbitmail_session=");
		expect((await json<{ account: { email: string } }>(signedIn)).account.email).toBe("ana@example.com");

		const stored = await new PasskeyRepository(database).findByCredential(authenticator.id);
		expect(stored?.signCount).toBe(1);
		expect(stored?.lastUsedAt).not.toBeNull();
	});

	test("asks for the two-factor code before adding a passkey and skips it when signing in with one", async () => {
		const enrollment = await accountTwoFactor.begin(accountId, "ana@example.com");
		await accountTwoFactor.confirm(accountId, await generateTOTP(enrollment.secret));
		cookie = `rabbitmail_session=${(await sessions.create(accountId)).token}`;
		const authenticator = await SoftwareAuthenticator.create(origin);

		expect((await call("/api/v1/auth/passkeys/options", { body: { password }, cookie })).status).toBe(400);
		const started = await call("/api/v1/auth/passkeys/options", { body: { password, code: "000000" }, cookie });
		expect([401, 429]).toContain(started.status);

		const code = await generateTOTP(enrollment.secret, { timestamp: Date.now() + 30_000 });
		const options = (await json<{ options: CreationOptionsJSON }>(await call("/api/v1/auth/passkeys/options", { body: { password, code }, cookie }))).options;
		expect((await call("/api/v1/auth/passkeys", { body: { label: "Phone", credential: await authenticator.register(options) }, cookie })).status).toBe(201);

		expect((await signIn(authenticator)).status).toBe(200);
	});

	test("refuses replayed, reused, tampered and unverified responses", async () => {
		const authenticator = await SoftwareAuthenticator.create(origin);
		expect((await addPasskey(authenticator)).status).toBe(201);

		const started = await json<{ options: RequestOptionsJSON }>(await call("/api/v1/auth/passkeys/sign-in/options", { body: {} }));
		const assertion = await authenticator.authenticate(started.options);
		expect((await call("/api/v1/auth/passkeys/sign-in", { body: { credential: assertion } })).status).toBe(200);
		const replayed = await call("/api/v1/auth/passkeys/sign-in", { body: { credential: assertion } });
		expect(replayed.status).toBe(400);
		expect((await json<{ error: string }>(replayed)).error).toContain("expired");

		const forged = await signIn(authenticator, "/api/v1/auth/passkeys", {
			signature: (signature: Uint8Array) => signature.map((byte, index) => (index === 10 ? byte ^ 1 : byte)),
		});
		expect(forged.status).toBe(401);

		expect((await signIn(authenticator, "/api/v1/auth/passkeys", { flags: 0x01 })).status).toBe(401);
		expect((await signIn(authenticator, "/api/v1/auth/passkeys", { userHandle: Buffer.from("a:someone-else").toString("base64url") })).status).toBe(401);
		expect((await signIn(authenticator, "/api/v1/auth/passkeys", { signCount: 1 })).status).toBe(401);
		expect((await signIn(authenticator)).status).toBe(200);
	});

	test("binds a challenge to its purpose, its owner kind, its origin and five minutes", async () => {
		const authenticator = await SoftwareAuthenticator.create(origin);
		expect((await addPasskey(authenticator)).status).toBe(201);

		const registration = await json<{ options: CreationOptionsJSON }>(await call("/api/v1/auth/passkeys/options", { body: { password }, cookie }));
		const asSignIn = await authenticator.authenticate({
			rpId: "mail.example.com",
			challenge: registration.options.challenge,
			timeout: 1,
			allowCredentials: [],
			userVerification: "required",
		});
		expect((await call("/api/v1/auth/passkeys/sign-in", { body: { credential: asSignIn } })).status).toBe(400);

		const consoleChallenge = await json<{ options: RequestOptionsJSON }>(await call("/api/v1/admin/passkeys/sign-in/options", { body: {} }));
		expect((await call("/api/v1/auth/passkeys/sign-in", { body: { credential: await authenticator.authenticate(consoleChallenge.options) } })).status).toBe(
			400,
		);

		const elsewhere = await json<{ options: RequestOptionsJSON }>(await call("/api/v1/auth/passkeys/sign-in/options", { body: {}, origin: otherOrigin }));
		expect((await call("/api/v1/auth/passkeys/sign-in", { body: { credential: await authenticator.authenticate(elsewhere.options) } })).status).toBe(400);

		const late = await json<{ options: RequestOptionsJSON }>(await call("/api/v1/auth/passkeys/sign-in/options", { body: {} }));
		now += 5 * 60_000 + 1;
		expect((await call("/api/v1/auth/passkeys/sign-in", { body: { credential: await authenticator.authenticate(late.options) } })).status).toBe(400);
	});

	test("keeps passkeys to the address they were made for", async () => {
		const authenticator = await SoftwareAuthenticator.create(origin);
		expect((await addPasskey(authenticator)).status).toBe(201);

		const response = await signIn(authenticator, "/api/v1/auth/passkeys", { origin: otherOrigin, rpId: "webmail.example.net" });
		expect(response.status).toBe(401);

		const moved = await SoftwareAuthenticator.create(otherOrigin);
		const started = await json<{ options: RequestOptionsJSON }>(await call("/api/v1/auth/passkeys/sign-in/options", { body: {}, origin: otherOrigin }));
		const unknown = await call("/api/v1/auth/passkeys/sign-in", { body: { credential: await moved.authenticate(started.options) }, origin: otherOrigin });
		expect(unknown.status).toBe(401);
		expect((await json<{ error: string }>(unknown)).error).toContain("not set up");
	});

	test("refuses addresses passkeys cannot work at", async () => {
		for (const address of ["tauri://localhost", "https://203.0.113.9", null]) {
			const response = await call("/api/v1/auth/passkeys/sign-in/options", { body: {}, origin: address });
			expect(response.status).toBe(400);
		}

		expect((await call("/api/v1/auth/passkeys/sign-in/options", { body: {}, origin: "https://evil.example.org" })).status).toBe(403);
	});

	test("refuses a registration without user verification and stops at ten passkeys", async () => {
		const unverified = await SoftwareAuthenticator.create(origin);
		const started = await json<{ options: CreationOptionsJSON }>(await call("/api/v1/auth/passkeys/options", { body: { password }, cookie }));
		expect(started.options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
		expect(
			(await call("/api/v1/auth/passkeys", { body: { label: "Key", credential: await unverified.register(started.options, { flags: 0x41 }) }, cookie })).status,
		).toBe(400);

		for (let index = 0; index < 10; index++) {
			expect((await addPasskey(await SoftwareAuthenticator.create(origin), `Key ${index}`)).status).toBe(201);
		}

		expect((await call("/api/v1/auth/passkeys/options", { body: { password }, cookie })).status).toBe(409);
	});

	test("removes a passkey and stops it from signing in, and ignores disabled mailboxes", async () => {
		const authenticator = await SoftwareAuthenticator.create(origin);
		const added = await json<{ passkey: { id: string } }>(await addPasskey(authenticator));

		await accounts.setEnabled(accountId, false);
		expect((await signIn(authenticator)).status).toBe(401);
		await accounts.setEnabled(accountId, true);

		expect((await call(`/api/v1/auth/passkeys/${added.passkey.id}`, { method: "DELETE", cookie: adminCookie })).status).toBe(401);
		expect((await call(`/api/v1/auth/passkeys/${added.passkey.id}`, { method: "DELETE", cookie })).status).toBe(200);
		expect((await call(`/api/v1/auth/passkeys/${added.passkey.id}`, { method: "DELETE", cookie })).status).toBe(404);
		expect((await signIn(authenticator)).status).toBe(401);
	});

	test("removes the passkeys of a mailbox when an administrator resets its password", async () => {
		const authenticator = await SoftwareAuthenticator.create(origin);
		expect((await addPasskey(authenticator)).status).toBe(201);

		const reset = await call(`/api/v1/admin/mailboxes/${accountId}/password`, { body: undefined, method: "POST", cookie: adminCookie });
		expect(reset.status).toBe(200);
		expect(await new PasskeyRepository(database).list({ kind: "account", id: accountId })).toEqual([]);
		expect((await signIn(authenticator)).status).toBe(401);
	});

	test("lets the administrator add a console passkey and keeps it apart from mailbox passkeys", async () => {
		const administratorKey = await SoftwareAuthenticator.create(origin);
		const added = await addPasskey(administratorKey, "Console key", "/api/v1/admin/passkeys", adminCookie, administratorPassword);
		expect(added.status).toBe(201);

		const signedIn = await signIn(administratorKey, "/api/v1/admin/passkeys");
		expect(signedIn.status).toBe(200);
		expect(signedIn.headers.get("set-cookie")).toContain("rabbitmail_admin_session=");

		expect((await signIn(administratorKey)).status).toBe(401);

		const mailboxKey = await SoftwareAuthenticator.create(origin);
		expect((await addPasskey(mailboxKey)).status).toBe(201);
		expect((await signIn(mailboxKey, "/api/v1/admin/passkeys")).status).toBe(401);
		expect((await call("/api/v1/admin/passkeys", { cookie })).status).toBe(401);
	});
});
