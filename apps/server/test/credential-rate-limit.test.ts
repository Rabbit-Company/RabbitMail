import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";

const origin = "https://mail.example.com";
const LIMITED: Array<[string, string]> = [
	["POST", "/api/v1/auth/two-factor/setup"],
	["POST", "/api/v1/auth/two-factor/recovery-codes"],
	["POST", "/api/v1/auth/two-factor/disable"],
	["PUT", "/api/v1/admin/credentials"],
	["POST", "/api/v1/admin/cluster/enable"],
	["POST", "/api/v1/admin/cluster/disable"],
	["POST", "/api/v1/admin/cluster/join"],
];

describe("credential rate limit", () => {
	let database: SQL;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("covers every route that asks for the password again", async () => {
		for (const [method, path] of LIMITED) {
			const app = createServerApp(
				{ allowedOrigins: [origin], credentialRateLimit: 2 },
				{ accounts: new AccountRepository(database), sessions: new SessionRepository(database) },
			);
			const send = () =>
				app.handle(
					new Request(`${origin}${path}`, {
						method,
						headers: { "Content-Type": "application/json", Origin: origin },
						body: JSON.stringify({ password: "guess" }),
					}),
				);
			expect([path, (await send()).status === 429, (await send()).status === 429, (await send()).status]).toEqual([path, false, false, 429]);
		}
	});
});
