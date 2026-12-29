import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createStandardVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { API_KEY_SCOPES, ApiKeyRepository, type ApiKeyScope } from "../src/database/api-key-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { AliasRepository } from "../src/database/mail-routing-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { SuppressionRepository } from "../src/database/suppression-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { WebhookRepository } from "../src/database/webhook-repository.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { CLIENT_API_OPERATIONS, clientOpenApi } from "../src/routes/client-openapi.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { QuotaService } from "../src/services/quota-service.ts";
import { WebhookService } from "../src/services/webhooks.ts";

describe("client OpenAPI document", () => {
	let database: SQL;
	let app: ReturnType<typeof createServerApp>;
	let keys: Map<ApiKeyScope, string>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const vaultKeys = new VaultKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		const standard = await createStandardVault();
		const account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: standard.registration,
		});
		await vaultKeys.store(account.id, account.vaultRegistration, standard.vaultKey);
		const quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 10 * 1024 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		const objects = new VaultObjectRepository(database);
		const apiKeys = new ApiKeyRepository(database);
		app = createServerApp(
			{ allowedOrigins: ["https://mail.example.com"] },
			{
				accounts,
				sessions: new SessionRepository(database),
				vaultKeys,
				vaultObjects: objects,
				mailboxStore: new ImapMailboxStore(database, objects, new EncryptedMessageStore(new MemoryBlobStore()), quota),
				apiKeys,
				aliases: new AliasRepository(database),
				suppressions: new SuppressionRepository(database),
				webhooks: new WebhookService(new WebhookRepository(database), new SecretCipher(new Uint8Array(32).fill(3))),
			},
		);
		keys = new Map();

		for (const scope of API_KEY_SCOPES) {
			keys.set(scope, (await apiKeys.create(account.id, scope, [scope])).secret);
		}
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const call = (method: string, path: string, key?: string, body = false) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { ...(key && { Authorization: `Bearer ${key}` }), ...(body && { "Content-Type": "application/json" }) },
				...(body && { body: "{}" }),
			}),
		);

	const concrete = (path: string) =>
		path
			.replace(":id", path.includes("/mail/") ? "a".repeat(43) : "7c0e8c8e-3f5a-4a39-9f0e-2b1d1c0a9e11")
			.replace(":address", "shop@example.com")
			.replace(":email", "gone%40remote.example")
			.replace(":index", "0");

	test("every documented operation exists and needs the scope it names", async () => {
		for (const operation of CLIENT_API_OPERATIONS) {
			const path = concrete(operation.path);
			const body = operation.body !== undefined;
			const anonymous = await call(operation.method, path, undefined, body);
			expect(`${operation.method} ${operation.path} ${anonymous.status}`).toBe(`${operation.method} ${operation.path} 401`);

			const other = API_KEY_SCOPES.find((scope) => scope !== operation.scope)!;
			const refused = await call(operation.method, path, keys.get(other), body);
			expect(`${operation.method} ${operation.path} ${refused.status}`).toBe(`${operation.method} ${operation.path} 403`);

			const allowed = await call(operation.method, path, keys.get(operation.scope), body);
			expect(`${operation.method} ${operation.path} ${[401, 403].includes(allowed.status)}`).toBe(`${operation.method} ${operation.path} false`);
		}
	});

	test("resolves every reference and serves the document and a readable reference", async () => {
		const document = clientOpenApi("1.2.3");
		const schemas = Object.keys((document.components as { schemas: Record<string, unknown> }).schemas);
		const references = [...JSON.stringify(document).matchAll(/"#\/components\/schemas\/([A-Za-z]+)"/gu)].map((match) => match[1]!);
		expect(references.filter((name) => !schemas.includes(name))).toEqual([]);

		const served = await call("GET", "/api/v1/openapi.json");
		expect(served.status).toBe(200);
		expect(((await served.json()) as { openapi: string }).openapi).toBe("3.1.0");

		const page = await call("GET", "/api/v1/docs");
		const html = await page.text();
		expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
		expect(page.headers.get("content-security-policy")).toMatch(/^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]+=*'/u);
		expect(html).not.toContain("<script");
		expect(html).toContain("Send a message now or at a set time");
		expect(html).toContain('id="event-email-received"');
		expect(html).toContain('href="/api/v1/openapi.json"');
	});
});
