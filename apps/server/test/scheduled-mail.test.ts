import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { ScheduledMessageRepository } from "../src/database/scheduled-message-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import type { OutgoingMailMessage } from "../src/mail/types.ts";
import { NativeSenderUnavailableError, type NativeMailSender, type NativeMailSubmission, type NativeMailSubmitter } from "../src/services/outbound-mail.ts";
import { SendQuotaExceededError, type SendQuotaPolicy, type SendQuotaReservation } from "../src/services/quota-service.ts";
import { scheduledBlobKey, ScheduledMailService } from "../src/services/scheduled-mail.ts";
import type { SentMessageArchive } from "../src/services/sent-message-archive.ts";

const origin = "https://mail.example.com";

class TestSubmitter implements NativeMailSubmitter {
	hosted = new Set<string>();
	submitted: Array<{ accountId: string; message: OutgoingMailMessage; attachment: string }> = [];

	async senderFor(accountId: string, from?: string): Promise<NativeMailSender | null> {
		if (!this.hosted.has(accountId) || (from !== undefined && from !== "info@example.com")) {
			return null;
		}

		return { id: accountId, email: "info@example.com" };
	}

	async submit(accountId: string, message: OutgoingMailMessage): Promise<NativeMailSubmission> {
		if (!this.hosted.has(accountId)) {
			throw new NativeSenderUnavailableError();
		}

		this.submitted.push({ accountId, message, attachment: new TextDecoder().decode(message.attachments?.[0]?.content ?? new Uint8Array()) });
		return {
			messageId: "<scheduled@example.com>",
			queued: [...message.to],
			raw: Buffer.from(`Subject: ${message.subject}\r\n\r\n${message.text}`),
			sentAt: new Date().toISOString(),
		};
	}
}

class TestQuota implements SendQuotaPolicy {
	limit = 10;

	async reserveSend(_accountId: string, recipients: number): Promise<SendQuotaReservation> {
		if (recipients > this.limit) {
			throw new SendQuotaExceededError();
		}

		return { settle: async () => undefined, cancel: async () => undefined };
	}
}

class TestArchive implements SentMessageArchive {
	archived = 0;

	async archive(): Promise<void> {
		this.archived += 1;
	}
}

describe("scheduled sending", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let submitter: TestSubmitter;
	let quota: TestQuota;
	let archive: TestArchive;
	let blobs: MemoryBlobStore;
	let scheduled: ScheduledMailService;
	let limit: number;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		submitter = new TestSubmitter();
		quota = new TestQuota();
		archive = new TestArchive();
		blobs = new MemoryBlobStore();
		limit = 3;
		scheduled = new ScheduledMailService({
			repository: new ScheduledMessageRepository(database),
			blobs,
			cipher: new SecretCipher(crypto.getRandomValues(new Uint8Array(32))),
			accounts,
			sending: () => ({ outboundMail: submitter, sentMessages: archive, mailQuota: quota }),
			limit: async () => limit,
		});
		app = createServerApp(
			{ allowedOrigins: [origin] },
			{
				accounts,
				sessions,
				outboundMail: submitter,
				mailQuota: quota,
				sentMessages: archive,
				scheduledMail: scheduled,
				scheduledLimit: async () => limit,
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
		return { account, cookie: `rabbitmail_session=${session.token}` };
	}

	function call(method: string, path: string, cookie: string, body?: unknown) {
		return app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { Origin: origin, Cookie: cookie, ...(body !== undefined && { "Content-Type": "application/json" }) },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
	}

	const message = {
		to: ["friend@remote.example"],
		cc: ["copy@remote.example"],
		subject: "Good morning",
		text: "Sent while you slept",
		attachments: [{ filename: "notes.txt", contentType: "text/plain", content: Buffer.from("attached notes").toString("base64") }],
	};
	const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

	test("keeps a message until its time, then sends it once and removes it", async () => {
		const { cookie } = await createUser("dana@example.com");
		const created = await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(60))}`, cookie, message);
		expect(created.status).toBe(201);
		const { scheduled: summary } = (await created.json()) as {
			scheduled: { id: string; subject: string; to: string[]; cc: string[]; attachments: number; status: string };
		};
		expect(summary).toMatchObject({ subject: "Good morning", to: ["friend@remote.example"], cc: ["copy@remote.example"], attachments: 1, status: "scheduled" });

		const listed = (await (await call("GET", "/api/v1/mail/scheduled", cookie)).json()) as { scheduled: unknown[]; limit: number };
		expect(listed.scheduled).toHaveLength(1);
		expect(listed.limit).toBe(3);

		expect(await scheduled.runOnce(new Date())).toBe(0);
		expect(submitter.submitted).toHaveLength(0);

		expect(await scheduled.runOnce(new Date(Date.now() + 61 * 60_000))).toBe(1);
		expect(submitter.submitted).toHaveLength(1);
		expect(submitter.submitted[0]?.message).toMatchObject({ to: ["friend@remote.example"], cc: ["copy@remote.example"], subject: "Good morning" });
		expect(submitter.submitted[0]?.attachment).toBe("attached notes");
		expect(archive.archived).toBe(1);
		expect(await blobs.exists(scheduledBlobKey(summary.id))).toBe(false);

		expect(await scheduled.runOnce(new Date(Date.now() + 120 * 60_000))).toBe(0);
		expect(submitter.submitted).toHaveLength(1);
		expect(((await (await call("GET", "/api/v1/mail/scheduled", cookie)).json()) as { scheduled: unknown[] }).scheduled).toHaveLength(0);
	});

	test("stores the message encrypted", async () => {
		const { cookie } = await createUser("dana@example.com");
		const { scheduled: summary } = (await (await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(5))}`, cookie, message)).json()) as {
			scheduled: { id: string };
		};
		const stored = new TextDecoder("latin1").decode(await blobs.get(scheduledBlobKey(summary.id)));
		expect(stored).not.toContain("Sent while you slept");
		expect(stored).not.toContain("friend@remote.example");
		const rows = await database<Array<{ summary: string }>>`SELECT summary FROM rabbitmail_scheduled_messages`;
		expect(rows[0]?.summary).not.toContain("Good morning");
	});

	test("cancels, reschedules and returns the message for editing", async () => {
		const { cookie } = await createUser("dana@example.com");
		const first = (await (await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(30))}`, cookie, message)).json()) as {
			scheduled: { id: string };
		};
		const id = first.scheduled.id;

		const opened = (await (await call("GET", `/api/v1/mail/scheduled/${id}`, cookie)).json()) as {
			message: { subject: string; attachments: Array<{ content: string }> };
		};
		expect(opened.message.subject).toBe("Good morning");
		expect(Buffer.from(opened.message.attachments[0]?.content ?? "", "base64").toString()).toBe("attached notes");

		const moved = await call("PATCH", `/api/v1/mail/scheduled/${id}`, cookie, { sendAt: later(240) });
		expect(moved.status).toBe(200);
		expect(await scheduled.runOnce(new Date(Date.now() + 60 * 60_000))).toBe(0);

		expect((await call("DELETE", `/api/v1/mail/scheduled/${id}`, cookie)).status).toBe(200);
		expect(await blobs.exists(scheduledBlobKey(id))).toBe(false);
		expect(await scheduled.runOnce(new Date(Date.now() + 300 * 60_000))).toBe(0);
		expect(submitter.submitted).toHaveLength(0);
		expect((await call("DELETE", `/api/v1/mail/scheduled/${id}`, cookie)).status).toBe(404);
	});

	test("enforces the per account limit, the time window and the setting", async () => {
		const { cookie } = await createUser("dana@example.com");

		for (let index = 0; index < 3; index += 1) {
			expect((await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(10))}`, cookie, message)).status).toBe(201);
		}

		const full = await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(10))}`, cookie, message);
		expect(full.status).toBe(429);
		expect(((await full.json()) as { error: string }).error).toContain("at most 3");

		const { cookie: other } = await createUser("lena@example.com");
		expect((await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(-10))}`, other, message)).status).toBe(400);
		expect((await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(400 * 24 * 60))}`, other, message)).status).toBe(400);
		expect((await call("POST", "/api/v1/mail/scheduled?sendAt=tomorrow", other, message)).status).toBe(400);

		limit = 0;
		expect((await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(10))}`, other, message)).status).toBe(403);
	});

	test("keeps another account's messages private", async () => {
		const { cookie } = await createUser("dana@example.com");
		const { cookie: other } = await createUser("lena@example.com");
		const { scheduled: summary } = (await (await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(10))}`, cookie, message)).json()) as {
			scheduled: { id: string };
		};

		expect((await call("GET", `/api/v1/mail/scheduled/${summary.id}`, other)).status).toBe(404);
		expect((await call("DELETE", `/api/v1/mail/scheduled/${summary.id}`, other)).status).toBe(404);
		expect(((await (await call("GET", "/api/v1/mail/scheduled", other)).json()) as { scheduled: unknown[] }).scheduled).toHaveLength(0);
	});

	test("marks a message failed when it can no longer be sent and keeps it for editing", async () => {
		const { account, cookie } = await createUser("dana@example.com");
		await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(1))}`, cookie, message);
		quota.limit = 0;

		expect(await scheduled.runOnce(new Date(Date.now() + 5 * 60_000))).toBe(0);
		const [failed] = await scheduled.list(account.id);
		expect(failed?.status).toBe("failed");
		expect(failed?.error).toBeTruthy();
		expect(submitter.submitted).toHaveLength(0);

		quota.limit = 10;
		expect(await scheduled.runOnce(new Date(Date.now() + 10 * 60_000))).toBe(0);
		expect(submitter.submitted).toHaveLength(0);
		expect(await blobs.exists(scheduledBlobKey(failed?.id ?? ""))).toBe(true);
	});

	test("refuses to send from an address the account does not own", async () => {
		const { cookie } = await createUser("dana@example.com");
		const refused = await call("POST", `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(later(10))}`, cookie, { ...message, from: "ceo@other.example" });
		expect(refused.status).toBe(403);
	});
});
