import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { MAX_PUSH_SUBSCRIPTIONS, PushKeyRepository, PushSubscriptionRepository } from "../src/database/push-repository.ts";
import { SessionRepository, sessionTokenHash } from "../src/database/session-repository.ts";
import { mailPreview, PushNotifier } from "../src/services/push-notifier.ts";
import type { PushOptions, PushOutcome, PushSender, PushTarget } from "../src/services/web-push.ts";

const allowedOrigin = "http://localhost:3001";
const P256DH = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const AUTH = "BTBZMqHH6r4Tts7J_aSIgg";

class RecordingSender implements PushSender {
	sent: Array<{ target: PushTarget; payload: Record<string, unknown>; options: PushOptions | undefined }> = [];
	outcome: PushOutcome = "sent";

	async send(target: PushTarget, payload: unknown, options?: PushOptions): Promise<PushOutcome> {
		this.sent.push({ target, payload: payload as Record<string, unknown>, options });
		return this.outcome;
	}
}

describe("push notifications", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let subscriptions: PushSubscriptionRepository;
	let sender: RecordingSender;
	let standard: boolean;
	let notifier: PushNotifier;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		subscriptions = new PushSubscriptionRepository(database);
		sender = new RecordingSender();
		standard = true;
		notifier = new PushNotifier({ subscriptions, sender, previewAllowed: async () => standard });
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				pushKeys: new PushKeyRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32)))),
				pushSubscriptions: subscriptions,
				pushNotifier: notifier,
			},
		);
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

	function call(method: string, path: string, cookie: string, body?: unknown) {
		return app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { Cookie: cookie, Origin: allowedOrigin, ...(body !== undefined && { "Content-Type": "application/json" }) },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	}

	function subscription(endpoint = "https://push.example.com/send/one", preview = false) {
		return { endpoint, p256dh: P256DH, auth: AUTH, platform: "web", preview };
	}

	test("gives signed in users a stable VAPID key", async () => {
		const user = await createUser("owner@example.com");
		const first = (await (await call("GET", "/api/v1/push", user.cookie)).json()) as { publicKey: string };
		const second = (await (await call("GET", "/api/v1/push", user.cookie)).json()) as { publicKey: string };

		expect(first.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/u);
		expect(second.publicKey).toBe(first.publicKey);
		expect((await call("GET", "/api/v1/push", "rabbitmail_session=missing")).status).toBe(401);
	});

	test("saves, tests and removes a device subscription", async () => {
		const user = await createUser("owner@example.com");

		expect((await call("PUT", "/api/v1/push/subscription", user.cookie, subscription())).status).toBe(200);
		expect((await call("PUT", "/api/v1/push/subscription", user.cookie, subscription())).status).toBe(200);
		expect(await subscriptions.forAccount(user.account.id)).toHaveLength(1);

		const tested = await call("POST", "/api/v1/push/test", user.cookie, { endpoint: "https://push.example.com/send/one" });
		expect(tested.status).toBe(200);
		expect(sender.sent[0]?.payload).toEqual({ type: "test", mailbox: "owner@example.com" });

		expect((await call("DELETE", "/api/v1/push/subscription", user.cookie, { endpoint: "https://push.example.com/send/one" })).status).toBe(200);
		expect(await subscriptions.forAccount(user.account.id)).toEqual([]);
		expect((await call("POST", "/api/v1/push/test", user.cookie, { endpoint: "https://push.example.com/send/one" })).status).toBe(404);
	});

	test("rejects invalid subscriptions", async () => {
		const user = await createUser("owner@example.com");
		const invalid = [
			{ ...subscription(), endpoint: "http://push.example.com/insecure" },
			{ ...subscription(), p256dh: "short" },
			{ ...subscription(), platform: "ios" },
			{ ...subscription(), preview: "yes" },
			{ ...subscription(), extra: true },
		];

		for (const body of invalid) {
			expect((await call("PUT", "/api/v1/push/subscription", user.cookie, body)).status).toBe(400);
		}
	});

	test("stops notifying a device once its session ends", async () => {
		const user = await createUser("owner@example.com");
		await call("PUT", "/api/v1/push/subscription", user.cookie, subscription());
		await sessions.delete(user.token);

		await notifier.newMail({ accountId: user.account.id, mailbox: "owner@example.com", count: 1 });
		expect(sender.sent).toEqual([]);
		expect(await database`SELECT id FROM rabbitmail_push_subscriptions`).toHaveLength(0);
	});

	test("keeps each account's subscriptions separate and bounded", async () => {
		const owner = await createUser("owner@example.com");
		const other = await createUser("other@example.com");
		await call("PUT", "/api/v1/push/subscription", other.cookie, subscription());

		for (let index = 0; index < MAX_PUSH_SUBSCRIPTIONS + 3; index += 1) {
			await subscriptions.save(
				owner.account.id,
				await sessionTokenHash(owner.token),
				{ ...subscription(`https://push.example.com/send/${index}`), platform: "web" },
				new Date(index * 1000),
			);
		}

		const kept = await subscriptions.forAccount(owner.account.id);
		expect(kept).toHaveLength(MAX_PUSH_SUBSCRIPTIONS);
		expect(kept.some((item) => item.endpoint.endsWith("/0"))).toBe(false);
		expect(await subscriptions.forAccount(other.account.id)).toHaveLength(1);
		expect((await call("DELETE", "/api/v1/push/subscription", other.cookie, { endpoint: "https://push.example.com/send/5" })).status).toBe(200);
		expect(await subscriptions.forAccount(owner.account.id)).toHaveLength(MAX_PUSH_SUBSCRIPTIONS);
	});

	test("shows sender and subject only where the device and mailbox allow it", async () => {
		const user = await createUser("owner@example.com");
		await call("PUT", "/api/v1/push/subscription", user.cookie, subscription("https://push.example.com/send/private", false));
		await call("PUT", "/api/v1/push/subscription", user.cookie, subscription("https://push.example.com/send/preview", true));
		const preview = { from: "Alice", subject: "Lunch" };

		await notifier.newMail({ accountId: user.account.id, mailbox: "owner@example.com", count: 1, preview });
		const byEndpoint = Object.fromEntries(sender.sent.map((item) => [item.target.endpoint, item.payload]));
		expect(byEndpoint["https://push.example.com/send/private"]).toEqual({ type: "mail", mailbox: "owner@example.com", count: 1 });
		expect(byEndpoint["https://push.example.com/send/preview"]).toEqual({
			type: "mail",
			mailbox: "owner@example.com",
			count: 1,
			from: "Alice",
			subject: "Lunch",
		});
		expect(sender.sent[0]?.options).toMatchObject({ urgency: "high" });
		expect(sender.sent[0]?.options?.topic).toMatch(/^[A-Za-z0-9_-]{32}$/u);

		sender.sent = [];
		standard = false;
		await notifier.newMail({ accountId: user.account.id, mailbox: "owner@example.com", count: 1, preview });
		expect(sender.sent.every((item) => !("subject" in item.payload))).toBe(true);
	});

	test("forgets subscriptions the push service no longer knows", async () => {
		const user = await createUser("owner@example.com");
		await call("PUT", "/api/v1/push/subscription", user.cookie, subscription());
		sender.outcome = "gone";

		await notifier.newMail({ accountId: user.account.id, mailbox: "owner@example.com", count: 2, source: "Work" });
		expect(sender.sent[0]?.payload).toEqual({ type: "mail", mailbox: "owner@example.com", count: 2, source: "Work" });
		expect(await subscriptions.forAccount(user.account.id)).toEqual([]);
	});

	test("reads a short preview from encoded headers", () => {
		const raw = new TextEncoder().encode("From: =?UTF-8?B?QW5hIMWgdGVmYW4=?= <ana@example.com>\r\nSubject: =?UTF-8?Q?Ve=C4=8Derja?=\r\n\r\nBody");
		expect(mailPreview(raw)).toEqual({ from: "Ana Štefan", subject: "Večerja" });
		expect(mailPreview(new TextEncoder().encode("From: bob@example.com\r\n\r\n"))).toEqual({ from: "bob@example.com", subject: "" });
	});
});
