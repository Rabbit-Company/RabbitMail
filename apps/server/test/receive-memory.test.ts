import { describe, expect, test } from "bun:test";
import { MemoryBudget, SmtpSession } from "@rabbitmail/smtp";
import { ImapSession } from "../src/imap/session.ts";
import { LocalInbound } from "../src/mail/local-inbound.ts";
import type { InboundDeliveryResult, InboundEnvelope, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

class Delivery implements InboundMailDelivery {
	raw: Uint8Array[] = [];
	release: (() => void) | null = null;
	used: number[] = [];
	budget: MemoryBudget | null = null;

	async acceptsRecipient(): Promise<boolean> {
		return true;
	}

	async deliver(envelope: InboundEnvelope, raw: Uint8Array): Promise<InboundDeliveryResult> {
		this.raw.push(Uint8Array.from(raw));
		this.used.push(this.budget?.used ?? 0);
		return { id: "stored", recipients: envelope.recipients.map((email) => ({ email, delivered: true })) };
	}
}

function smtp(budget: MemoryBudget, maxMessageBytes = 1024 * 1024) {
	const delivery = new Delivery();
	delivery.budget = budget;
	const replies: string[] = [];
	let closed = false;
	const session = new SmtpSession(
		new LocalInbound(delivery),
		{
			write: (value) => replies.push(value),
			close: () => {
				closed = true;
			},
		},
		{ hostname: "mail.example.com", maxMessageBytes, maxRecipients: 5, remoteAddress: "203.0.113.9", memory: budget },
	);
	session.start();
	const send = (value: string) => session.receive(new TextEncoder().encode(value));
	return { session, delivery, replies, send, closed: () => closed };
}

const envelope = "EHLO client.example\r\nMAIL FROM:<a@outside.example>\r\nRCPT TO:<b@example.com>\r\nDATA\r\n";

describe("memory used while receiving mail", () => {
	test("holds message bytes in the shared budget and gives them back", async () => {
		const budget = new MemoryBudget(4096);
		const value = smtp(budget);

		await value.send(envelope + "Subject: Small\r\n\r\nhello\r\n.\r\n");

		expect(value.replies.at(-1)).toBe("250 2.0.0 Queued as stored\r\n");
		expect(value.delivery.used).toEqual([25]);
		expect(budget.used).toBe(0);
	});

	test("defers a message that does not fit next to the others", async () => {
		const budget = new MemoryBudget(4096);
		const first = smtp(budget);
		const second = smtp(budget);

		await first.send(envelope + "Subject: First\r\n\r\n" + "x".repeat(900) + "\r\n".repeat(1));
		await first.send("y".repeat(900) + "\r\n" + "z".repeat(900) + "\r\n");
		await second.send(envelope + "Subject: Second\r\n\r\n" + "w".repeat(1500) + "\r\n.\r\n");

		expect(second.replies.at(-1)).toBe("452 4.3.1 Insufficient system resources, try again later\r\n");
		expect(second.delivery.raw).toHaveLength(0);
		expect(budget.used).toBe(2724);

		await first.send(".\r\n");
		expect(first.replies.at(-1)).toBe("250 2.0.0 Queued as stored\r\n");
		expect(budget.used).toBe(0);

		await second.send("MAIL FROM:<a@outside.example>\r\nRCPT TO:<b@example.com>\r\nDATA\r\nSubject: Again\r\n\r\nfits now\r\n.\r\n");
		expect(second.replies.at(-1)).toBe("250 2.0.0 Queued as stored\r\n");
	});

	test("refuses DATA while the budget is used up and frees it when a connection drops", async () => {
		const budget = new MemoryBudget(1024);
		const partial = smtp(budget);
		await partial.send(envelope + "x".repeat(1000) + "\r\n");
		expect(budget.used).toBe(1002);

		const late = smtp(budget);
		await late.send("EHLO late.example\r\nMAIL FROM:<a@outside.example>\r\nRCPT TO:<b@example.com>\r\n");
		budget.take(22);
		await late.send("DATA\r\n");
		expect(late.replies.at(-1)).toBe("452 4.3.1 Insufficient system resources, try again later\r\n");

		budget.release(22);
		partial.session.end();
		expect(budget.used).toBe(0);
	});

	test("keeps a line without line breaks in bounded pieces", async () => {
		const budget = new MemoryBudget(16 * 1024 * 1024);
		const value = smtp(budget);
		const line = "A".repeat(300 * 1024);

		await value.send(envelope + "Subject: Long\r\n\r\n");

		for (let offset = 0; offset < line.length; offset += 50 * 1024) {
			await value.send(line.slice(offset, offset + 50 * 1024));
		}

		await value.send("\r\n.\r\n");

		expect(value.replies.at(-1)).toBe("250 2.0.0 Queued as stored\r\n");
		expect(new TextDecoder().decode(value.delivery.raw[0])).toBe(`Subject: Long\r\n\r\n${line}\r\n`);
		expect(budget.used).toBe(0);
	});

	test("ends a long line correctly when the carriage return lands at the end of a piece", async () => {
		const value = smtp(new MemoryBudget(1024 * 1024));
		const line = ".".repeat(70 * 1024);

		await value.send(envelope + line + "\r");
		await value.send("\n.leading\r\n.\r\n");

		expect(value.replies.at(-1)).toBe("250 2.0.0 Queued as stored\r\n");
		expect(new TextDecoder().decode(value.delivery.raw[0])).toBe(`${line}\r\nleading\r\n`);
	});

	test("refuses a bare carriage return inside a long line and a line longer than the message limit", async () => {
		const bare = smtp(new MemoryBudget(1024 * 1024));
		await bare.send(envelope + "a".repeat(40 * 1024) + "\r" + "b".repeat(40 * 1024));
		expect(bare.replies.at(-1)).toBe("521 5.5.2 Lines must end with CRLF\r\n");
		expect(bare.closed()).toBe(true);

		const budget = new MemoryBudget(1024 * 1024);
		const huge = smtp(budget, 100 * 1024);
		await huge.send(envelope);

		for (let index = 0; index < 4; index += 1) {
			await huge.send("c".repeat(70 * 1024));
		}

		expect(budget.used).toBe(0);
		await huge.send("\r\n.\r\n");
		expect(huge.replies.at(-1)).toBe("552 5.3.4 Message size exceeds fixed limit\r\n");
	});
});

describe("memory used by IMAP literals", () => {
	function imap(budget: MemoryBudget) {
		const output: string[] = [];
		let closed = false;
		const session = new ImapSession(
			{} as never,
			{} as never,
			{ write: (data) => output.push(data.toString("latin1")), close: () => (closed = true) },
			{ maxMessageBytes: 1024 * 1024, memory: budget },
		);
		session.start();
		return { session, output, closed: () => closed, send: (value: string) => session.receive(new TextEncoder().encode(value)) };
	}

	test("refuses large literals before sign-in", async () => {
		const value = imap(new MemoryBudget(10 * 1024 * 1024));

		await value.send("a1 APPEND INBOX {500000}\r\n");
		expect(value.output.at(-1)).toBe("a1 NO [TOOBIG] Literal is too large\r\n");

		await value.send("a2 APPEND INBOX {500000+}\r\n");
		expect(value.output.at(-1)).toBe("* BYE Literal is too large\r\n");
		expect(value.closed()).toBe(true);
	});

	test("refuses literals that do not fit in the budget and gives back what a command held", async () => {
		const budget = new MemoryBudget(1000);
		const value = imap(budget);

		await value.send("b1 LOGIN {2000}\r\n");
		expect(value.output.at(-1)).toBe("b1 NO [UNAVAILABLE] The server is busy, try again later\r\n");
		expect(budget.used).toBe(0);

		await value.send("b2 LOGIN {5}\r\n");
		expect(value.output.at(-1)).toBe("+ Ready for literal data\r\n");
		expect(budget.used).toBe(5);
		await value.send("alice");
		expect(budget.used).toBe(5);
		value.session.end();
		expect(budget.used).toBe(0);
	});
});
