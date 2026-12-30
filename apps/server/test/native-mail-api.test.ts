import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SendClaimRepository } from "../src/database/send-claim-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import type { OutgoingMailMessage } from "../src/mail/types.ts";
import { NativeSenderUnavailableError, type NativeMailSender, type NativeMailSubmission, type NativeMailSubmitter } from "../src/services/outbound-mail.ts";
import { SendQuotaExceededError, type SendQuotaPolicy, type SendQuotaReservation } from "../src/services/quota-service.ts";
import type { SentMessageArchive } from "../src/services/sent-message-archive.ts";
import { composeRawMail } from "../src/mail/smtp-sender.ts";

const allowedOrigin = "https://mail.example.com";

class TestSubmitter implements NativeMailSubmitter {
	hosted = new Set<string>();
	submitted: Array<{ accountId: string; message: OutgoingMailMessage }> = [];
	fail = false;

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

		if (this.fail) {
			throw new Error("Blob storage is unavailable at /secret/path");
		}

		this.submitted.push({ accountId, message });
		return {
			messageId: "<queued@example.com>",
			queued: [...message.to],
			raw: Buffer.from(`Subject: ${message.subject}\r\n\r\n${message.text}`),
			sentAt: "2026-10-06T12:00:00.000Z",
		};
	}
}

class TestQuota implements SendQuotaPolicy {
	limit = 10;
	settled: number[] = [];
	cancelled = 0;

	async reserveSend(_accountId: string, recipients: number): Promise<SendQuotaReservation> {
		if (recipients > this.limit) {
			throw new SendQuotaExceededError();
		}

		return {
			settle: async (accepted) => {
				this.settled.push(accepted);
			},
			cancel: async () => {
				this.cancelled += 1;
			},
		};
	}
}

class TestArchive implements SentMessageArchive {
	archived: Array<{ ownerId: string; mailAccountId: string; raw: string }> = [];

	async archive(ownerId: string, _registration: Parameters<SentMessageArchive["archive"]>[1], mailAccountId: string, raw: Uint8Array): Promise<void> {
		this.archived.push({ ownerId, mailAccountId, raw: new TextDecoder().decode(raw) });
	}
}

describe("native mail API", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let submitter: TestSubmitter;
	let quota: TestQuota;
	let archive: TestArchive;
	let app: ReturnType<typeof createServerApp>;
	let maxMessageBytes = 2 * 1024 * 1024;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		submitter = new TestSubmitter();
		quota = new TestQuota();
		archive = new TestArchive();
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				outboundMail: submitter,
				mailQuota: quota,
				sentMessages: archive,
				sendClaims: new SendClaimRepository(database),
				maxMessageBytes: () => maxMessageBytes,
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	async function createUser(email: string, hosted: boolean) {
		const vault = await createVault("client-only master password");
		const account = await accounts.create({
			email,
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});

		if (hosted) {
			submitter.hosted.add(account.id);
		}

		const session = await sessions.create(account.id);
		return { account, cookie: `rabbitmail_session=${session.token}` };
	}

	function send(cookie: string | null, body: unknown, origin = allowedOrigin, key?: string) {
		return app.handle(
			new Request("http://localhost/api/v1/mail/send", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: origin,
					...(cookie && { Cookie: cookie }),
					...(key !== undefined && { "Idempotency-Key": key }),
				},
				body: JSON.stringify(body),
			}),
		);
	}

	const message = {
		to: ["Friend@Remote.example", "other@remote.example"],
		subject: "Hello",
		text: "Queued text",
	};

	test("sends a message with the same Idempotency-Key only once", async () => {
		const user = await createUser("info@example.com", true);
		const other = await createUser("other@example.com", true);
		const first = await send(user.cookie, message, allowedOrigin, "offline-1");
		expect(first.status).toBe(202);

		const again = await send(user.cookie, message, allowedOrigin, "offline-1");
		expect(again.status).toBe(409);
		expect(await again.json()).toEqual({ error: "This message was already sent", alreadySent: true });
		expect(submitter.submitted).toHaveLength(1);

		expect((await send(user.cookie, message, allowedOrigin, "offline-2")).status).toBe(202);
		expect((await send(user.cookie, message)).status).toBe(202);
		expect(submitter.submitted).toHaveLength(3);

		const elsewhere = await send(other.cookie, { ...message, from: undefined }, allowedOrigin, "offline-1");
		expect(elsewhere.status).toBe(202);

		for (const key of ["", "has space", "x".repeat(257)]) {
			const refused = await send(user.cookie, message, allowedOrigin, key);
			expect(refused.status).toBe(400);
		}
	});

	test("a message that failed can be sent again with its Idempotency-Key", async () => {
		const user = await createUser("info@example.com", true);
		submitter.fail = true;
		expect((await send(user.cookie, message, allowedOrigin, "retry-1")).status).toBeGreaterThanOrEqual(500);

		submitter.fail = false;
		expect((await send(user.cookie, message, allowedOrigin, "retry-1")).status).toBe(202);
		expect((await send(user.cookie, message, allowedOrigin, "retry-1")).status).toBe(409);
		expect(submitter.submitted).toHaveLength(1);

		quota.limit = 1;
		expect((await send(user.cookie, message, allowedOrigin, "retry-2")).status).toBe(429);
		quota.limit = 10;
		expect((await send(user.cookie, message, allowedOrigin, "retry-2")).status).toBe(202);
	});

	test("a send that never finished can be claimed again after two minutes", async () => {
		const user = await createUser("info@example.com", true);
		const claims = new SendClaimRepository(database);
		const start = new Date("2026-12-30T10:00:00.000Z");
		expect(await claims.claim(user.account.id, "stuck", start)).toBe("new");
		expect(await claims.claim(user.account.id, "stuck", new Date(start.valueOf() + 30_000))).toBe("busy");
		expect(await claims.claim(user.account.id, "stuck", new Date(start.valueOf() + 121_000))).toBe("new");
		await claims.finish(user.account.id, "stuck", new Date(start.valueOf() + 122_000));
		expect(await claims.claim(user.account.id, "stuck", new Date(start.valueOf() + 10 * 60_000))).toBe("sent");
		await claims.release(user.account.id, "stuck");
		expect(await claims.claim(user.account.id, "stuck", new Date(start.valueOf() + 11 * 60_000))).toBe("sent");
		expect(await claims.claim(user.account.id, "stuck", new Date(start.valueOf() + 31 * 24 * 60 * 60_000))).toBe("new");
	});

	test("queues mail for a hosted mailbox, counts it and archives a Sent copy", async () => {
		const user = await createUser("info@example.com", true);
		const response = await send(user.cookie, message);
		const body = (await response.json()) as { result: Record<string, unknown> };

		expect(response.status).toBe(202);
		expect(body.result).toEqual({
			messageId: "<queued@example.com>",
			accepted: ["friend@remote.example", "other@remote.example"],
			rejected: [],
			archived: true,
			queued: true,
		});
		expect(submitter.submitted[0]?.accountId).toBe(user.account.id);
		expect(quota.settled).toEqual([2]);
		expect(archive.archived).toEqual([
			{
				ownerId: user.account.id,
				mailAccountId: `native:${user.account.id}`,
				raw: "Subject: Hello\r\n\r\nQueued text",
			},
		]);
	});

	test("reports whether the signed-in mailbox can send natively", async () => {
		const hosted = await createUser("info@example.com", true);
		const standalone = await createUser("person@elsewhere.example", false);
		const status = async (cookie: string) => (await app.handle(new Request("http://localhost/api/v1/mail/native", { headers: { Cookie: cookie } }))).json();

		expect(await status(hosted.cookie)).toEqual({
			native: { address: "info@example.com", addresses: ["info@example.com"], sending: true, maxMessageBytes, scheduledLimit: 0, protectedMessages: false },
		});
		expect(await status(standalone.cookie)).toEqual({
			native: {
				address: "person@elsewhere.example",
				addresses: ["person@elsewhere.example"],
				sending: false,
				maxMessageBytes,
				scheduledLimit: 0,
				protectedMessages: false,
			},
		});
		expect((await app.handle(new Request("http://localhost/api/v1/mail/native"))).status).toBe(401);
	});

	test("refuses unauthenticated, cross-origin, unhosted and malformed requests", async () => {
		const hosted = await createUser("info@example.com", true);
		const standalone = await createUser("person@elsewhere.example", false);

		expect((await send(null, message)).status).toBe(401);
		expect((await send(hosted.cookie, message, "https://evil.example")).status).toBe(403);
		expect((await send(standalone.cookie, message)).status).toBe(403);
		expect((await send(hosted.cookie, { ...message, to: [] })).status).toBe(400);
		expect((await send(hosted.cookie, { ...message, subject: "a\r\nBcc: x@y.example" })).status).toBe(400);
		expect((await send(hosted.cookie, { ...message, from: "ceo@example.com" })).status).toBe(403);
		expect(submitter.submitted).toHaveLength(0);
		expect(quota.settled).toEqual([]);
	});

	test("enforces the send allowance and releases it when queueing fails", async () => {
		const user = await createUser("info@example.com", true);
		quota.limit = 1;

		expect((await send(user.cookie, message)).status).toBe(429);
		expect(submitter.submitted).toHaveLength(0);

		quota.limit = 10;
		submitter.fail = true;
		const failed = await send(user.cookie, message);

		expect(failed.status).toBe(500);
		expect(await failed.text()).not.toContain("/secret/path");
		expect(quota.cancelled).toBe(1);
		expect(quota.settled).toEqual([]);
		expect(archive.archived).toHaveLength(0);
	});

	test("passes attachments to the queue, then erases them", async () => {
		const user = await createUser("info@example.com", true);
		const response = await send(user.cookie, {
			...message,
			text: "",
			attachments: [{ filename: "photo.jpg", contentType: "image/jpeg", content: Buffer.from("jpeg bytes").toString("base64") }],
		});
		const attachment = submitter.submitted[0]?.message.attachments?.[0];

		expect(response.status).toBe(202);
		expect(attachment?.filename).toBe("photo.jpg");
		expect(attachment?.contentType).toBe("image/jpeg");
		expect(attachment?.content.every((byte) => byte === 0)).toBe(true);
	});

	test("sends a calendar invitation as its own part and refuses one that is not an event", async () => {
		const user = await createUser("info@example.com", true);
		const content = [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"METHOD:REQUEST",
			"BEGIN:VEVENT",
			"UID:invite@example.com",
			"DTSTAMP:20270101T000000Z",
			"DTSTART:20270301T090000Z",
			"SUMMARY:Planning",
			"ORGANIZER:mailto:info@example.com",
			"ATTENDEE;RSVP=TRUE:mailto:friend@remote.example",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
		const invitation = { to: ["friend@remote.example"], subject: "Invitation: Planning", text: "Planning", calendar: { method: "REQUEST", content } };
		expect((await send(user.cookie, invitation)).status).toBe(202);
		const queued = submitter.submitted[0]!.message;
		expect(queued.calendar).toEqual({ method: "REQUEST", content });
		const raw = (await composeRawMail({ email: "info@example.com", displayName: "Info" }, queued)).raw.toString();
		expect(raw).toContain("Content-Type: text/calendar; charset=utf-8; method=REQUEST");
		expect(raw).toContain("Content-Type: application/ics; name=invite.ics");
		expect(raw.indexOf("text/plain")).toBeLessThan(raw.indexOf("text/calendar"));

		for (const calendar of [
			{ method: "PUBLISH", content },
			{ method: "REPLY", content },
			{ method: "REQUEST", content: "METHOD:REQUEST\r\nnot a calendar" },
			{ method: "REQUEST", content: content.replace("UID:invite@example.com\r\n", "") },
			{ method: "REQUEST", content, extra: true },
			"REQUEST",
		]) {
			expect((await send(user.cookie, { ...invitation, calendar })).status).toBe(400);
		}

		expect((await send(user.cookie, { ...invitation, openpgp: "-----BEGIN PGP MESSAGE-----\n\nabc\n-----END PGP MESSAGE-----" })).status).toBe(400);
		expect(submitter.submitted).toHaveLength(1);
	});

	test("refuses messages above the live size limit before queueing them", async () => {
		const user = await createUser("info@example.com", true);
		const attachments = [{ filename: "big.bin", contentType: "application/octet-stream", content: Buffer.alloc(1536 * 1024).toString("base64") }];
		const refused = await send(user.cookie, { ...message, attachments });

		expect(refused.status).toBe(413);
		expect(((await refused.json()) as { error: string }).error).toContain("2 MB");

		const oversizedBody = await send(user.cookie, { ...message, text: "x".repeat(4 * 1024 * 1024) });

		expect(oversizedBody.status).toBe(413);
		expect(submitter.submitted).toHaveLength(0);
		expect(quota.settled).toEqual([]);

		maxMessageBytes = 4 * 1024 * 1024;
		expect((await send(user.cookie, { ...message, attachments })).status).toBe(202);
		maxMessageBytes = 2 * 1024 * 1024;
	});
});
