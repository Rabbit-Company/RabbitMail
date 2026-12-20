import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { changeMasterPassword, createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";

const allowedOrigin = "https://mail.example.com";

describe("authentication API", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		app = createServerApp(
			{
				allowedOrigins: [allowedOrigin],
				sessionCookieSecure: true,
				sessionCookieSameSite: "None",
			},
			{ accounts, sessions },
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	async function register() {
		const vault = await createVault("client-only master password");
		const response = await app.handle(
			new Request("http://localhost/api/v1/auth/register", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "user@example.com",
					authenticationPassword: "server authentication password",
					vaultRegistration: vault.registration,
				}),
			}),
		);
		return { response, vault };
	}

	test("registers an account and resolves its session", async () => {
		const { response, vault } = await register();
		const body = (await response.json()) as {
			account: {
				email: string;
				vaultRegistration: unknown;
			};
		};
		const setCookie = response.headers.get("set-cookie") ?? "";
		const cookie = setCookie.split(";", 1)[0] ?? "";
		const sessionRows = await database<Array<{ token_hash: string }>>`
      SELECT token_hash FROM rabbitmail_sessions
    `;
		const me = await app.handle(
			new Request("http://localhost/api/v1/auth/me", {
				headers: { Cookie: cookie },
			}),
		);

		expect(response.status).toBe(201);
		expect(body.account.email).toBe("user@example.com");
		expect(body.account.vaultRegistration).toEqual(vault.registration);
		expect(setCookie).toContain("HttpOnly");
		expect(setCookie).toContain("SameSite=None");
		expect(setCookie).toContain("Secure");
		expect(sessionRows[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/u);
		expect(setCookie).not.toContain(sessionRows[0]?.token_hash ?? "missing");
		expect(me.status).toBe(200);
	});

	test("saves the signed-in account's display name across sessions", async () => {
		const { response } = await register();
		const cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
		const save = (displayName: string) =>
			app.handle(
				new Request("http://localhost/api/v1/auth/profile", {
					method: "PUT",
					headers: { "Content-Type": "application/json", Origin: allowedOrigin, Cookie: cookie },
					body: JSON.stringify({ displayName }),
				}),
			);

		const saved = await save("  Ziga Zajc  ");
		const savedBody = (await saved.json()) as { account: { displayName: string } };
		const me = await app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { Cookie: cookie } }));
		const meBody = (await me.json()) as { account: { displayName: string } };
		expect(saved.status).toBe(200);
		expect(savedBody.account.displayName).toBe("Ziga Zajc");
		expect(meBody.account.displayName).toBe("Ziga Zajc");
		expect((await save("Bad\nName")).status).toBe(400);
		expect((await accounts.findByEmail("user@example.com"))?.displayName).toBe("Ziga Zajc");
	});

	test("logs in and invalidates the session on logout", async () => {
		await register();
		const login = await app.handle(
			new Request("http://localhost/api/v1/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "user@example.com",
					authenticationPassword: "server authentication password",
				}),
			}),
		);
		const cookie = login.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
		const logout = await app.handle(
			new Request("http://localhost/api/v1/auth/logout", {
				method: "POST",
				headers: {
					Cookie: cookie,
					Origin: allowedOrigin,
				},
			}),
		);
		const me = await app.handle(
			new Request("http://localhost/api/v1/auth/me", {
				headers: { Cookie: cookie },
			}),
		);

		expect(login.status).toBe(200);
		expect(logout.status).toBe(200);
		expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
		expect(me.status).toBe(401);
	});

	test("keeps a separate session cookie for each mailbox slot", async () => {
		const { response } = await register();
		const first = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
		const login = await app.handle(
			new Request("http://localhost/api/v1/auth/login", {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: allowedOrigin, "RabbitMail-Slot": "k3x9q2m7a1" },
				body: JSON.stringify({ email: "user@example.com", authenticationPassword: "server authentication password" }),
			}),
		);
		const second = login.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
		const cookies = `${first}; ${second}`;
		const me = (headers: Record<string, string>) => app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { Cookie: cookies, ...headers } }));

		expect(first.startsWith("rabbitmail_session=")).toBe(true);
		expect(second.startsWith("rabbitmail_session_k3x9q2m7a1=")).toBe(true);
		expect((await me({ "RabbitMail-Slot": "k3x9q2m7a1" })).status).toBe(200);
		expect((await me({ "RabbitMail-Slot": "a0b1c2d3e4" })).status).toBe(401);
		expect((await me({ "RabbitMail-Slot": "Not a slot" })).status).toBe(200);

		const logout = await app.handle(
			new Request("http://localhost/api/v1/auth/logout", {
				method: "POST",
				headers: { Cookie: cookies, Origin: allowedOrigin, "RabbitMail-Slot": "k3x9q2m7a1" },
			}),
		);

		expect(logout.headers.get("set-cookie")).toStartWith("rabbitmail_session_k3x9q2m7a1=;");
		expect((await me({ "RabbitMail-Slot": "k3x9q2m7a1" })).status).toBe(401);
		expect((await me({})).status).toBe(200);
	});

	test("gives native apps a bearer token instead of relying on cookies", async () => {
		await register();
		const login = (headers: Record<string, string>) =>
			app.handle(
				new Request("http://localhost/api/v1/auth/login", {
					method: "POST",
					headers: { "Content-Type": "application/json", ...headers },
					body: JSON.stringify({ email: "user@example.com", authenticationPassword: "server authentication password" }),
				}),
			);
		const browser = (await (await login({ Origin: allowedOrigin })).json()) as { sessionToken?: string };
		const native = await login({ Origin: "tauri://localhost", "RabbitMail-Session": "token" });
		const { sessionToken } = (await native.json()) as { sessionToken: string };
		const me = (authorization: string) => app.handle(new Request("http://localhost/api/v1/auth/me", { headers: { Authorization: authorization } }));
		const preflight = await app.handle(
			new Request("http://localhost/api/v1/auth/me", {
				method: "OPTIONS",
				headers: {
					Origin: "http://tauri.localhost",
					"Access-Control-Request-Method": "GET",
					"Access-Control-Request-Headers": "authorization, rabbitmail-session",
				},
			}),
		);

		expect(browser.sessionToken).toBeUndefined();
		expect(native.status).toBe(200);
		expect(sessionToken).toMatch(/^[A-Za-z0-9_-]{16,256}$/u);
		expect((await me(`Bearer ${sessionToken}`)).status).toBe(200);
		expect((await me(`Bearer ${sessionToken}x`)).status).toBe(401);
		expect((await me("Bearer not a token")).status).toBe(401);
		expect(preflight.headers.get("access-control-allow-origin")).toBe("http://tauri.localhost");
		expect(preflight.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("rabbitmail-session");

		const logout = await app.handle(
			new Request("http://localhost/api/v1/auth/logout", {
				method: "POST",
				headers: { Origin: "tauri://localhost", Authorization: `Bearer ${sessionToken}` },
			}),
		);

		expect(logout.status).toBe(200);
		expect((await me(`Bearer ${sessionToken}`)).status).toBe(401);
	});
	test("rejects incorrect credentials and untrusted origins", async () => {
		await register();
		const wrongPassword = await app.handle(
			new Request("http://localhost/api/v1/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					email: "user@example.com",
					authenticationPassword: "incorrect password",
				}),
			}),
		);
		const wrongOrigin = await app.handle(
			new Request("http://localhost/api/v1/auth/login", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: "https://evil.example",
				},
				body: JSON.stringify({
					email: "user@example.com",
					authenticationPassword: "server authentication password",
				}),
			}),
		);

		expect(wrongPassword.status).toBe(401);
		expect(wrongOrigin.status).toBe(403);
	});

	test("updates a password envelope without replacing the vault identity", async () => {
		const { response, vault } = await register();
		const cookie = response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
		const rotated = await changeMasterPassword(vault.registration, "client-only master password", "new client-only master password");
		const update = await app.handle(
			new Request("http://localhost/api/v1/auth/vault-registration", {
				method: "PUT",
				headers: {
					"Content-Type": "application/json",
					Cookie: cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({ vaultRegistration: rotated }),
			}),
		);
		const stored = await accounts.findByEmail("user@example.com");

		expect(update.status).toBe(200);
		expect(stored?.vaultRegistration.keyId).toBe(vault.registration.keyId);
		expect(stored?.vaultRegistration.passwordWrappedRootKey).toEqual(rotated.passwordWrappedRootKey);
	});

	test("expires sessions based on server time", async () => {
		const vault = await createVault("client-only master password");
		const account = await accounts.create({
			email: "user@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		const created = await sessions.create(account.id, new Date("2026-01-01T00:00:00.000Z"));
		const resolved = await sessions.resolve(created.token, new Date("2026-02-01T00:00:00.001Z"));

		expect(resolved).toBeNull();
	});
});
