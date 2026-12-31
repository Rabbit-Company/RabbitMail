import { ServerStatsRepository } from "../src/database/server-stats-repository.ts";
import { ServerStats } from "../src/services/server-stats.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import packageJson from "../package.json";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { AdminTokenRepository } from "../src/database/admin-token-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { SecurityLogRepository } from "../src/database/security-log-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { adminOpenApi, adminOperationKeys } from "../src/routes/openapi.ts";
import { ADMIN_TOKEN_AREAS, ADMIN_TOKEN_ROUTES, AdminTokenService } from "../src/services/admin-tokens.ts";
import { SecurityLog } from "../src/services/security-log.ts";

type Schema = Record<string, unknown>;

const spec = adminOpenApi("test") as {
	paths: Record<string, Record<string, Schema>>;
	components: { schemas: Record<string, Schema> };
};

function resolve(schema: Schema): Schema {
	const reference = schema.$ref;
	return typeof reference === "string" ? resolve(spec.components.schemas[reference.replace("#/components/schemas/", "")] ?? {}) : schema;
}

function typeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
	return typeof value;
}

function violations(schemaValue: Schema, value: unknown, at = "$"): string[] {
	const schema = resolve(schemaValue);

	if (Array.isArray(schema.allOf)) return (schema.allOf as Schema[]).flatMap((part) => violations({ ...part, additionalProperties: undefined }, value, at));
	if (Array.isArray(schema.anyOf)) return (schema.anyOf as Schema[]).some((part) => violations(part, value, at).length === 0) ? [] : [`${at} matches no anyOf`];
	if (Array.isArray(schema.oneOf)) {
		const matches = (schema.oneOf as Schema[]).filter((part) => violations(part, value, at).length === 0).length;
		return matches === 1 ? [] : [`${at} matches ${matches} oneOf branches`];
	}

	if ("const" in schema && value !== schema.const) return [`${at} is not ${String(schema.const)}`];
	if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return [`${at} is ${JSON.stringify(value)}, not in the enum`];

	if (schema.type !== undefined) {
		const types = Array.isArray(schema.type) ? schema.type : [schema.type];
		const actual = typeOf(value);

		if (!types.includes(actual) && !(actual === "integer" && types.includes("number"))) return [`${at} is ${actual}, expected ${types.join(" or ")}`];
	}

	const problems: string[] = [];

	if (typeof value === "number") {
		if (typeof schema.minimum === "number" && value < schema.minimum) problems.push(`${at} is below ${schema.minimum}`);
		if (typeof schema.maximum === "number" && value > schema.maximum) problems.push(`${at} is above ${schema.maximum}`);
	}

	if (Array.isArray(value) && schema.items) {
		value.forEach((item, index) => problems.push(...violations(schema.items as Schema, item, `${at}[${index}]`)));
	}

	if (typeOf(value) === "object" && (schema.properties || schema.required)) {
		const record = value as Record<string, unknown>;
		const properties = (schema.properties ?? {}) as Record<string, Schema>;

		for (const key of (schema.required ?? []) as string[]) {
			if (!(key in record)) problems.push(`${at}.${key} is missing`);
		}

		for (const [key, item] of Object.entries(record)) {
			if (properties[key]) problems.push(...violations(properties[key], item, `${at}.${key}`));
			else if (schema.additionalProperties === false) problems.push(`${at}.${key} is not allowed`);
		}
	}

	return problems;
}

function operation(method: string, path: string): Schema {
	const found = spec.paths[path.replace(/:([a-zA-Z]+)/gu, "{$1}")]?.[method.toLowerCase()];

	if (!found) throw new Error(`No operation for ${method} ${path}`);

	return found;
}

function responseSchema(method: string, path: string, status: number): Schema {
	const responses = operation(method, path).responses as Record<string, { content?: { "application/json": { schema: Schema } } }>;
	const schema = responses[String(status)]?.content?.["application/json"]?.schema;

	if (!schema) throw new Error(`No ${status} response for ${method} ${path}`);

	return schema;
}

function requestSchema(method: string, path: string): Schema {
	return (operation(method, path).requestBody as { content: { "application/json": { schema: Schema } } }).content["application/json"].schema;
}

function references(value: unknown): string[] {
	if (Array.isArray(value)) return value.flatMap(references);
	if (typeof value !== "object" || value === null) return [];
	return Object.entries(value).flatMap(([key, item]) => (key === "$ref" && typeof item === "string" ? [item] : references(item)));
}

describe("OpenAPI document", () => {
	test("documents every route a token can reach with the same scope", () => {
		const routes = ADMIN_TOKEN_ROUTES.map((route) => `${route.method} ${route.path}`).sort();
		expect(adminOperationKeys().sort()).toEqual(routes);

		for (const route of ADMIN_TOKEN_ROUTES) {
			expect([route.path, operation(route.method, route.path).security]).toEqual([route.path, [{ adminToken: route.scope ? [route.scope] : [] }]]);
		}
	});

	test("the schema check used below catches mistakes", () => {
		expect(violations({ $ref: "#/components/schemas/Overview" }, { mailboxes: 1 })).toContain("$.domains is missing");
		expect(
			violations({ $ref: "#/components/schemas/MailboxLimits" }, { storageLimitBytes: null, monthlySendLimit: -1, hourlySendLimit: null, extra: 1 }),
		).toEqual(["$.monthlySendLimit is below 0", "$.extra is not allowed"]);
		expect(violations({ $ref: "#/components/schemas/Mailbox" }, { mode: "other" }).some((problem) => problem.includes("not in the enum"))).toBe(true);
		expect(violations(requestSchema("POST", "/api/v1/admin/queue/retry"), { ids: [], all: true })).not.toEqual([]);
	});

	test("resolves every reference and gives every operation a unique id", () => {
		const document = adminOpenApi("test") as Record<string, Record<string, Record<string, unknown>>>;

		for (const reference of references(document)) {
			const [, , section, name] = reference.split("/");
			expect([reference, Boolean(document.components?.[section ?? ""]?.[name ?? ""])]).toEqual([reference, true]);
		}

		const ids = Object.values(spec.paths).flatMap((methods) => Object.values(methods).map((item) => item.operationId));
		expect(new Set(ids).size).toBe(ids.length);
		expect(ADMIN_TOKEN_AREAS.length).toBe(5);
	});
});

describe("OpenAPI document against the server", () => {
	let database: SQL;
	let secret: string;
	let app: ReturnType<typeof createServerApp>;

	const call = async (method: string, path: string, body?: unknown, auth = true) => {
		if (body !== undefined) {
			expect([`${method} ${path} request`, violations(requestSchema(method, path.replace(/\/[0-9a-f-]{36}/gu, "/:id")), body)]).toEqual([
				`${method} ${path} request`,
				[],
			]);
		}

		return app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: {
					"X-Forwarded-For": "203.0.113.10",
					...(auth && { Authorization: `Bearer ${secret}` }),
					...(body !== undefined && { "Content-Type": "application/json" }),
				},
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	};

	const matches = async (method: string, template: string, response: Response) => {
		const body: unknown = await response.json();
		expect([`${method} ${template} ${response.status}`, violations(responseSchema(method, template, response.status), body)]).toEqual([
			`${method} ${template} ${response.status}`,
			[],
		]);
		return body as Record<string, unknown>;
	};

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const administrators = new AdministratorRepository(database);
		const administratorId = (await administrators.bootstrap())!.administrator.id;
		const tokens = new AdminTokenService(new AdminTokenRepository(database));
		secret = (
			await tokens.create(administratorId, {
				name: "Spec",
				scopes: ADMIN_TOKEN_AREAS.map((area) => `${area.id}:write`),
				expiresInDays: 7,
				allowedAddresses: [],
			})
		).secret;
		app = createServerApp(
			{ allowedOrigins: [], credentialRateLimit: 1000, trustedProxies: ["10.0.0.0/8"] },
			{
				accounts,
				sessions: new SessionRepository(database),
				securityLog: new SecurityLog({
					repository: new SecurityLogRepository(database),
					settings: async () => ({}),
					accounts,
					serverName: "mail.example.com",
					deliver: async () => undefined,
				}),
				adminTokens: tokens,
				serverStats: new ServerStats(new ServerStatsRepository(database)),
				admin: new AdminRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => false },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions: new AdministratorSessionRepository(database),
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32)))),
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

	test("is served without a token", async () => {
		const response = await call("GET", "/api/v1/admin/openapi.json", undefined, false);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("application/json");
		const document = (await response.json()) as { openapi: string; info: { version: string } };
		expect(document.openapi).toBe("3.1.0");
		expect(document.info.version).toBe(packageJson.version);

		const page = await call("GET", "/api/v1/admin/docs", undefined, false);
		expect(page.status).toBe(200);
		expect(page.headers.get("content-security-policy")).toStartWith("default-src 'none'; style-src 'sha256-");
		const html = await page.text();
		expect(html).not.toContain("<script");
		expect(html).toContain("RabbitMail administration API");
		expect(html).toContain('href="/api/v1/admin/openapi.json"');
	});

	test("describes the answers the server gives", async () => {
		await matches("GET", "/api/v1/admin/session", await call("GET", "/api/v1/admin/session"));
		await matches("GET", "/api/v1/admin/overview", await call("GET", "/api/v1/admin/overview"));
		await matches("GET", "/api/v1/admin/activity", await call("GET", "/api/v1/admin/activity?days=7"));
		await matches("GET", "/api/v1/admin/stats", await call("GET", "/api/v1/admin/stats?range=7d"));

		const settings = await matches("GET", "/api/v1/admin/settings", await call("GET", "/api/v1/admin/settings"));
		await matches("PUT", "/api/v1/admin/settings", await call("PUT", "/api/v1/admin/settings", { ...(settings.settings as object), hourlySendLimit: 50 }));

		const invited = await call("POST", "/api/v1/admin/mailboxes", {
			email: "ana@example.com",
			mode: "zero-access",
			validDays: 7,
			limits: { storageLimitBytes: null, monthlySendLimit: 1000, hourlySendLimit: null },
		});
		expect(invited.status).toBe(201);
		await matches("POST", "/api/v1/admin/mailboxes", invited);
		await matches("GET", "/api/v1/admin/invitations", await call("GET", "/api/v1/admin/invitations"));
		await matches("GET", "/api/v1/admin/mailboxes", await call("GET", "/api/v1/admin/mailboxes"));

		const added = await call("POST", "/api/v1/admin/domains", {
			name: "example.com",
			maxAccounts: 10,
			storageLimitBytes: 10_737_418_240,
			monthlySendLimit: 5000,
		});
		expect(added.status).toBe(201);
		const domain = (await matches("POST", "/api/v1/admin/domains", added)).domain as { id: string };
		await matches("GET", "/api/v1/admin/domains", await call("GET", "/api/v1/admin/domains"));
		await matches(
			"PUT",
			"/api/v1/admin/domains/:id",
			await call("PUT", `/api/v1/admin/domains/${domain.id}`, { maxAccounts: 20, storageLimitBytes: 10_737_418_240, monthlySendLimit: 5000 }),
		);
		await matches(
			"POST",
			"/api/v1/admin/domains/:id/manager-invitations",
			await call("POST", `/api/v1/admin/domains/${domain.id}/manager-invitations`, { label: "Reseller", validDays: 30 }),
		);
		await matches("GET", "/api/v1/admin/domain-manager-invitations", await call("GET", "/api/v1/admin/domain-manager-invitations"));
		await matches(
			"POST",
			"/api/v1/admin/domain-setups",
			await call("POST", "/api/v1/admin/domain-setups", {
				label: "Customer",
				maxAccounts: 5,
				storageLimitBytes: 1_073_741_824,
				monthlySendLimit: 500,
				validDays: null,
			}),
		);
		await matches("GET", "/api/v1/admin/domain-setups", await call("GET", "/api/v1/admin/domain-setups"));

		const audit = await matches("GET", "/api/v1/admin/audit-log", await call("GET", "/api/v1/admin/audit-log"));
		expect((audit.entries as Array<{ actor: string }>).every((entry) => entry.actor === "API token Spec")).toBe(true);
	});

	test("describes errors as documented", async () => {
		const missing = await call("DELETE", "/api/v1/admin/domains/00000000-0000-4000-8000-000000000000");
		expect(missing.status).toBe(404);
		expect(violations({ $ref: "#/components/schemas/Error" }, await missing.json())).toEqual([]);
	});
});
