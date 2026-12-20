import { LocalInbound } from "../src/mail/local-inbound.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { startImapListener, type ImapListener } from "../src/imap/listener.ts";
import type { ImapMailboxStore } from "../src/imap/mailbox-store.ts";
import { InboundRateLimiter, setMailLogSink } from "@rabbitmail/smtp";
import { startSmtpListener } from "@rabbitmail/smtp";
import type { InboundDeliveryResult, InboundEnvelope, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

const V2_TCP4 = Buffer.from([
	0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a, 0x21, 0x11, 0x00, 0x0c, 198, 51, 100, 7, 10, 0, 0, 1, 0xc8, 0x22, 0x00, 0x19,
]);
const MESSAGE =
	"EHLO client.example\r\nMAIL FROM:<sender@outside.example>\r\nRCPT TO:<info@example.com>\r\n" + "DATA\r\nSubject: Hi\r\n\r\nbody\r\n.\r\nQUIT\r\n";

class Mailbox implements InboundMailDelivery {
	envelopes: InboundEnvelope[] = [];

	async acceptsRecipient(): Promise<boolean> {
		return true;
	}

	async deliver(envelope: InboundEnvelope): Promise<InboundDeliveryResult> {
		this.envelopes.push({ ...envelope });
		return {
			id: "delivery-id",
			recipients: envelope.recipients.map((email) => ({ email, delivered: true })),
		};
	}
}

function exchange(port: number, writes: Array<string | Buffer>, waitMs = 400): Promise<string> {
	return new Promise((resolve) => {
		const socket = connect(port, "127.0.0.1");
		let received = "";
		const finish = () => {
			socket.destroy();
			resolve(received);
		};
		socket.on("data", (chunk: Buffer) => {
			received += chunk.toString("latin1");
		});
		socket.on("error", () => undefined);
		socket.on("close", finish);
		socket.on("connect", async () => {
			for (const write of writes) {
				socket.write(write);
				await Bun.sleep(40);
			}

			setTimeout(finish, waitMs);
		});
	});
}

describe("PROXY protocol on mail listeners", () => {
	const stops: Array<() => void> = [];

	afterEach(() => {
		setMailLogSink(null);
		stops.splice(0).forEach((stop) => stop());
	});

	function smtp(mailbox: Mailbox, trusted: boolean, maxConnectionsPerIp = 20, rateLimit?: InboundRateLimiter) {
		const listener = startSmtpListener(new LocalInbound(mailbox), {
			hostname: "127.0.0.1",
			port: 0,
			serverName: "mail.example.test",
			maxMessageBytes: 1024 * 1024,
			maxRecipients: 10,
			maxConnectionsPerIp,
			...(rateLimit && { rateLimit }),
			trustedProxy: () => trusted,
		});
		stops.push(() => listener.stop(true));
		return listener.port;
	}

	test("SMTP uses the address a trusted proxy reports, in either header version", async () => {
		const mailbox = new Mailbox();
		const port = smtp(mailbox, true);
		const separate = await exchange(port, ["PROXY TCP4 203.0.113.9 10.0.0.1 51234 25\r\n", MESSAGE]);
		const coalesced = await exchange(port, [Buffer.concat([V2_TCP4, Buffer.from(MESSAGE)])]);
		const split = await exchange(port, ["PROXY TCP6 2001:db8::9 2001:", "db8::1 51234 25\r\n", MESSAGE]);
		const local = await exchange(port, ["PROXY UNKNOWN\r\n", MESSAGE]);

		for (const output of [separate, coalesced, split, local]) {
			expect(output).toStartWith("220 mail.example.test ESMTP RabbitMail\r\n");
			expect(output).toContain("250 2.0.0 Queued as delivery-id");
		}

		expect(mailbox.envelopes.map((envelope) => envelope.remoteAddress)).toEqual(["203.0.113.9", "198.51.100.7", "2001:db8::9", "127.0.0.1"]);
	});

	test("SMTP closes trusted connections without a valid header and ignores headers from others", async () => {
		const trustedMailbox = new Mailbox();
		const trustedPort = smtp(trustedMailbox, true);
		const directMailbox = new Mailbox();
		const directPort = smtp(directMailbox, false);

		expect(await exchange(trustedPort, [MESSAGE])).toBe("");
		expect(await exchange(trustedPort, ["PROXY TCP4 not-an-address 10.0.0.1 1 25\r\n", MESSAGE])).toBe("");
		expect(trustedMailbox.envelopes).toHaveLength(0);

		const forged = await exchange(directPort, ["PROXY TCP4 203.0.113.9 10.0.0.1 51234 25\r\n", MESSAGE]);
		expect(forged).toStartWith("220 ");
		expect(forged).toContain("500 5.5.2 Command not recognized");
		expect(directMailbox.envelopes.map((envelope) => envelope.remoteAddress)).toEqual(["127.0.0.1"]);
	});

	test("SMTP counts connection limits against the reported address", async () => {
		const port = smtp(new Mailbox(), true, 1);
		const hold = (address: string) =>
			new Promise<{ socket: Socket; first: string }>((resolve) => {
				const socket = connect(port, "127.0.0.1");
				socket.on("error", () => undefined);
				socket.on("connect", () => socket.write(`PROXY TCP4 ${address} 10.0.0.1 51234 25\r\n`));
				socket.once("data", (chunk: Buffer) => resolve({ socket, first: chunk.toString() }));
			});
		const first = await hold("203.0.113.9");
		const second = await hold("203.0.113.9");
		const third = await hold("203.0.113.10");

		expect(first.first).toStartWith("220 ");
		expect(second.first).toStartWith("421 ");
		expect(third.first).toStartWith("220 ");

		for (const held of [first, second, third]) {
			held.socket.destroy();
		}
	});

	test("SMTP rate limits use the address reported by a trusted proxy", async () => {
		const mailbox = new Mailbox();
		const rateLimit = new InboundRateLimiter({ messagesPerIpPerMinute: 1, messagesPerRecipientPerMinute: 10 });
		const port = smtp(mailbox, true, 20, rateLimit);
		const from = (address: string) => exchange(port, [`PROXY TCP4 ${address} 10.0.0.1 51234 25\r\n`, MESSAGE]);

		expect(await from("203.0.113.9")).toContain("250 2.0.0 Queued as delivery-id");
		expect(await from("203.0.113.9")).toContain("451 4.7.1 Receiving rate limit reached, retry later");
		expect(await from("203.0.113.10")).toContain("250 2.0.0 Queued as delivery-id");
		expect(mailbox.envelopes).toHaveLength(2);
		expect(rateLimit.rejections.ip).toBeGreaterThan(0);
	});

	test("SMTP with implicit TLS reads a header sent together with the TLS handshake", async () => {
		const mailbox = new Mailbox();
		const tls = {
			cert: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text(),
			key: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text(),
		};
		const listener = startSmtpListener(new LocalInbound(mailbox), {
			hostname: "127.0.0.1",
			port: 0,
			serverName: "mail.example.test",
			maxMessageBytes: 1024 * 1024,
			maxRecipients: 10,
			tls: () => tls,
			implicitTls: true,
			trustedProxy: () => true,
		});
		stops.push(() => listener.stop(true));
		const header = Buffer.from("PROXY TCP4 203.0.113.9 10.0.0.1 51234 465\r\n");
		const received = await new Promise<string>((resolve) => {
			const raw = connect(listener.port, "127.0.0.1");
			let first = true;
			const transport = new Duplex({
				read() {},
				write(chunk: Buffer, _encoding, callback) {
					const prefix = first ? header : Buffer.alloc(0);
					first = false;
					raw.write(Buffer.concat([prefix, chunk]), callback);
				},
			});
			let text = "";
			let sent = false;
			const finish = () => {
				raw.destroy();
				resolve(text);
			};
			raw.on("data", (chunk: Buffer) => transport.push(chunk));
			raw.on("error", () => undefined);
			raw.on("close", finish);
			raw.on("connect", () => {
				const secure = tlsConnect({ socket: transport, rejectUnauthorized: false, servername: "mail.example.test" });
				secure.on("error", finish);
				secure.on("data", (chunk: Buffer) => {
					text += chunk.toString("latin1");

					if (text.startsWith("220 ") && !sent) {
						sent = true;
						secure.write(MESSAGE);
					}

					if (text.includes("221 ")) {
						finish();
					}
				});
			});
			setTimeout(finish, 3000);
		});

		expect(received).not.toContain("STARTTLS");
		expect(received).toContain("250 2.0.0 Queued");
		expect(mailbox.envelopes[0]).toMatchObject({ remoteAddress: "203.0.113.9", secure: true });
	});

	describe("IMAP", () => {
		async function imap(trusted: boolean): Promise<{ listener: ImapListener; lines: string[] }> {
			const lines: string[] = [];
			setMailLogSink((line) => lines.push(line));
			const tls = {
				cert: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text(),
				key: await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text(),
			};
			const listener = await startImapListener({ authenticate: async () => null, open: async () => null }, {} as ImapMailboxStore, {
				hostname: "127.0.0.1",
				port: 0,
				maxMessageBytes: 1024 * 1024,
				tls: () => tls,
				trustedProxy: () => trusted,
			});
			stops.push(() => listener.stop(true));
			return { listener, lines };
		}

		function login(port: number, header: Buffer | null, coalesce: boolean): Promise<string> {
			return new Promise((resolve) => {
				const raw = connect(port, "127.0.0.1");
				let first = true;
				const transport = new Duplex({
					read() {},
					write(chunk: Buffer, _encoding, callback) {
						const prefix = first && header && coalesce ? header : Buffer.alloc(0);
						first = false;
						raw.write(Buffer.concat([prefix, chunk]), callback);
					},
				});
				let received = "";
				const finish = () => {
					raw.destroy();
					resolve(received);
				};
				raw.on("data", (chunk: Buffer) => transport.push(chunk));
				raw.on("error", () => undefined);
				raw.on("close", finish);
				raw.on("connect", () => {
					if (header && !coalesce) {
						raw.write(header);
					}

					const secure = tlsConnect({
						socket: transport,
						rejectUnauthorized: false,
						servername: "mail.example.test",
					});
					secure.on("error", finish);
					secure.on("data", (chunk: Buffer) => {
						received += chunk.toString("latin1");

						if (received.includes("* OK") && !received.includes("a1 ")) {
							secure.write("a1 LOGIN user@example.com wrong\r\n");
						}

						if (received.includes("a1 NO")) {
							finish();
						}
					});
				});
				setTimeout(finish, 3000);
			});
		}

		test("starts TLS after the header and logs the reported address", async () => {
			const { listener, lines } = await imap(true);
			const v1 = Buffer.from("PROXY TCP4 203.0.113.9 10.0.0.1 51234 993\r\n");

			expect(await login(listener.port, v1, false)).toContain("AUTHENTICATIONFAILED");
			expect(await login(listener.port, v1, true)).toContain("AUTHENTICATIONFAILED");
			expect(await login(listener.port, V2_TCP4, true)).toContain("AUTHENTICATIONFAILED");
			expect(lines.map((line) => (JSON.parse(line) as { remote: string }).remote)).toEqual(["203.0.113.9", "203.0.113.9", "198.51.100.7"]);
		});

		test("refuses trusted connections without a header and serves direct ones normally", async () => {
			const trusted = await imap(true);
			expect(await login(trusted.listener.port, null, false)).toBe("");
			expect(trusted.lines).toHaveLength(0);

			const direct = await imap(false);
			expect(await login(direct.listener.port, null, false)).toContain("AUTHENTICATIONFAILED");
			expect((JSON.parse(direct.lines[0]!) as { remote: string }).remote).toBe("127.0.0.1");
		});
	});
});
