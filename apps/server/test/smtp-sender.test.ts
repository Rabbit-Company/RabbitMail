import { describe, expect, test } from "bun:test";
import { composeRawMail } from "../src/mail/smtp-sender.ts";
import PostalMime from "postal-mime";
import { MessageTooLargeError, outgoingRecipients, parseOutgoingMailMessage, type MailAccount } from "../src/mail/types.ts";

function mailAccount(): MailAccount {
	return {
		id: "mail-account-1",
		label: "Personal",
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
		createdAt: "2026-10-05T12:00:00.000Z",
		updatedAt: "2026-10-05T12:00:00.000Z",
	};
}

describe("SMTP message composition", () => {
	test("creates the RFC 822 bytes used for both delivery and the Sent archive", async () => {
		const composed = await composeRawMail(
			mailAccount(),
			{
				to: ["first@example.com", "second@example.com"],
				subject: "Saved delivery",
				text: "The exact wire message is archived.",
			},
			new Date("2026-10-05T12:00:00.000Z"),
		);
		const raw = new TextDecoder().decode(composed.raw);

		expect(composed.messageId).toStartWith("<");
		expect(composed.sentAt).toBe("2026-10-05T12:00:00.000Z");
		expect(raw).toContain("From: Rabbit User <mail@example.com>");
		expect(raw).toContain("To: first@example.com, second@example.com");
		expect(raw).toContain("Subject: Saved delivery");
		expect(raw).toContain("The exact wire message is archived.");
		expect(raw).toContain("Content-Type: text/plain");
		expect(raw).not.toContain("multipart/alternative");
		expect(raw).not.toContain("text/html");
	});

	test("adds copies and reply threading without exposing hidden recipients", async () => {
		const message = parseOutgoingMailMessage({
			to: ["First@example.com"],
			cc: ["second@example.com", "first@example.com"],
			bcc: ["hidden@example.com"],
			subject: "Re: Thread",
			text: "Reply text",
			inReplyTo: "<original@example.org>",
			references: ["<root@example.org>", "<original@example.org>"],
		});
		const raw = new TextDecoder().decode((await composeRawMail(mailAccount(), message)).raw);

		expect(outgoingRecipients(message)).toEqual(["first@example.com", "second@example.com", "hidden@example.com"]);
		expect(raw).toContain("To: first@example.com");
		expect(raw).toContain("Cc: second@example.com, first@example.com");
		expect(raw).toContain("In-Reply-To: <original@example.org>");
		expect(raw).toContain("References: <root@example.org> <original@example.org>");
		expect(raw).not.toContain("hidden@example.com");
		expect(raw.toLowerCase()).not.toContain("bcc");
	});

	test("rejects malformed copies and threading headers", () => {
		const base = { to: ["first@example.com"], subject: "Subject", text: "Text" };
		const many = Array.from({ length: 250 }, (_value, index) => `user${index}@example.com`);

		expect(() => parseOutgoingMailMessage({ ...base, cc: "second@example.com" })).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, cc: ["not an address"] })).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, to: [], cc: ["second@example.com"] })).toThrow();
		expect(() =>
			parseOutgoingMailMessage({
				...base,
				cc: many,
				bcc: many.map((address) => `other-${address}`),
			}),
		).toThrow();
		expect(() =>
			parseOutgoingMailMessage({
				...base,
				inReplyTo: "<a@example.org>\r\nBcc: victim@example.com",
			}),
		).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, inReplyTo: "no brackets" })).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, references: ["<a@b> <c@d>"] })).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, from: "ceo@example.com" })).toThrow();
		expect(parseOutgoingMailMessage(base)).toEqual({
			to: ["first@example.com"],
			subject: "Subject",
			text: "Text",
		});
	});

	test("attaches files that survive a round trip through a MIME parser", async () => {
		const file = new Uint8Array(70_000).map((_value, index) => index % 251);
		const message = parseOutgoingMailMessage({
			to: ["first@example.com"],
			subject: "Files",
			text: "",
			attachments: [
				{ filename: "report.pdf", contentType: "Application/PDF", content: Buffer.from(file).toString("base64") },
				{ filename: "../\u202enotes.txt", contentType: "text/plain", content: Buffer.from("hello").toString("base64") },
			],
		});

		expect(message.attachments?.map((attachment) => [attachment.filename, attachment.contentType])).toEqual([
			["report.pdf", "application/pdf"],
			[".._notes.txt", "text/plain"],
		]);

		const parsed = await PostalMime.parse((await composeRawMail(mailAccount(), message)).raw, { attachmentEncoding: "arraybuffer" });

		expect(parsed.attachments.map((attachment) => attachment.filename)).toEqual(["report.pdf", ".._notes.txt"]);
		expect(new Uint8Array(parsed.attachments[0]?.content as ArrayBuffer)).toEqual(file);
		expect(new TextDecoder().decode(parsed.attachments[1]?.content as ArrayBuffer)).toBe("hello");
	});

	test("rejects malformed attachments and messages over the size limit", () => {
		const base = { to: ["first@example.com"], subject: "Subject", text: "Text" };
		const file = (content: string, extra: Record<string, unknown> = {}) => ({ filename: "a.bin", contentType: "application/octet-stream", content, ...extra });

		expect(() => parseOutgoingMailMessage({ ...base, text: "" })).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, attachments: [file("not base64!")] })).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, attachments: [file("QQ=")] })).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, attachments: [file("QQ==", { contentType: "text/plain\r\nBcc: x@y" })] })).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, attachments: [file("QQ==", { filename: "\u0000" })] })).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, attachments: [file("QQ==", { path: "/etc/passwd" })] })).toThrow();
		expect(() => parseOutgoingMailMessage({ ...base, attachments: Array.from({ length: 51 }, () => file("QQ==")) })).toThrow();

		const large = Buffer.alloc(800 * 1024).toString("base64");

		expect(() => parseOutgoingMailMessage({ ...base, attachments: [file(large)] }, { maxMessageBytes: 1024 * 1024 })).toThrow(MessageTooLargeError);
		expect(parseOutgoingMailMessage({ ...base, attachments: [file(large)] }, { maxMessageBytes: 2 * 1024 * 1024 }).attachments).toHaveLength(1);
	});

	test("adds an HTML part and keeps Bcc only when asked", async () => {
		const message = parseOutgoingMailMessage(
			{ to: [], bcc: ["hidden@example.com"], subject: "", text: "Draft text", html: "<p>Draft <b>text</b></p>" },
			{ draft: true },
		);
		const sent = new TextDecoder().decode((await composeRawMail(mailAccount(), message)).raw);
		const draft = new TextDecoder().decode((await composeRawMail(mailAccount(), message, new Date(), undefined, { keepBcc: true })).raw);

		expect(sent).toContain("multipart/alternative");
		expect(sent).not.toContain("hidden@example.com");
		expect(draft).toContain("Bcc: hidden@example.com");
		expect(() => parseOutgoingMailMessage({ to: [], subject: "", text: "" })).toThrow();
		expect(() => parseOutgoingMailMessage({ to: ["a@example.com"], subject: "S", text: "T", html: 5 })).toThrow();
	});
});
