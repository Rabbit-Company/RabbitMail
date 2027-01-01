import { LocalInbound } from "../src/mail/local-inbound.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createHash, createPublicKey, createVerify } from "node:crypto";
import { join } from "node:path";
import { decodeStoredMailMessage } from "@rabbitmail/protocol";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createVault, decryptVaultObject, unlockVault } from "@rabbitmail/vault";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository, type Account } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DkimKeyRepository } from "../src/database/dkim-key-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { HostedMailboxRepository } from "../src/database/hosted-mailbox-repository.ts";
import { OutboundQueueRepository } from "../src/database/outbound-queue-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { VaultObjectRepository } from "../src/database/vault-object-repository.ts";
import { MtaStsResolver, PermanentRoutingError, SmtpOutboundTransport, type OutboundRecipientResult, type OutboundTransport } from "@rabbitmail/smtp";
import { onMailLog, startSmtpListener } from "@rabbitmail/smtp";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";
import {
	EncryptedInboundMailDelivery,
	type InboundDeliveryResult,
	type InboundEnvelope,
	type InboundMailDelivery,
} from "../src/services/inbound-mail-delivery.ts";
import { NativeSenderUnavailableError, OutboundMailService, QUEUE_REMOVED_DETAIL } from "../src/services/outbound-mail.ts";
import { MAX_OUTGOING_RECIPIENTS } from "../src/mail/types.ts";
import { QuotaService } from "../src/services/quota-service.ts";
import { SenderRewriter } from "../src/mail/srs.ts";
import { DeliveryTrackingRepository } from "../src/database/delivery-tracking-repository.ts";
import { DeliveryTracking, overallStatus } from "../src/services/delivery-tracking.ts";
import { SuppressionRepository } from "../src/database/suppression-repository.ts";
import { MailReportReader } from "../src/services/mail-reports.ts";
import { sendNativeMessage } from "../src/services/native-send.ts";
import { exportPublicKey, generateKey, readKey, summarize, wkdHash } from "@rabbitmail/openpgp";
import { OpenPgpKeyRepository } from "../src/database/openpgp-key-repository.ts";
import { AutocryptHeaders } from "../src/services/autocrypt.ts";

const MASTER_PASSWORD = "outbound mailbox master password";

class ScriptedTransport implements OutboundTransport {
	calls: Array<{ from: string; domain: string; recipients: string[]; raw: string }> = [];
	respond: (recipient: string) => OutboundRecipientResult["status"] = () => "delivered";

	async deliver(envelopeFrom: string, domain: string, recipients: string[], raw: Uint8Array): Promise<OutboundRecipientResult[]> {
		this.calls.push({
			from: envelopeFrom,
			domain,
			recipients,
			raw: new TextDecoder().decode(raw),
		});
		return recipients.map((recipient) => ({
			recipient,
			status: this.respond(recipient),
			detail: this.respond(recipient) === "delivered" ? "Accepted" : "550 5.1.1 No such user",
		}));
	}
}

class RemoteMailbox implements InboundMailDelivery {
	received: Array<{ envelope: InboundEnvelope; raw: string }> = [];

	async acceptsRecipient(email: string): Promise<boolean> {
		return email !== "missing@remote.example";
	}

	async deliver(envelope: InboundEnvelope, raw: Uint8Array): Promise<InboundDeliveryResult> {
		this.received.push({ envelope, raw: Buffer.from(raw).toString("latin1") });
		return {
			id: "remote-id",
			recipients: envelope.recipients.map((email) => ({ email, delivered: true })),
		};
	}
}

function relaxedHeader(name: string, value: string): string {
	return `${name.toLowerCase()}:${value
		.replace(/\r\n/gu, "")
		.replace(/[ \t]+/gu, " ")
		.trim()}`;
}

function verifyDkim(raw: string, publicKey: string): { domain: string; selector: string } {
	const split = raw.indexOf("\r\n\r\n");
	const headers = raw
		.slice(0, split)
		.split(/\r\n(?![ \t])/u)
		.map((line) => {
			const colon = line.indexOf(":");
			return { name: line.slice(0, colon), value: line.slice(colon + 1) };
		});
	const signature = headers.find((header) => header.name.toLowerCase() === "dkim-signature");

	if (!signature) {
		throw new Error("Message is not signed");
	}

	const tags = new Map(
		signature.value
			.replace(/\r\n/gu, "")
			.split(";")
			.map((tag) => tag.trim())
			.filter(Boolean)
			.map((tag) => {
				const equals = tag.indexOf("=");
				return [tag.slice(0, equals).trim(), tag.slice(equals + 1).trim()] as const;
			}),
	);
	expect(tags.get("a")).toBe("rsa-sha256");
	expect(tags.get("c")).toBe("relaxed/relaxed");

	const body = raw
		.slice(split + 4)
		.split("\r\n")
		.map((line) => line.replace(/[ \t]+/gu, " ").replace(/ $/u, ""))
		.join("\r\n")
		.replace(/(?:\r\n)*$/u, "\r\n");
	expect(createHash("sha256").update(body, "latin1").digest("base64")).toBe(tags.get("bh")!.replace(/\s+/gu, ""));

	const remaining = [...headers];
	const signed = tags
		.get("h")!
		.split(":")
		.map((name) => name.trim().toLowerCase());
	const lines: string[] = [];

	for (const name of signed) {
		const index = remaining.findLastIndex((header) => header.name.toLowerCase() === name);

		if (index >= 0) {
			const [header] = remaining.splice(index, 1);
			lines.push(relaxedHeader(header!.name, header!.value));
		}
	}

	lines.push(relaxedHeader(signature.name, signature.value.replace(/([;\s]b=)[^;]*/u, "$1")));
	const verifier = createVerify("RSA-SHA256");
	verifier.update(lines.join("\r\n"), "latin1");
	const key = createPublicKey({
		key: Buffer.from(publicKey, "base64"),
		format: "der",
		type: "spki",
	});
	expect(verifier.verify(key, tags.get("b")!.replace(/\s+/gu, ""), "base64")).toBe(true);
	return { domain: tags.get("d")!, selector: tags.get("s")! };
}

describe("native outbound mail", () => {
	let database: SQL;
	let sender: Account;
	let colleague: Account;
	let domainId: string;
	let blobs: MemoryBlobStore;
	let queue: OutboundQueueRepository;
	let dkimKeys: DkimKeyRepository;
	let objects: VaultObjectRepository;
	let messages: EncryptedMessageStore;
	let local: EncryptedInboundMailDelivery;
	let mailboxes: HostedMailboxRepository;
	let transport: ScriptedTransport;
	let cipher: SecretCipher;
	let vault: Awaited<ReturnType<typeof createVault>>;

	const srs = new SenderRewriter(new Uint8Array(32).fill(7));

	function service(outbound: OutboundTransport = transport) {
		return new OutboundMailService(queue, blobs, cipher, mailboxes, dkimKeys, outbound, local, { serverName: "mail.example.com", srs });
	}

	async function inbox(account: Account): Promise<string[]> {
		const unlocked = await unlockVault(vault.registration, MASTER_PASSWORD);
		const records = await objects.list(account.id);
		return Promise.all(
			records.map(async (record) => {
				const encrypted = await messages.get(account.id, record.descriptor);
				const decoded = decodeStoredMailMessage(await decryptVaultObject(unlocked, encrypted));
				return new TextDecoder().decode(decoded.raw);
			}),
		);
	}

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		vault = await createVault(MASTER_PASSWORD);
		const accounts = new AccountRepository(database);
		sender = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "outbound mailbox authentication password",
			vaultRegistration: vault.registration,
		});
		colleague = await accounts.create({
			email: "team@example.com",
			authenticationPassword: "outbound mailbox authentication password",
			vaultRegistration: vault.registration,
		});
		const administrator = await new AdministratorRepository(database).bootstrap();
		const domains = new DomainRepository(database);
		const domain = await domains.create(administrator!.administrator.id, "example.com", {
			maxAccounts: 5,
			storageLimitBytes: 4 * 1024 * 1024,
			monthlySendLimit: 100,
		});
		domainId = domain.id;
		await domains.markVerified(domain.id);
		const createdAt = new Date().toISOString();

		for (const account of [sender, colleague]) {
			await database`
        INSERT INTO rabbitmail_domain_accounts (domain_id, account_id, created_by, created_at)
        VALUES (${domain.id}, ${account.id}, ${account.id}, ${createdAt})
      `;
		}

		const quota = new QuotaService(database, new ServerSettingsRepository(database), {
			defaultStorageLimitBytes: 4 * 1024 * 1024,
			freeMonthlySendLimit: 100,
			registrationRequiresInvite: false,
		});
		cipher = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		blobs = new MemoryBlobStore();
		queue = new OutboundQueueRepository(database);
		dkimKeys = new DkimKeyRepository(database, cipher);
		objects = new VaultObjectRepository(database);
		messages = new EncryptedMessageStore(new MemoryBlobStore());
		mailboxes = new HostedMailboxRepository(database);
		local = new EncryptedInboundMailDelivery(mailboxes, objects, messages, quota, "mail.example.com", 1024 * 1024);
		transport = new ScriptedTransport();
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("signs, queues encrypted, delivers and then removes the message", async () => {
		await new AccountRepository(database).setDisplayName(sender.id, "Ziga Zajc");
		const outbound = service();
		const submission = await outbound.submit(sender.id, {
			to: ["friend@remote.example", "other@remote.example", "solo@elsewhere.example"],
			subject: "Queued greeting",
			text: "Confidential outbound text\n\ntrailing   spaces   \n",
		});
		const [queuedId] = await queue.messageIds();
		const stored = await blobs.get(`outbound/m-${queuedId}.bin`);

		expect(submission.queued).toHaveLength(3);
		expect(Buffer.from(stored).toString("latin1")).not.toContain("Confidential outbound text");
		expect(await queue.pendingRecipients()).toBe(3);

		expect(await outbound.runOnce()).toBe(3);

		const remote = transport.calls.find((call) => call.domain === "remote.example")!;
		const published = await dkimKeys.ensure(domainId);
		expect(published.selector).toBe("default");
		expect(transport.calls).toHaveLength(2);
		expect(remote.from).toBe("info@example.com");
		expect(remote.recipients.sort()).toEqual(["friend@remote.example", "other@remote.example"]);
		expect(remote.raw).toContain("Confidential outbound text");
		expect(remote.raw).toContain("From: Ziga Zajc <info@example.com>");
		expect(verifyDkim(remote.raw, published.publicKey)).toEqual({
			domain: "example.com",
			selector: published.selector,
		});
		expect(verifyDkim(submission.raw.toString("latin1"), published.publicKey).domain).toBe("example.com");
		expect(() => verifyDkim(remote.raw.replace("Confidential outbound text", "Tampered outbound text"), published.publicKey)).toThrow();
		expect(await queue.pendingRecipients()).toBe(0);
		expect(await queue.messageIds()).toEqual([]);
		expect(await blobs.exists(`outbound/m-${queuedId}.bin`)).toBe(false);
		expect(await outbound.runOnce()).toBe(0);
	});

	test("adds the Autocrypt header of a published key without breaking DKIM", async () => {
		const keys = new OpenPgpKeyRepository(database);
		const generated = await generateKey({ name: "Info", email: "info@example.com" });
		await keys.publish(sender.id, [{ email: "info@example.com", wkdHash: await wkdHash("info") }], generated.fingerprint, exportPublicKey(generated.key, true));
		const outbound = new OutboundMailService(queue, blobs, cipher, mailboxes, dkimKeys, transport, local, {
			serverName: "mail.example.com",
			srs,
			autocrypt: new AutocryptHeaders(keys),
		});
		const published = await dkimKeys.ensure(domainId);

		for (const message of [
			{ to: ["friend@remote.example"], subject: "Plain", text: "Hello" },
			{ to: ["friend@remote.example"], subject: "", text: "", openpgp: "-----BEGIN PGP MESSAGE-----\n\nwcBMA\n-----END PGP MESSAGE-----\n" },
		]) {
			const raw = (await outbound.submit(sender.id, message)).raw.toString("latin1");
			const header = /^Autocrypt: (.*(?:\r\n[ \t].*)*)/imu.exec(raw)?.[1];
			expect(header).toBeDefined();
			expect(header!.startsWith("addr=info@example.com; keydata=")).toBe(true);
			expect(header!.split("\r\n").every((line) => line.length <= 78)).toBe(true);
			const keydata = Buffer.from(header!.slice(header!.indexOf("keydata=") + 8).replace(/\s+/gu, ""), "base64");
			expect(summarize(await readKey(keydata)).fingerprint).toBe(generated.fingerprint);
			expect(verifyDkim(raw, published.publicKey).domain).toBe("example.com");
		}

		await keys.remove(sender.id, generated.fingerprint);
		expect((await outbound.submit(sender.id, { to: ["friend@remote.example"], subject: "Plain", text: "Hello" })).raw.toString("latin1")).not.toMatch(
			/^Autocrypt:/imu,
		);
	});

	test("leaves the Autocrypt header out for keys of another account or that are too large", async () => {
		const pq = await generateKey({ email: "info@example.com", profile: "post-quantum" });
		const curve = await generateKey({ email: "info@example.com" });
		const entry = (accountId: string, key: typeof pq) => ({
			email: "info@example.com",
			accountId,
			domain: "example.com",
			wkdHash: "",
			fingerprint: key.fingerprint,
			publicKey: exportPublicKey(key.key, true),
			updatedAt: new Date().toISOString(),
		});
		expect(await new AutocryptHeaders({ find: async () => entry(sender.id, pq) }).header(sender.id, "info@example.com")).toBeNull();
		expect(await new AutocryptHeaders({ find: async () => entry(colleague.id, curve) }).header(sender.id, "info@example.com")).toBeNull();
		expect(await new AutocryptHeaders({ find: async () => entry(sender.id, curve) }).header(sender.id, "info@example.com")).toContain("addr=info@example.com;");
	});

	test("drains a 500 recipient message in bounded delivery batches", async () => {
		const outbound = service();
		const recipients = Array.from({ length: MAX_OUTGOING_RECIPIENTS }, (_value, index) => `person${index}@remote.example`);
		await outbound.submit(sender.id, { to: recipients, subject: "Large list", text: "Hello" });

		for (let batch = 0; batch < 5; batch += 1) {
			expect(await outbound.runOnce()).toBe(100);
		}

		expect(transport.calls).toHaveLength(5);
		expect(transport.calls.every((call) => call.recipients.length === 100)).toBe(true);
		expect(await queue.pendingRecipients()).toBe(0);
		expect(await queue.messageIds()).toEqual([]);
	});

	test("retries temporary failures with backoff and bounces when the message expires", async () => {
		const outbound = service();
		const start = new Date("2026-10-06T10:00:00.000Z");
		transport.respond = () => "retry";
		await outbound.submit(
			sender.id,
			{
				to: ["friend@remote.example"],
				subject: "Slow destination",
				text: "Will not arrive",
			},
			start,
		);

		expect(await outbound.runOnce(start)).toBe(1);
		expect(await outbound.runOnce(new Date(start.valueOf() + 60_000))).toBe(0);
		expect(await outbound.runOnce(new Date(start.valueOf() + 5 * 60_000))).toBe(1);
		expect(await queue.pendingRecipients()).toBe(1);
		expect(await inbox(sender)).toHaveLength(0);

		let now = start.valueOf();
		let passes = 0;

		while ((await queue.pendingRecipients()) > 0 && passes < 40) {
			now += 12 * 60 * 60 * 1000;
			await outbound.runOnce(new Date(now));
			passes += 1;
		}

		const [bounce] = await inbox(sender);
		expect(now - start.valueOf()).toBeLessThanOrEqual(3 * 24 * 60 * 60 * 1000);
		expect(await queue.messageIds()).toEqual([]);
		expect(bounce).toContain("Return-Path: <>");
		expect(bounce).toContain("Subject: Undelivered mail returned to sender");
		expect(bounce).toContain("Final-Recipient: rfc822; friend@remote.example");
		expect(bounce).toContain("Delivery was abandoned after");
		expect(bounce).toContain("Subject: Slow destination");
		expect(bounce).not.toContain("Will not arrive");
	});

	test("bounces refused recipients immediately while delivering the rest", async () => {
		const outbound = service();
		transport.respond = (recipient) => (recipient === "gone@remote.example" ? "failed" : "delivered");
		await outbound.submit(sender.id, {
			to: ["friend@remote.example", "gone@remote.example"],
			subject: "Partly refused",
			text: "hello",
		});
		await outbound.runOnce();

		const [bounce] = await inbox(sender);
		expect(await queue.messageIds()).toEqual([]);
		expect(bounce).toContain("<gone@remote.example>: 550 5.1.1 No such user");
		expect(bounce).not.toContain("Final-Recipient: rfc822; friend@remote.example");
	});

	test("signs mail a mailbox submits but never signs mail it only forwards", async () => {
		const outbound = service();
		const spoofed = new TextEncoder().encode("From: Boss <boss@example.com>\r\nTo: info@example.com\r\nSubject: Pay this\r\n\r\nHello\r\n");
		await outbound.forwardRaw(
			sender.id,
			["friend@remote.example"],
			spoofed,
			"<spoofed@outside.example>",
			new Date(),
			srs.forward("stranger@outside.example", "example.com")!,
		);
		await outbound.submitRaw(
			sender.id,
			["friend@remote.example"],
			new TextEncoder().encode("From: Info <info@example.com>\r\nTo: friend@remote.example\r\nSubject: Own\r\n\r\nHello\r\n"),
			"<own@example.com>",
		);
		await outbound.runOnce();

		const forwarded = transport.calls.find((call) => call.raw.includes("Subject: Pay this"));
		const submitted = transport.calls.find((call) => call.raw.includes("Subject: Own"));
		expect(forwarded?.raw.toLowerCase()).not.toContain("dkim-signature");
		expect(submitted?.raw.toLowerCase()).toContain("dkim-signature");
	});

	test("returns failures of forwarded mail to the original sender with a null sender and never bounces those", async () => {
		const outbound = service();
		const forwardedFrom = srs.forward("Friend@Outside.example", "example.com")!;
		transport.respond = (recipient) => (recipient === "gone@remote.example" ? "failed" : "delivered");
		await outbound.forwardRaw(
			sender.id,
			["gone@remote.example"],
			new TextEncoder().encode("From: Friend <friend@outside.example>\r\nTo: info@example.com\r\nSubject: Forwarded\r\n\r\nHello\r\n"),
			"<forwarded@outside.example>",
			new Date(),
			forwardedFrom,
		);
		await outbound.runOnce();
		await outbound.runOnce();

		expect(transport.calls.map((call) => [call.from, call.recipients])).toEqual([
			[forwardedFrom, ["gone@remote.example"]],
			["", ["Friend@outside.example"]],
		]);
		expect(transport.calls[1]!.raw).toContain("To: <Friend@outside.example>");
		expect(transport.calls[1]!.raw).toContain("<gone@remote.example>: 550 5.1.1 No such user");
		expect(await inbox(sender)).toEqual([]);

		transport.respond = () => "failed";
		await outbound.relayBounce(sender.id, "friend@outside.example", new TextEncoder().encode("From: x\r\n\r\nreport\r\n"));
		await outbound.runOnce();
		await outbound.runOnce();

		expect(transport.calls).toHaveLength(3);
		expect(await queue.messageIds()).toEqual([]);
		expect(await inbox(sender)).toEqual([]);
	});

	test("stores mail for hosted recipients directly and rejects unknown local mailboxes", async () => {
		const outbound = service();
		await outbound.submit(sender.id, {
			to: ["team@example.com", "nobody@example.com"],
			subject: "Internal note",
			text: "Stays on this server",
		});
		await outbound.runOnce();

		const delivered = await inbox(colleague);
		const [bounce] = await inbox(sender);
		expect(transport.calls).toHaveLength(0);
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toContain("Stays on this server");
		expect(delivered[0]).toContain("Return-Path: <info@example.com>");
		expect(bounce).toContain("<nobody@example.com>: Mailbox does not exist");
	});

	test("records delivery status and webhook events only for tracked messages", async () => {
		const events: Array<{ type: string; data: Record<string, unknown> }> = [];
		const tracking = new DeliveryTracking(new DeliveryTrackingRepository(database), {
			emit: async (_accountId, type, data) => {
				events.push({ type, data });
			},
		});
		const outbound = new OutboundMailService(queue, blobs, cipher, mailboxes, dkimKeys, transport, local, { serverName: "mail.example.com", srs, tracking });
		transport.respond = (recipient) => (recipient === "gone@remote.example" ? "failed" : recipient === "slow@remote.example" ? "retry" : "delivered");
		const trackingId = crypto.randomUUID();
		const start = new Date();

		const submission = await outbound.submit(
			sender.id,
			{ to: ["Friend@remote.example", "gone@remote.example", "slow@remote.example"], subject: "Tracked", text: "hello" },
			start,
			{ trackingId },
		);
		await outbound.submit(sender.id, { to: ["other@remote.example"], subject: "Not tracked", text: "hello" }, start);
		await outbound.runOnce(start);

		const tracked = await tracking.find(sender.id, trackingId);
		expect(tracked?.messageId).toBe(submission.messageId);
		expect(tracked?.recipients.map((recipient) => [recipient.email, recipient.status, recipient.attempts])).toEqual([
			["friend@remote.example", "delivered", 1],
			["gone@remote.example", "bounced", 1],
			["slow@remote.example", "deferred", 1],
		]);
		expect(overallStatus(tracked!)).toBe("deferred");
		expect(events.map((event) => [event.type, event.data.to]).sort()).toEqual([
			["email.bounced", "gone@remote.example"],
			["email.delivered", "friend@remote.example"],
			["email.delivery_delayed", "slow@remote.example"],
		]);
		expect(events.find((event) => event.type === "email.delivered")?.data).toMatchObject({ id: trackingId, messageId: submission.messageId });
		expect(events.find((event) => event.type === "email.bounced")?.data.detail).toContain("550 5.1.1");
		expect(await tracking.find(colleague.id, trackingId)).toBeNull();

		await outbound.runOnce(new Date(start.valueOf() + 6 * 60_000));
		expect(events).toHaveLength(3);
		expect((await tracking.find(sender.id, trackingId))?.recipients[2]?.attempts).toBe(2);

		transport.respond = () => "delivered";
		await outbound.runOnce(new Date(start.valueOf() + 30 * 60_000));
		expect(overallStatus((await tracking.find(sender.id, trackingId))!)).toBe("partially_delivered");
		expect(events.at(-1)?.type).toBe("email.delivered");
		expect((await database<Array<{ amount: number }>>`SELECT COUNT(*) AS amount FROM rabbitmail_tracked_messages`)[0]?.amount).toBe(1);

		await tracking.prune(new Date(start.valueOf() + 31 * 24 * 60 * 60 * 1000));
		expect(await tracking.find(sender.id, trackingId)).toBeNull();
	});

	function tracked() {
		const events: Array<{ type: string; data: Record<string, unknown> }> = [];
		const suppressions = new SuppressionRepository(database);
		const tracking = new DeliveryTracking(
			new DeliveryTrackingRepository(database),
			{
				emit: async (_accountId, type, data) => {
					events.push({ type, data });
				},
			},
			suppressions,
		);
		const outbound = new OutboundMailService(queue, blobs, cipher, mailboxes, dkimKeys, transport, local, { serverName: "mail.example.com", srs, tracking });
		const send = (to: string[], trackingId?: string) =>
			sendNativeMessage(sender, { to, subject: "News", text: "hello" }, { outboundMail: outbound, suppressions }, trackingId ? { trackingId } : {});
		return { events, suppressions, tracking, outbound, send };
	}

	function bounceReport(messageId: string, recipient: string, status = "5.1.1", reply = "550 5.1.1 No such user here"): Uint8Array {
		return new TextEncoder().encode(
			[
				"From: Mail Delivery Subsystem <mailer-daemon@mx.remote.example>",
				"To: info@example.com",
				"Subject: Undeliverable",
				'Content-Type: multipart/report; report-type=delivery-status; boundary="dsn"',
				"",
				"--dsn",
				"Content-Type: text/plain",
				"",
				"Delivery failed.",
				"--dsn",
				"Content-Type: message/delivery-status",
				"",
				"Reporting-MTA: dns; mx.remote.example",
				"",
				`Final-Recipient: rfc822; ${recipient}`,
				"Action: failed",
				`Status: ${status}`,
				`Diagnostic-Code: smtp; ${reply}`,
				"",
				"--dsn",
				"Content-Type: text/rfc822-headers",
				"",
				"From: info@example.com",
				`Message-ID: ${messageId}`,
				"",
				"--dsn--",
				"",
			].join("\r\n"),
		);
	}

	function complaintReport(messageId: string, recipient?: string): Uint8Array {
		return new TextEncoder().encode(
			[
				"From: feedback@provider.example",
				"To: info@example.com",
				"Subject: Complaint",
				'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
				"",
				"--arf",
				"Content-Type: message/feedback-report",
				"",
				"Feedback-Type: abuse",
				"Version: 1",
				...(recipient ? [`Original-Rcpt-To: ${recipient}`] : []),
				"",
				"--arf",
				"Content-Type: message/rfc822",
				"",
				"From: info@example.com",
				`Message-ID: ${messageId}`,
				"",
				"hello",
				"--arf--",
				"",
			].join("\r\n"),
		);
	}

	test("stops sending API mail to an address whose mailbox does not exist", async () => {
		const { events, suppressions, tracking, outbound, send } = tracked();
		transport.respond = (recipient) => (recipient.toLowerCase() === "gone@remote.example" ? "failed" : "delivered");
		const first = crypto.randomUUID();

		expect(await send(["Gone@remote.example", "friend@remote.example"], first)).toMatchObject({ ok: true, result: { rejected: [] } });
		await outbound.runOnce();
		expect((await suppressions.list(sender.id)).suppressions).toMatchObject([
			{ email: "gone@remote.example", reason: "bounce", detail: "550 5.1.1 No such user" },
		]);
		expect((await suppressions.list(colleague.id)).total).toBe(0);

		transport.calls.length = 0;
		events.length = 0;
		const second = crypto.randomUUID();
		const outcome = await send(["gone@remote.example", "friend@remote.example"], second);
		expect(outcome).toMatchObject({ ok: true, result: { accepted: ["friend@remote.example"], rejected: ["gone@remote.example"] } });
		expect(events.map((event) => [event.type, event.data.to])).toEqual([["email.suppressed", "gone@remote.example"]]);
		expect(String(events[0]?.data.detail)).toContain("its mailbox does not exist");
		await outbound.runOnce();
		expect(transport.calls.map((call) => call.recipients)).toEqual([["friend@remote.example"]]);
		expect(transport.calls[0]?.raw).toContain("To: gone@remote.example, friend@remote.example");

		const status = await tracking.find(sender.id, second);
		expect(status?.recipients.map((recipient) => [recipient.email, recipient.status])).toEqual([
			["friend@remote.example", "delivered"],
			["gone@remote.example", "suppressed"],
		]);
		expect(overallStatus(status!)).toBe("partially_delivered");

		expect(await send(["gone@remote.example"], crypto.randomUUID())).toEqual({
			ok: false,
			status: 422,
			error: "gone@remote.example is on the suppression list of this mailbox",
		});
		expect(await send(["gone@remote.example", "GONE@remote.example"], crypto.randomUUID())).toMatchObject({ ok: false, status: 422 });

		transport.calls.length = 0;
		expect(await send(["gone@remote.example"])).toMatchObject({ ok: true, result: { accepted: ["gone@remote.example"] } });
		await outbound.runOnce();
		expect(transport.calls.map((call) => call.recipients)).toEqual([["gone@remote.example"]]);

		expect(await suppressions.remove(sender.id, "GONE@remote.example")).toBe(true);
		expect(await send(["gone@remote.example"], crypto.randomUUID())).toMatchObject({ ok: true, result: { rejected: [] } });
	});

	test("keeps sending to addresses that were refused for another reason", async () => {
		const { suppressions, outbound, send } = tracked();
		const details: Record<string, string> = {
			"full@remote.example": "552 5.2.2 Mailbox is full",
			"policy@remote.example": "550 5.7.1 Message refused as spam",
		};
		transport.deliver = async (_from, _domain, recipients) =>
			recipients.map((recipient) => ({ recipient, status: "failed" as const, detail: details[recipient] ?? "550 refused" }));

		await send(Object.keys(details), crypto.randomUUID());
		await outbound.runOnce();
		const id = (await queue.messageIds())[0];
		expect(id).toBeUndefined();
		expect((await suppressions.list(sender.id)).total).toBe(0);

		const removed = crypto.randomUUID();
		transport.deliver = async (_from, _domain, recipients) => recipients.map((recipient) => ({ recipient, status: "retry" as const, detail: "451 try later" }));
		await send(["slow@remote.example"], removed);
		await outbound.runOnce();
		expect(await outbound.remove({ domain: "remote.example" })).toBe(1);
		expect((await suppressions.list(sender.id)).total).toBe(0);
	});

	test("signs the feedback loop header that API mail carries", async () => {
		const { outbound } = tracked();
		const published = await dkimKeys.ensure(domainId);
		const plain = await outbound.submit(sender.id, { to: ["friend@remote.example"], subject: "Plain", text: "hello" });
		const api = await outbound.submit(
			sender.id,
			{
				to: ["friend@remote.example"],
				subject: "API",
				text: "hello",
				headers: { "X-CSA-Complaints": "csa-complaints@eco.de", "Feedback-ID": "news:shop", "List-Help": "<https://example.com/help>", "X-Campaign": "7" },
			},
			new Date(),
			{ trackingId: crypto.randomUUID() },
		);
		const own = await outbound.submit(
			sender.id,
			{ to: ["friend@remote.example"], subject: "Own", text: "hello", headers: { "cfbl-address": "fbl@example.com; report=arf" } },
			new Date(),
			{ trackingId: crypto.randomUUID() },
		);
		const raw = api.raw.toString("latin1");
		const signed = /\bh=([^;]+);/u.exec(raw.slice(0, raw.indexOf("\r\n\r\n")).replace(/\r\n[ \t]+/gu, ""))?.[1]?.toLowerCase() ?? "";

		expect(plain.raw.toString("latin1")).not.toContain("CFBL-Address");
		expect(raw).toContain("\r\nCFBL-Address: info@example.com; report=arf\r\n");
		expect(raw).toContain("\r\nX-CSA-Complaints: csa-complaints@eco.de\r\n");
		expect(signed.split(":")).toEqual(expect.arrayContaining(["cfbl-address", "x-csa-complaints", "feedback-id", "list-help", "from", "to", "date"]));
		expect(signed.split(":")).not.toContain("x-campaign");
		expect(verifyDkim(raw, published.publicKey).domain).toBe("example.com");
		expect(() => verifyDkim(raw.replace("csa-complaints@eco.de", "other@eco.de"), published.publicKey)).toThrow();
		expect(own.raw.toString("latin1").match(/^cfbl-address:/gimu)).toHaveLength(1);
		expect(own.raw.toString("latin1")).toContain("fbl@example.com; report=arf");
	});

	test("follows mail after it was accepted through bounce and complaint reports", async () => {
		const { events, suppressions, tracking, outbound, send } = tracked();
		const reader = new MailReportReader(tracking);
		const remote = new RemoteMailbox();
		const inbound = new LocalInbound(remote);
		inbound.useMailReports(reader);
		const envelope = { sender: "", recipients: ["info@example.com"], remoteAddress: "192.0.2.10", helo: "mx.remote.example", secure: true };
		const trackingId = crypto.randomUUID();
		const outcome = await send(["old@remote.example", "reader@remote.example", "full@remote.example", "happy@remote.example"], trackingId);
		const messageId = outcome.ok ? outcome.result.messageId : "";
		await outbound.runOnce();
		events.length = 0;

		expect(await reader.read(bounceReport("<unknown@example.com>", "old@remote.example"))).toBe(0);
		expect(await reader.read(bounceReport(messageId, "stranger@remote.example"))).toBe(0);
		expect(events).toEqual([]);

		expect(await inbound.receive(envelope, bounceReport(messageId, "old@remote.example"))).toMatchObject({ code: 250 });
		expect(remote.received).toHaveLength(1);
		expect(await reader.read(bounceReport(messageId, "old@remote.example"))).toBe(0);
		expect(await reader.read(bounceReport(messageId, "full@remote.example", "5.2.2", "552 5.2.2 Mailbox is full"))).toBe(1);
		expect(await reader.read(complaintReport(messageId, "reader@remote.example"))).toBe(1);
		expect(await reader.read(complaintReport(messageId, "reader@remote.example"))).toBe(0);
		expect(await reader.read(complaintReport(messageId))).toBe(0);

		expect(events.map((event) => [event.type, event.data.to])).toEqual([
			["email.bounced", "old@remote.example"],
			["email.bounced", "full@remote.example"],
			["email.complained", "reader@remote.example"],
		]);
		expect(events[0]?.data).toMatchObject({ id: trackingId, messageId, detail: "550 5.1.1 No such user here" });
		expect((await tracking.find(sender.id, trackingId))?.recipients.map((recipient) => [recipient.email, recipient.status])).toEqual([
			["full@remote.example", "bounced"],
			["happy@remote.example", "delivered"],
			["old@remote.example", "bounced"],
			["reader@remote.example", "complained"],
		]);
		expect(
			(await suppressions.list(sender.id)).suppressions.map((entry) => [entry.email, entry.reason]).sort(([left], [right]) => left!.localeCompare(right!)),
		).toEqual([
			["old@remote.example", "bounce"],
			["reader@remote.example", "complaint"],
		]);
		expect(await tracking.reputation(sender.id)).toEqual({
			days: 7,
			sent: 4,
			delivered: 2,
			bounced: 2,
			hardBounced: 1,
			complained: 1,
			suppressed: 0,
			hardBounceRate: 0.25,
			complaintRate: 0.5,
			hardBounceRateLimit: 0.01,
			complaintRateLimit: 0.003,
		});
		expect(await tracking.senders()).toEqual([sender.id]);

		const single = crypto.randomUUID();
		const alone = await send(["alias@remote.example"], single);
		await outbound.runOnce();
		expect(await reader.read(complaintReport(alone.ok ? alone.result.messageId : ""))).toBe(1);
		expect(await reader.read(bounceReport(alone.ok ? alone.result.messageId : "", "forwarded@elsewhere.example"))).toBe(0);
		expect((await suppressions.among(sender.id, ["alias@remote.example"]))[0]?.reason).toBe("complaint");
	});

	test("lets an administrator list, retry and remove queued mail", async () => {
		const tracking = new DeliveryTracking(new DeliveryTrackingRepository(database), { emit: async () => undefined });
		const outbound = new OutboundMailService(queue, blobs, cipher, mailboxes, dkimKeys, transport, local, { serverName: "mail.example.com", srs, tracking });
		const removedEvents: Array<Record<string, unknown>> = [];
		const stop = onMailLog((event, fields) => {
			if (event === "outbound.removed") removedEvents.push({ ...fields });
		});
		transport.respond = () => "retry";
		const start = new Date();
		const trackingId = crypto.randomUUID();

		try {
			await outbound.submit(sender.id, { to: ["a@slow.example", "B@Slow.example", "c@other.example"], subject: "First", text: "one" }, start, { trackingId });
			await outbound.submit(sender.id, { to: ["d@slow.example"], subject: "Second", text: "two" }, new Date(start.valueOf() + 1000));
			await outbound.runOnce(new Date(start.valueOf() + 2000));

			const listed = await outbound.queue("", 100);
			expect(
				listed.entries
					.map((entry) => entry.recipient)
					.slice(0, 3)
					.sort(),
			).toEqual(["B@Slow.example", "a@slow.example", "c@other.example"]);
			expect(listed.entries[3]?.recipient).toBe("d@slow.example");
			expect(listed.entries.every((entry) => entry.attempts === 1 && !entry.sending && entry.lastError.includes("550"))).toBe(true);
			expect(listed.entries[3]?.sender).toBe("info@example.com");
			expect(listed.summary).toMatchObject({ recipients: 4, messages: 2, oldestAt: start.toISOString() });
			expect(listed.summary.destinations.map((destination) => [destination.domain, destination.recipients])).toEqual([
				["slow.example", 3],
				["other.example", 1],
			]);
			expect((await outbound.queue("OTHER.example", 100)).entries.map((entry) => entry.recipient)).toEqual(["c@other.example"]);
			expect((await outbound.queue("100%", 100)).entries).toEqual([]);

			transport.respond = () => "delivered";
			const other = listed.entries.find((entry) => entry.recipient === "c@other.example")!;
			expect(await outbound.retry({ ids: [other.id] })).toBe(1);
			await outbound.runOnce();
			expect(transport.calls.at(-1)?.recipients).toEqual(["c@other.example"]);
			expect(await queue.pendingRecipients()).toBe(3);

			const first = listed.entries.find((entry) => entry.recipient === "a@slow.example")!;
			expect(await outbound.remove({ ids: [first.id] })).toBe(1);
			expect(await queue.messageIds()).toHaveLength(2);
			expect(await outbound.remove({ domain: "SLOW.example" })).toBe(2);
			expect(await queue.pendingRecipients()).toBe(0);
			expect(await queue.messageIds()).toEqual([]);
			for (const messageId of new Set(listed.entries.map((entry) => entry.messageId))) {
				expect(await blobs.exists(`outbound/m-${messageId}.bin`)).toBe(false);
			}
			expect(await inbox(sender)).toEqual([]);
			expect(removedEvents.map((event) => (event.to as string[])[0]).sort()).toEqual(["B@Slow.example", "a@slow.example", "d@slow.example"]);
			expect(removedEvents[0]?.detail).toBe(QUEUE_REMOVED_DETAIL);
			expect((await tracking.find(sender.id, trackingId))?.recipients.map((recipient) => [recipient.email, recipient.status]).sort()).toEqual([
				["a@slow.example", "bounced"],
				["b@slow.example", "bounced"],
				["c@other.example", "delivered"],
			]);
			expect(await outbound.retry({ all: true })).toBe(0);
			expect(await outbound.remove({ ids: [first.id] })).toBe(0);
		} finally {
			stop();
		}
	});

	test("retrying everything skips deliveries that are being sent right now", async () => {
		const outbound = service();
		transport.respond = () => "retry";
		const start = new Date();
		await outbound.submit(sender.id, { to: ["a@slow.example", "b@slow.example"], subject: "Retry", text: "x" }, start);
		await outbound.runOnce(start);
		const [leased] = await queue.claimDue(1, 60_000, new Date(start.valueOf() + 10 * 60_000));
		expect(leased).toBeDefined();
		expect((await outbound.queue("", 10, new Date(start.valueOf() + 10 * 60_000))).entries.filter((entry) => entry.sending)).toHaveLength(1);
		expect(await queue.retry({ all: true }, start)).toBe(1);
		expect(await queue.retry({ domain: "slow.example" }, start)).toBe(0);
	});

	test("removing leaves deliveries that are being sent right now and counts each one once", async () => {
		const outbound = service();
		transport.respond = () => "retry";
		const start = new Date();
		await outbound.submit(sender.id, { to: ["a@slow.example", "b@slow.example", "c@slow.example"], subject: "Remove", text: "x" }, start);
		await outbound.runOnce(start);
		const later = new Date(start.valueOf() + 10 * 60_000);
		const [leased] = await queue.claimDue(1, 60_000, later);
		expect(leased).toBeDefined();
		const waiting = (await outbound.queue("", 10, later)).entries.filter((entry) => !entry.sending);
		expect(waiting).toHaveLength(2);

		expect(await outbound.remove({ ids: [leased!.id] }, later)).toBe(0);
		expect(await outbound.remove({ ids: [waiting[0]!.id, waiting[0]!.id] }, later)).toBe(1);
		expect(await outbound.remove({ domain: "slow.example" }, later)).toBe(1);
		expect((await outbound.queue("", 10, later)).entries.map((entry) => entry.id)).toEqual([leased!.id]);
	});

	test("refuses accounts that cannot send for a verified hosted domain", async () => {
		const outsider = await new AccountRepository(database).create({
			email: "person@unhosted.example",
			authenticationPassword: "outbound mailbox authentication password",
			vaultRegistration: vault.registration,
		});
		const outbound = service();

		expect(await outbound.senderFor(outsider.id)).toBeNull();
		expect(await outbound.senderFor(sender.id)).toEqual({
			id: sender.id,
			email: "info@example.com",
		});
		await expect(
			outbound.submit(outsider.id, {
				to: ["friend@remote.example"],
				subject: "No domain",
				text: "hello",
			}),
		).rejects.toBeInstanceOf(NativeSenderUnavailableError);

		await database`
      UPDATE rabbitmail_account_status SET enabled = 0 WHERE account_id = ${sender.id}
    `;
		expect(await outbound.senderFor(sender.id)).toBeNull();
	});

	test("does not let two workers claim the same delivery", async () => {
		await service().submit(sender.id, {
			to: ["friend@remote.example"],
			subject: "Once",
			text: "hello",
		});
		const first = await queue.claimDue(10, 60_000);
		const second = await queue.claimDue(10, 60_000);
		const afterLease = await queue.claimDue(10, 60_000, new Date(Date.now() + 120_000));

		expect(first).toHaveLength(1);
		expect(second).toHaveLength(0);
		expect(afterLease).toHaveLength(1);

		await queue.markDelivered(first[0]!);
		expect(await queue.pendingRecipients()).toBe(1);
		await queue.markDelivered(afterLease[0]!);
		expect(await queue.pendingRecipients()).toBe(0);
	});

	describe("SMTP transport", () => {
		async function remoteServer(withTls: boolean) {
			const mailbox = new RemoteMailbox();
			const tls = withTls
				? {
						cert: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text(),
						key: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text(),
					}
				: undefined;
			const listener = startSmtpListener(new LocalInbound(mailbox), {
				hostname: "127.0.0.1",
				port: 0,
				serverName: "mx.remote.example",
				maxMessageBytes: 1024 * 1024,
				maxRecipients: 10,
				...(tls && { tls: () => tls }),
			});
			return { mailbox, listener };
		}

		function smtp(port: number, allowPrivateHosts = true) {
			return new SmtpOutboundTransport({
				heloName: "mail.example.com",
				allowPrivateHosts,
				connectionTimeoutMs: 3000,
				socketTimeoutMs: 3000,
				mtaSts: false,
				resolver: {
					async resolve(domain) {
						if (domain === "void.example") {
							throw new PermanentRoutingError("void.example does not accept mail");
						}

						return [{ host: "127.0.0.1", port }];
					},
				},
			});
		}

		async function enforced(port: number, options: { mx?: string; trusted?: boolean } = {}) {
			const certificate = await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text();
			return new SmtpOutboundTransport({
				heloName: "mail.example.com",
				allowPrivateHosts: true,
				connectionTimeoutMs: 3000,
				socketTimeoutMs: 3000,
				...(options.trusted !== false && { trustedCertificates: [certificate] }),
				resolveHost: async (host) => ({ address: "127.0.0.1", servername: host }),
				resolver: { resolve: async () => [{ host: options.mx ?? "mail.example.test", port }] },
				mtaSts: new MtaStsResolver({
					lookupRecord: async () => "policy1",
					fetchPolicy: async () => "version: STSv1\nmode: enforce\nmx: mail.example.test\nmax_age: 86400\n",
				}),
			});
		}

		const plainMessage = new TextEncoder().encode("Subject: Policy\r\n\r\nhello\r\n");

		test("delivers over verified TLS when the recipient enforces MTA-STS", async () => {
			const remote = await remoteServer(true);

			try {
				const results = await (await enforced(remote.listener.port)).deliver("info@example.com", "remote.example", ["friend@remote.example"], plainMessage);

				expect(results[0]?.status).toBe("delivered");
				expect(remote.mailbox.received[0]?.envelope.secure).toBe(true);
			} finally {
				remote.listener.stop(true);
			}
		});

		test("never falls back to plain text or an unverified certificate under MTA-STS", async () => {
			const plain = await remoteServer(false);
			const untrusted = await remoteServer(true);

			try {
				const withoutTls = await (await enforced(plain.listener.port)).deliver("info@example.com", "remote.example", ["friend@remote.example"], plainMessage);
				const badCertificate = await (
					await enforced(untrusted.listener.port, { trusted: false })
				).deliver("info@example.com", "remote.example", ["friend@remote.example"], plainMessage);
				const otherHost = await (
					await enforced(untrusted.listener.port, { mx: "attacker.example.net" })
				).deliver("info@example.com", "remote.example", ["friend@remote.example"], plainMessage);

				expect(withoutTls[0]).toMatchObject({ status: "retry" });
				expect(withoutTls[0]?.detail).toContain("MTA-STS");
				expect(badCertificate[0]).toMatchObject({ status: "retry" });
				expect(badCertificate[0]?.detail).toContain("MTA-STS");
				expect(otherHost[0]).toMatchObject({ status: "retry", detail: "No mail server of remote.example matches its MTA-STS policy" });
				expect(plain.mailbox.received).toHaveLength(0);
				expect(untrusted.mailbox.received).toHaveLength(0);
			} finally {
				plain.listener.stop(true);
				untrusted.listener.stop(true);
			}
		});

		test("returns mail instead of sending it unencrypted when TLS is required", async () => {
			const plain = await remoteServer(false);
			const secure = await remoteServer(true);

			try {
				const fallback = await smtp(plain.listener.port).deliver("info@example.com", "remote.example", ["friend@remote.example"], plainMessage);
				expect(fallback[0]?.status).toBe("delivered");
				expect(plain.mailbox.received[0]?.envelope.secure).toBe(false);

				const refused = await smtp(plain.listener.port).deliver("info@example.com", "remote.example", ["friend@remote.example"], plainMessage, {
					requireTls: true,
				});
				expect(refused).toEqual([
					{
						recipient: "friend@remote.example",
						status: "retry",
						detail: "127.0.0.1: TLS is required for outgoing mail, 454 4.7.0 TLS is not available",
					},
				]);
				expect(plain.mailbox.received).toHaveLength(1);

				const commands: string[] = [];
				const legacy = Bun.listen({
					hostname: "127.0.0.1",
					port: 0,
					socket: {
						open(socket) {
							socket.write("220 old.remote.example ESMTP\r\n");
						},
						data(socket, data) {
							for (const line of data.toString("latin1").split("\r\n").filter(Boolean)) {
								const command = line.split(" ")[0]?.toUpperCase() ?? "";
								commands.push(command);
								socket.write(
									command === "EHLO"
										? "250-old.remote.example\r\n250 SIZE 1000000\r\n"
										: command === "QUIT"
											? "221 Bye\r\n"
											: "502 5.5.1 Command not implemented\r\n",
								);
							}
						},
					},
				});

				try {
					expect(await smtp(legacy.port).deliver("info@example.com", "remote.example", ["friend@remote.example"], plainMessage, { requireTls: true })).toEqual([
						{
							recipient: "friend@remote.example",
							status: "failed",
							detail: "remote.example does not accept encrypted connections, and this server sends mail only over TLS",
						},
					]);
					expect(commands).not.toContain("MAIL");
					expect(commands).not.toContain("DATA");
				} finally {
					legacy.stop(true);
				}

				const encrypted = await smtp(secure.listener.port).deliver("info@example.com", "remote.example", ["friend@remote.example"], plainMessage, {
					requireTls: true,
				});
				expect(encrypted[0]?.status).toBe("delivered");
				expect(secure.mailbox.received[0]?.envelope.secure).toBe(true);
			} finally {
				plain.listener.stop(true);
				secure.listener.stop(true);
			}
		});

		test("asks the transport for TLS only while the setting is on", async () => {
			const seen: Array<boolean | undefined> = [];
			let required = false;
			const outbound = new OutboundMailService(
				queue,
				blobs,
				cipher,
				mailboxes,
				dkimKeys,
				{
					deliver: async (_from, _domain, recipients, _raw, options) => {
						seen.push(options?.requireTls);
						return recipients.map((recipient) => ({ recipient, status: "delivered" as const, detail: "Accepted" }));
					},
				},
				local,
				{ serverName: "mail.example.com", srs, requireTls: () => required },
			);

			await outbound.submit(sender.id, { to: ["friend@remote.example"], subject: "One", text: "hello" });
			await outbound.runOnce();
			required = true;
			await outbound.submit(sender.id, { to: ["friend@remote.example"], subject: "Two", text: "hello" });
			await outbound.runOnce();

			expect(seen).toEqual([undefined, true]);
		});

		test("delivers a signed message to a remote server over STARTTLS", async () => {
			const remote = await remoteServer(true);

			try {
				const outbound = service(smtp(remote.listener.port));
				await outbound.submit(sender.id, {
					to: ["friend@remote.example", "missing@remote.example"],
					subject: "Across the wire",
					text: "Dot handling:\n.single\n..double\n",
				});
				await outbound.runOnce();

				const [received] = remote.mailbox.received;
				const published = await dkimKeys.ensure(domainId);
				expect(remote.mailbox.received).toHaveLength(1);
				expect(received!.envelope).toMatchObject({
					sender: "info@example.com",
					recipients: ["friend@remote.example"],
					helo: "mail.example.com",
					secure: true,
				});
				expect(verifyDkim(received!.raw, published.publicKey).domain).toBe("example.com");
				expect(await queue.messageIds()).toEqual([]);
				expect((await inbox(sender))[0]).toContain("<missing@remote.example>: 550 5.1.1");
			} finally {
				remote.listener.stop(true);
			}
		});

		test("falls back to plain delivery when the remote server has no TLS", async () => {
			const remote = await remoteServer(false);

			try {
				const results = await smtp(remote.listener.port).deliver(
					"info@example.com",
					"remote.example",
					["friend@remote.example"],
					new TextEncoder().encode("Subject: Plain\r\n\r\nhello\r\n"),
				);

				expect(results).toEqual([
					{
						recipient: "friend@remote.example",
						status: "delivered",
						detail: "Accepted",
					},
				]);
				expect(remote.mailbox.received[0]?.envelope.secure).toBe(false);
			} finally {
				remote.listener.stop(true);
			}
		});

		test("classifies unreachable, blocked and non-existent destinations", async () => {
			const remote = await remoteServer(false);
			const port = remote.listener.port;
			remote.listener.stop(true);
			const raw = new TextEncoder().encode("Subject: Test\r\n\r\nhello\r\n");

			const unreachable = await smtp(port).deliver("info@example.com", "remote.example", ["friend@remote.example"], raw);
			const blocked = await smtp(port, false).deliver("info@example.com", "remote.example", ["friend@remote.example"], raw);
			const missing = await smtp(port).deliver("info@example.com", "void.example", ["friend@void.example"], raw);

			expect(unreachable[0]?.status).toBe("retry");
			expect(blocked[0]?.status).toBe("failed");
			expect(blocked[0]?.detail).toContain("not a public mail server");
			expect(missing[0]).toEqual({
				recipient: "friend@void.example",
				status: "failed",
				detail: "void.example does not accept mail",
			});
		});
	});
});
