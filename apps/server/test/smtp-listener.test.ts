import { LocalInbound } from "../src/mail/local-inbound.ts";
import { describe, expect, test } from "bun:test";
import { createTransport } from "nodemailer";
import { join } from "node:path";
import { startSmtpListener } from "@rabbitmail/smtp";
import type { InboundDeliveryResult, InboundEnvelope, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

class TestDelivery implements InboundMailDelivery {
	deliveries: Array<{ envelope: InboundEnvelope; raw: string }> = [];

	async acceptsRecipient(email: string): Promise<boolean> {
		return email === "info@example.com";
	}

	async deliver(envelope: InboundEnvelope, raw: Uint8Array): Promise<InboundDeliveryResult> {
		this.deliveries.push({ envelope, raw: new TextDecoder().decode(raw) });
		return {
			id: "delivery-id",
			recipients: envelope.recipients.map((email) => ({ email, delivered: true })),
		};
	}
}

async function tlsMaterial() {
	return {
		cert: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text(),
		key: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text(),
	};
}

function listen(delivery: InboundMailDelivery, tls?: { cert: string; key: string }) {
	return startSmtpListener(new LocalInbound(delivery), {
		hostname: "127.0.0.1",
		port: 0,
		serverName: "mail.example.test",
		maxMessageBytes: 1024 * 1024,
		maxRecipients: 10,
		...(tls && { tls: () => tls }),
	});
}

function client(port: number, requireTLS: boolean) {
	return createTransport({
		host: "127.0.0.1",
		port,
		secure: false,
		requireTLS,
		ignoreTLS: !requireTLS,
		tls: { rejectUnauthorized: false },
		connectionTimeout: 5000,
		socketTimeout: 5000,
	});
}

describe("inbound SMTP listener", () => {
	test("receives mail over STARTTLS and keeps the session usable", async () => {
		const delivery = new TestDelivery();
		const listener = listen(delivery, await tlsMaterial());
		const transport = client(listener.port, true);

		try {
			const body = "line\r\n".repeat(20_000);

			for (const subject of ["First", "Second"]) {
				const result = await transport.sendMail({
					from: "sender@outside.example",
					to: "info@example.com",
					subject,
					text: body,
				});
				expect(result.accepted).toEqual(["info@example.com"]);
			}

			expect(delivery.deliveries).toHaveLength(2);
			expect(delivery.deliveries[0]?.envelope.secure).toBe(true);
			expect(delivery.deliveries[0]?.envelope.helo).not.toBe("");
			expect(delivery.deliveries[0]?.raw).toContain("Subject: First");
			expect(delivery.deliveries[1]?.raw).toContain("Subject: Second");
			expect(delivery.deliveries[1]?.raw.length).toBeGreaterThan(body.length);
		} finally {
			transport.close();
			listener.stop(true);
		}
	});

	test("still accepts plain delivery when no certificate is configured", async () => {
		const delivery = new TestDelivery();
		const listener = listen(delivery);
		const transport = client(listener.port, false);

		try {
			await transport.sendMail({
				from: "sender@outside.example",
				to: "info@example.com",
				subject: "Plain",
				text: "hello",
			});
			expect(delivery.deliveries[0]?.envelope.secure).toBe(false);
			await expect(
				client(listener.port, true).sendMail({
					from: "sender@outside.example",
					to: "info@example.com",
					subject: "Needs TLS",
					text: "hello",
				}),
			).rejects.toThrow();
		} finally {
			transport.close();
			listener.stop(true);
		}
	});

	test("releases the connection slot after an upgraded session closes", async () => {
		const delivery = new TestDelivery();
		const listener = startSmtpListener(new LocalInbound(delivery), {
			hostname: "127.0.0.1",
			port: 0,
			serverName: "mail.example.test",
			maxMessageBytes: 1024 * 1024,
			maxRecipients: 10,
			maxConnectionsPerIp: 1,
			tls: (() => {
				let material: { cert: string; key: string } | undefined;
				void tlsMaterial().then((value) => {
					material = value;
				});
				return () => material;
			})(),
		});

		try {
			await tlsMaterial();
			await Bun.sleep(20);

			for (let attempt = 0; attempt < 3; attempt += 1) {
				const transport = client(listener.port, true);

				try {
					await transport.sendMail({
						from: "sender@outside.example",
						to: "info@example.com",
						subject: `Attempt ${attempt}`,
						text: "hello",
					});
				} finally {
					transport.close();
				}

				await Bun.sleep(50);
			}

			expect(delivery.deliveries).toHaveLength(3);
		} finally {
			listener.stop(true);
		}
	});
});
