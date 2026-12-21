import { ImapFlow } from "imapflow";
import { createTransport } from "nodemailer";
import { resolveAllowedMailHost } from "@rabbitmail/smtp";
import { mailConnectionMessage } from "./connection-errors.ts";
import type { MailAccount, MailAccountCredentials } from "./types.ts";

export interface MailConnectionTestResult {
	imap: true;
	smtp: true;
}

export interface MailConnectionVerifier {
	test(account: MailAccount, credentials: MailAccountCredentials): Promise<MailConnectionTestResult>;
}

export class MailConnectionTester implements MailConnectionVerifier {
	readonly #allowPrivateHosts: boolean;

	constructor(allowPrivateHosts = false) {
		this.#allowPrivateHosts = allowPrivateHosts;
	}

	async test(account: MailAccount, credentials: MailAccountCredentials): Promise<MailConnectionTestResult> {
		const [imapHost, smtpHost] = await Promise.all([
			resolveAllowedMailHost(account.imap.host, this.#allowPrivateHosts),
			resolveAllowedMailHost(account.smtp.host, this.#allowPrivateHosts),
		]);

		const imap = new ImapFlow({
			host: imapHost.address,
			port: account.imap.port,
			secure: account.imap.security === "tls",
			doSTARTTLS: account.imap.security === "starttls",
			auth: {
				user: account.imap.username,
				pass: credentials.imapPassword,
			},
			verifyOnly: true,
			logger: false,
			connectionTimeout: 10_000,
			greetingTimeout: 10_000,
			socketTimeout: 15_000,
			maxLineLength: 1024 * 1024,
			maxLiteralSize: 1024 * 1024,
			maxResponseSize: 2 * 1024 * 1024,
			tls: {
				rejectUnauthorized: true,
				...(imapHost.servername && { servername: imapHost.servername }),
			},
		});

		try {
			await imap.connect();
		} catch (error) {
			throw new Error(mailConnectionMessage(error, "IMAP", "The IMAP server could not be used"), { cause: error });
		} finally {
			if (!imap.isClosed) {
				await imap.logout().catch(() => undefined);
			}
		}

		const smtp = createTransport({
			host: smtpHost.address,
			port: account.smtp.port,
			secure: account.smtp.security === "tls",
			requireTLS: account.smtp.security === "starttls",
			auth: {
				user: account.smtp.username,
				pass: credentials.smtpPassword,
			},
			connectionTimeout: 10_000,
			greetingTimeout: 10_000,
			socketTimeout: 15_000,
			dnsTimeout: 10_000,
			maxResponseSize: 1024 * 1024,
			logger: false,
			debug: false,
			tls: {
				rejectUnauthorized: true,
				...(smtpHost.servername && { servername: smtpHost.servername }),
			},
		});

		try {
			await smtp.verify();
		} catch (error) {
			throw new Error(mailConnectionMessage(error, "SMTP", "The SMTP server could not be used"), { cause: error });
		} finally {
			smtp.close();
		}

		return { imap: true, smtp: true };
	}
}
