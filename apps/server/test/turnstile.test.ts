import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { CloudflareTurnstile, type TurnstileAction, type TurnstileResult, type TurnstileVerifier } from "../src/services/turnstile.ts";

const origin = "https://mail.example.com";

class FakeTurnstile implements TurnstileVerifier {
	readonly siteKey = "0x4AAAAAAAtest";
	calls: Array<{ token: unknown; action: TurnstileAction; hostname: string }> = [];
	result: TurnstileResult = "valid";

	async verify(token: unknown, action: TurnstileAction, hostname: string): Promise<TurnstileResult> {
		this.calls.push({ token, action, hostname });
		return token === "good" ? this.result : "invalid";
	}
}

function cloudflare(reply: Record<string, unknown>, status = 200) {
	const sent: URLSearchParams[] = [];
	const fetcher = (async (_url: string, init: RequestInit) => {
		sent.push(init.body as URLSearchParams);
		return new Response(JSON.stringify(reply), { status });
	}) as unknown as typeof fetch;
	return { fetcher, sent };
}

describe("Cloudflare Turnstile verification", () => {
	test("accepts a token only for the expected action and hostname", async () => {
		const ok = cloudflare({ success: true, action: "login", hostname: "mail.example.com" });
		const verifier = new CloudflareTurnstile("site", "secret", ok.fetcher);
		expect(await verifier.verify("token", "login", "mail.example.com", "203.0.113.9")).toBe("valid");
		expect(ok.sent[0]?.get("secret")).toBe("secret");
		expect(ok.sent[0]?.get("remoteip")).toBe("203.0.113.9");
		expect(await verifier.verify("token", "register", "mail.example.com")).toBe("invalid");
		expect(await verifier.verify("token", "login", "evil.example")).toBe("invalid");
	});

	test("refuses missing tokens and reports Cloudflare outages separately", async () => {
		const failed = new CloudflareTurnstile("site", "secret", cloudflare({ success: false }).fetcher);
		expect(await failed.verify("token", "login", "mail.example.com")).toBe("invalid");
		expect(await failed.verify("", "login", "mail.example.com")).toBe("invalid");
		expect(await failed.verify(undefined, "login", "mail.example.com")).toBe("invalid");
		expect(await failed.verify("x".repeat(3000), "login", "mail.example.com")).toBe("invalid");
		const down = new CloudflareTurnstile("site", "secret", cloudflare({}, 502).fetcher);
		expect(await down.verify("token", "login", "mail.example.com")).toBe("unavailable");
	});
});

describe("Turnstile on sign-in", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let turnstile: FakeTurnstile;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		turnstile = new FakeTurnstile();
		app = createServerApp({ allowedOrigins: [origin], credentialRateLimit: 100 }, { accounts, sessions: new SessionRepository(database), turnstile });
		const vault = await createVault("client-only master password");
		await accounts.create({ email: "dana@example.com", authenticationPassword: "server authentication password", vaultRegistration: vault.registration });
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const login = (body: Record<string, unknown>) =>
		app.handle(
			new Request("https://mail.example.com/api/v1/auth/login", {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: origin },
				body: JSON.stringify(body),
			}),
		);
	const credentials = { email: "dana@example.com", authenticationPassword: "server authentication password" };

	test("signs in only with a passing token and checks it before the password", async () => {
		const missing = await login(credentials);
		expect(missing.status).toBe(403);
		expect(((await missing.json()) as { turnstileRequired?: boolean }).turnstileRequired).toBe(true);
		expect((await login({ ...credentials, turnstileToken: "bad" })).status).toBe(403);
		expect((await login({ ...credentials, turnstileToken: "good" })).status).toBe(200);
		expect(turnstile.calls.at(-1)).toMatchObject({ action: "login", hostname: "mail.example.com" });
		expect((await login({ ...credentials, authenticationPassword: "wrong", turnstileToken: "bad" })).status).toBe(403);
		expect((await login({ ...credentials, authenticationPassword: "wrong", turnstileToken: "good" })).status).toBe(401);
	});

	test("asks the user to try again when Cloudflare cannot be reached", async () => {
		turnstile.result = "unavailable";
		expect((await login({ ...credentials, turnstileToken: "good" })).status).toBe(503);
	});

	test("protects registration and reports the setting to clients", async () => {
		const register = await app.handle(
			new Request("https://mail.example.com/api/v1/auth/register", {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: origin },
				body: JSON.stringify({ email: "new@example.com", authenticationPassword: "another password value", vaultRegistration: {} }),
			}),
		);
		expect(register.status).toBe(403);
		expect(turnstile.calls.at(-1)?.action).toBe("register");
		const capabilities = (await (await app.handle(new Request("https://mail.example.com/api/v1/capabilities"))).json()) as { turnstile: boolean };
		expect(capabilities.turnstile).toBe(true);
	});

	test("serves the check page only to allowed origins and frames", async () => {
		const page = await app.handle(new Request(`https://mail.example.com/turnstile?action=login&origin=${encodeURIComponent(origin)}&theme=dark`));
		expect(page.status).toBe(200);
		const html = await page.text();
		expect(html).toContain(turnstile.siteKey);
		expect(html).toContain('"theme":"dark"');
		expect(page.headers.get("Content-Security-Policy")).toContain(`frame-ancestors ${origin}`);
		expect((await app.handle(new Request("https://mail.example.com/turnstile?action=login&origin=https%3A%2F%2Fevil.example"))).status).toBe(404);
		expect((await app.handle(new Request(`https://mail.example.com/turnstile?action=delete&origin=${encodeURIComponent(origin)}`))).status).toBe(404);
		expect((await app.handle(new Request("https://mail.example.com/turnstile?action=login&origin=tauri%3A%2F%2Flocalhost"))).status).toBe(200);
		const self = await app.handle(
			new Request("https://mail.example.com/turnstile?action=login&origin=https%3A%2F%2Fmail.example.com", { headers: { Host: "mail.example.com" } }),
		);
		expect(self.status).toBe(200);
	});

	test("changes nothing when Turnstile is not configured", async () => {
		const plain = createServerApp({ allowedOrigins: [origin] }, { accounts, sessions: new SessionRepository(database) });
		const response = await plain.handle(
			new Request("https://mail.example.com/api/v1/auth/login", {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: origin },
				body: JSON.stringify(credentials),
			}),
		);
		expect(response.status).toBe(200);
		expect((await plain.handle(new Request(`https://mail.example.com/turnstile?action=login&origin=${encodeURIComponent(origin)}`))).status).toBe(404);
	});
});
