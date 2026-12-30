import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { Web } from "@rabbit-company/web";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { registerLiveEventRoutes } from "../src/routes/events.ts";
import { LiveEvents, NotifierGroup } from "../src/services/live-events.ts";
import type { NewMailNotice } from "../src/services/push-notifier.ts";

const allowedOrigin = "http://localhost:3001";

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, wanted: string, state: { text: string }): Promise<string> {
	const decoder = new TextDecoder();

	while (!state.text.includes(wanted)) {
		const { value, done } = await reader.read();

		if (done) {
			break;
		}

		state.text += decoder.decode(value, { stream: true });
	}

	return state.text;
}

describe("live events", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let liveEvents: LiveEvents;
	let app: Web;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		liveEvents = new LiveEvents();
		app = createServerApp({ allowedOrigins: [allowedOrigin] }, { accounts, sessions, liveEvents });
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	async function createUser(email: string) {
		const vault = await createVault("client-only master password");
		const account = await accounts.create({ email, authenticationPassword: "server authentication password", vaultRegistration: vault.registration });
		const session = await sessions.create(account.id);
		return { account, token: session.token, cookie: `rabbitmail_session=${session.token}` };
	}

	function configuredApp(events: LiveEvents, options: Parameters<typeof registerLiveEventRoutes>[3]): Web {
		const configured = new Web();
		registerLiveEventRoutes(
			configured,
			{ allowedOrigins: [allowedOrigin], sessionCookieSecure: false, sessionCookieSameSite: "Lax" },
			{ accounts, sessions, liveEvents: events },
			options,
		);
		return configured;
	}

	function open(target: Web, cookie: string) {
		return target.handle(new Request("http://localhost/api/v1/events", { headers: { Cookie: cookie, Origin: allowedOrigin } }));
	}

	test("streams new mail to the signed in account only", async () => {
		const owner = await createUser("owner@example.com");
		const other = await createUser("other@example.com");
		const response = await open(app, owner.cookie);
		const reader = response.body!.getReader();
		const state = { text: "" };

		expect(response.headers.get("content-type")).toStartWith("text/event-stream");
		await readUntil(reader, ": connected", state);
		await liveEvents.newMail({ accountId: other.account.id, mailbox: "other@example.com", count: 4 });
		await liveEvents.newMail({ accountId: owner.account.id, mailbox: "owner@example.com", count: 2 });

		expect(await readUntil(reader, "\n\n", { text: "" })).toBe(`event: mail\ndata: {"type":"mail","count":2}\n\n`);
		await reader.cancel();
		expect(liveEvents.connections(owner.account.id)).toBe(0);
	});

	test("also announces mail for the other mailboxes signed in from the same browser", async () => {
		const owner = await createUser("owner@example.com");
		const second = await createUser("second@example.com");
		const stranger = await createUser("stranger@example.com");
		const events = new LiveEvents();
		const response = await open(
			configuredApp(events, { keepaliveMs: 20 }),
			`${owner.cookie}; rabbitmail_session_abcdefgh12=${second.token}; rabbitmail_session_zzzzzzzz99=missing-session-token`,
		);
		const reader = response.body!.getReader();

		await readUntil(reader, ": connected", { text: "" });
		expect(events.connections(second.account.id)).toBe(1);
		expect(events.connections(stranger.account.id)).toBe(0);
		await events.newMail({ accountId: stranger.account.id, mailbox: "stranger@example.com", count: 9 });
		await events.newMail({ accountId: second.account.id, mailbox: "second@example.com", count: 4 });
		await events.newMail({ accountId: owner.account.id, mailbox: "owner@example.com", count: 2 });

		const seen = await readUntil(reader, '"count":2}\n\n', { text: "" });
		expect(seen).toContain(`event: mail\ndata: {"type":"mail","count":4,"slot":"abcdefgh12"}\n\n`);
		expect(seen).toContain(`event: mail\ndata: {"type":"mail","count":2}\n\n`);
		expect(seen).not.toContain('"count":9');

		await sessions.delete(second.token);

		while (events.connections(second.account.id) > 0) {
			await Bun.sleep(5);
		}

		await events.newMail({ accountId: owner.account.id, mailbox: "owner@example.com", count: 3 });
		expect(await readUntil(reader, '"count":3}\n\n', { text: "" })).toContain(`data: {"type":"mail","count":3}`);
		await reader.cancel();
		expect(events.connections(owner.account.id)).toBe(0);
	});

	test("names the first mailbox with an empty slot when another one is open", async () => {
		const first = await createUser("first@example.com");
		const active = await createUser("open@example.com");
		const events = new LiveEvents();
		const response = await configuredApp(events, {}).handle(
			new Request("http://localhost/api/v1/events", {
				headers: { Cookie: `${first.cookie}; rabbitmail_session_abcdefgh12=${active.token}`, Origin: allowedOrigin, "RabbitMail-Slot": "abcdefgh12" },
			}),
		);
		const reader = response.body!.getReader();

		await readUntil(reader, ": connected", { text: "" });
		await events.newMail({ accountId: first.account.id, mailbox: "first@example.com", count: 1 });
		expect(await readUntil(reader, "\n\n", { text: "" })).toBe(`event: mail\ndata: {"type":"mail","count":1,"slot":""}\n\n`);
		await events.newMail({ accountId: active.account.id, mailbox: "open@example.com", count: 5 });
		expect(await readUntil(reader, "\n\n", { text: "" })).toBe(`event: mail\ndata: {"type":"mail","count":5}\n\n`);
		await reader.cancel();
	});

	test("ignores other session cookies when the request carries a token", async () => {
		const owner = await createUser("owner@example.com");
		const second = await createUser("second@example.com");
		const events = new LiveEvents();
		const response = await configuredApp(events, {}).handle(
			new Request("http://localhost/api/v1/events", { headers: { Authorization: `Bearer ${owner.token}`, Cookie: second.cookie, Origin: allowedOrigin } }),
		);

		expect(response.status).toBe(200);
		await readUntil(response.body!.getReader(), ": connected", { text: "" });
		expect(events.connections(owner.account.id)).toBe(1);
		expect(events.connections(second.account.id)).toBe(0);
		await response.body!.cancel().catch(() => undefined);
	});

	test("requires a session and limits open connections", async () => {
		const owner = await createUser("owner@example.com");

		expect((await open(app, "rabbitmail_session=missing")).status).toBe(401);

		const strict = configuredApp(new LiveEvents(), { maxConnections: 1 });
		const first = await open(strict, owner.cookie);

		expect(first.status).toBe(200);
		expect((await open(strict, owner.cookie)).status).toBe(429);
		await first.body!.cancel();
		const again = await open(strict, owner.cookie);
		expect(again.status).toBe(200);
		await again.body!.cancel();
	});

	test("closes the stream once the session ends", async () => {
		const owner = await createUser("owner@example.com");
		const events = new LiveEvents();
		const response = await open(configuredApp(events, { keepaliveMs: 20 }), owner.cookie);
		const reader = response.body!.getReader();
		const state = { text: "" };

		await readUntil(reader, ": keepalive", state);
		await sessions.delete(owner.token);

		while (!(await reader.read()).done) {
			continue;
		}

		expect(events.connections(owner.account.id)).toBe(0);
	});

	test("tells every notifier even when one fails", async () => {
		const seen: NewMailNotice[] = [];
		const group = new NotifierGroup([
			{
				newMail: async () => {
					throw new Error("push service down");
				},
			},
			{ newMail: async (notice) => void seen.push(notice) },
		]);
		const notice = { accountId: "a", mailbox: "a@example.com", count: 1 };

		await expect(group.newMail(notice)).rejects.toThrow("push service down");
		expect(seen).toEqual([notice]);
	});
});
