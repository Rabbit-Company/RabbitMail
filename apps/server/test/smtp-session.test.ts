import { LocalInbound } from "../src/mail/local-inbound.ts";
import { describe, expect, test } from "bun:test";
import { InboundRateLimiter, SmtpSession } from "@rabbitmail/smtp";
import type { InboundDeliveryResult, InboundEnvelope, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

class TestDelivery implements InboundMailDelivery {
	envelope: InboundEnvelope | null = null;
	raw = new Uint8Array();
	result: InboundDeliveryResult = {
		id: "delivery-id",
		recipients: [{ email: "info@example.com", delivered: true }],
	};

	async acceptsRecipient(email: string): Promise<boolean> {
		return email === "info@example.com";
	}

	async deliver(envelope: InboundEnvelope, raw: Uint8Array): Promise<InboundDeliveryResult> {
		this.envelope = envelope;
		this.raw = Uint8Array.from(raw);
		return this.result;
	}
}

function harness(maxMessageBytes = 1024, tlsAvailable = false) {
	const delivery = new TestDelivery();
	const replies: string[] = [];
	let closed = false;
	let tlsStarts = 0;
	const session = new SmtpSession(
		new LocalInbound(delivery),
		{
			write: (value) => replies.push(value),
			close: () => {
				closed = true;
			},
			startTls: () => {
				tlsStarts += 1;
			},
		},
		{
			hostname: "mail.example.com",
			maxMessageBytes,
			maxRecipients: 3,
			remoteAddress: "203.0.113.30",
			tlsAvailable,
		},
	);
	session.start();
	return { session, delivery, replies, closed: () => closed, tlsStarts: () => tlsStarts };
}

describe("inbound SMTP session", () => {
	test("accepts a hosted recipient and unescapes DATA dots", async () => {
		const value = harness();

		await value.session.receive(
			new TextEncoder().encode(
				"EHLO mx.sender.example\r\n" +
					"MAIL FROM:<sender@outside.example> SIZE=120\r\n" +
					"RCPT TO:<info@example.com>\r\n" +
					"DATA\r\n" +
					"From: sender@outside.example\r\n" +
					"Subject: Test\r\n" +
					"\r\n" +
					"..leading dot\r\n" +
					".\r\n",
			),
		);

		expect(value.replies[0]).toBe("220 mail.example.com ESMTP RabbitMail\r\n");
		expect(value.replies).toContain("250 2.1.5 Recipient accepted\r\n");
		expect(value.replies).toContain("354 End data with <CRLF>.<CRLF>\r\n");
		expect(value.replies.at(-1)).toBe("250 2.0.0 Queued as delivery-id\r\n");
		expect(value.delivery.envelope).toEqual({
			sender: "sender@outside.example",
			recipients: ["info@example.com"],
			remoteAddress: "203.0.113.30",
			helo: "mx.sender.example",
			secure: false,
		});
		expect(new TextDecoder().decode(value.delivery.raw)).toContain("\r\n.leading dot\r\n");
	});

	test("defers a repeated message before DATA without closing the connection", async () => {
		const delivery = new TestDelivery();
		const replies: string[] = [];
		let deliveries = 0;
		const originalDeliver = delivery.deliver.bind(delivery);
		delivery.deliver = async (envelope, raw) => {
			deliveries += 1;
			return originalDeliver(envelope, raw);
		};
		const session = new SmtpSession(
			new LocalInbound(delivery),
			{ write: (value) => replies.push(value), close: () => undefined },
			{
				hostname: "mail.example.com",
				maxMessageBytes: 1024,
				maxRecipients: 3,
				remoteAddress: "203.0.113.30",
				rateLimit: new InboundRateLimiter({ messagesPerIpPerMinute: 1, messagesPerRecipientPerMinute: 1 }),
			},
		);
		session.start();
		await session.receive(
			new TextEncoder().encode(
				"EHLO mx.sender.example\r\nMAIL FROM:<sender@outside.example>\r\nRCPT TO:<info@example.com>\r\nDATA\r\nSubject: First\r\n\r\nbody\r\n.\r\n",
			),
		);
		expect(replies.at(-1)).toBe("250 2.0.0 Queued as delivery-id\r\n");
		await session.receive(new TextEncoder().encode("MAIL FROM:<sender@outside.example>\r\nRCPT TO:<info@example.com>\r\nDATA\r\nNOOP\r\n"));
		expect(replies).toContain("451 4.7.1 Receiving rate limit reached, retry later\r\n");
		expect(replies.at(-1)).toBe("250 2.0.0 OK\r\n");
		expect(deliveries).toBe(1);
	});

	test("rejects relaying and invalid command order", async () => {
		const value = harness();

		await value.session.receive(
			new TextEncoder().encode(
				"MAIL FROM:<sender@outside.example>\r\n" +
					"EHLO mx.sender.example\r\n" +
					"RCPT TO:<info@example.com>\r\n" +
					"MAIL FROM:<sender@outside.example>\r\n" +
					"RCPT TO:<elsewhere@other.example>\r\n" +
					"DATA\r\n",
			),
		);

		expect(value.replies).toContain("503 5.5.1 Send HELO or EHLO first\r\n");
		expect(value.replies).toContain("503 5.5.1 Send MAIL FROM first\r\n");
		expect(value.replies).toContain("550 5.1.1 Mailbox unavailable\r\n");
		expect(value.replies.at(-1)).toBe("503 5.5.1 Send MAIL FROM and RCPT TO first\r\n");
		expect(value.delivery.envelope).toBeNull();
	});

	test("discards oversized messages until the DATA terminator", async () => {
		const value = harness(40);

		await value.session.receive(
			new TextEncoder().encode(
				"EHLO mx.sender.example\r\n" +
					"MAIL FROM:<sender@outside.example>\r\n" +
					"RCPT TO:<info@example.com>\r\n" +
					"DATA\r\n" +
					"Subject: Message larger than the configured inbound limit\r\n" +
					"\r\n" +
					"body\r\n" +
					".\r\n" +
					"NOOP\r\n",
			),
		);

		expect(value.replies).toContain("552 5.3.4 Message size exceeds fixed limit\r\n");
		expect(value.replies.at(-1)).toBe("250 2.0.0 OK\r\n");
		expect(value.delivery.envelope).toBeNull();
	});

	test("maps mailbox quota failures to a permanent SMTP response", async () => {
		const value = harness();
		value.delivery.result = {
			id: "delivery-id",
			recipients: [
				{
					email: "info@example.com",
					delivered: false,
					reason: "storage-limit",
				},
			],
		};

		await value.session.receive(
			new TextEncoder().encode(
				"HELO mx.sender.example\r\n" +
					"MAIL FROM:<>\r\n" +
					"RCPT TO:<info@example.com>\r\n" +
					"DATA\r\n" +
					"Subject: Delivery status\r\n" +
					"\r\n" +
					"bounce\r\n" +
					".\r\n",
			),
		);

		expect(value.replies.at(-1)).toBe("552 5.2.2 Mailbox storage limit reached\r\n");
	});

	test("upgrades with STARTTLS and discards plaintext pipelined after it", async () => {
		const value = harness(1024, true);

		await value.session.receive(new TextEncoder().encode("EHLO mx.sender.example\r\n" + "STARTTLS\r\n" + "MAIL FROM:<injected@outside.example>\r\n"));

		expect(value.replies).toContain("250-STARTTLS\r\n");
		expect(value.replies.at(-1)).toBe("220 2.0.0 Ready to start TLS\r\n");
		expect(value.tlsStarts()).toBe(1);

		await value.session.receive(new TextEncoder().encode("MAIL FROM:<sender@outside.example>\r\n"));
		expect(value.replies.at(-1)).toBe("503 5.5.1 Send HELO or EHLO first\r\n");

		const before = value.replies.length;
		await value.session.receive(
			new TextEncoder().encode(
				"EHLO mx.sender.example\r\n" +
					"STARTTLS\r\n" +
					"MAIL FROM:<sender@outside.example>\r\n" +
					"RCPT TO:<info@example.com>\r\n" +
					"DATA\r\n" +
					"Subject: Secure\r\n" +
					"\r\n" +
					"body\r\n" +
					".\r\n",
			),
		);

		expect(value.replies.slice(before)).not.toContain("250-STARTTLS\r\n");
		expect(value.replies).toContain("503 5.5.1 TLS is already active\r\n");
		expect(value.tlsStarts()).toBe(1);
		expect(value.delivery.envelope?.secure).toBe(true);
	});

	test("does not offer STARTTLS without a certificate", async () => {
		const value = harness();

		await value.session.receive(new TextEncoder().encode("EHLO mx.sender.example\r\nSTARTTLS\r\n"));

		expect(value.replies).not.toContain("250-STARTTLS\r\n");
		expect(value.replies.at(-1)).toBe("454 4.7.0 TLS is not available\r\n");
		expect(value.tlsStarts()).toBe(0);
	});

	test("refuses bare line endings so a second message cannot be smuggled in", async () => {
		for (const terminator of ["\n.\n", "\n.\r\n", "\r\n.\n", "\r.\r\n", "\r.\r"]) {
			const value = harness();

			await value.session.receive(
				new TextEncoder().encode(
					"EHLO mx.sender.example\r\n" +
						"MAIL FROM:<sender@outside.example>\r\n" +
						"RCPT TO:<info@example.com>\r\n" +
						"DATA\r\n" +
						"Subject: Outer\r\n" +
						"\r\n" +
						"outer body" +
						terminator +
						"MAIL FROM:<forged@trusted.example>\r\n" +
						"RCPT TO:<info@example.com>\r\n" +
						"DATA\r\n" +
						"Subject: Smuggled\r\n" +
						"\r\n" +
						"smuggled body\r\n" +
						".\r\n",
				),
			);

			const smuggled =
				new TextDecoder().decode(value.delivery.raw).includes("Subject: Smuggled") && value.delivery.envelope?.sender === "forged@trusted.example";
			expect(smuggled).toBe(false);

			if (terminator !== "\r.\r") {
				expect(value.replies).toContain("521 5.5.2 Lines must end with CRLF\r\n");
				expect(value.closed()).toBe(true);
				expect(value.delivery.envelope).toBeNull();
			}
		}

		const command = harness();
		await command.session.receive(new TextEncoder().encode("EHLO mx.sender.example\nNOOP\r\n"));
		expect(command.replies.at(-1)).toBe("521 5.5.2 Lines must end with CRLF\r\n");
		expect(command.closed()).toBe(true);
	});

	test("removes dot stuffing from every line that starts with a dot", async () => {
		const value = harness();

		await value.session.receive(
			new TextEncoder().encode(
				"EHLO mx.sender.example\r\n" +
					"MAIL FROM:<sender@outside.example>\r\n" +
					"RCPT TO:<info@example.com>\r\n" +
					"DATA\r\n" +
					"..two dots\r\n" +
					".one dot\r\n" +
					"...\r\n" +
					".\r\n",
			),
		);

		expect(new TextDecoder().decode(value.delivery.raw)).toBe(".two dots\r\none dot\r\n..\r\n");
	});
});
