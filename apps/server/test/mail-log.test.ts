import { LocalInbound } from "../src/mail/local-inbound.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { setMailLogSink } from "@rabbitmail/smtp";
import { SmtpSession } from "@rabbitmail/smtp";
import type { InboundDeliveryResult, InboundEnvelope, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

describe("mail log", () => {
	afterEach(() => {
		setMailLogSink(null);
	});

	test("records accepted, refused and filtered mail without message content", async () => {
		const lines: string[] = [];
		setMailLogSink((line) => lines.push(line));
		const delivery: InboundMailDelivery = {
			acceptsRecipient: async (email) => email === "info@example.com",
			async deliver(envelope: InboundEnvelope): Promise<InboundDeliveryResult> {
				return {
					id: "delivery-id",
					recipients: envelope.recipients.map((email) => ({ email, delivered: true })),
				};
			},
		};
		const run = async (reject: boolean, helo: string) => {
			const session = new SmtpSession(
				new LocalInbound(delivery, {
					check: async () => ({
						action: reject ? "reject" : "accept",
						junk: false,
						headers: [],
						message: "Spam message rejected",
					}),
				}),
				{ write: () => undefined, close: () => undefined },
				{
					hostname: "mail.example.com",
					maxMessageBytes: 1024,
					maxRecipients: 3,
					remoteAddress: "203.0.113.70",
				},
			);
			await session.receive(
				new TextEncoder().encode(
					`EHLO ${helo}\r\nMAIL FROM:<sender@outside.example>\r\n` +
						"RCPT TO:<missing@example.com>\r\nRCPT TO:<info@example.com>\r\nDATA\r\n" +
						"Subject: Very secret subject\r\n\r\nVery secret body\r\n.\r\n",
				),
			);
		};

		await run(false, "mx.outside.example");
		await run(true, 'evil"} {"event":"forged');
		const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);

		expect(lines.every((line) => !line.includes("\n"))).toBe(true);
		expect(lines.join("")).not.toContain("Very secret");
		expect(entries.map((entry) => `${entry.event}:${entry.result}`)).toEqual([
			"smtp.recipient:refused",
			"smtp.inbound:stored",
			"smtp.recipient:refused",
			"smtp.inbound:rejected",
		]);
		expect(entries[1]).toMatchObject({
			remote: "203.0.113.70",
			helo: "mx.outside.example",
			tls: false,
			id: "delivery-id",
			from: "sender@outside.example",
			to: ["info@example.com"],
		});
		expect(entries[3]).toMatchObject({
			helo: 'evil"} {"event":"forged',
			detail: "Spam message rejected",
		});
		expect(typeof entries[1]!.time).toBe("string");
	});
});
