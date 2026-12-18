import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";

const defaults = {
	defaultStorageLimitBytes: 1024 * 1024 * 1024,
	freeMonthlySendLimit: 100,
	registrationRequiresInvite: true,
};

describe("runtime server settings", () => {
	let database: SQL;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("layers saved values over deployment defaults and keeps older saved settings valid", async () => {
		const settings = new ServerSettingsRepository(database, {
			hourlySendLimit: 100,
			maxMessageBytes: 32 * 1024 * 1024,
			imapSearchDays: 365,
		});

		expect(await settings.get(defaults)).toEqual({
			...defaults,
			hourlySendLimit: 100,
			maxMessageBytes: 32 * 1024 * 1024,
			imapSearchDays: 365,
		});

		await settings.update({ ...defaults, freeMonthlySendLimit: 7 });
		expect(await settings.get(defaults)).toMatchObject({
			freeMonthlySendLimit: 7,
			hourlySendLimit: 100,
			imapSearchDays: 365,
		});

		await settings.update({ ...defaults, hourlySendLimit: 0, maxMessageBytes: 2 * 1024 * 1024 });
		expect(await settings.get(defaults)).toMatchObject({
			hourlySendLimit: 0,
			maxMessageBytes: 2 * 1024 * 1024,
			imapSearchDays: 365,
		});

		const other = new ServerSettingsRepository(database);
		expect((await other.get(defaults)).hourlySendLimit).toBe(0);
		expect((await other.get(defaults)).imapSearchDays).toBeUndefined();
	});

	test("rejects values outside safe bounds and unknown settings", async () => {
		const settings = new ServerSettingsRepository(database);

		for (const value of [
			{ ...defaults, maxMessageBytes: 1024 },
			{ ...defaults, maxMessageBytes: 10 * 1024 * 1024 * 1024 },
			{ ...defaults, hourlySendLimit: -1 },
			{ ...defaults, hourlySendLimit: 1.5 },
			{ ...defaults, imapSearchDays: "365" },
			{ ...defaults, databaseUrl: "sqlite://elsewhere" },
			{ freeMonthlySendLimit: 1 },
		]) {
			await expect(settings.update(value)).rejects.toThrow("Server settings are invalid");
		}

		expect(await settings.get(defaults)).toEqual(defaults);
	});

	test("accepts browser requests from the server's own address without configuration", async () => {
		const app = createServerApp(
			{ allowedOrigins: ["https://other.example"] },
			{ accounts: new AccountRepository(database), sessions: new SessionRepository(database) },
		);
		const login = (host: string, origin: string | null) =>
			app.handle(
				new Request("http://internal/api/v1/auth/login", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Host: host,
						...(origin !== null && { Origin: origin }),
					},
					body: JSON.stringify({ email: "nobody@example.com", authenticationPassword: "wrong password" }),
				}),
			);

		expect((await login("mail.example.com", "https://mail.example.com")).status).toBe(401);
		expect((await login("mail.example.com:8443", "https://mail.example.com:8443")).status).toBe(401);
		expect((await login("mail.example.com", "https://other.example")).status).toBe(401);
		expect((await login("mail.example.com", null)).status).toBe(401);
		expect((await login("mail.example.com", "https://evil.example")).status).toBe(403);
		expect((await login("mail.example.com", "https://mail.example.com.evil.example")).status).toBe(403);
		expect((await login("mail.example.com", "https://mail.example.com:8443")).status).toBe(403);
		expect((await login("mail.example.com", "null")).status).toBe(403);
		expect((await login("mail.example.com", "not a url")).status).toBe(403);
	});
});
