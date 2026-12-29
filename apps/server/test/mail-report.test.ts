import { describe, expect, test } from "bun:test";
import { mailboxMissing } from "../src/mail/bounce-reason.ts";
import { looksLikeReport, readMailReport } from "../src/mail/mail-report.ts";

const MESSAGE_ID = "<0d0a7f1e-2c1b-4d7a-9b56-3f1f5a2d9c11@example.com>";

function bounce(
	options: { status?: string; action?: string; recipient?: string; original?: string; encoded?: boolean; quotedBoundary?: boolean } = {},
): Uint8Array {
	const boundary = "=_report/boundary 1";
	const status = [
		"Reporting-MTA: dns; mx.remote.example",
		"Arrival-Date: Fri, 15 Jan 2027 09:30:04 +0000",
		"",
		"Original-Recipient: rfc822;old@remote.example",
		`Final-Recipient: rfc822; ${options.recipient ?? "old@remote.example"}`,
		`Action: ${options.action ?? "failed"}`,
		`Status: ${options.status ?? "5.1.1"}`,
		"Remote-MTA: dns; mx.remote.example",
		"Diagnostic-Code: smtp; 550-5.1.1 The email account that you tried to reach does not exist.",
		" 550 5.1.1 Please check the address",
		"",
	].join("\r\n");
	return new TextEncoder().encode(
		[
			"From: Mail Delivery Subsystem <mailer-daemon@mx.remote.example>",
			"To: info@example.com",
			"Subject: Delivery Status Notification (Failure)",
			`Content-Type: multipart/report; report-type=delivery-status;`,
			`\tboundary=${options.quotedBoundary === false ? "plainboundary" : `"${boundary}"`}`,
			"MIME-Version: 1.0",
			"",
			"This is a MIME message.",
			`--${options.quotedBoundary === false ? "plainboundary" : boundary}`,
			"Content-Type: text/plain; charset=utf-8",
			"",
			"Your message was not delivered. Message-ID: <decoy@attacker.example>",
			"",
			`--${options.quotedBoundary === false ? "plainboundary" : boundary}`,
			"Content-Type: message/delivery-status",
			...(options.encoded ? ["Content-Transfer-Encoding: base64", "", Buffer.from(status).toString("base64")] : ["", status]),
			`--${options.quotedBoundary === false ? "plainboundary" : boundary}`,
			...(options.original === "none"
				? ["Content-Type: text/plain", "", "nothing"]
				: options.original === "headers"
					? ["Content-Type: text/rfc822-headers", "", "From: info@example.com", `Message-ID:\r\n ${MESSAGE_ID}`, "Subject: Hello"]
					: [
							"Content-Type: message/rfc822",
							"",
							"From: info@example.com",
							`Message-ID: ${MESSAGE_ID}`,
							"Subject: Hello",
							"",
							"Body with Message-ID: <body@decoy.example>",
						]),
			`--${options.quotedBoundary === false ? "plainboundary" : boundary}--`,
			"",
		].join("\r\n"),
	);
}

function complaint(type = "abuse", recipient: string | null = "reader@remote.example"): Uint8Array {
	return new TextEncoder().encode(
		[
			"From: feedback@provider.example",
			"To: info@example.com",
			"Subject: FW: Hello",
			'Content-Type: multipart/report; report-type=feedback-report; boundary="arf"',
			"",
			"--arf",
			"Content-Type: text/plain",
			"",
			"This is an email abuse report.",
			"--arf",
			"Content-Type: message/feedback-report",
			"",
			`Feedback-Type: ${type}`,
			"User-Agent: Provider-FBL/1.0",
			"Version: 1",
			...(recipient ? [`Original-Rcpt-To: <${recipient}>`] : []),
			"--arf",
			"Content-Type: message/rfc822",
			"",
			"From: info@example.com",
			`Message-ID: ${MESSAGE_ID}`,
			"",
			"Hello",
			"--arf--",
			"",
		].join("\r\n"),
	);
}

describe("bounce and complaint reports", () => {
	test("reads the failed recipient and the original Message-ID from a bounce report", () => {
		expect(readMailReport(bounce())).toEqual({
			kind: "bounce",
			messageId: MESSAGE_ID,
			recipients: [
				{
					emails: ["old@remote.example"],
					status: "5.1.1",
					detail: "550-5.1.1 The email account that you tried to reach does not exist. 550 5.1.1 Please check the address",
				},
			],
		});
	});

	test("reads encoded reports, unquoted boundaries and reports that quote only the headers", () => {
		expect(readMailReport(bounce({ encoded: true }))?.messageId).toBe(MESSAGE_ID);
		expect(readMailReport(bounce({ quotedBoundary: false }))?.messageId).toBe(MESSAGE_ID);
		expect(readMailReport(bounce({ original: "headers" }))?.messageId).toBe(MESSAGE_ID);
		expect(readMailReport(bounce({ recipient: "Forwarded@Other.example" }))).toMatchObject({
			recipients: [{ emails: ["old@remote.example", "forwarded@other.example"] }],
		});
	});

	test("ignores delays, successes, reports without the original message and ordinary mail", () => {
		expect(readMailReport(bounce({ action: "delayed", status: "4.4.1" }))).toBeNull();
		expect(readMailReport(bounce({ action: "delivered", status: "2.0.0" }))).toBeNull();
		expect(readMailReport(bounce({ action: "failed", status: "4.2.2" }))).toBeNull();
		expect(readMailReport(bounce({ original: "none" }))).toBeNull();
		expect(readMailReport(bounce({ recipient: "not an address" }))).toMatchObject({ recipients: [{ emails: ["old@remote.example"] }] });
		expect(
			readMailReport(
				new TextEncoder().encode(`Subject: Hi\r\nContent-Type: text/plain\r\n\r\nContent-Type: multipart/report\r\nMessage-ID: ${MESSAGE_ID}\r\n`),
			),
		).toBeNull();
		expect(looksLikeReport(new TextEncoder().encode("Subject: Hi\r\n\r\nHello"))).toBe(false);
		expect(looksLikeReport(bounce())).toBe(true);
	});

	test("reads complaints and leaves other feedback alone", () => {
		expect(readMailReport(complaint())).toEqual({ kind: "complaint", messageId: MESSAGE_ID, feedbackType: "abuse", recipients: ["reader@remote.example"] });
		expect(readMailReport(complaint("opt-out", null))).toEqual({ kind: "complaint", messageId: MESSAGE_ID, feedbackType: "opt-out", recipients: [] });
		expect(readMailReport(complaint("not-spam"))).toBeNull();
		expect(readMailReport(complaint("auth-failure"))).toBeNull();
	});

	test("stays quick on a large message that only looks like a report", () => {
		const padding = "--arf\r\n".repeat(200_000);
		const started = performance.now();
		expect(
			readMailReport(new TextEncoder().encode(`Content-Type: multipart/report; report-type=delivery-status; boundary="arf"\r\n\r\n${padding}`)),
		).toBeNull();
		expect(performance.now() - started).toBeLessThan(1000);
	});
});

describe("telling a missing mailbox from other refusals", () => {
	test.each([
		["550 5.1.1 The email account that you tried to reach does not exist", true],
		["550-5.1.1 The email account that you tried to reach does not exist. 550 5.1.1 Check it", true],
		["550 5.1.10 RESOLVER.ADR.RecipientNotFound", true],
		["550 5.2.1 The email account that you tried to reach is disabled", true],
		["550 5.4.1 Recipient address rejected: Access denied", true],
		["550 5.5.0 Requested action not taken: mailbox unavailable", true],
		["550 No such user here", true],
		["550 Unknown user", true],
		["554 delivery error: dd This user doesn't have a remote.example account (old@remote.example)", true],
		["552 1 Requested mail action aborted, mailbox not found", true],
		["554 30 Sorry, your message to old@remote.example cannot be delivered. This mailbox is disabled (554.30)", true],
		["551 User not local", false],
		["550 <old@remote.example>: Recipient address rejected: User unknown in virtual mailbox table", true],
		["Mailbox does not exist", true],
		["nowhere.example does not exist", true],
		["void.example does not accept mail", true],
		["552 5.2.2 The recipient's inbox is out of storage space", false],
		["550 5.7.1 Message rejected as spam, user unknown to our filter", false],
		["550 5.7.26 This mail is unauthenticated", false],
		["554 5.4.14 Hop count exceeded", false],
		["550 Requested action not taken: mailbox unavailable", false],
		["421 4.7.0 Try again later, no such user yet", false],
		["Delivery was abandoned after 9 attempts: mx.remote.example: connection failed", false],
		["Removed from the queue by an administrator", false],
		["Mailbox storage limit reached", false],
		["185.5.1.1 refused the connection", false],
	] as const)("%s", (detail, expected) => {
		expect(mailboxMissing(detail)).toBe(expected);
	});

	test("uses the status of a bounce report when the server gave no reply text", () => {
		expect(mailboxMissing("The receiving server reported status 5.1.1", "5.1.1")).toBe(true);
		expect(mailboxMissing("The receiving server reported status 5.2.2", "5.2.2")).toBe(false);
		expect(mailboxMissing("mailbox is full", "5.2.2")).toBe(false);
		expect(mailboxMissing("user unknown", "4.1.1")).toBe(false);
		expect(mailboxMissing(null)).toBe(false);
	});
});
