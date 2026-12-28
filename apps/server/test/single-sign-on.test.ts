import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { signJwt } from "@rabbit-company/oidc";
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
import { SsoRepository } from "../src/database/sso-repository.ts";
import { AccountTwoFactorRepository, AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { SingleSignOn } from "../src/services/single-sign-on.ts";

const origin = "https://mail.example.com";
const issuer = "https://id.example.com";
const password = "server authentication password";

class FakeProvider {
	readonly codes = new Map<string, { nonce: string; subject: string; sessionId: string }>();
	readonly keyPair: CryptoKeyPair;
	readonly publicJwk: JsonWebKey;
	discoveryRequests = 0;

	private constructor(keyPair: CryptoKeyPair, publicJwk: JsonWebKey) {
		this.keyPair = keyPair;
		this.publicJwk = publicJwk;
	}

	static async create(): Promise<FakeProvider> {
		const keyPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
		const publicJwk = { ...(await crypto.subtle.exportKey("jwk", keyPair.publicKey)), kid: "key-1", alg: "ES256", use: "sig" };
		return new FakeProvider(keyPair, publicJwk);
	}

	authorize(url: string, subject: string, sessionId = "provider-session-1"): URLSearchParams {
		const request = new URL(url);
		const code = crypto.randomUUID();
		this.codes.set(code, { nonce: request.searchParams.get("nonce") ?? "", subject, sessionId });
		return new URLSearchParams({ code, state: request.searchParams.get("state") ?? "", iss: issuer });
	}

	sign(claims: Record<string, unknown>, type?: string): Promise<string> {
		return signJwt(claims, this.keyPair.privateKey, { keyId: "key-1", ...(type && { type }) });
	}

	logoutToken(claims: Record<string, unknown>): Promise<string> {
		const now = Math.floor(Date.now() / 1000);
		return this.sign(
			{ iss: issuer, aud: "mail", iat: now, jti: crypto.randomUUID(), events: { "http://schemas.openid.net/event/backchannel-logout": {} }, ...claims },
			"logout+jwt",
		);
	}

	fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const request = input instanceof Request ? input : new Request(input, init);
		const url = new URL(request.url);

		if (url.pathname === "/.well-known/openid-configuration") {
			this.discoveryRequests += 1;
			return Response.json({
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				jwks_uri: `${issuer}/jwks`,
				response_types_supported: ["code"],
				subject_types_supported: ["public"],
				id_token_signing_alg_values_supported: ["ES256"],
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["client_secret_basic"],
				authorization_response_iss_parameter_supported: true,
				backchannel_logout_supported: true,
				backchannel_logout_session_supported: true,
			});
		}

		if (url.pathname === "/jwks") {
			return Response.json({ keys: [this.publicJwk] });
		}

		if (url.pathname === "/token" && request.method === "POST") {
			const [id, secret] = atob((request.headers.get("authorization") ?? "").replace(/^Basic /u, ""))
				.split(":")
				.map((part) => decodeURIComponent(part.replace(/\+/gu, " ")));

			if (id !== "mail" || secret !== "client secret") {
				return Response.json({ error: "invalid_client" }, { status: 401 });
			}

			const form = new URLSearchParams(await request.text());
			const grant = this.codes.get(form.get("code") ?? "");

			if (!grant) {
				return Response.json({ error: "invalid_grant" }, { status: 400 });
			}

			this.codes.delete(form.get("code") ?? "");
			const now = Math.floor(Date.now() / 1000);
			const idToken = await this.sign({
				iss: issuer,
				sub: grant.subject,
				aud: "mail",
				iat: now,
				exp: now + 300,
				nonce: grant.nonce,
				sid: grant.sessionId,
				email: `${grant.subject}@id.example.com`,
				email_verified: true,
			});
			return Response.json({ access_token: "access", token_type: "Bearer", expires_in: 300, id_token: idToken });
		}

		return new Response("Not found", { status: 404 });
	};
}

async function challengeOf(verifier: string): Promise<string> {
	return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
}

function randomVerifier(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

describe("single sign-on", () => {
	let database: SQL;
	let provider: FakeProvider;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let accountTwoFactor: AccountTwoFactorRepository;
	let administratorTwoFactor: AdministratorTwoFactorRepository;
	let administratorId: string;
	let administratorPassword: string;
	let accountId: string;
	let cookie: string;
	let adminCookie: string;
	let app: ReturnType<typeof createServerApp>;

	const call = (path: string, options: { method?: string; body?: unknown; cookie?: string; origin?: string | null; form?: string } = {}) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				method: options.method ?? (options.body === undefined && options.form === undefined ? "GET" : "POST"),
				headers: {
					...(options.origin !== null && { Origin: options.origin ?? origin }),
					...(options.body !== undefined && { "Content-Type": "application/json" }),
					...(options.form !== undefined && { "Content-Type": "application/x-www-form-urlencoded" }),
					...(options.cookie && { Cookie: options.cookie }),
				},
				...(options.body !== undefined && { body: JSON.stringify(options.body) }),
				...(options.form !== undefined && { body: options.form }),
			}),
		);

	const json = async <T = Record<string, unknown>>(response: Response): Promise<T> => (await response.json()) as T;

	const loginCookie = (response: Response) => {
		const value = /rabbitmail_sso=([^;]+)/u.exec(response.headers.get("set-cookie") ?? "")?.[1];
		expect(value).toBeTruthy();
		return `rabbitmail_sso=${value}`;
	};

	const addProvider = async (overrides: Record<string, unknown> = {}) => {
		const response = await call("/api/v1/admin/sso/providers", {
			body: { name: "Example ID", issuer, clientId: "mail", clientSecret: "client secret", audience: "both", domains: [], enabled: true, ...overrides },
			cookie: adminCookie,
		});
		expect(response.status).toBe(201);
		return (await json<{ provider: { id: string } }>(response)).provider.id;
	};

	const callback = async (startResponse: Response, subject: string, sessionId?: string) => {
		const { url } = await json<{ url: string }>(startResponse);
		const params = provider.authorize(url, subject, sessionId);
		return call(`/api/v1/sso/callback?${params}`, { cookie: loginCookie(startResponse), origin: null });
	};

	const fragment = (response: Response) => {
		expect(response.status).toBe(303);
		const location = new URL(response.headers.get("location") ?? "");
		return { location, params: new URLSearchParams(location.hash.slice(1)) };
	};

	const link = async (providerId: string, subject: string, base = "/api/v1/auth/sso", session = cookie, secret = password) => {
		const started = await call(`${base}/link`, { body: { provider: providerId, returnTo: `${origin}/settings`, password: secret }, cookie: session });
		expect(started.status).toBe(200);
		return fragment(await callback(started, subject));
	};

	const startSignIn = async (providerId: string, subject: string, base = "/api/v1/auth/sso", sessionId?: string) => {
		const verifier = randomVerifier();
		const started = await call(`${base}/start`, { body: { provider: providerId, challenge: await challengeOf(verifier), returnTo: `${origin}/` } });
		expect(started.status).toBe(200);
		const { params } = fragment(await callback(started, subject, sessionId));
		return { verifier, handoff: params.get("sso"), error: params.get("sso-error") };
	};

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		provider = await FakeProvider.create();
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		accountTwoFactor = new AccountTwoFactorRepository(database, cipher);
		administratorTwoFactor = new AdministratorTwoFactorRepository(database, cipher);
		const administrators = new AdministratorRepository(database);
		const administratorSessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		administratorId = bootstrap!.administrator.id;
		administratorPassword = bootstrap!.password;
		const vault = await createVault("master password for the vault");
		accountId = (await accounts.create({ email: "ana@example.com", authenticationPassword: password, vaultRegistration: vault.registration })).id;
		cookie = `rabbitmail_session=${(await sessions.create(accountId)).token}`;
		adminCookie = `rabbitmail_admin_session=${(await administratorSessions.create(administratorId)).token}`;
		app = createServerApp(
			{ allowedOrigins: [origin], credentialRateLimit: 1000 },
			{
				accounts,
				sessions,
				accountTwoFactor,
				sso: new SingleSignOn(new SsoRepository(database, cipher), { publicUrl: origin, fetch: provider.fetch as typeof fetch }),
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

	test("lets administrators add providers and keeps the client secret out of every answer", async () => {
		const id = await addProvider();
		const listed = await json<{ providers: Array<Record<string, unknown>>; redirectUri: string }>(
			await call("/api/v1/admin/sso/providers", { cookie: adminCookie }),
		);

		expect(listed.redirectUri).toBe(`${origin}/api/v1/sso/callback`);
		expect(listed.providers).toHaveLength(1);
		expect(listed.providers[0]).toMatchObject({ id, name: "Example ID", hasClientSecret: true, logoutUri: `${origin}/api/v1/sso/logout/${id}` });
		expect(JSON.stringify(listed)).not.toContain("client secret");
		expect(await json(await call("/api/v1/sso/providers?for=mailboxes", { origin: null }))).toEqual({ providers: [{ id, name: "Example ID" }] });

		const unreachable = await call("/api/v1/admin/sso/providers", {
			body: { name: "Broken", issuer: "https://broken.example.com", clientId: "mail", audience: "both", domains: [], enabled: true },
			cookie: adminCookie,
		});
		expect(unreachable.status).toBe(400);
		expect((await call("/api/v1/admin/sso/providers", { cookie })).status).toBe(401);

		const changed = await call(`/api/v1/admin/sso/providers/${id}`, {
			method: "PUT",
			body: { name: "Example", issuer, clientId: "mail", audience: "administrators", domains: [], enabled: true },
			cookie: adminCookie,
		});
		expect(changed.status).toBe(200);
		expect((await json<{ provider: { hasClientSecret: boolean } }>(changed)).provider.hasClientSecret).toBe(true);
		expect(await json(await call("/api/v1/sso/providers?for=mailboxes", { origin: null }))).toEqual({ providers: [] });
	});

	test("refuses a sign-in that no mailbox is linked to", async () => {
		const id = await addProvider();
		const result = await startSignIn(id, "stranger");

		expect(result.handoff).toBeNull();
		expect(result.error).toContain("No mailbox is linked");
	});

	test("links a sign-in after the password and then signs in with it", async () => {
		const id = await addProvider();
		const wrong = await call("/api/v1/auth/sso/link", { body: { provider: id, returnTo: `${origin}/settings`, password: "wrong" }, cookie });
		expect(wrong.status).toBe(403);

		const linked = await link(id, "ana");
		expect(linked.location.origin + linked.location.pathname).toBe(`${origin}/settings`);
		expect(linked.params.get("sso-linked")).toBe("Example ID");

		const identities = await json<{ identities: Array<{ label: string; providerName: string }> }>(await call("/api/v1/auth/sso/identities", { cookie }));
		expect(identities.identities).toMatchObject([{ label: "ana@id.example.com", providerName: "Example ID" }]);

		const { verifier, handoff } = await startSignIn(id, "ana");
		expect(handoff).toMatch(/^[A-Za-z0-9_-]{43}$/u);

		const completed = await call("/api/v1/auth/sso/complete", { body: { handoff, verifier } });
		expect(completed.status).toBe(200);
		expect(completed.headers.get("set-cookie")).toContain("rabbitmail_session=");
		expect((await json<{ account: { email: string; mode: string } }>(completed)).account).toMatchObject({ email: "ana@example.com", mode: "zero-access" });

		expect((await call("/api/v1/auth/sso/complete", { body: { handoff, verifier } })).status).toBe(401);
	});

	test("refuses a handoff from another browser and burns it", async () => {
		const id = await addProvider();
		await link(id, "ana");
		const { handoff, verifier } = await startSignIn(id, "ana");

		expect((await call("/api/v1/auth/sso/complete", { body: { handoff, verifier: randomVerifier() } })).status).toBe(401);
		expect((await call("/api/v1/auth/sso/complete", { body: { handoff, verifier } })).status).toBe(401);
		expect((await call("/api/v1/sso/callback?code=x&state=y", { origin: null })).status).toBe(400);
	});

	test("still asks for the two-factor code after a single sign-on", async () => {
		const id = await addProvider();
		const enrollment = await accountTwoFactor.begin(accountId, "ana@example.com");
		const recovery = (await accountTwoFactor.confirm(accountId, await generateTOTP(enrollment.secret)))!;
		cookie = `rabbitmail_session=${(await sessions.create(accountId)).token}`;

		const missing = await call("/api/v1/auth/sso/link", { body: { provider: id, returnTo: `${origin}/settings`, password }, cookie });
		expect(missing.status).toBe(401);
		expect((await json<{ twoFactorRequired: boolean }>(missing)).twoFactorRequired).toBe(true);

		const started = await call("/api/v1/auth/sso/link", {
			body: { provider: id, returnTo: `${origin}/settings`, password, code: recovery[0] },
			cookie,
		});
		expect(started.status).toBe(200);
		expect(fragment(await callback(started, "ana")).params.get("sso-linked")).toBe("Example ID");

		const { handoff, verifier } = await startSignIn(id, "ana");
		const asked = await call("/api/v1/auth/sso/complete", { body: { handoff, verifier } });
		expect(asked.status).toBe(401);
		expect((await json<{ twoFactorRequired: boolean }>(asked)).twoFactorRequired).toBe(true);

		const wrongCode = await call("/api/v1/auth/sso/complete", { body: { handoff, verifier, code: "000000" } });
		expect(wrongCode.status).toBe(401);

		const signedIn = await call("/api/v1/auth/sso/complete", { body: { handoff, verifier, code: recovery[1] } });
		expect(signedIn.status).toBe(200);
		expect(signedIn.headers.get("set-cookie")).toContain("rabbitmail_session=");
	});

	test("ends sessions when the provider sends a back-channel logout", async () => {
		const id = await addProvider();
		await link(id, "ana");
		const { handoff, verifier } = await startSignIn(id, "ana", "/api/v1/auth/sso", "provider-session-9");
		const completed = await call("/api/v1/auth/sso/complete", { body: { handoff, verifier } });
		const session = /rabbitmail_session=([^;]+)/u.exec(completed.headers.get("set-cookie") ?? "")?.[1];
		const signedIn = `rabbitmail_session=${session}`;

		expect((await call("/api/v1/auth/me", { cookie: signedIn })).status).toBe(200);
		expect((await call(`/api/v1/sso/logout/${id}`, { form: "logout_token=not-a-token", origin: null })).status).toBe(400);

		const token = await provider.logoutToken({ sid: "provider-session-9" });
		expect((await call(`/api/v1/sso/logout/${id}`, { form: `logout_token=${token}`, origin: null })).status).toBe(200);
		expect((await call("/api/v1/auth/me", { cookie: signedIn })).status).toBe(401);
		expect((await call("/api/v1/auth/me", { cookie })).status).toBe(200);
		expect((await call(`/api/v1/sso/logout/${id}`, { form: `logout_token=${token}`, origin: null })).status).toBe(400);
	});

	test("keeps the return address on the origin that started the sign-in", async () => {
		const id = await addProvider();
		const verifier = randomVerifier();
		const body = { provider: id, challenge: await challengeOf(verifier), returnTo: "https://evil.example.net/" };

		expect((await call("/api/v1/auth/sso/start", { body })).status).toBe(400);
		expect((await call("/api/v1/auth/sso/start", { body: { ...body, returnTo: `${origin}/` }, origin: null })).status).toBe(400);
		expect((await call("/api/v1/auth/sso/start", { body: { ...body, returnTo: `${origin}/` }, origin: "https://evil.example.net" })).status).toBe(403);
	});

	test("refuses mailboxes outside the provider's domains", async () => {
		const id = await addProvider({ domains: ["company.example"] });
		const refused = await call("/api/v1/auth/sso/link", { body: { provider: id, returnTo: `${origin}/settings`, password }, cookie });

		expect(refused.status).toBe(403);
		expect((await json<{ providers: unknown[] }>(await call("/api/v1/auth/sso/identities", { cookie }))).providers).toEqual([]);
	});

	test("links and signs in administrators separately from mailboxes", async () => {
		const id = await addProvider({ audience: "administrators" });

		expect((await call("/api/v1/auth/sso/link", { body: { provider: id, returnTo: `${origin}/settings`, password }, cookie })).status).toBe(404);
		expect((await link(id, "boss", "/api/v1/admin/sso", adminCookie, administratorPassword)).params.get("sso-linked")).toBe("Example ID");

		const mailboxStart = await call("/api/v1/auth/sso/start", {
			body: { provider: id, challenge: await challengeOf(randomVerifier()), returnTo: `${origin}/` },
		});
		expect(mailboxStart.status).toBe(404);
		const { handoff, verifier } = await startSignIn(id, "boss", "/api/v1/admin/sso");
		const completed = await call("/api/v1/admin/sso/complete", { body: { handoff, verifier } });

		expect(completed.status).toBe(200);
		expect(completed.headers.get("set-cookie")).toContain("rabbitmail_admin_session=");
		expect((await json<{ administrator: { id: string } }>(completed)).administrator.id).toBe(administratorId);
	});

	test("removes linked sign-ins when a password is reset", async () => {
		const id = await addProvider();
		await link(id, "ana");
		await link(id, "boss", "/api/v1/admin/sso", adminCookie, administratorPassword);

		expect((await call(`/api/v1/admin/mailboxes/${accountId}/password`, { body: {}, cookie: adminCookie })).status).toBe(200);
		expect(await new SsoRepository(database, new SecretCipher(new Uint8Array(32))).identities("account", accountId)).toEqual([]);
		expect((await startSignIn(id, "ana")).error).toContain("No mailbox is linked");

		await new AdministratorRepository(database).resetPassword("admin@example.com");
		expect(await new SsoRepository(database, new SecretCipher(new Uint8Array(32))).identities("administrator", administratorId)).toEqual([]);
	});

	test("forgets linked sign-ins and their sessions when a provider is removed", async () => {
		const id = await addProvider();
		await link(id, "ana");
		const { handoff, verifier } = await startSignIn(id, "ana");
		const completed = await call("/api/v1/auth/sso/complete", { body: { handoff, verifier } });
		const signedIn = `rabbitmail_session=${/rabbitmail_session=([^;]+)/u.exec(completed.headers.get("set-cookie") ?? "")?.[1]}`;

		expect((await call(`/api/v1/admin/sso/providers/${id}`, { method: "DELETE", cookie: adminCookie })).status).toBe(200);
		expect((await call("/api/v1/auth/me", { cookie: signedIn })).status).toBe(401);
		expect((await json<{ identities: unknown[] }>(await call("/api/v1/auth/sso/identities", { cookie }))).identities).toEqual([]);
	});
});
