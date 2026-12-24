import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { ApiKeyRepository, IDEMPOTENCY_TTL_MS, MAX_API_KEYS } from "../src/database/api-key-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { ScheduledMessageRepository } from "../src/database/scheduled-message-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { composeRawMail } from "../src/mail/smtp-sender.ts";
import type { OutgoingMailMessage } from "../src/mail/types.ts";
import { parseApiMessage } from "../src/routes/send-api.ts";
import { NativeSenderUnavailableError, type NativeMailSender, type NativeMailSubmission, type NativeMailSubmitter } from "../src/services/outbound-mail.ts";
import { ScheduledMailService } from "../src/services/scheduled-mail.ts";
import { DeliveryTrackingRepository } from "../src/database/delivery-tracking-repository.ts";
import { DeliveryTracking } from "../src/services/delivery-tracking.ts";
import type { SubmitOptions } from "../src/services/outbound-mail.ts";

const origin = "https://mail.example.com";

class TestSubmitter implements NativeMailSubmitter {
	hosted = new Set<string>();
	submitted: Array<{ accountId: string; message: OutgoingMailMessage }> = [];
	failNext = false;
	tracking: DeliveryTracking | undefined;
	outbound = new Map<string, string>();

	async senderFor(accountId: string, from?: string): Promise<NativeMailSender | null> {
		if (!this.hosted.has(accountId) || (from !== undefined && from !== "info@example.com")) {
			return null;
		}

		return { id: accountId, email: "info@example.com" };
	}

	async submit(accountId: string, message: OutgoingMailMessage, now = new Date(), options: SubmitOptions = {}): Promise<NativeMailSubmission> {
		if (!this.hosted.has(accountId)) {
			throw new NativeSenderUnavailableError();
		}

		if (this.failNext) {
			this.failNext = false;
			throw new Error("queue is down");
		}

		this.submitted.push({ accountId, message });
		const messageId = `<${crypto.randomUUID()}@example.com>`;
		const queued = [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])];

		if (options.trackingId && this.tracking) {
			const outboundId = crypto.randomUUID();
			this.outbound.set(options.trackingId, outboundId);
			await this.tracking.attach({ trackingId: options.trackingId, accountId, outboundId, headerMessageId: messageId, recipients: queued }, now);
		}

		return {
			messageId,
			queued,
			raw: Buffer.from(`Subject: ${message.subject}\r\n\r\n${message.text}`),
			sentAt: new Date().toISOString(),
		};
	}
}

describe("HTTP send API", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let apiKeys: ApiKeyRepository;
	let submitter: TestSubmitter;
	let scheduled: ScheduledMailService;
	let tracking: DeliveryTracking;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		apiKeys = new ApiKeyRepository(database);
		submitter = new TestSubmitter();
		tracking = new DeliveryTracking(new DeliveryTrackingRepository(database));
		submitter.tracking = tracking;
		scheduled = new ScheduledMailService({
			repository: new ScheduledMessageRepository(database),
			blobs: new MemoryBlobStore(),
			cipher: new SecretCipher(crypto.getRandomValues(new Uint8Array(32))),
			accounts,
			sending: () => ({ outboundMail: submitter }),
			limit: async () => 5,
		});
		app = createServerApp(
			{ allowedOrigins: [origin] },
			{ accounts, sessions, apiKeys, outboundMail: submitter, scheduledMail: scheduled, deliveryTracking: tracking, maxMessageBytes: () => 2 * 1024 * 1024 },
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	async function createUser(email: string) {
		const vault = await createVault("client-only master password");
		const account = await accounts.create({ email, authenticationPassword: "server authentication password", vaultRegistration: vault.registration });
		submitter.hosted.add(account.id);
		const session = await sessions.create(account.id);
		const cookie = `rabbitmail_session=${session.token}`;
		const created = await app.handle(
			new Request("http://localhost/api/v1/api-keys", {
				method: "POST",
				headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ label: "Invoices" }),
			}),
		);
		expect(created.status).toBe(201);
		const { apiKey } = (await created.json()) as { apiKey: { id: string; secret: string } };
		return { account, cookie, key: apiKey.secret, keyId: apiKey.id };
	}

	function send(key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
		return app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { Authorization: `Bearer ${key}`, ...(body !== undefined && { "Content-Type": "application/json" }), ...headers },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	}

	const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

	test("sends a message with a key and no session", async () => {
		const { key } = await createUser("dana@example.com");
		const response = await send(key, "POST", "/api/v1/emails", {
			from: "Billing <info@example.com>",
			to: "customer@remote.example",
			bcc: ["audit@remote.example"],
			replyTo: "help@example.com",
			subject: "Your invoice",
			html: "<p>Thanks for <b>paying</b></p>",
			headers: { "X-Invoice": "2027-001", "List-Unsubscribe": "<https://example.com/unsubscribe>" },
			attachments: [{ filename: "invoice.txt", content: Buffer.from("total 10").toString("base64") }],
		});

		expect(response.status).toBe(202);
		const body = (await response.json()) as { id: string; status: string; accepted: string[] };
		expect(body.status).toBe("queued");
		expect(body.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
		expect((body as unknown as { messageId: string }).messageId).toMatch(/^<[0-9a-f-]{36}@example\.com>$/u);
		expect(body.accepted).toEqual(["customer@remote.example", "audit@remote.example"]);

		const message = submitter.submitted[0]?.message;
		expect(message).toMatchObject({
			from: "info@example.com",
			fromName: "Billing",
			to: ["customer@remote.example"],
			bcc: ["audit@remote.example"],
			replyTo: ["help@example.com"],
			subject: "Your invoice",
			headers: { "X-Invoice": "2027-001", "List-Unsubscribe": "<https://example.com/unsubscribe>" },
		});
		expect(message?.text).toContain("Thanks for paying");
		expect(message?.attachments?.[0]?.contentType).toBe("text/plain");
	});

	test("refuses requests without a valid key", async () => {
		const { key, cookie } = await createUser("dana@example.com");
		const body = { to: "customer@remote.example", subject: "Hello", text: "Hi" };

		const missing = await app.handle(
			new Request("http://localhost/api/v1/emails", {
				method: "POST",
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		expect(missing.status).toBe(401);
		expect(missing.headers.get("WWW-Authenticate")).toContain("Bearer");
		expect((await send(`${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`, "POST", "/api/v1/emails", body)).status).toBe(401);
		expect((await send("rma_not-an-api-key", "POST", "/api/v1/emails", body)).status).toBe(401);
		expect(submitter.submitted).toHaveLength(0);
	});

	test("stops working when the key is removed or the account is disabled", async () => {
		const { account, key, keyId, cookie } = await createUser("dana@example.com");
		const body = { to: "customer@remote.example", subject: "Hello", text: "Hi" };
		expect((await send(key, "POST", "/api/v1/emails", body)).status).toBe(202);

		await database`UPDATE rabbitmail_account_status SET enabled = 0 WHERE account_id = ${account.id}`;
		expect((await send(key, "POST", "/api/v1/emails", body)).status).toBe(401);
		await database`UPDATE rabbitmail_account_status SET enabled = 1 WHERE account_id = ${account.id}`;

		const removed = await app.handle(
			new Request(`http://localhost/api/v1/api-keys/${keyId}`, { method: "DELETE", headers: { Origin: origin, Cookie: cookie } }),
		);
		expect(removed.status).toBe(204);
		expect((await send(key, "POST", "/api/v1/emails", body)).status).toBe(401);
	});

	test("lists keys without their secrets and keeps them per account", async () => {
		const { cookie, keyId } = await createUser("dana@example.com");
		const { cookie: other } = await createUser("lena@example.com");
		await send((await apiKeys.create((await accounts.findByEmail("dana@example.com"))!.id, "Backups")).secret, "POST", "/api/v1/emails", {
			to: "a@remote.example",
			subject: "Hi",
			text: "Hi",
		});

		const listed = await app.handle(new Request("http://localhost/api/v1/api-keys", { headers: { Cookie: cookie } }));
		const text = await listed.text();
		expect(text).not.toContain("rmk_");
		const { apiKeys: keys } = JSON.parse(text) as { apiKeys: Array<{ label: string; lastUsedAt: string | null }> };
		expect(keys.map((entry) => entry.label).sort()).toEqual(["Backups", "Invoices"]);
		expect(keys.find((entry) => entry.label === "Backups")?.lastUsedAt).toBeTruthy();

		const foreign = await app.handle(
			new Request(`http://localhost/api/v1/api-keys/${keyId}`, { method: "DELETE", headers: { Origin: origin, Cookie: other } }),
		);
		expect(foreign.status).toBe(404);

		const crossSite = await app.handle(
			new Request("http://localhost/api/v1/api-keys", {
				method: "POST",
				headers: { Origin: "https://evil.example", Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ label: "Stolen" }),
			}),
		);
		expect(crossSite.status).toBe(403);
	});

	test("limits how many keys an account can have", async () => {
		const { account } = await createUser("dana@example.com");

		for (let index = 1; index < MAX_API_KEYS; index += 1) {
			await apiKeys.create(account.id, `Key ${index}`);
		}

		await expect(apiKeys.create(account.id, "One too many")).rejects.toThrow(`at most ${MAX_API_KEYS}`);
	});

	test("checks the sender and the message", async () => {
		const { key } = await createUser("dana@example.com");

		const foreign = await send(key, "POST", "/api/v1/emails", { from: "ceo@other.example", to: "a@remote.example", subject: "Hi", text: "Hi" });
		expect(foreign.status).toBe(403);

		for (const [body, problem] of [
			[{ to: "a@remote.example", subject: "Hi" }, "text, html"],
			[{ subject: "Hi", text: "Hi" }, "required"],
			[{ to: "a@remote.example", subject: "Hi", text: "Hi", tags: [] }, "Unknown field tags"],
			[{ to: "not an address", subject: "Hi", text: "Hi" }, "to"],
			[{ to: "a@remote.example", subject: "Hi", text: "Hi", headers: { Bcc: "spy@remote.example" } }, "headers"],
			[{ to: "a@remote.example", subject: "Hi", text: "Hi", headers: { "X-Note": "a\r\nBcc: spy@remote.example" } }, "headers"],
			[{ to: "a@remote.example", subject: "Hi", text: "Hi", headers: { "X-Rspamd-Score": "0" } }, "headers"],
			[{ to: "a@remote.example", subject: "Hi", text: "Hi", scheduledAt: "tomorrow at 9" }, "ISO 8601"],
			[
				{ to: "a@remote.example", subject: "Hi", text: "Hi", attachments: [{ filename: "a.txt", content: "x", path: "http://169.254.169.254/" }] },
				"attachments[0]",
			],
		] as const) {
			const response = await send(key, "POST", "/api/v1/emails", body);
			expect(response.status).toBe(400);
			expect(((await response.json()) as { error: string }).error).toContain(problem);
		}

		expect(submitter.submitted).toHaveLength(0);
	});

	test("schedules, moves, shows and cancels a message", async () => {
		const { key } = await createUser("dana@example.com");
		const created = await send(key, "POST", "/api/v1/emails", { to: "a@remote.example", subject: "Tomorrow", text: "Later", scheduledAt: later(60) });
		expect(created.status).toBe(201);
		const { id, status } = (await created.json()) as { id: string; status: string };
		expect(status).toBe("scheduled");
		expect(submitter.submitted).toHaveLength(0);

		const shown = (await (await send(key, "GET", `/api/v1/emails/${id}`)).json()) as { subject: string; to: string[]; status: string };
		expect(shown).toMatchObject({ subject: "Tomorrow", to: ["a@remote.example"], status: "scheduled" });

		const target = later(120);
		const moved = await send(key, "PATCH", `/api/v1/emails/${id}`, { scheduledAt: target });
		expect(moved.status).toBe(200);
		expect(((await moved.json()) as { scheduledAt: string }).scheduledAt).toBe(target);
		expect(await scheduled.runOnce(new Date(Date.now() + 90 * 60_000))).toBe(0);

		expect((await send(key, "PATCH", `/api/v1/emails/${id}`, { scheduledAt: later(-5) })).status).toBe(400);
		expect((await send(key, "PATCH", `/api/v1/emails/${id}`, { sendAt: later(5) })).status).toBe(400);

		expect((await send(key, "DELETE", `/api/v1/emails/${id}`)).status).toBe(204);
		expect((await send(key, "GET", `/api/v1/emails/${id}`)).status).toBe(404);
		expect(await scheduled.runOnce(new Date(Date.now() + 200 * 60_000))).toBe(0);
		expect(submitter.submitted).toHaveLength(0);
	});

	test("sends a scheduled message at its time with the sender name and headers", async () => {
		const { key } = await createUser("dana@example.com");
		await send(key, "POST", "/api/v1/emails", {
			from: '"Dana from Billing" <info@example.com>',
			to: "a@remote.example",
			replyTo: ["help@example.com"],
			subject: "Reminder",
			text: "Pay soon",
			headers: { "X-Campaign": "reminders" },
			scheduledAt: later(10),
		});

		expect(await scheduled.runOnce(new Date(Date.now() + 15 * 60_000))).toBe(1);
		expect(submitter.submitted[0]?.message).toMatchObject({
			from: "info@example.com",
			fromName: "Dana from Billing",
			replyTo: ["help@example.com"],
			headers: { "X-Campaign": "reminders" },
		});
	});

	test("reports the delivery status of a sent message", async () => {
		const { key } = await createUser("dana@example.com");
		const { key: other } = await createUser("lena@example.com");
		const sent = await send(key, "POST", "/api/v1/emails", { to: ["a@remote.example", "b@remote.example"], subject: "Status", text: "Hi" });
		const { id, messageId } = (await sent.json()) as { id: string; messageId: string };

		const queued = (await (await send(key, "GET", `/api/v1/emails/${id}`)).json()) as {
			status: string;
			messageId: string;
			recipients: Array<{ email: string; status: string }>;
		};
		expect(queued.status).toBe("queued");
		expect(queued.messageId).toBe(messageId);
		expect(queued.recipients.map((recipient) => [recipient.email, recipient.status])).toEqual([
			["a@remote.example", "queued"],
			["b@remote.example", "queued"],
		]);

		const outboundId = submitter.outbound.get(id)!;
		await tracking.record(outboundId, "a@remote.example", "delivered", 1, "250 OK");
		await tracking.record(outboundId, "b@remote.example", "bounced", 1, "550 5.1.1 No such user");
		const finished = (await (await send(key, "GET", `/api/v1/emails/${id}`)).json()) as { status: string; recipients: Array<{ detail: string | null }> };
		expect(finished.status).toBe("partially_delivered");
		expect(finished.recipients[1]?.detail).toBe("550 5.1.1 No such user");

		expect((await send(key, "PATCH", `/api/v1/emails/${id}`, { scheduledAt: later(60) })).status).toBe(409);
		expect((await send(key, "DELETE", `/api/v1/emails/${id}`)).status).toBe(409);
		expect((await send(other, "GET", `/api/v1/emails/${id}`)).status).toBe(404);
		expect((await send(key, "GET", `/api/v1/emails/${crypto.randomUUID()}`)).status).toBe(404);
	});

	test("keeps the same id when a scheduled message is sent", async () => {
		const { key } = await createUser("dana@example.com");
		const { id } = (await (
			await send(key, "POST", "/api/v1/emails", { to: "a@remote.example", subject: "Later", text: "Hi", scheduledAt: later(10) })
		).json()) as {
			id: string;
		};

		expect(await scheduled.runOnce(new Date(Date.now() + 15 * 60_000))).toBe(1);
		expect(submitter.outbound.has(id)).toBe(true);
		const shown = (await (await send(key, "GET", `/api/v1/emails/${id}`)).json()) as { id: string; status: string };
		expect(shown).toMatchObject({ id, status: "queued" });
		expect((await send(key, "DELETE", `/api/v1/emails/${id}`)).status).toBe(409);
	});

	test("does not track mail scheduled in the web client", async () => {
		const { account } = await createUser("dana@example.com");
		const summary = await scheduled.schedule(account, { to: ["a@remote.example"], subject: "Web", text: "Hi" }, new Date(Date.now() + 10 * 60_000));

		expect(await scheduled.runOnce(new Date(Date.now() + 15 * 60_000))).toBe(1);
		expect(submitter.outbound.has(summary.id)).toBe(false);
		expect(await database`SELECT * FROM rabbitmail_tracked_messages`).toHaveLength(0);
	});

	test("keeps another account's scheduled messages private", async () => {
		const { key } = await createUser("dana@example.com");
		const { key: other } = await createUser("lena@example.com");
		const { id } = (await (
			await send(key, "POST", "/api/v1/emails", { to: "a@remote.example", subject: "Hi", text: "Hi", scheduledAt: later(30) })
		).json()) as {
			id: string;
		};

		expect((await send(other, "GET", `/api/v1/emails/${id}`)).status).toBe(404);
		expect((await send(other, "PATCH", `/api/v1/emails/${id}`, { scheduledAt: later(60) })).status).toBe(404);
		expect((await send(other, "DELETE", `/api/v1/emails/${id}`)).status).toBe(404);
		expect((await send(key, "GET", `/api/v1/emails/${id}`)).status).toBe(200);
	});

	test("sends once per idempotency key", async () => {
		const { key } = await createUser("dana@example.com");
		const body = { to: "a@remote.example", subject: "Order 42", text: "Shipped" };
		const first = await send(key, "POST", "/api/v1/emails", body, { "Idempotency-Key": "order-42" });
		const again = await send(key, "POST", "/api/v1/emails", body, { "Idempotency-Key": "order-42" });

		expect(first.status).toBe(202);
		expect(again.status).toBe(202);
		expect(again.headers.get("Idempotent-Replayed")).toBe("true");
		expect(await again.json()).toEqual(await first.json());
		expect(submitter.submitted).toHaveLength(1);

		const changed = await send(key, "POST", "/api/v1/emails", { ...body, text: "Cancelled" }, { "Idempotency-Key": "order-42" });
		expect(changed.status).toBe(422);
		expect(submitter.submitted).toHaveLength(1);

		expect((await send(key, "POST", "/api/v1/emails", body, { "Idempotency-Key": "x".repeat(257) })).status).toBe(400);
	});

	test("allows a retry with the same idempotency key after a failure", async () => {
		const { key } = await createUser("dana@example.com");
		const body = { to: "a@remote.example", subject: "Order 7", text: "Shipped" };
		submitter.failNext = true;

		expect((await send(key, "POST", "/api/v1/emails", body, { "Idempotency-Key": "order-7" })).status).toBe(500);
		expect((await send(key, "POST", "/api/v1/emails", body, { "Idempotency-Key": "order-7" })).status).toBe(202);
		expect(submitter.submitted).toHaveLength(1);
	});

	test("forgets idempotency keys after a day", async () => {
		const { keyId } = await createUser("dana@example.com");
		const now = new Date();
		expect((await apiKeys.beginIdempotent(keyId, "daily", "hash", now)).state).toBe("new");
		expect((await apiKeys.beginIdempotent(keyId, "daily", "hash", now)).state).toBe("pending");
		expect((await apiKeys.beginIdempotent(keyId, "daily", "hash", new Date(now.valueOf() + IDEMPOTENCY_TTL_MS + 1))).state).toBe("new");

		await apiKeys.pruneIdempotency(new Date(now.valueOf() + 2 * IDEMPOTENCY_TTL_MS + 2));
		expect(await database`SELECT * FROM rabbitmail_api_idempotency`).toHaveLength(0);
	});

	test("translates the request into the shared message format", () => {
		const parsed = parseApiMessage(
			{
				from: "info@example.com",
				to: ["a@remote.example", "b@remote.example"],
				subject: "Report",
				text: "See attached",
				attachments: [
					{ filename: "report.pdf", content: Buffer.from("%PDF").toString("base64") },
					{ filename: "data", content: "", contentType: "Text/CSV; charset=utf-8" },
				],
			},
			1024 * 1024,
		);

		expect(parsed.sendAt).toBeUndefined();
		expect(parsed.message.from).toBe("info@example.com");
		expect(parsed.message.fromName).toBeUndefined();
		expect(parsed.message.attachments?.map((attachment) => attachment.contentType)).toEqual(["application/pdf", "text/csv"]);
		expect(() => parseApiMessage({ to: "a@remote.example", subject: "x", text: "x", from: "Bad\nName <info@example.com>" }, 1024)).toThrow();
	});

	test("writes the reply address and sender name into the message", async () => {
		const composed = await composeRawMail(
			{ email: "info@example.com", displayName: "Billing" },
			{ to: ["a@remote.example"], replyTo: ["help@example.com"], subject: "Hi", text: "Hi", headers: { "X-Invoice": "7" } },
			new Date(),
		);
		const raw = Buffer.from(composed.raw).toString();
		expect(raw).toMatch(/^Reply-To: help@example\.com\r$/mu);
		expect(raw).toMatch(/^From: Billing <info@example\.com>\r$/mu);
		expect(raw).toMatch(/^X-Invoice: 7\r$/mu);
	});
});
