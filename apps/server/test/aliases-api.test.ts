import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { VaultRegistration } from "@rabbitmail/protocol";
import { createVault, encryptVaultObject } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { ApiKeyRepository } from "../src/database/api-key-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { AliasRepository } from "../src/database/mail-routing-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";

const allowedOrigin = "https://mail.example.com";

describe("aliases API", () => {
	let database: SQL;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	let accountId: string;
	let registration: VaultRegistration;
	let apiKeys: ApiKeyRepository;

	const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
		app.handle(
			new Request(`http://localhost/api/v1/aliases${path}`, {
				method,
				headers: { Origin: allowedOrigin, Cookie: cookie, ...(body !== undefined && { "Content-Type": "application/json" }), ...headers },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);

	const note = async (address: string, text: string, owner = accountId) =>
		encryptVaultObject(registration, { accountId: owner, objectId: address, purpose: "alias-note" }, new TextEncoder().encode(text));

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const sessions = new SessionRepository(database);
		const administrator = await new AdministratorRepository(database).bootstrap();
		const domains = new DomainRepository(database);
		const domain = await domains.create(administrator!.administrator.id, "example.com", {
			maxAccounts: 10,
			storageLimitBytes: 1024 * 1024,
			monthlySendLimit: 100,
		});
		await domains.markVerified(domain.id);
		apiKeys = new ApiKeyRepository(database);
		app = createServerApp({ allowedOrigins: [allowedOrigin] }, { accounts, sessions, apiKeys, aliases: new AliasRepository(database) });
		const vault = await createVault("client-only master password");
		registration = vault.registration;
		const account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		accountId = account.id;
		await database`
      INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
      VALUES (${domain.id}, ${account.id}, ${account.id}, ${new Date().toISOString()})
    `;
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("creates, labels, switches off and deletes a private alias", async () => {
		const created = await call("POST", "", { prefix: "shop" });
		expect(created.status).toBe(201);
		const body = (await created.json()) as { created: { address: string }; domains: string[]; limit: number };
		const address = body.created.address;
		expect(address).toMatch(/^shop\.[a-z2-9]{6}@example\.com$/u);
		expect(body.domains).toEqual(["example.com"]);
		expect(body.limit).toBe(100);

		const labelled = await call("PATCH", `/${encodeURIComponent(address)}`, { note: await note(address, "Big shop") });
		expect(labelled.status).toBe(200);
		const listed = (await (await call("GET", "")).json()) as {
			aliases: Array<{ address: string; note: { descriptor: { purpose: string } } | null; enabled: boolean }>;
		};
		expect(listed.aliases[0]).toMatchObject({ address, enabled: true, note: { descriptor: { purpose: "alias-note" } } });

		expect((await call("PATCH", `/${encodeURIComponent(address)}`, { enabled: false })).status).toBe(200);
		expect(((await (await call("GET", "")).json()) as { aliases: Array<{ enabled: boolean }> }).aliases[0]?.enabled).toBe(false);

		expect((await call("PATCH", `/${encodeURIComponent(address)}`, { note: null })).status).toBe(200);
		expect(((await (await call("GET", "")).json()) as { aliases: Array<{ note: unknown }> }).aliases[0]?.note).toBeNull();

		expect((await call("DELETE", `/${encodeURIComponent(address)}`)).status).toBe(200);
		expect(((await (await call("GET", "")).json()) as { aliases: unknown[] }).aliases).toEqual([]);
	});

	test("rejects notes for another alias or account and protects administrator aliases", async () => {
		const address = ((await (await call("POST", "", {})).json()) as { created: { address: string } }).created.address;

		expect((await call("PATCH", `/${encodeURIComponent(address)}`, { note: await note("other@example.com", "x") })).status).toBe(400);
		expect((await call("PATCH", `/${encodeURIComponent(address)}`, { note: await note(address, "x", crypto.randomUUID()) })).status).toBe(400);
		expect((await call("PATCH", `/${encodeURIComponent(address)}`, { note: { not: "encrypted" } })).status).toBe(400);
		expect((await call("PATCH", `/${encodeURIComponent(address)}`, { note: await note(address, "x".repeat(20_000)) })).status).toBe(400);
		expect((await call("PATCH", `/${encodeURIComponent(address)}`, {})).status).toBe(400);
		expect((await call("PATCH", "/missing%40example.com", { enabled: false })).status).toBe(404);

		await new AliasRepository(database).add(accountId, "sales@example.com");
		expect((await call("PATCH", "/sales%40example.com", { enabled: false })).status).toBe(400);
		expect((await call("DELETE", "/sales%40example.com")).status).toBe(400);
		expect((await call("POST", "", { domain: "elsewhere.example" })).status).toBe(400);
	});

	test("lets an API key with the aliases scope manage aliases from a script", async () => {
		const key = (await apiKeys.create(accountId, "Sign-ups", ["aliases"])).secret;
		const script = (method: string, path: string, body?: unknown) => call(method, path, body, { Authorization: `Bearer ${key}`, Cookie: "", Origin: "" });

		const created = await script("POST", "", { prefix: "news" });
		expect(created.status).toBe(201);
		const address = ((await created.json()) as { created: { address: string } }).created.address;
		expect(address).toMatch(/^news\.[a-z2-9]{6}@example\.com$/u);
		expect(((await (await script("GET", "")).json()) as { aliases: Array<{ address: string }> }).aliases.map((alias) => alias.address)).toEqual([address]);
		expect((await script("PATCH", `/${encodeURIComponent(address)}`, { enabled: false })).status).toBe(200);
		expect((await script("DELETE", `/${encodeURIComponent(address)}`)).status).toBe(200);
		expect((await script("POST", "", { domain: "elsewhere.example" })).status).toBe(400);
		expect((await apiKeys.list(accountId))[0]?.lastUsedAt).toBeTruthy();

		const sendOnly = (await apiKeys.create(accountId, "Invoices")).secret;
		const refused = await call("POST", "", {}, { Authorization: `Bearer ${sendOnly}`, Cookie: "" });
		expect(refused.status).toBe(403);
		expect(((await refused.json()) as { error: string }).error).toBe("This API key cannot manage aliases");

		const wrong = await call("GET", "", undefined, { Authorization: `Bearer ${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}` });
		expect(wrong.status).toBe(401);
		expect(wrong.headers.get("WWW-Authenticate")).toContain("Bearer");

		await database`UPDATE rabbitmail_account_status SET enabled = 0 WHERE account_id = ${accountId}`;
		expect((await script("GET", "")).status).toBe(401);
	});

	test("requires a session, an allowed origin and JSON, and limits how fast aliases are made", async () => {
		expect((await call("GET", "", undefined, { Cookie: "" })).status).toBe(401);
		expect((await call("POST", "", {}, { Origin: "https://evil.example" })).status).toBe(403);
		expect(
			(await app.handle(new Request("http://localhost/api/v1/aliases", { method: "POST", headers: { Origin: allowedOrigin, Cookie: cookie }, body: "{}" })))
				.status,
		).toBe(415);

		for (let index = 0; index < 20; index += 1) {
			expect((await call("POST", "", {})).status).toBe(201);
		}

		expect((await call("POST", "", {})).status).toBe(429);
	});
});
