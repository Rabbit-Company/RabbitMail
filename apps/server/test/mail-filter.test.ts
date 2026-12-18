import { LocalInbound } from "../src/mail/local-inbound.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { RspamdMailFilter } from "../src/mail/mail-filter.ts";
import { SmtpSession } from "@rabbitmail/smtp";
import type { InboundDeliveryResult, InboundEnvelope, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

interface ScanRequest {
	url: string;
	headers: IncomingMessage["headers"];
	rawHeaders: string[];
	body: string;
}

describe("rspamd mail filter", () => {
	let server: Server | undefined;

	afterEach(() => {
		server?.close();
		server?.closeAllConnections();
		server = undefined;
	});

	async function rspamd(reply: unknown, status = 200, delayMs = 0) {
		const requests: ScanRequest[] = [];
		server = createServer((request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", () => {
				requests.push({
					url: request.url ?? "",
					headers: request.headers,
					rawHeaders: request.rawHeaders,
					body: Buffer.concat(chunks).toString("latin1"),
				});
				setTimeout(() => {
					response.writeHead(status, { "Content-Type": "application/json" });
					response.end(typeof reply === "string" ? reply : JSON.stringify(reply));
				}, delayMs);
			});
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		return { requests, url: `http://127.0.0.1:${port}` };
	}

	const envelope: InboundEnvelope = {
		sender: "sender@outside.example",
		recipients: ["info@example.com", "team@example.com"],
		remoteAddress: "::ffff:203.0.113.30",
		helo: "mx.outside.example",
		secure: true,
	};
	const raw = new TextEncoder().encode("Subject: Hello\r\n\r\nbody\r\n");

	function filter(url: string, onError?: "tempfail" | "accept") {
		return new RspamdMailFilter({
			url,
			password: "scan secret",
			timeoutMs: 1000,
			serverName: "mail.example.com",
			...(onError && { onError }),
		});
	}

	test("sends the envelope to rspamd and keeps its authentication headers", async () => {
		const scanner = await rspamd({
			action: "no action",
			score: 1.25,
			required_score: 15,
			symbols: {
				R_SPF_ALLOW: { name: "R_SPF_ALLOW", score: -0.2, options: ["+ip4:203.0.113.30"] },
				MIME_BAD_EXTENSION: { score: 2, options: ["invoice.exe", 5] },
				"bad name": { score: 1 },
			},
			milter: {
				add_headers: {
					"Authentication-Results": {
						value: "mail.example.com; dkim=pass header.d=outside.example;\n\tspf=pass smtp.mailfrom=sender@outside.example",
						order: 1,
					},
					"Bad Name": { value: "ignored" },
					"X-Injected": { value: "first\r\nBcc: victim@example.com" },
				},
			},
		});
		const verdict = await filter(scanner.url).check(envelope, raw, "queue-1");
		const [request] = scanner.requests;
		const recipients = request!.rawHeaders.filter((_value, index, all) => index % 2 === 1 && all[index - 1]?.toLowerCase() === "rcpt");

		expect(request!.url).toBe("/checkv2");
		expect(request!.body).toBe("Subject: Hello\r\n\r\nbody\r\n");
		expect(request!.headers.from).toBe("sender@outside.example");
		expect(request!.headers.ip).toBe("203.0.113.30");
		expect(request!.headers.helo).toBe("mx.outside.example");
		expect(request!.headers.password).toBe("scan secret");
		expect(request!.headers["queue-id"]).toBe("queue-1");
		expect(recipients).toEqual(["info@example.com", "team@example.com"]);
		expect(verdict).toEqual({
			action: "accept",
			junk: false,
			message: "",
			scan: {
				action: "no action",
				score: 1.25,
				requiredScore: 15,
				symbols: [
					{ name: "R_SPF_ALLOW", score: -0.2, options: ["+ip4:203.0.113.30"] },
					{ name: "MIME_BAD_EXTENSION", score: 2, options: ["invoice.exe"] },
				],
			},
			headers: [
				"Authentication-Results: mail.example.com;\r\n\tdkim=pass header.d=outside.example;\r\n\tspf=pass smtp.mailfrom=sender@outside.example",
				"X-Injected: first Bcc: victim@example.com",
				"X-Spam-Status: No, score=1.25 required=15.00",
			],
		});
	});

	test("maps rspamd actions to junk, temporary and permanent outcomes", async () => {
		const verdictFor = async (action: string, extra: object = {}) => {
			const scanner = await rspamd({ action, score: 20, required_score: 15, ...extra });
			const verdict = await filter(scanner.url).check(envelope, raw, "queue-2");
			server?.close();
			return verdict;
		};

		expect(await verdictFor("add header")).toMatchObject({
			action: "accept",
			junk: true,
			headers: ["X-Spam-Status: Yes, score=20.00 required=15.00"],
		});
		expect(await verdictFor("rewrite subject")).toMatchObject({ action: "accept", junk: true });
		expect(await verdictFor("greylist")).toMatchObject({ action: "tempfail" });
		expect(
			await verdictFor("soft reject", {
				messages: { smtp_message: "Rate limit\r\nexceeded" },
			}),
		).toMatchObject({ action: "tempfail", message: "Rate limit exceeded" });
		expect(await verdictFor("reject")).toEqual({
			action: "reject",
			junk: false,
			headers: [],
			message: "Message rejected as spam",
			scan: { action: "reject", score: 20, requiredScore: 15, symbols: [] },
		});
	});

	test("refuses malware, files unscannable mail as junk and defers when the virus scanner fails", async () => {
		const verdictFor = async (symbols: Record<string, { score: number; options?: string[] }>, onError?: "tempfail" | "accept") => {
			const scanner = await rspamd({ action: "no action", score: 1, required_score: 15, symbols });
			const verdict = await filter(scanner.url, onError).check(envelope, raw, "queue-4");
			server?.close();
			return verdict;
		};

		expect(await verdictFor({ CLAM_VIRUS: { score: 0, options: ["Win.Test.EICAR_HDB-1"] } })).toMatchObject({
			action: "reject",
			message: "Message contains malware (Win.Test.EICAR_HDB-1)",
		});
		expect(await verdictFor({ CLAM_VIRUS: { score: 0, options: ["Heuristics.Limits.Exceeded.MaxRecursion", "Doc.Exploit.Test"] } })).toMatchObject({
			action: "reject",
			message: "Message contains malware (Doc.Exploit.Test)",
		});
		expect(await verdictFor({ CLAM_VIRUS: { score: 0, options: ["Heuristics.Limits.Exceeded.MaxScanSize"] } })).toMatchObject({
			action: "accept",
			junk: true,
			headers: ["X-Virus-Status: Unscanned, Heuristics.Limits.Exceeded.MaxScanSize", "X-Spam-Status: Yes, score=1.00 required=15.00"],
		});
		expect(await verdictFor({ CLAM_VIRUS_ENCRYPTED: { score: 0, options: ["Heuristics.Encrypted.Zip"] } })).toMatchObject({ action: "accept", junk: true });
		expect(await verdictFor({ CLAM_VIRUS_FAIL: { score: 0, options: ["Limits Exceeded: Heuristics.Limits.Exceeded.MaxFiles"] } })).toMatchObject({
			action: "accept",
			junk: true,
		});
		expect(await verdictFor({ CLAM_VIRUS_FAIL: { score: 0, options: ["failed to scan, maximum retransmits exceed"] } })).toMatchObject({
			action: "tempfail",
			message: "Message filtering is temporarily unavailable",
		});
		expect(await verdictFor({ CLAM_VIRUS_FAIL: { score: 0 } }, "accept")).toMatchObject({
			action: "accept",
			junk: false,
			headers: ["X-Virus-Status: Unknown, the message was not scanned"],
		});
		expect(await verdictFor({ R_SPF_ALLOW: { score: -0.2 } })).toMatchObject({ action: "accept", junk: false });
	});

	test("defers mail by default and can accept it unscanned when rspamd fails", async () => {
		const broken = await rspamd("not json");
		expect((await filter(broken.url).check(envelope, raw, "q")).action).toBe("tempfail");
		server?.close();

		const failing = await rspamd({ error: "bad" }, 500);
		expect((await filter(failing.url).check(envelope, raw, "q")).action).toBe("tempfail");
		expect(await filter(failing.url, "accept").check(envelope, raw, "q")).toEqual({
			action: "accept",
			junk: false,
			headers: ["X-Spam-Status: Unknown, the message was not scanned"],
			message: "",
		});
		server?.close();

		const slow = await rspamd({ action: "no action" }, 200, 3000);
		expect((await filter(slow.url).check(envelope, raw, "q")).action).toBe("tempfail");
		server?.close();
		server?.closeAllConnections();

		expect((await filter("http://127.0.0.1:1").check(envelope, raw, "q")).action).toBe("tempfail");
	});

	test("applies the verdict inside an SMTP session", async () => {
		const deliveries: InboundEnvelope[] = [];
		const delivery: InboundMailDelivery = {
			acceptsRecipient: async () => true,
			async deliver(received): Promise<InboundDeliveryResult> {
				deliveries.push({ ...received });
				return {
					id: "delivery-id",
					recipients: received.recipients.map((email) => ({ email, delivered: true })),
				};
			},
		};
		const run = async (action: "accept" | "reject" | "tempfail", junk = false) => {
			const replies: string[] = [];
			const session = new SmtpSession(
				new LocalInbound(delivery, {
					check: async () => ({
						action,
						junk,
						headers: ["X-Spam-Status: Yes"],
						message: "Filtered",
					}),
				}),
				{ write: (value) => replies.push(value), close: () => undefined },
				{
					hostname: "mail.example.com",
					maxMessageBytes: 1024,
					maxRecipients: 3,
					remoteAddress: "203.0.113.30",
				},
			);
			await session.receive(
				new TextEncoder().encode(
					"EHLO mx.outside.example\r\nMAIL FROM:<sender@outside.example>\r\n" + "RCPT TO:<info@example.com>\r\nDATA\r\nSubject: Test\r\n\r\nbody\r\n.\r\n",
				),
			);
			return replies.at(-1);
		};

		expect(await run("reject")).toBe("550 5.7.1 Filtered\r\n");
		expect(await run("tempfail")).toBe("451 4.7.1 Filtered\r\n");
		expect(deliveries).toHaveLength(0);
		expect(await run("accept", true)).toBe("250 2.0.0 Queued as delivery-id\r\n");
		expect(deliveries[0]).toMatchObject({ junk: true, addedHeaders: ["X-Spam-Status: Yes"] });
	});
});
