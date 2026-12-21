import { describe, expect, test } from "bun:test";
import { describeMailConnectionError, mailConnectionMessage } from "../src/mail/connection-errors.ts";

function imapRefusal(responseText: string): Error {
	return Object.assign(new Error("Command failed"), { authenticationFailed: true, responseStatus: "NO", responseText });
}

describe("mail connection errors", () => {
	test("explains a Gmail IMAP login that needs an app password", () => {
		const error = imapRefusal("[ALERT] Application-specific password required: https://support.google.com/accounts/answer/185833 (Failure)");
		expect(describeMailConnectionError(error, "IMAP")).toBe(
			"The IMAP server asks for an app password. Create one in the security settings of that mail account and use it instead of your normal password.",
		);
	});

	test("explains a refused IMAP password instead of Command failed", () => {
		const message = describeMailConnectionError(imapRefusal("[AUTHENTICATIONFAILED] Invalid credentials (Failure)"), "IMAP");
		expect(message).toStartWith("The IMAP server refused the username or password.");
		expect(message).not.toContain("Command failed");
	});

	test("explains Gmail SMTP replies", () => {
		const appPassword = Object.assign(new Error("Invalid login: 534-5.7.9 Application-specific password required."), {
			code: "EAUTH",
			response:
				"534-5.7.9 Application-specific password required. For more information, go to 534 5.7.9  https://support.google.com/mail/?p=InvalidSecondFactor",
			responseCode: 534,
		});
		const refused = Object.assign(new Error("Invalid login: 535-5.7.8 Username and Password not accepted."), {
			code: "EAUTH",
			response: "535-5.7.8 Username and Password not accepted.",
			responseCode: 535,
		});

		expect(describeMailConnectionError(appPassword, "SMTP")).toStartWith("The SMTP server asks for an app password.");
		expect(describeMailConnectionError(refused, "SMTP")).toStartWith("The SMTP server refused the username or password.");
	});

	test("explains network and certificate problems", () => {
		expect(describeMailConnectionError(Object.assign(new Error("getaddrinfo ENOTFOUND imap.example.org"), { code: "ENOTFOUND" }), "IMAP")).toBe(
			"The IMAP server name could not be found",
		);
		expect(describeMailConnectionError(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" }), "SMTP")).toBe(
			"The SMTP server could not be reached on that port",
		);
		expect(
			describeMailConnectionError(
				Object.assign(new Error("Hostname/IP does not match certificate's altnames"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
				"IMAP",
			),
		).toBe("The IMAP server's TLS certificate is not valid for that name");
	});

	test("shows the server reply for other refused commands", () => {
		const error = Object.assign(new Error("Command failed"), { responseStatus: "NO", responseText: "[LIMIT] Too many simultaneous connections" });
		expect(describeMailConnectionError(error, "IMAP")).toBe("The IMAP server answered: Too many simultaneous connections");
	});

	test("keeps other messages", () => {
		expect(describeMailConnectionError(new Error("Mail synchronization is already running for this account"), "IMAP")).toBeNull();
		expect(mailConnectionMessage(new Error("Private mail server hosts are disabled"), "IMAP", "fallback")).toBe("Private mail server hosts are disabled");
		expect(mailConnectionMessage("broken", "SMTP", "Mail delivery failed")).toBe("Mail delivery failed");
	});
});
