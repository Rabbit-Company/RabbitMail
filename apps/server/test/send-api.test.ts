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
import { resendTime } from "../src/routes/resend-api.ts";
import { NativeSenderUnavailableError, type NativeMailSender, type NativeMailSubmission, type NativeMailSubmitter } from "../src/services/outbound-mail.ts";
import { ScheduledMailService } from "../src/services/scheduled-mail.ts";
import { DeliveryTrackingRepository } from "../src/database/delivery-tracking-repository.ts";
import { SuppressionRepository } from "../src/database/suppression-repository.ts";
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
		const skipped = new Set((options.suppressed ?? []).map((entry) => entry.email));
		const queued = [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])].filter((recipient) => !skipped.has(recipient.toLowerCase()));

		if (options.trackingId && this.tracking) {
			const outboundId = crypto.randomUUID();
			this.outbound.set(options.trackingId, outboundId);
			await this.tracking.attach(
				{
					trackingId: options.trackingId,
					accountId,
					outboundId,
					headerMessageId: messageId,
					recipients: queued,
					...(options.suppressed && { suppressed: options.suppressed }),
				},
				now,
			);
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
	let suppressions: SuppressionRepository;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		apiKeys = new ApiKeyRepository(database);
		submitter = new TestSubmitter();
		suppressions = new SuppressionRepository(database);
		tracking = new DeliveryTracking(new DeliveryTrackingRepository(database), undefined, suppressions);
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
			{
				accounts,
				sessions,
				apiKeys,
				outboundMail: submitter,
				scheduledMail: scheduled,
				deliveryTracking: tracking,
				suppressions,
				maxMessageBytes: () => 2 * 1024 * 1024,
			},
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

	test("gives new keys only the scopes they were created with", async () => {
		const { cookie, key } = await createUser("dana@example.com");
		const create = (body: unknown) =>
			app.handle(
				new Request("http://localhost/api/v1/api-keys", {
					method: "POST",
					headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				}),
			);

		for (const scopes of [[], ["admin"], ["send", "send"], "send", null]) {
			expect((await create({ label: "Bad", scopes })).status).toBe(400);
		}

		const aliasOnly = (await (await create({ label: "Sign-ups", scopes: ["aliases"] })).json()) as { apiKey: { secret: string; scopes: string[] } };
		expect(aliasOnly.apiKey.scopes).toEqual(["aliases"]);
		const both = (await (await create({ label: "Both", scopes: ["aliases", "send"] })).json()) as { apiKey: { scopes: string[] } };
		expect(both.apiKey.scopes).toEqual(["send", "aliases"]);

		const message = { to: "customer@remote.example", subject: "Hello", text: "Hi" };
		const refused = await send(aliasOnly.apiKey.secret, "POST", "/api/v1/emails", message);
		expect(refused.status).toBe(403);
		expect(((await refused.json()) as { error: string }).error).toBe("This API key cannot send mail");
		const resend = await send(aliasOnly.apiKey.secret, "POST", "/api/resend/emails", { from: "info@example.com", ...message });
		expect(resend.status).toBe(403);
		expect(((await resend.json()) as { name: string }).name).toBe("restricted_api_key");
		expect(submitter.submitted).toHaveLength(0);
		expect((await send(key, "POST", "/api/v1/emails", message)).status).toBe(202);

		const listed = (await (await app.handle(new Request("http://localhost/api/v1/api-keys", { headers: { Cookie: cookie } }))).json()) as {
			apiKeys: Array<{ label: string; scopes: string[]; lastUsedAt: string | null }>;
		};
		expect(Object.fromEntries(listed.apiKeys.map((entry) => [entry.label, entry.scopes]))).toEqual({
			Invoices: ["send"],
			"Sign-ups": ["aliases"],
			Both: ["send", "aliases"],
		});
		expect(listed.apiKeys.find((entry) => entry.label === "Sign-ups")?.lastUsedAt).toBeNull();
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

	test("keeps a suppression list for each mailbox and leaves those addresses out", async () => {
		const { key, cookie } = await createUser("dana@example.com");
		const { key: other } = await createUser("lena@example.com");
		type Listing = { suppressions: Array<{ email: string; reason: string; detail: string | null; createdAt: string }>; total: number };
		const list = async (query = "", using = key) => (await (await send(using, "GET", `/api/v1/suppressions${query}`)).json()) as Listing;

		expect(await list()).toEqual({ suppressions: [], total: 0 });

		const added = await send(key, "POST", "/api/v1/suppressions", { email: "Old@Remote.example" });
		expect(added.status).toBe(201);
		expect(await added.json()).toMatchObject({ suppression: { email: "old@remote.example", reason: "manual", detail: null } });
		expect((await send(key, "POST", "/api/v1/suppressions", { email: "old@remote.example" })).status).toBe(200);

		for (const body of [{}, { email: "not an address" }, { email: "a@remote.example", reason: "bounce" }, { email: 5 }]) {
			expect((await send(key, "POST", "/api/v1/suppressions", body)).status).toBe(400);
		}

		expect((await app.handle(new Request("http://localhost/api/v1/suppressions"))).status).toBe(401);
		expect((await send("rm_wrong", "GET", "/api/v1/suppressions")).status).toBe(401);
		const aliasKey = await app.handle(
			new Request("http://localhost/api/v1/api-keys", {
				method: "POST",
				headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ label: "Sign-ups", scopes: ["aliases"] }),
			}),
		);
		const { apiKey } = (await aliasKey.json()) as { apiKey: { secret: string } };
		expect((await send(apiKey.secret, "GET", "/api/v1/suppressions")).status).toBe(403);
		expect((await send(apiKey.secret, "GET", "/api/v1/reputation")).status).toBe(403);

		const signedIn = await app.handle(new Request("http://localhost/api/v1/suppressions", { headers: { Cookie: cookie } }));
		expect(((await signedIn.json()) as Listing).total).toBe(1);
		const fromBrowser = await app.handle(
			new Request("http://localhost/api/v1/suppressions", {
				method: "POST",
				headers: { Origin: origin, Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ email: "second@remote.example" }),
			}),
		);
		expect(fromBrowser.status).toBe(201);
		const crossSite = await app.handle(
			new Request("http://localhost/api/v1/suppressions", {
				method: "POST",
				headers: { Origin: "https://evil.example", Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ email: "third@remote.example" }),
			}),
		);
		expect(crossSite.status).toBe(403);

		const refused = await send(key, "POST", "/api/v1/emails", { to: "OLD@remote.example", subject: "Hi", text: "Hi" });
		expect(refused.status).toBe(422);
		expect(await refused.json()).toEqual({ error: "old@remote.example is on the suppression list of this mailbox" });
		const all = await send(key, "POST", "/api/v1/emails", { to: "old@remote.example", cc: "second@remote.example", subject: "Hi", text: "Hi" });
		expect(all.status).toBe(422);
		expect(await all.json()).toEqual({ error: "Every recipient is on the suppression list of this mailbox" });
		expect(submitter.submitted).toHaveLength(0);

		const resend = await send(key, "POST", "/api/resend/emails", { from: "info@example.com", to: "old@remote.example", subject: "Hi", text: "Hi" });
		expect(resend.status).toBe(422);
		expect(await resend.json()).toMatchObject({ name: "validation_error", message: "old@remote.example is on the suppression list of this mailbox" });

		const partial = await send(key, "POST", "/api/v1/emails", { to: ["old@remote.example", "new@remote.example"], subject: "Hi", text: "Hi" });
		expect(partial.status).toBe(202);
		const sent = (await partial.json()) as { id: string; accepted: string[]; rejected: string[] };
		expect(sent.accepted).toEqual(["new@remote.example"]);
		expect(sent.rejected).toEqual(["old@remote.example"]);
		const status = (await (await send(key, "GET", `/api/v1/emails/${sent.id}`)).json()) as {
			status: string;
			recipients: Array<{ email: string; status: string; detail: string | null }>;
		};
		expect(status.recipients.map((recipient) => [recipient.email, recipient.status])).toEqual([
			["new@remote.example", "queued"],
			["old@remote.example", "suppressed"],
		]);
		expect(status.recipients[1]?.detail).toBe(`Not sent. The address was added to the suppression list on ${new Date().toISOString().slice(0, 10)}`);

		expect((await send(other, "POST", "/api/v1/emails", { to: "old@remote.example", subject: "Hi", text: "Hi" })).status).toBe(202);
		await tracking.record(submitter.outbound.get(sent.id)!, "new@remote.example", "bounced", 1, "550 5.1.1 No such user");

		const listed = await list();
		expect(listed.total).toBe(3);
		expect(listed.suppressions.map((entry) => [entry.email, entry.reason])).toContainEqual(["new@remote.example", "bounce"]);
		expect(listed.suppressions.find((entry) => entry.email === "new@remote.example")?.detail).toBe("550 5.1.1 No such user");
		expect((await list("?search=SECOND")).suppressions.map((entry) => entry.email)).toEqual(["second@remote.example"]);
		expect((await list("?search=%25")).total).toBe(0);
		const page = await list("?limit=1&offset=1");
		expect(page.total).toBe(3);
		expect(page.suppressions).toHaveLength(1);
		expect(await list("", other)).toEqual({ suppressions: [], total: 0 });

		for (const query of ["?limit=0", "?limit=501", "?limit=ten", "?offset=-1"]) {
			expect((await send(key, "GET", `/api/v1/suppressions${query}`)).status).toBe(400);
		}

		expect((await send(other, "DELETE", "/api/v1/suppressions/old%40remote.example")).status).toBe(404);
		expect((await send(key, "DELETE", "/api/v1/suppressions/Old%40Remote.example")).status).toBe(204);
		expect((await send(key, "DELETE", "/api/v1/suppressions/old%40remote.example")).status).toBe(404);
		expect((await send(key, "DELETE", "/api/v1/suppressions/%E0%A4%A")).status).toBe(404);
		expect((await send(key, "POST", "/api/v1/emails", { to: "old@remote.example", subject: "Hi", text: "Hi" })).status).toBe(202);
	});

	test("reports the bounce and complaint rates of a mailbox", async () => {
		const { key } = await createUser("dana@example.com");
		const { key: other } = await createUser("lena@example.com");
		const recipients = ["a@remote.example", "b@remote.example", "c@remote.example", "d@remote.example"];
		const sent = (await (await send(key, "POST", "/api/v1/emails", { to: recipients, subject: "Hi", text: "Hi" })).json()) as { id: string; messageId: string };
		const outboundId = submitter.outbound.get(sent.id)!;

		expect(await (await send(key, "GET", "/api/v1/reputation")).json()).toEqual({
			days: 7,
			sent: 0,
			delivered: 0,
			bounced: 0,
			hardBounced: 0,
			complained: 0,
			suppressed: 0,
			hardBounceRate: 0,
			complaintRate: 0,
			hardBounceRateLimit: 0.01,
			complaintRateLimit: 0.003,
		});

		await tracking.record(outboundId, "a@remote.example", "delivered", 1, "250 OK");
		await tracking.record(outboundId, "b@remote.example", "delivered", 1, "250 OK");
		await tracking.record(outboundId, "c@remote.example", "bounced", 1, "550 5.1.1 No such user");
		await tracking.record(outboundId, "d@remote.example", "bounced", 1, "550 5.7.1 Rejected as spam");
		expect(await tracking.complained((await tracking.reported(sent.messageId))!, "b@remote.example")).toBe(true);
		await send(key, "POST", "/api/v1/emails", { to: ["c@remote.example", "e@remote.example"], subject: "Again", text: "Hi" });

		expect(await (await send(key, "GET", "/api/v1/reputation")).json()).toEqual({
			days: 7,
			sent: 4,
			delivered: 2,
			bounced: 2,
			hardBounced: 1,
			complained: 1,
			suppressed: 1,
			hardBounceRate: 0.25,
			complaintRate: 0.5,
			hardBounceRateLimit: 0.01,
			complaintRateLimit: 0.003,
		});
		expect(await (await send(other, "GET", "/api/v1/reputation")).json()).toMatchObject({ sent: 0, complained: 0, hardBounceRate: 0 });
	});

	test("accepts the feedback and help headers and checks where List-Help points", async () => {
		const { key } = await createUser("dana@example.com");
		const message = { to: "a@remote.example", subject: "Hi", text: "Hi" };
		const headers = {
			"List-Help": "<https://example.com/help>, <mailto:help@example.com>",
			"Feedback-ID": "campaign:customer:newsletter:example",
			"CFBL-Address": "fbl@example.com; report=arf",
			"CFBL-Feedback-ID": "111:222:333:example",
			"X-CSA-Complaints": "csa-complaints@eco.de",
		};

		expect((await send(key, "POST", "/api/v1/emails", { ...message, headers })).status).toBe(202);
		expect(submitter.submitted[0]?.message.headers).toEqual(headers);

		for (const value of ["https://example.com/help", "<http://example.com/help>", "<ftp://example.com/help>", "<https://example.com/help>, <tel:123>", ""]) {
			const response = await send(key, "POST", "/api/v1/emails", { ...message, headers: { "List-Help": value } });
			expect(response.status).toBe(400);
		}

		expect(submitter.submitted).toHaveLength(1);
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

	test("threads a reply with inReplyTo, references or the matching headers", async () => {
		const base = { to: "a@remote.example", subject: "Re: Order", text: "Thanks" };
		const reply = parseApiMessage({ ...base, inReplyTo: "abc@remote.example" }, 1024 * 1024).message;
		expect(reply.inReplyTo).toBe("<abc@remote.example>");
		expect(reply.references).toEqual(["<abc@remote.example>"]);

		const listed = parseApiMessage({ ...base, inReplyTo: "<b@remote.example>", references: "<a@remote.example> <b@remote.example>" }, 1024 * 1024).message;
		expect(listed.references).toEqual(["<a@remote.example>", "<b@remote.example>"]);

		const headers = parseApiMessage({ ...base, headers: { "In-Reply-To": "<c@remote.example>", "X-Ticket": "9" } }, 1024 * 1024).message;
		expect(headers.inReplyTo).toBe("<c@remote.example>");
		expect(headers.headers).toEqual({ "X-Ticket": "9" });

		expect(() => parseApiMessage({ ...base, inReplyTo: "<a@x>", headers: { "in-reply-to": "<b@x>" } }, 1024)).toThrow("cannot be set together");
		expect(() => parseApiMessage({ ...base, inReplyTo: "two words" }, 1024)).toThrow("inReplyTo must be a Message-ID");
		expect(() => parseApiMessage({ ...base, references: 5 }, 1024)).toThrow("references must be a list");

		const raw = Buffer.from((await composeRawMail({ email: "info@example.com", displayName: "" }, listed, new Date())).raw).toString();
		expect(raw).toMatch(/^In-Reply-To: <b@remote\.example>\r$/mu);
		expect(raw).toMatch(/^References: <a@remote\.example> <b@remote\.example>\r$/mu);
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

	describe("Resend compatible API", () => {
		type ResendError = { statusCode: number; name: string; message: string };
		const png = Buffer.from("fake png").toString("base64");

		test("sends a message written for Resend", async () => {
			const { key } = await createUser("dana@example.com");
			const response = await send(key, "POST", "/api/resend/emails", {
				from: "Acme <info@example.com>",
				to: ["customer@remote.example"],
				cc: null,
				reply_to: "help@example.com",
				subject: "Welcome",
				html: '<p>Hello <img src="cid:logo" /></p>',
				text: "",
				headers: { "X-Entity-Ref-ID": "42" },
				tags: [{ name: "category", value: "welcome_email" }],
				attachments: [
					{ filename: "logo.png", content: png, content_id: "logo" },
					{ filename: "terms.txt", content: { type: "Buffer", data: [...Buffer.from("terms")] }, content_type: "text/plain" },
				],
			});

			expect(response.status).toBe(200);
			const body = (await response.json()) as Record<string, unknown>;
			expect(Object.keys(body)).toEqual(["id"]);
			const message = submitter.submitted[0]!.message;
			expect(message).toMatchObject({ from: "info@example.com", fromName: "Acme", replyTo: ["help@example.com"], headers: { "X-Entity-Ref-ID": "42" } });
			expect(message.text).toContain("Hello");
			expect(message.attachments?.map((attachment) => [attachment.filename, attachment.contentType, attachment.contentId])).toEqual([
				["logo.png", "image/png", "logo"],
				["terms.txt", "text/plain", undefined],
			]);
			expect(message.attachments![1]!.content.byteLength).toBe(5);
		});

		test("answers with Resend errors", async () => {
			const { key } = await createUser("dana@example.com");
			const error = async (response: Response) => [response.status, ((await response.json()) as ResendError).name];

			expect(await error(await send("", "POST", "/api/resend/emails", { to: "a@remote.example", subject: "x", text: "x" }))).toEqual([401, "missing_api_key"]);
			expect(await error(await send("rmk_wrong", "POST", "/api/resend/emails", { to: "a@remote.example", subject: "x", text: "x" }))).toEqual([
				401,
				"validation_error",
			]);
			expect(await error(await send(key, "POST", "/api/resend/emails", { subject: "x", text: "x" }))).toEqual([422, "missing_required_field"]);
			expect(await error(await send(key, "POST", "/api/resend/emails", { to: "a@remote.example", subject: "x", template: { id: "welcome" } }))).toEqual([
				422,
				"validation_error",
			]);
			const remote = await send(key, "POST", "/api/resend/emails", {
				to: "a@remote.example",
				subject: "x",
				text: "x",
				attachments: [{ filename: "a.pdf", path: "https://files.example/a.pdf" }],
			});
			expect(((await remote.json()) as ResendError).message).toContain("does not download");
			expect(
				await error(await send(key, "POST", "/api/resend/emails", { from: "other@example.com", to: "a@remote.example", subject: "x", text: "x" })),
			).toEqual([403, "validation_error"]);
			expect(await error(await send(key, "GET", "/api/resend/domains"))).toEqual([404, "not_found"]);
			expect(await error(await send(key, "GET", "/api/resend/emails"))).toEqual([405, "method_not_allowed"]);
			expect(await error(await send(key, "GET", "/api/resend/emails/not-a-uuid"))).toEqual([422, "invalid_parameter"]);
			expect(submitter.submitted).toHaveLength(0);
		});

		test("schedules, shows, moves and cancels an email", async () => {
			const { key } = await createUser("dana@example.com");
			const created = await send(key, "POST", "/api/resend/emails", {
				from: "Acme <info@example.com>",
				to: "a@remote.example",
				subject: "Later",
				html: "<p>Later</p>",
				scheduled_at: "in 10 min",
			});
			expect(created.status).toBe(200);
			const { id } = (await created.json()) as { id: string };

			const shown = (await (await send(key, "GET", `/api/resend/emails/${id}`)).json()) as Record<string, unknown>;
			expect(shown).toMatchObject({
				object: "email",
				id,
				from: "Acme <info@example.com>",
				to: ["a@remote.example"],
				subject: "Later",
				html: null,
				text: null,
				last_event: "scheduled",
			});
			expect(Math.abs(Date.parse(shown.scheduled_at as string) - (Date.now() + 10 * 60_000))).toBeLessThan(60_000);

			const moved = await send(key, "PATCH", `/api/resend/emails/${id}`, { scheduled_at: later(30) });
			expect(await moved.json()).toEqual({ object: "email", id });
			const cancelled = await send(key, "POST", `/api/resend/emails/${id}/cancel`);
			expect(await cancelled.json()).toEqual({ object: "email", id });
			expect((await send(key, "GET", `/api/resend/emails/${id}`)).status).toBe(404);
		});

		test("shows the last event of a sent email", async () => {
			const { key } = await createUser("dana@example.com");
			const { key: other } = await createUser("lena@example.com");
			const { id } = (await (
				await send(key, "POST", "/api/resend/emails", { to: ["a@remote.example", "b@remote.example"], subject: "Status", text: "Hi" })
			).json()) as {
				id: string;
			};
			const event = async () => ((await (await send(key, "GET", `/api/resend/emails/${id}`)).json()) as { last_event: string }).last_event;

			expect(await event()).toBe("sent");
			const outboundId = submitter.outbound.get(id)!;
			await tracking.record(outboundId, "a@remote.example", "deferred", 1, "451 busy", new Date(Date.now() + 1000));
			expect(await event()).toBe("delivery_delayed");
			await tracking.record(outboundId, "a@remote.example", "delivered", 2, "250 OK", new Date(Date.now() + 2000));
			expect(await event()).toBe("delivered");
			const shown = (await (await send(key, "GET", `/api/resend/emails/${id}`)).json()) as Record<string, unknown>;
			expect(shown).toMatchObject({ object: "email", id, to: ["a@remote.example", "b@remote.example"] });
			expect(shown.message_id).toMatch(/^<.+@example\.com>$/u);

			const changed = await send(key, "PATCH", `/api/resend/emails/${id}`, { scheduled_at: later(60) });
			expect(changed.status).toBe(422);
			expect((await send(other, "GET", `/api/resend/emails/${id}`)).status).toBe(404);
		});

		test("sends batches in strict and permissive mode", async () => {
			const { key } = await createUser("dana@example.com");
			const good = (to: string) => ({ from: "info@example.com", to, subject: "Batch", text: "Hi" });

			const refused = await send(key, "POST", "/api/resend/emails/batch", [good("a@remote.example"), { to: "b@remote.example", text: "no subject" }]);
			expect(refused.status).toBe(422);
			expect(((await refused.json()) as ResendError).message).toStartWith("emails[1]: ");
			expect(submitter.submitted).toHaveLength(0);

			const sent = (await (await send(key, "POST", "/api/resend/emails/batch", [good("a@remote.example"), good("b@remote.example")])).json()) as {
				data: Array<{ id: string }>;
				errors?: unknown;
			};
			expect(sent.data).toHaveLength(2);
			expect(sent.errors).toBeUndefined();
			expect(submitter.submitted.map((entry) => entry.message.to[0])).toEqual(["a@remote.example", "b@remote.example"]);

			const permissive = (await (
				await send(key, "POST", "/api/resend/emails/batch", [good("c@remote.example"), { to: "d@remote.example" }], { "x-batch-validation": "permissive" })
			).json()) as { data: Array<{ id: string }>; errors: Array<{ index: number; message: string }> };
			expect(permissive.data).toHaveLength(1);
			expect(permissive.errors.map((entry) => entry.index)).toEqual([1]);

			submitter.failNext = false;
			const original = submitter.submit.bind(submitter);
			let calls = 0;
			submitter.submit = async (...args) => {
				calls += 1;

				if (calls === 2) {
					throw new Error("queue is down");
				}

				return original(...args);
			};
			const partial = (await (
				await send(key, "POST", "/api/resend/emails/batch", [good("e@remote.example"), good("f@remote.example"), good("g@remote.example")])
			).json()) as {
				data: Array<{ id: string }>;
				errors: Array<{ index: number }>;
			};
			expect(partial.data).toHaveLength(1);
			expect(partial.errors.map((entry) => entry.index)).toEqual([1, 2]);
			expect(calls).toBe(2);

			const tooMany = await send(
				key,
				"POST",
				"/api/resend/emails/batch",
				Array.from({ length: 101 }, () => good("a@remote.example")),
			);
			expect(tooMany.status).toBe(422);
		});

		test("sends once per idempotency key", async () => {
			const { key } = await createUser("dana@example.com");
			const body = { to: "a@remote.example", subject: "Once", text: "Hi" };
			const first = await send(key, "POST", "/api/resend/emails", body, { "Idempotency-Key": "welcome/1" });
			const again = await send(key, "POST", "/api/resend/emails", body, { "Idempotency-Key": "welcome/1" });

			expect(await again.json()).toEqual(await first.json());
			expect(again.headers.get("Idempotent-Replayed")).toBe("true");
			expect(submitter.submitted).toHaveLength(1);

			const changed = await send(key, "POST", "/api/resend/emails", { ...body, text: "Changed" }, { "Idempotency-Key": "welcome/1" });
			expect([changed.status, ((await changed.json()) as ResendError).name]).toEqual([409, "invalid_idempotent_request"]);
			expect((await send(key, "POST", "/api/v1/emails", body, { "Idempotency-Key": "welcome/1" })).status).toBe(422);
			const invalid = await send(key, "POST", "/api/resend/emails", body, { "Idempotency-Key": "x".repeat(257) });
			expect(((await invalid.json()) as ResendError).name).toBe("invalid_idempotency_key");
			expect(submitter.submitted).toHaveLength(1);
		});

		test("reads scheduled_at as ISO 8601 or a short phrase", () => {
			const now = new Date("2027-01-15T09:00:00Z");

			expect(resendTime("in 1 min", now)).toBe("2027-01-15T09:01:00.000Z");
			expect(resendTime("in an hour", now)).toBe("2027-01-15T10:00:00.000Z");
			expect(resendTime("in 2 days", now)).toBe("2027-01-17T09:00:00.000Z");
			expect(resendTime("2027-08-05T11:52:01.858Z", now)).toBe("2027-08-05T11:52:01.858Z");
			expect(resendTime("2027-04-03 22:13:42.674981+00", now)).toBe("2027-04-03T22:13:42.674981+00:00");
			expect(resendTime(null, now)).toBeUndefined();
			expect(() => resendTime("next tuesday", now)).toThrow();
			expect(() => resendTime("2027-08-05T11:52:01", now)).toThrow();
		});

		test("embeds attachments with a content id as inline images", async () => {
			const composed = await composeRawMail(
				{ email: "info@example.com", displayName: "Acme" },
				{
					to: ["a@remote.example"],
					subject: "Logo",
					text: "Logo",
					html: '<img src="cid:logo">',
					attachments: [{ filename: "logo.png", contentType: "image/png", content: new Uint8Array(Buffer.from("png")), contentId: "logo" }],
				},
				new Date(),
			);
			const raw = Buffer.from(composed.raw).toString();
			expect(raw).toMatch(/^Content-ID: <logo>\r$/mu);
			expect(raw).toMatch(/^Content-Disposition: inline; filename=logo\.png\r$/mu);
		});
	});
});
