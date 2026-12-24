import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createStandardVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { ReminderRepository } from "../src/database/reminder-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import type { NewMailNotice } from "../src/services/push-notifier.ts";
import { QuotaService } from "../src/services/quota-service.ts";
import { messageHash, referencedMessageIds, ReminderError, ReminderService, SNOOZED_MAILBOX } from "../src/services/reminders.ts";

const allowedOrigin = "https://mail.example.com";
const HOUR = 60 * 60_000;

describe("snooze and follow-up reminders", () => {
	let database: SQL;
	let account: Account;
	let store: ImapMailboxStore;
	let reminders: ReminderService;
	let notices: NewMailNotice[];
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const standard = await createStandardVault();
		account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: standard.registration,
		});
		const quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 10 * 1024 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		const objects = new VaultObjectRepository(database);
		store = new ImapMailboxStore(database, objects, new EncryptedMessageStore(new MemoryBlobStore()), quota);
		notices = [];
		reminders = new ReminderService({
			repository: new ReminderRepository(database),
			mailbox: store,
			accounts,
			notifier: { newMail: async (notice) => void notices.push(notice) },
		});
		const sessions = new SessionRepository(database);
		app = createServerApp({ allowedOrigins: [allowedOrigin] }, { accounts, sessions, mailboxStore: store, vaultObjects: objects, reminders });
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const add = async (folder: string, flags: string[] = ["\\Seen"], date = "2026-11-01T10:00:00Z") =>
		(
			await store.append(
				account.id,
				account.vaultRegistration,
				folder,
				Buffer.from("From: a@example.org\r\nSubject: Hello\r\n\r\nbody\r\n"),
				flags,
				new Date(date),
			)
		).recordId;

	const call = async (method: string, path: string, body?: unknown) => {
		const response = await app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: { Origin: allowedOrigin, Cookie: cookie, ...(body !== undefined && { "Content-Type": "application/json" }) },
				...(body !== undefined && { body: JSON.stringify(body) }),
			}),
		);
		return { status: response.status, body: (await response.json()) as Record<string, unknown> };
	};

	const delivered = (raw: string, from = "friend@remote.example") => ({
		mailbox: { id: account.id, email: account.email, address: account.email, route: "mailbox" as const, vaultRegistration: account.vaultRegistration },
		envelope: { sender: from, recipients: [account.email] } as never,
		raw: Buffer.from(raw),
		junk: false,
		receivedAt: new Date(),
	});

	test("snoozes into the Snoozed folder and returns unread at the top of the original folder", async () => {
		const now = new Date("2026-12-24T08:00:00Z");
		await store.createMailbox(account.id, "Projects");
		const id = await add("Projects");

		expect(await reminders.snooze(account.id, [id], new Date(now.valueOf() + 2 * HOUR), now)).toBe(1);
		expect(await store.recordMailboxes(account.id, id)).toEqual([SNOOZED_MAILBOX]);
		expect((await reminders.overview(account.id)).snoozed).toEqual([{ id, wakeAt: "2026-12-24T10:00:00.000Z", wokeAt: null, returnMailbox: "Projects" }]);

		expect(await reminders.runOnce(new Date(now.valueOf() + HOUR))).toBe(0);
		expect(await store.recordMailboxes(account.id, id)).toEqual([SNOOZED_MAILBOX]);

		const wake = new Date(now.valueOf() + 2 * HOUR + 5_000);
		expect(await reminders.runOnce(wake)).toBe(1);
		const [returned] = await store.messages(account.id, "Projects");
		expect(returned?.recordId).toBe(id);
		expect(returned?.flags).not.toContain("\\Seen");
		expect(returned?.internalDate).toBe(wake.toISOString());
		expect(await store.messages(account.id, SNOOZED_MAILBOX)).toEqual([]);
		expect((await reminders.overview(account.id)).snoozed).toEqual([
			{ id, wakeAt: "2026-12-24T10:00:00.000Z", wokeAt: wake.toISOString(), returnMailbox: "Projects" },
		]);
		expect(notices).toEqual([{ accountId: account.id, mailbox: "info@example.com", count: 1, reason: "snooze" }]);
		expect(await reminders.runOnce(new Date(wake.valueOf() + 31 * 24 * HOUR))).toBe(0);
		expect((await reminders.overview(account.id)).snoozed).toEqual([]);
	});

	test("unsnoozes early, falls back to the Inbox and leaves messages moved away alone", async () => {
		const now = new Date("2026-12-24T08:00:00Z");
		await store.createMailbox(account.id, "Gone");
		const early = await add("INBOX");
		const orphan = await add("Gone");
		const moved = await add("INBOX");
		await reminders.snooze(account.id, [early, orphan, moved], new Date(now.valueOf() + HOUR), now);

		expect(await reminders.unsnooze(account.id, [early])).toBe(1);
		expect(await store.recordMailboxes(account.id, early)).toEqual(["INBOX"]);

		await store.deleteMailbox(account.id, "Gone").catch(() => undefined);
		await store.moveRecords(account.id, [moved], "Archive");
		expect(await reminders.runOnce(new Date(now.valueOf() + 2 * HOUR))).toBe(1);
		expect(await store.recordMailboxes(account.id, orphan)).toEqual(["INBOX"]);
		expect(await store.recordMailboxes(account.id, moved)).toEqual(["Archive"]);
		expect((await reminders.overview(account.id)).snoozed.map((item) => item.id)).toEqual([orphan]);
	});

	test("retries a snooze that cannot return later and lets the rest through", async () => {
		const now = new Date("2026-12-24T08:00:00Z");
		const first = await add("INBOX");
		const second = await add("INBOX");
		await reminders.snooze(account.id, [first, second], new Date(now.valueOf() + HOUR), now);
		const returnRecord = store.returnRecord.bind(store);
		let failing = true;
		store.returnRecord = async (accountId, recordId, ...rest) => {
			if (failing && recordId === first) {
				throw new Error("storage is busy");
			}

			return returnRecord(accountId, recordId, ...rest);
		};

		expect(await reminders.runOnce(new Date(now.valueOf() + 2 * HOUR))).toBe(1);
		expect(await store.recordMailboxes(account.id, second)).toEqual(["INBOX"]);
		expect(await reminders.runOnce(new Date(now.valueOf() + 2 * HOUR + 60_000))).toBe(0);
		failing = false;
		expect(await reminders.runOnce(new Date(now.valueOf() + 3 * HOUR))).toBe(1);
		expect(await store.recordMailboxes(account.id, first)).toEqual(["INBOX"]);
	});

	test("counts only messages still in Snoozed toward the snooze limit", async () => {
		const now = new Date("2026-12-24T08:00:00Z");
		const moved = await add("INBOX");
		await reminders.snooze(account.id, [moved], new Date(now.valueOf() + HOUR), now);
		await store.moveRecords(account.id, [moved], "Archive");
		expect(await new ReminderRepository(database).pendingSnoozes(account.id, "Snoozed")).toBe(0);
	});

	test("refuses drafts, trash, past times and unknown messages", async () => {
		const now = new Date();
		const draft = await add("Drafts");
		const inbox = await add("INBOX");
		await expect(reminders.snooze(account.id, [draft], new Date(now.valueOf() + HOUR), now)).rejects.toThrow(ReminderError);
		await expect(reminders.snooze(account.id, [inbox], new Date(now.valueOf() + 10_000), now)).rejects.toThrow("at least a minute");
		await expect(reminders.snooze(account.id, [inbox], new Date(now.valueOf() + 400 * 24 * HOUR), now)).rejects.toThrow("within 366 days");
		await expect(reminders.snooze(account.id, ["x".repeat(43)], new Date(now.valueOf() + HOUR), now)).rejects.toThrow("not found");
		expect(await store.recordMailboxes(account.id, inbox)).toEqual(["INBOX"]);
	});

	test("follow-ups become due without a reply and are cleared by a real reply", async () => {
		const now = new Date("2026-12-24T08:00:00Z");
		const quiet = await reminders.followUp(account.id, "<quiet@example.com>", new Date(now.valueOf() + HOUR), now);
		const answered = await reminders.followUp(account.id, "<answered@example.com>", new Date(now.valueOf() + HOUR), now);
		const automatic = await reminders.followUp(account.id, "<auto@example.com>", new Date(now.valueOf() + HOUR), now);
		expect(quiet).toBe(await messageHash(account.id, "quiet@example.com"));

		await reminders.afterDelivery(delivered("From: Friend <friend@remote.example>\r\nIn-Reply-To: <answered@example.com>\r\n\r\nThanks\r\n"));
		await reminders.afterDelivery(delivered("From: friend@remote.example\r\nAuto-Submitted: auto-replied\r\nIn-Reply-To: <auto@example.com>\r\n\r\nAway\r\n"));
		await reminders.afterDelivery(delivered("From: info@example.com\r\nReferences: <quiet@example.com>\r\n\r\nMy own copy\r\n", "info@example.com"));
		expect((await reminders.overview(account.id)).followUps.map((item) => item.hash).sort()).toEqual([quiet, automatic].sort());

		expect(await reminders.runOnce(new Date(now.valueOf() + 2 * HOUR))).toBe(2);
		const due = (await reminders.overview(account.id)).followUps;
		expect(due.every((item) => item.dueAt === new Date(now.valueOf() + 2 * HOUR).toISOString())).toBe(true);
		expect(notices).toEqual([{ accountId: account.id, mailbox: "info@example.com", count: 2, reason: "follow-up" }]);

		await reminders.afterDelivery(delivered("From: friend@remote.example\r\nReferences: <older@x> <quiet@example.com>\r\n\r\nLate reply\r\n"));
		expect((await reminders.overview(account.id)).followUps.map((item) => item.hash)).toEqual([automatic]);
		expect(await reminders.cancelFollowUp(account.id, automatic)).toBe(true);
		await expect(reminders.followUp(account.id, "not an id", new Date(now.valueOf() + HOUR), now)).rejects.toThrow("Message-ID");
	});

	test("reads message ids from replies", () => {
		expect(referencedMessageIds(Buffer.from("In-Reply-To: <a@x>\r\nReferences: <b@x>\r\n <a@x>\r\nSubject: Hi\r\n\r\nbody"))).toEqual(["a@x", "b@x"]);
		expect(referencedMessageIds(Buffer.from("Subject: Hi\r\n\r\nIn-Reply-To: <a@x>"))).toEqual([]);
	});

	test("serves snooze and follow-up routes", async () => {
		const id = await add("INBOX");
		const until = new Date(Date.now() + 3 * HOUR).toISOString();
		const snoozed = await call("POST", "/api/v1/mailbox/snooze", { ids: [id], until });
		expect(snoozed.status).toBe(200);
		expect(snoozed.body.snoozed).toEqual([{ id, wakeAt: until, wokeAt: null, returnMailbox: "INBOX" }]);
		expect((await call("POST", "/api/v1/mailbox/snooze", { ids: [id], until: "soon" })).status).toBe(400);
		expect((await call("POST", "/api/v1/mailbox/snooze", { ids: [id], until: new Date().toISOString() })).status).toBe(400);
		expect((await call("POST", "/api/v1/mailbox/unsnooze", { ids: [id] })).body.snoozed).toEqual([]);
		expect(await store.recordMailboxes(account.id, id)).toEqual(["INBOX"]);

		const followed = await call("POST", "/api/v1/mailbox/follow-ups", { messageId: "<sent@example.com>", remindAt: until });
		const hash = await messageHash(account.id, "sent@example.com");
		expect(followed.body.followUps).toEqual([{ hash, remindAt: until, dueAt: null }]);
		expect((await call("DELETE", `/api/v1/mailbox/follow-ups/${hash}`)).body.followUps).toEqual([]);
		expect((await call("DELETE", "/api/v1/mailbox/follow-ups/nothex")).status).toBe(400);
		expect((await call("GET", "/api/v1/mailbox/reminders")).body).toEqual({ snoozed: [], followUps: [] });

		const foreign = await app.handle(
			new Request("http://localhost/api/v1/mailbox/snooze", {
				method: "POST",
				headers: { Origin: "https://evil.example", Cookie: cookie, "Content-Type": "application/json" },
				body: JSON.stringify({ ids: [id], until }),
			}),
		);
		expect(foreign.status).toBe(403);
	});
});
