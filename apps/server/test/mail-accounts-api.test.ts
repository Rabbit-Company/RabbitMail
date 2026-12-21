import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { CredentialCipher } from "../src/auth/credential-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { MailAccountMessageRepository } from "../src/database/mail-account-message-repository.ts";
import { MailAccountRepository } from "../src/database/mail-account-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { MailConnectionTester, type MailConnectionTestResult, type MailConnectionVerifier } from "../src/mail/connection-tester.ts";
import type { MailAccount, MailAccountCredentials } from "../src/mail/types.ts";
import { SmtpMailSender, MailSender, MailDelivery } from "../src/mail/smtp-sender.ts";
import type { OutgoingMailMessage } from "../src/mail/types.ts";
import type { MailSyncResult, MailSyncService } from "../src/services/mail-synchronizer.ts";
import type { SentMessageArchive } from "../src/services/sent-message-archive.ts";

const allowedOrigin = "https://mail.example.com";

class TestConnectionVerifier implements MailConnectionVerifier {
	testedAccount: MailAccount | undefined;
	testedCredentials: MailAccountCredentials | undefined;
	failure: string | undefined;

	async test(account: MailAccount, credentials: MailAccountCredentials): Promise<MailConnectionTestResult> {
		this.testedAccount = account;
		this.testedCredentials = credentials;

		if (this.failure) {
			throw new Error(this.failure);
		}

		return { imap: true, smtp: true };
	}
}

class TestMailSyncService implements MailSyncService {
	ownerId: string | undefined;
	account: MailAccount | undefined;
	credentials: MailAccountCredentials | undefined;

	async sync(
		ownerId: string,
		_registration: Parameters<MailSyncService["sync"]>[1],
		account: MailAccount,
		credentials: MailAccountCredentials,
	): Promise<MailSyncResult> {
		this.ownerId = ownerId;
		this.account = account;
		this.credentials = credentials;
		return {
			mailbox: "INBOX",
			imported: 2,
			alreadyStored: 0,
			scanned: 2,
			lastUid: 42,
		};
	}
}

class TestMailSender implements MailSender {
	account: MailAccount | undefined;
	credentials: MailAccountCredentials | undefined;
	message: OutgoingMailMessage | undefined;

	async send(account: MailAccount, credentials: MailAccountCredentials, message: OutgoingMailMessage): Promise<MailDelivery> {
		this.account = account;
		this.credentials = credentials;
		this.message = message;
		return {
			messageId: "<sent@example.com>",
			accepted: message.to,
			rejected: [],
			raw: Buffer.from(`From: mail@example.com\r\nTo: ${message.to.join(", ")}\r\nSubject: ${message.subject}\r\n\r\n${message.text}`),
			sentAt: "2026-10-05T12:00:00.000Z",
		};
	}
}

class TestSentMessageArchive implements SentMessageArchive {
	ownerId: string | undefined;
	mailAccountId: string | undefined;
	raw: Uint8Array | undefined;
	fail = false;

	async archive(ownerId: string, _registration: Parameters<SentMessageArchive["archive"]>[1], mailAccountId: string, raw: Uint8Array): Promise<void> {
		if (this.fail) {
			throw new Error("Storage unavailable");
		}

		this.ownerId = ownerId;
		this.mailAccountId = mailAccountId;
		this.raw = Uint8Array.from(raw);
	}
}

describe("mail account API", () => {
	let database: SQL;
	let accounts: AccountRepository;
	let sessions: SessionRepository;
	let mailAccounts: MailAccountRepository;
	let verifier: TestConnectionVerifier;
	let mailSync: TestMailSyncService;
	let mailSender: TestMailSender;
	let sentMessages: TestSentMessageArchive;
	let app: ReturnType<typeof createServerApp>;
	let mailAccountMessages: MailAccountMessageRepository;
	let scheduled: string[];

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		accounts = new AccountRepository(database);
		sessions = new SessionRepository(database);
		mailAccounts = new MailAccountRepository(database, new CredentialCipher(crypto.getRandomValues(new Uint8Array(32))));
		verifier = new TestConnectionVerifier();
		mailSync = new TestMailSyncService();
		mailSender = new TestMailSender();
		sentMessages = new TestSentMessageArchive();
		mailAccountMessages = new MailAccountMessageRepository(database);
		scheduled = [];
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions,
				mailAccounts,
				mailConnections: verifier,
				mailSynchronizer: mailSync,
				mailSender,
				sentMessages,
				mailAccountMessages,
				remoteChanges: { schedule: (ownerId: string, accountId: string) => scheduled.push(`${ownerId}:${accountId}`) },
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	async function createUser(email: string) {
		const vault = await createVault("client-only master password");
		const account = await accounts.create({
			email,
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		const session = await sessions.create(account.id);
		return {
			account,
			cookie: `rabbitmail_session=${session.token}`,
		};
	}

	function accountInput() {
		return {
			label: "Personal mail",
			email: "mail@example.com",
			displayName: "Rabbit User",
			imap: {
				host: "imap.example.com",
				port: 993,
				security: "tls",
				username: "mail@example.com",
			},
			smtp: {
				host: "smtp.example.com",
				port: 587,
				security: "starttls",
				username: "mail@example.com",
			},
			credentials: {
				imapPassword: "private imap password",
				smtpPassword: "private smtp password",
			},
		};
	}

	async function createMailAccount(cookie: string) {
		return app.handle(
			new Request("http://localhost/api/v1/mail-accounts", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify(accountInput()),
			}),
		);
	}

	test("stores credentials encrypted and never returns them", async () => {
		const user = await createUser("owner@example.com");
		const response = await createMailAccount(user.cookie);
		const body = (await response.json()) as { account: MailAccount };
		const rows = await database<Array<{ encrypted_credentials: string }>>`
      SELECT encrypted_credentials FROM rabbitmail_mail_accounts
      WHERE id = ${body.account.id}
    `;
		const serializedResponse = JSON.stringify(body);
		const stored = rows[0]?.encrypted_credentials ?? "";

		expect(response.status).toBe(201);
		expect(body.account.imap.host).toBe("imap.example.com");
		expect(serializedResponse).not.toContain("private imap password");
		expect(serializedResponse).not.toContain("private smtp password");
		expect(stored).not.toContain("private imap password");
		expect(stored).not.toContain("private smtp password");
		expect(JSON.parse(stored).algorithm).toBe("AES-256-GCM");
	});

	test("lists only mail accounts belonging to the authenticated user", async () => {
		const first = await createUser("first@example.com");
		const second = await createUser("second@example.com");
		await createMailAccount(first.cookie);
		const firstList = await app.handle(
			new Request("http://localhost/api/v1/mail-accounts", {
				headers: { Cookie: first.cookie },
			}),
		);
		const secondList = await app.handle(
			new Request("http://localhost/api/v1/mail-accounts", {
				headers: { Cookie: second.cookie },
			}),
		);
		const firstBody = (await firstList.json()) as { accounts: MailAccount[] };
		const secondBody = (await secondList.json()) as { accounts: MailAccount[] };

		expect(firstBody.accounts).toHaveLength(1);
		expect(secondBody.accounts).toHaveLength(0);
	});

	test("decrypts credentials only for a connection test", async () => {
		const user = await createUser("owner@example.com");
		const creation = await createMailAccount(user.cookie);
		const created = (await creation.json()) as { account: MailAccount };
		const response = await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.account.id}/test`, {
				method: "POST",
				headers: {
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
			}),
		);

		expect(response.status).toBe(200);
		expect(verifier.testedAccount?.id).toBe(created.account.id);
		expect(verifier.testedCredentials).toEqual({
			imapPassword: "private imap password",
			smtpPassword: "private smtp password",
		});
	});

	test("synchronizes an owned account without returning credentials", async () => {
		const user = await createUser("owner@example.com");
		const creation = await createMailAccount(user.cookie);
		const created = (await creation.json()) as { account: MailAccount };
		const response = await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.account.id}/sync`, {
				method: "POST",
				headers: {
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
			}),
		);
		const body = (await response.json()) as { result: MailSyncResult };

		expect(response.status).toBe(200);
		expect(body.result).toMatchObject({ imported: 2, lastUid: 42 });
		expect(mailSync.ownerId).toBe(user.account.id);
		expect(mailSync.account?.id).toBe(created.account.id);
		expect(mailSync.credentials?.imapPassword).toBe("private imap password");
		expect(JSON.stringify(body)).not.toContain("private imap password");
	});

	test("chooses how often an account syncs and records each run", async () => {
		const user = await createUser("owner@example.com");
		const other = await createUser("other@example.com");
		const created = ((await (await createMailAccount(user.cookie)).json()) as { account: { id: string; sync: unknown } }).account;
		const setInterval = (cookie: string, body: unknown) =>
			app.handle(
				new Request(`http://localhost/api/v1/mail-accounts/${created.id}/sync-interval`, {
					method: "PUT",
					headers: { "Content-Type": "application/json", Cookie: cookie, Origin: allowedOrigin },
					body: JSON.stringify(body),
				}),
			);

		expect(created.sync).toEqual({ intervalMinutes: 10, lastSyncedAt: null, lastError: null });

		const changed = await setInterval(user.cookie, { minutes: 30 });
		expect(changed.status).toBe(200);
		expect(((await changed.json()) as { account: { sync: { intervalMinutes: number } } }).account.sync.intervalMinutes).toBe(30);
		expect((await setInterval(user.cookie, { minutes: 7 })).status).toBe(400);
		expect((await setInterval(user.cookie, { minutes: 5, extra: true })).status).toBe(400);
		expect((await setInterval(other.cookie, { minutes: 5 })).status).toBe(404);

		await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.id}/sync`, {
				method: "POST",
				headers: { Cookie: user.cookie, Origin: allowedOrigin },
			}),
		);
		const [listed] = await mailAccounts.list(user.account.id);

		expect(listed?.sync.intervalMinutes).toBe(30);
		expect(listed?.sync.lastSyncedAt).not.toBeNull();
		expect(listed?.sync.lastError).toBeNull();
	});

	test("sends validated plaintext through an owned SMTP account", async () => {
		const user = await createUser("owner@example.com");
		const creation = await createMailAccount(user.cookie);
		const created = (await creation.json()) as { account: MailAccount };
		const response = await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.account.id}/send`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					to: ["Recipient@Example.com", "recipient@example.com"],
					subject: "RabbitMail delivery",
					text: "Sent through the configured SMTP account.",
				}),
			}),
		);
		const body = (await response.json()) as {
			result: {
				messageId: string;
				accepted: string[];
				rejected: string[];
				archived: boolean;
			};
		};

		expect(response.status).toBe(200);
		expect(body.result).toEqual({
			messageId: "<sent@example.com>",
			accepted: ["recipient@example.com"],
			rejected: [],
			archived: true,
		});
		expect(mailSender.account?.id).toBe(created.account.id);
		expect(mailSender.credentials?.smtpPassword).toBe("private smtp password");
		expect(mailSender.message).toEqual({
			to: ["recipient@example.com"],
			subject: "RabbitMail delivery",
			text: "Sent through the configured SMTP account.",
		});
		expect(sentMessages.ownerId).toBe(user.account.id);
		expect(sentMessages.mailAccountId).toBe(created.account.id);
		expect(new TextDecoder().decode(sentMessages.raw)).toContain("RabbitMail delivery");
		expect(JSON.stringify(body)).not.toContain("private smtp password");
		expect(JSON.stringify(body)).not.toContain("Sent through the configured SMTP account");
	});

	test("reports archive failure without turning accepted SMTP delivery into an error", async () => {
		const user = await createUser("owner@example.com");
		const creation = await createMailAccount(user.cookie);
		const created = (await creation.json()) as { account: MailAccount };
		sentMessages.fail = true;
		const response = await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.account.id}/send`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					to: ["recipient@example.com"],
					subject: "Accepted once",
					text: "Do not retry this delivery.",
				}),
			}),
		);
		const body = (await response.json()) as { result: { archived: boolean } };

		expect(response.status).toBe(200);
		expect(body.result.archived).toBe(false);
	});

	test("rejects unsafe outgoing message fields before SMTP delivery", async () => {
		const user = await createUser("owner@example.com");
		const creation = await createMailAccount(user.cookie);
		const created = (await creation.json()) as { account: MailAccount };
		const response = await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.account.id}/send`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					to: ["recipient@example.com"],
					subject: "Subject\r\nBcc: hidden@example.com",
					text: "Message body",
				}),
			}),
		);
		const senderOverride = await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.account.id}/send`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					to: ["recipient@example.com"],
					subject: "Valid subject",
					text: "Message body",
					from: "attacker@example.com",
				}),
			}),
		);

		expect(response.status).toBe(400);
		expect(senderOverride.status).toBe(400);
		expect(mailSender.message).toBeUndefined();
	});

	test("prevents another user from using or deleting a mail account", async () => {
		const first = await createUser("first@example.com");
		const second = await createUser("second@example.com");
		const creation = await createMailAccount(first.cookie);
		const created = (await creation.json()) as { account: MailAccount };
		const testResponse = await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.account.id}/test`, {
				method: "POST",
				headers: {
					Cookie: second.cookie,
					Origin: allowedOrigin,
				},
			}),
		);
		const deleteResponse = await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.account.id}`, {
				method: "DELETE",
				headers: {
					Cookie: second.cookie,
					Origin: allowedOrigin,
				},
			}),
		);
		const syncResponse = await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.account.id}/sync`, {
				method: "POST",
				headers: {
					Cookie: second.cookie,
					Origin: allowedOrigin,
				},
			}),
		);
		const sendResponse = await app.handle(
			new Request(`http://localhost/api/v1/mail-accounts/${created.account.id}/send`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: second.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					to: ["recipient@example.com"],
					subject: "Not authorized",
					text: "This must not be sent.",
				}),
			}),
		);

		expect(testResponse.status).toBe(404);
		expect(syncResponse.status).toBe(404);
		expect(sendResponse.status).toBe(404);
		expect(deleteResponse.status).toBe(404);
	});

	test("edits an account, keeps empty passwords and saves only settings that connect", async () => {
		const user = await createUser("owner@example.com");
		const other = await createUser("other@example.com");
		const created = ((await (await createMailAccount(user.cookie)).json()) as { account: MailAccount }).account;
		const edit = (cookie: string, body: unknown) =>
			app.handle(
				new Request(`http://localhost/api/v1/mail-accounts/${created.id}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json", Cookie: cookie, Origin: allowedOrigin },
					body: JSON.stringify(body),
				}),
			);
		const changes = {
			...accountInput(),
			label: "Work mail",
			imap: { ...accountInput().imap, port: 143, security: "starttls" },
			credentials: { imapPassword: "new imap app password", smtpPassword: "" },
		};

		await mailAccounts.recordSync(user.account.id, created.id, "The IMAP server refused the username or password");

		const edited = await edit(user.cookie, changes);
		const editedText = await edited.text();
		expect(edited.status).toBe(200);
		expect(editedText).not.toContain("app password");
		expect(JSON.parse(editedText).account).toMatchObject({ label: "Work mail", imap: { port: 143, security: "starttls" }, sync: { lastError: null } });
		expect(verifier.testedCredentials).toEqual({ imapPassword: "new imap app password", smtpPassword: "private smtp password" });
		expect((await mailAccounts.withCredentials(user.account.id, created.id))?.credentials).toEqual({
			imapPassword: "new imap app password",
			smtpPassword: "private smtp password",
		});

		const moved = { ...changes, smtp: { ...changes.smtp, host: "smtp.elsewhere.example" } };
		const movedResponse = await edit(user.cookie, moved);
		expect(movedResponse.status).toBe(400);
		expect(await movedResponse.json()).toEqual({ error: "Enter the SMTP password again for the new SMTP server" });

		verifier.failure = "The SMTP server refused the username or password";
		const refused = await edit(user.cookie, { ...moved, credentials: { imapPassword: "", smtpPassword: "wrong password" } });
		expect(refused.status).toBe(422);
		expect(await refused.json()).toEqual({ error: "The SMTP server refused the username or password" });
		expect((await mailAccounts.find(user.account.id, created.id))?.smtp.host).toBe("smtp.example.com");
		verifier.failure = undefined;

		expect((await edit(other.cookie, changes)).status).toBe(404);
		expect((await edit(user.cookie, { ...changes, extra: true })).status).toBe(400);
		expect((await edit(user.cookie, { ...changes, credentials: { imapPassword: "" } })).status).toBe(400);
	});

	test("rejects unexpected fields before storing credentials", async () => {
		const user = await createUser("owner@example.com");
		const response = await app.handle(
			new Request("http://localhost/api/v1/mail-accounts", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					...accountInput(),
					allowInvalidCertificate: true,
				}),
			}),
		);
		const headerInjection = await app.handle(
			new Request("http://localhost/api/v1/mail-accounts", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Cookie: user.cookie,
					Origin: allowedOrigin,
				},
				body: JSON.stringify({
					...accountInput(),
					displayName: "Rabbit User\r\nBcc: hidden@example.com",
				}),
			}),
		);

		expect(response.status).toBe(400);
		expect(headerInjection.status).toBe(400);
	});

	test("changes read marks, stars and folders of connected mail and schedules a write back", async () => {
		const user = await createUser("owner@example.com");
		const other = await createUser("other@example.com");
		const created = (await (await createMailAccount(user.cookie)).json()) as { account: MailAccount };
		const at = { mailbox: "INBOX", uidValidity: "9001", uid: 7 };
		await mailAccountMessages.track(user.account.id, created.account.id, "record-one", at, ["\\Seen"]);
		await mailAccountMessages.track(user.account.id, created.account.id, "record-two", { ...at, uid: 8 }, []);
		const change = (cookie: string, path: string, body: unknown) =>
			app.handle(
				new Request(`http://localhost/api/v1/mail-accounts/messages/${path}`, {
					method: "POST",
					headers: { "Content-Type": "application/json", Cookie: cookie, Origin: allowedOrigin },
					body: JSON.stringify(body),
				}),
			);
		const states = async (cookie: string) =>
			(
				(await (await app.handle(new Request("http://localhost/api/v1/mail-accounts/messages", { headers: { Cookie: cookie } }))).json()) as {
					messages: unknown[];
				}
			).messages;

		expect((await change(user.cookie, "flags", { ids: ["record-one", "record-two"], add: ["\\Flagged"], remove: ["\\Seen"] })).status).toBe(204);
		expect((await change(user.cookie, "move", { ids: ["record-two"], folder: "Trash" })).status).toBe(204);
		expect(scheduled).toEqual([`${user.account.id}:${created.account.id}`, `${user.account.id}:${created.account.id}`]);
		expect(await states(user.cookie)).toEqual([
			{ id: "record-one", accountId: created.account.id, folder: "INBOX", flags: ["\\Flagged"] },
			{ id: "record-two", accountId: created.account.id, folder: "Trash", flags: ["\\Flagged"] },
		]);

		expect((await change(user.cookie, "move", { ids: ["record-one"], folder: "Sent" })).status).toBe(400);
		expect((await change(user.cookie, "flags", { ids: ["record-one"], add: ["\\Deleted"], remove: [] })).status).toBe(400);
		expect((await change(user.cookie, "flags", { ids: ["record-one"], add: [], remove: [], extra: true })).status).toBe(400);
		expect((await change(user.cookie, "rename", { ids: ["record-one"] })).status).toBe(404);

		expect((await change(other.cookie, "move", { ids: ["record-one"], folder: "Trash" })).status).toBe(204);
		expect(await states(other.cookie)).toEqual([]);
		expect(scheduled).toHaveLength(2);
		expect(((await states(user.cookie))[0] as { folder: string }).folder).toBe("INBOX");
	});
});

describe("credential encryption", () => {
	test("binds ciphertext to both owner and mail account", async () => {
		const cipher = new CredentialCipher(crypto.getRandomValues(new Uint8Array(32)));
		const encrypted = await cipher.encrypt("owner-1", "mail-1", {
			imapPassword: "imap secret",
			smtpPassword: "smtp secret",
		});

		await expect(cipher.decrypt("owner-2", "mail-1", encrypted)).rejects.toThrow();
		await expect(cipher.decrypt("owner-1", "mail-2", encrypted)).rejects.toThrow();
		expect(await cipher.decrypt("owner-1", "mail-1", encrypted)).toEqual({
			imapPassword: "imap secret",
			smtpPassword: "smtp secret",
		});
	});
});

describe("mail connection policy", () => {
	function privateAccount(host: string): MailAccount {
		return {
			id: crypto.randomUUID(),
			label: "Private mail",
			email: "mail@example.com",
			displayName: "Rabbit User",
			imap: {
				host,
				port: 993,
				security: "tls",
				username: "mail@example.com",
			},
			smtp: {
				host,
				port: 465,
				security: "tls",
				username: "mail@example.com",
			},
			createdAt: new Date(0).toISOString(),
			updatedAt: new Date(0).toISOString(),
		};
	}

	test("rejects local and IPv4-mapped destinations before connecting", async () => {
		const tester = new MailConnectionTester();
		const credentials = {
			imapPassword: "imap secret",
			smtpPassword: "smtp secret",
		};

		await expect(tester.test(privateAccount("localhost"), credentials)).rejects.toThrow("Private mail server hosts are disabled");
		await expect(tester.test(privateAccount("::ffff:7f00:1"), credentials)).rejects.toThrow("Private mail server hosts are disabled");

		const sender = new SmtpMailSender();
		await expect(
			sender.send(privateAccount("localhost"), credentials, {
				to: ["recipient@example.com"],
				subject: "Private destination",
				text: "This must not connect.",
			}),
		).rejects.toThrow("Private mail server hosts are disabled");
	});
});
