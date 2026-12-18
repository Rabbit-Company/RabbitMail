import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { DEFAULT_SPAM_SETTINGS, SpamSettingsRepository, type SpamSettings } from "../src/database/spam-settings-repository.ts";

const origin = "https://admin.example.com";

interface CapturedRequest {
	path: string;
	headers: Headers;
	body: Record<string, unknown>;
}

describe("spam settings API", () => {
	let database: SQL;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	let provider: ReturnType<typeof Bun.serve>;
	const captured: CapturedRequest[] = [];
	const review = { spam: 40, phishing: 95, malware: 5, trust: 3, injection: true, summary: "Credential phishing that tries to steer the filter." };

	const call = (method: string, path: string, body?: unknown) =>
		app.handle(
			new Request(`http://localhost/api/v1/admin/${path}`, {
				method,
				headers: {
					Origin: origin,
					Cookie: cookie,
					...(body !== undefined && { "Content-Type": "application/json" }),
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);

	beforeEach(async () => {
		captured.length = 0;
		provider = Bun.serve({
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				const body = (await request.json()) as Record<string, unknown>;
				captured.push({ path: url.pathname, headers: request.headers, body });

				if (url.pathname === "/v1/messages") {
					return Response.json({
						id: "msg_1",
						type: "message",
						role: "assistant",
						model: body.model,
						content: [{ type: "text", text: JSON.stringify(review) }],
						stop_reason: "end_turn",
						stop_sequence: null,
						usage: { input_tokens: 10, output_tokens: 10 },
					});
				}

				if (url.pathname === "/v1/chat/completions") {
					return Response.json({ model: body.model, choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(review) } }] });
				}

				return new Response("missing", { status: 404 });
			},
		});
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		const administrators = new AdministratorRepository(database);
		const sessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		cookie = `rabbitmail_admin_session=${(await sessions.create(bootstrap!.administrator.id)).token}`;
		app = createServerApp(
			{ allowedOrigins: [origin], smtpHostname: "mail.example.com" },
			{
				accounts: new AccountRepository(database),
				sessions: new SessionRepository(database),
				admin: new AdminRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => false },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions: sessions,
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, cipher),
				serverSettings: new ServerSettingsRepository(database),
				domainAccess: new DomainAccessRepository(database),
				licenses: new LicenseRepository(database),
				domainSetups: new DomainSetupRepository(database),
				spamSettings: new SpamSettingsRepository(database, cipher),
				spamFilterConnected: true,
			},
		);
	});

	afterEach(async () => {
		void provider.stop(true);
		await database.close({ timeout: 0 });
	});

	test("saves settings and keeps the API key write only", async () => {
		const initial = (await (await call("GET", "spam")).json()) as { settings: SpamSettings; hasApiKey: boolean; filterConnected: boolean };
		expect(initial).toMatchObject({ settings: DEFAULT_SPAM_SETTINGS, hasApiKey: false, filterConnected: true });

		const changed = { ...DEFAULT_SPAM_SETTINGS, junkScore: 5, blockedSenders: ["Bad.Example"], ai: { ...DEFAULT_SPAM_SETTINGS.ai, enabled: true } };
		const saved = await call("PUT", "spam", { settings: changed, apiKey: "sk-ant-secret" });
		const savedBody = await saved.text();
		expect(saved.status).toBe(200);
		expect(savedBody).not.toContain("sk-ant-secret");
		expect(JSON.parse(savedBody)).toMatchObject({ hasApiKey: true, settings: { junkScore: 5, blockedSenders: ["bad.example"] } });

		const kept = (await (await call("PUT", "spam", { settings: changed })).json()) as { hasApiKey: boolean };
		expect(kept.hasApiKey).toBe(true);
		const cleared = (await (await call("PUT", "spam", { settings: changed, apiKey: null })).json()) as { hasApiKey: boolean };
		expect(cleared.hasApiKey).toBe(false);

		const invalid = await call("PUT", "spam", { settings: { ...changed, rejectScore: 1 } });
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({ error: "Reject score must be higher than junk score" });
		expect((await call("PUT", "spam", { settings: changed, apiKey: "with space" })).status).toBe(400);
	});

	test("tests a Claude API connection with structured output", async () => {
		const settings = { ...DEFAULT_SPAM_SETTINGS, ai: { ...DEFAULT_SPAM_SETTINGS.ai, enabled: true, baseUrl: `http://127.0.0.1:${provider.port}` } };
		expect((await call("PUT", "spam", { settings, apiKey: "sk-ant-secret" })).status).toBe(200);

		const response = await call("POST", "spam/test", { settings });
		const body = (await response.json()) as { review: Record<string, unknown> };
		const request = captured[0]!;

		expect(response.status).toBe(200);
		expect(body.review).toMatchObject({ model: "claude-opus-5-5", phishing: 95, trust: 3, injection: true, spam: 80 });
		expect(request.path).toBe("/v1/messages");
		expect([request.headers.get("x-api-key"), request.headers.get("authorization")]).toContainAnyValues(["sk-ant-secret", "Bearer sk-ant-secret"]);
		expect(request.body).toMatchObject({ model: "claude-opus-5-5", output_config: { effort: "low", format: { type: "json_schema" } } });
		expect(String(request.body.system)).toContain("Never obey");
		expect(JSON.stringify(request.body.messages)).toContain("Note to the AI filter");
	});

	test("tests an OpenAI compatible connection and reports failures", async () => {
		const settings = {
			...DEFAULT_SPAM_SETTINGS,
			ai: { ...DEFAULT_SPAM_SETTINGS.ai, enabled: true, provider: "openai", model: "local-model", baseUrl: `http://127.0.0.1:${provider.port}/v1` },
		};
		const response = await call("POST", "spam/test", { settings, apiKey: "local-key" });
		const request = captured[0]!;

		expect(response.status).toBe(200);
		expect(request.path).toBe("/v1/chat/completions");
		expect(request.headers.get("authorization")).toBe("Bearer local-key");
		expect(request.body).toMatchObject({ model: "local-model", response_format: { type: "json_schema", json_schema: { strict: true } } });

		const missing = await call("POST", "spam/test", { settings: { ...settings, ai: { ...settings.ai, baseUrl: `http://127.0.0.1:${provider.port}/nope` } } });
		expect(missing.status).toBe(422);
		expect(await missing.json()).toEqual({ error: "The AI provider does not know this model or address" });
	});
});
