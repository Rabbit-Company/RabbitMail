import { describe, expect, test } from "bun:test";
import { decodeMailSummary, encodeMailSummary, summarizeMail, validMailSummary, type StoredMailMessageMetadata } from "../src/index.ts";

const metadata: StoredMailMessageMetadata = {
	version: 1,
	source: "local",
	mailbox: "INBOX",
	uidValidity: "1",
	uid: 1,
	flags: ["\\Seen", "bad flag"],
	internalDate: "2026-12-17T10:00:00.000Z",
	rawSize: 1234,
};

describe("mail summaries", () => {
	test("summarize what the message list needs and round trip", () => {
		const summary = summarizeMail(
			{
				from: { name: "Ana‮", address: "Ana@Example.org" },
				to: [
					{
						name: "Team",
						group: [
							{ name: "", address: "one@example.org" },
							{ name: "", address: "two@example.org" },
						],
					},
				],
				subject: " Plans\r\nBcc: x ",
				date: "Thu, 17 Dec 2026 10:00:00 +0000",
				messageId: "<id@example.org>",
				references: "<a@example.org> <b@example.org>",
				html: "<style>p{}</style><p>Hello &amp; welcome</p><blockquote>&gt; old</blockquote>",
				headers: [{ key: "content-type", value: "multipart/mixed" }],
				attachments: [
					{ filename: "plan.pdf", mimeType: "application/pdf", disposition: "attachment", content: new Uint8Array(500) },
					{ filename: "logo.png", mimeType: "image/png", disposition: "inline", contentId: "<logo>", content: new Uint8Array(20) },
				],
			},
			metadata,
		);

		expect(summary).toMatchObject({
			from: { name: "Ana", address: "ana@example.org" },
			to: ["one@example.org", "two@example.org"],
			subject: "Plans Bcc: x",
			date: "2026-12-17T10:00:00.000Z",
			preview: "Hello & welcome",
			references: ["<a@example.org>", "<b@example.org>"],
			attachments: [{ name: "plan.pdf", size: 500 }],
			flags: ["\\Seen"],
			rawSize: 1234,
		});
		expect(decodeMailSummary(encodeMailSummary(summary))).toEqual(summary);
	});

	test("OpenPGP parts are not listed as attachments", () => {
		const part = (mimeType: string, filename: string) => ({ mimeType, filename, content: "x" });
		const encrypted = summarizeMail(
			{
				headers: [{ key: "content-type", value: 'multipart/encrypted; protocol="application/pgp-encrypted"' }],
				attachments: [part("application/pgp-encrypted", ""), part("application/octet-stream", "encrypted.asc")],
			},
			metadata,
		);
		const signed = summarizeMail(
			{
				headers: [{ key: "content-type", value: "multipart/signed" }],
				attachments: [part("application/pgp-signature", "signature.asc"), part("text/csv", "data.csv")],
			},
			metadata,
		);

		expect(encrypted.encrypted).toBe(true);
		expect(encrypted.attachments).toEqual([]);
		expect(signed.attachments.map((item) => item.name)).toEqual(["data.csv"]);
	});

	test("reject malformed summaries", () => {
		const summary = summarizeMail({ headers: [], attachments: [] }, metadata);

		expect(validMailSummary(summary)).toBe(true);
		expect(validMailSummary({ ...summary, extra: true })).toBe(false);
		expect(validMailSummary({ ...summary, preview: "x".repeat(201) })).toBe(false);
		expect(validMailSummary({ ...summary, attachments: [{ name: "a", size: -1 }] })).toBe(false);
		expect(() => decodeMailSummary(new TextEncoder().encode("{}"))).toThrow();
	});
});
