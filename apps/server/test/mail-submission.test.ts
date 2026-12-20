import { LocalInbound } from "../src/mail/local-inbound.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createTransport } from "nodemailer";
import { join } from "node:path";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createStandardVault, createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { AppPasswordRepository } from "../src/database/app-password-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DkimKeyRepository } from "../src/database/dkim-key-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { HostedMailboxRepository } from "../src/database/hosted-mailbox-repository.ts";
import { OutboundQueueRepository } from "../src/database/outbound-queue-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import type { OutboundRecipientResult, OutboundTransport } from "@rabbitmail/smtp";
import { startSmtpListener } from "@rabbitmail/smtp";
import { MAX_OUTGOING_RECIPIENTS } from "../src/mail/types.ts";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import { EncryptedInboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";
import { MailSubmissionService } from "../src/services/mail-submission.ts";
import { OutboundMailService } from "../src/services/outbound-mail.ts";
import { QuotaService } from "../src/services/quota-service.ts";

const allowedOrigin = "https://mail.example.com";

class RecordingTransport implements OutboundTransport {
	calls: Array<{ from: string; recipients: string[]; raw: string }> = [];

	async deliver(envelopeFrom: string, _domain: string, recipients: string[], raw: Uint8Array): Promise<OutboundRecipientResult[]> {
		this.calls.push({ from: envelopeFrom, recipients, raw: Buffer.from(raw).toString("latin1") });
		return recipients.map((recipient) => ({ recipient, status: "delivered", detail: "Accepted" }));
	}
}

describe("mail app submission", () => {
	let database: SQL;
	let standard: Account;
	let zeroAccess: Account;
	let appPasswords: AppPasswordRepository;
	let vaultKeys: VaultKeyRepository;
	let sessions: SessionRepository;
	let outbound: OutboundMailService;
	let transport: RecordingTransport;
	let listener: ReturnType<typeof startSmtpListener>;
	let app: ReturnType<typeof createServerApp>;
	let secret: string;
	let quota: QuotaService;
	let local: EncryptedInboundMailDelivery;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		vaultKeys = new VaultKeyRepository(database, cipher);
		appPasswords = new AppPasswordRepository(database);
		sessions = new SessionRepository(database);
		const standardVault = await createStandardVault();
		standard = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: standardVault.registration,
		});
		await vaultKeys.store(standard.id, standard.vaultRegistration, standardVault.vaultKey);
		zeroAccess = await accounts.create({
			email: "private@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault("client-only master password")).registration,
		});
		const administrator = await new AdministratorRepository(database).bootstrap();
		const domains = new DomainRepository(database);
		const domain = await domains.create(administrator!.administrator.id, "example.com", {
			maxAccounts: 5,
			storageLimitBytes: 4 * 1024 * 1024,
			monthlySendLimit: 3,
		});
		await domains.markVerified(domain.id);

		for (const account of [standard, zeroAccess]) {
			await database`
        INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
        VALUES (${domain.id}, ${account.id}, ${account.id}, ${new Date().toISOString()})
      `;
		}

		quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 4 * 1024 * 1024,
			freeMonthlySendLimit: 3,
			registrationRequiresInvite: false,
		});
		const mailboxes = new HostedMailboxRepository(database);
		local = new EncryptedInboundMailDelivery(
			mailboxes,
			new VaultObjectRepository(database),
			new EncryptedMessageStore(new MemoryBlobStore()),
			quota,
			"mail.example.com",
			1024 * 1024,
		);
		transport = new RecordingTransport();
		outbound = new OutboundMailService(
			new OutboundQueueRepository(database),
			new MemoryBlobStore(),
			cipher,
			mailboxes,
			new DkimKeyRepository(database, cipher),
			transport,
			local,
			{ serverName: "mail.example.com" },
		);
		const tls = {
			cert: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text(),
			key: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text(),
		};
		listener = startSmtpListener(new LocalInbound(local), {
			hostname: "127.0.0.1",
			port: 0,
			serverName: "mail.example.com",
			maxMessageBytes: 1024 * 1024,
			maxRecipients: MAX_OUTGOING_RECIPIENTS,
			tls: () => tls,
			submission: new MailSubmissionService(appPasswords, outbound, "mail.example.com", quota),
		});
		app = createServerApp({ allowedOrigins: [allowedOrigin] }, { accounts, sessions, vaultKeys, appPasswords });
		secret = (await appPasswords.create(standard.id, "Phone", new Date(Date.now() - 60_000))).secret;
	});

	afterEach(async () => {
		listener.stop(true);
		await database.close({ timeout: 0 });
	});

	function client(user: string, pass: string, requireTLS = true) {
		return createTransport({
			host: "127.0.0.1",
			port: listener.port,
			secure: false,
			requireTLS,
			ignoreTLS: !requireTLS,
			auth: { user, pass },
			tls: { rejectUnauthorized: false },
			connectionTimeout: 5000,
			socketTimeout: 5000,
		});
	}

	test("relays signed mail for an app password and strips hidden recipients", async () => {
		const mailer = client("info@example.com", secret);

		try {
			const result = await mailer.sendMail({
				from: "Info Desk <info@example.com>",
				to: "friend@remote.example",
				bcc: "hidden@remote.example",
				subject: "From a mail app",
				text: "Sent through port 587",
				raw: [
					"From: Info Desk <info@example.com>",
					"To: friend@remote.example",
					"Bcc: hidden@remote.example",
					"Subject: From a mail app",
					"",
					"Sent through port 587",
					"",
				].join("\r\n"),
				envelope: {
					from: "info@example.com",
					to: ["friend@remote.example", "hidden@remote.example"],
				},
			});
			await outbound.runOnce();

			expect(result.accepted).toHaveLength(2);
			expect(transport.calls).toHaveLength(1);
			expect(transport.calls[0]!.from).toBe("info@example.com");
			expect(transport.calls[0]!.recipients.sort()).toEqual(["friend@remote.example", "hidden@remote.example"]);
			expect(transport.calls[0]!.raw).toContain("DKIM-Signature:");
			expect(transport.calls[0]!.raw).toContain("d=example.com");
			expect(transport.calls[0]!.raw).toContain("with ESMTPSA");
			expect(transport.calls[0]!.raw).toMatch(/\r\nMessage-ID: <[^>]+@example\.com>\r\n/u);
			expect(transport.calls[0]!.raw).toMatch(/\r\nDate: /u);
			expect(transport.calls[0]!.raw).not.toMatch(/^bcc:/imu);
			expect(transport.calls[0]!.raw).not.toContain("hidden@remote.example");
			expect(transport.calls[0]!.raw).toContain("Sent through port 587");
			expect((await appPasswords.list(standard.id))[0]?.lastUsedAt).not.toBeNull();
		} finally {
			mailer.close();
		}
	});

	test("accepts 500 recipients over authenticated SMTP when the allowance permits it", async () => {
		await database`UPDATE rabbitmail_domain_policies SET monthly_send_limit = 500`;
		const recipients = Array.from({ length: MAX_OUTGOING_RECIPIENTS }, (_value, index) => `person${index}@remote.example`);
		const mailer = client("info@example.com", secret);

		try {
			const result = await mailer.sendMail({
				from: "info@example.com",
				to: recipients,
				subject: "Large recipient list",
				text: "Hello",
			});
			expect(result.accepted).toHaveLength(MAX_OUTGOING_RECIPIENTS);
		} finally {
			mailer.close();
		}
	});

	test("accepts mail over implicit TLS on the port 465 listener", async () => {
		const tls = {
			cert: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text(),
			key: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text(),
		};
		const implicit = startSmtpListener(new LocalInbound(local), {
			hostname: "127.0.0.1",
			port: 0,
			serverName: "mail.example.com",
			maxMessageBytes: 1024 * 1024,
			maxRecipients: 10,
			tls: () => tls,
			implicitTls: true,
			submission: new MailSubmissionService(appPasswords, outbound, "mail.example.com", quota),
		});
		const mailer = createTransport({
			host: "127.0.0.1",
			port: implicit.port,
			secure: true,
			auth: { user: "info@example.com", pass: secret },
			tls: { rejectUnauthorized: false },
			connectionTimeout: 5000,
			socketTimeout: 5000,
		});
		const plain = createTransport({
			host: "127.0.0.1",
			port: implicit.port,
			secure: false,
			ignoreTLS: true,
			connectionTimeout: 1000,
			greetingTimeout: 1000,
			socketTimeout: 1000,
		});

		try {
			const result = await mailer.sendMail({
				envelope: { from: "info@example.com", to: ["friend@remote.example"] },
				raw: ["From: Info Desk <info@example.com>", "To: friend@remote.example", "Subject: Over 465", "", "Sent through port 465", ""].join("\r\n"),
			});
			await outbound.runOnce();

			expect(result.accepted).toEqual(["friend@remote.example"]);
			expect(transport.calls[0]!.raw).toContain("with ESMTPSA");
			expect(transport.calls[0]!.raw).toContain("Sent through port 465");
			await expect(plain.verify()).rejects.toThrow();
		} finally {
			mailer.close();
			plain.close();
			implicit.stop(true);
		}
	});

	test("refuses mail that claims another author or sender", async () => {
		const send = async (raw: string, from = "info@example.com") => {
			const mailer = client("info@example.com", secret);

			try {
				await mailer.sendMail({ raw, envelope: { from, to: ["friend@remote.example"] } });
				return "accepted";
			} catch (error) {
				return (error as Error).message;
			} finally {
				mailer.close();
			}
		};

		expect(await send("From: ceo@example.com\r\nSubject: x\r\n\r\nhi\r\n")).toContain("From header must be info@example.com");
		expect(await send('From: "info@example.com" <ceo@example.com>\r\nSubject: x\r\n\r\nhi\r\n')).toContain("From header must be info@example.com");
		expect(await send("From: info@example.com\r\nFrom: ceo@example.com\r\nSubject: x\r\n\r\nhi\r\n")).toContain("From header must be info@example.com");
		expect(await send("From: info@example.com\r\nSender: ceo@example.com\r\nSubject: x\r\n\r\nhi\r\n")).toContain("Sender header must be info@example.com");
		expect(await send("From: info@example.com\r\nSubject: x\r\n\r\nhi\r\n", "ceo@example.com")).toContain("Sender address must be info@example.com");
		expect(await outbound.runOnce()).toBe(0);
	});

	test("accepts only app passwords of enabled standard mailboxes over TLS", async () => {
		const attempt = async (user: string, pass: string, requireTLS = true) => {
			const mailer = client(user, pass, requireTLS);

			try {
				await mailer.sendMail({
					raw: `From: ${user}\r\nSubject: x\r\n\r\nhi\r\n`,
					envelope: { from: user, to: ["friend@remote.example"] },
				});
				return true;
			} catch {
				return false;
			} finally {
				mailer.close();
			}
		};
		const privateSecret = (await appPasswords.create(zeroAccess.id, "Phone")).secret;

		expect(await attempt("info@example.com", secret)).toBe(true);
		expect(await attempt("info@example.com", secret, false)).toBe(false);
		expect(await attempt("info@example.com", "server authentication password")).toBe(false);
		expect(await attempt("private@example.com", secret)).toBe(false);
		expect(await attempt("private@example.com", privateSecret)).toBe(false);
		expect(await attempt("info@example.com", `${secret.slice(0, -1)}_`)).toBe(false);

		await database`
      UPDATE rabbitmail_account_status SET enabled = 0 WHERE account_id = ${standard.id}
    `;
		expect(await attempt("info@example.com", secret)).toBe(false);
	});

	test("requires authentication and counts recipients against the send allowance", async () => {
		const anonymous = createTransport({
			host: "127.0.0.1",
			port: listener.port,
			secure: false,
			requireTLS: true,
			tls: { rejectUnauthorized: false },
		});
		const raw = "From: info@example.com\r\nSubject: x\r\n\r\nhi\r\n";

		try {
			await expect(
				anonymous.sendMail({
					raw,
					envelope: { from: "info@example.com", to: ["friend@remote.example"] },
				}),
			).rejects.toThrow(/Authentication required/u);
		} finally {
			anonymous.close();
		}

		const mailer = client("info@example.com", secret);

		try {
			await mailer.sendMail({
				raw,
				envelope: { from: "info@example.com", to: ["a@remote.example", "b@remote.example"] },
			});
			await expect(
				mailer.sendMail({
					raw,
					envelope: { from: "info@example.com", to: ["c@remote.example", "d@remote.example"] },
				}),
			).rejects.toThrow(/Monthly send limit/u);
		} finally {
			mailer.close();
		}
	});

	test("manages app passwords through the API for standard mailboxes only", async () => {
		const cookieFor = async (account: Account) => `rabbitmail_session=${(await sessions.create(account.id)).token}`;
		const call = (method: string, path: string, cookie: string, body?: unknown) =>
			app.handle(
				new Request(`http://localhost${path}`, {
					method,
					headers: {
						Origin: allowedOrigin,
						Cookie: cookie,
						...(body !== undefined && { "Content-Type": "application/json" }),
					},
					...(body !== undefined && { body: JSON.stringify(body) }),
				}),
			);
		const cookie = await cookieFor(standard);
		const created = await call("POST", "/api/v1/app-passwords", cookie, { label: "Laptop" });
		const { appPassword } = (await created.json()) as {
			appPassword: { id: string; secret: string; label: string };
		};
		const listed = (await (await call("GET", "/api/v1/app-passwords", cookie)).json()) as {
			appPasswords: Array<Record<string, unknown>>;
		};

		expect(created.status).toBe(201);
		expect(appPassword.secret).toMatch(/^rma_[A-Za-z0-9_-]{43}$/u);
		expect(listed.appPasswords.map((entry) => entry.label)).toEqual(["Laptop", "Phone"]);
		expect(JSON.stringify(listed)).not.toContain("rma_");
		expect(await appPasswords.authenticate("info@example.com", appPassword.secret)).not.toBeNull();
		expect((await call("POST", "/api/v1/app-passwords", cookie, { label: "" })).status).toBe(400);
		expect((await call("POST", "/api/v1/app-passwords", await cookieFor(zeroAccess), { label: "Phone" })).status).toBe(409);
		expect((await call("DELETE", `/api/v1/app-passwords/${appPassword.id}`, await cookieFor(zeroAccess))).status).toBe(404);
		expect((await call("DELETE", `/api/v1/app-passwords/${appPassword.id}`, cookie)).status).toBe(204);
		expect(await appPasswords.authenticate("info@example.com", appPassword.secret)).toBeNull();
	});
});
