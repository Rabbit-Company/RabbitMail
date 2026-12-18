import { createTransport } from "nodemailer";
import { resolveAllowedMailHost } from "@rabbitmail/smtp";
import { outgoingRecipients, type MailAccount, type MailAccountCredentials, type OutgoingMailMessage } from "./types.ts";

export interface MailSendResult {
	messageId: string;
	accepted: string[];
	rejected: string[];
}

export interface MailDelivery extends MailSendResult {
	raw: Buffer;
	sentAt: string;
}

export interface MailSender {
	send(account: MailAccount, credentials: MailAccountCredentials, message: OutgoingMailMessage): Promise<MailDelivery>;
}

export interface ComposedMail {
	messageId: string;
	raw: Buffer;
	sentAt: string;
}

export interface MailSigningKey {
	domainName: string;
	selector: string;
	privateKey: string;
}

export type MailIdentity = Pick<MailAccount, "email" | "displayName">;

export async function composeRawMail(
	account: MailIdentity,
	message: OutgoingMailMessage,
	sentAt = new Date(),
	signingKey?: MailSigningKey,
	options: { keepBcc?: boolean } = {},
): Promise<ComposedMail> {
	const compiler = createTransport({
		streamTransport: true,
		buffer: true,
		newline: "windows",
		...(signingKey && {
			dkim: {
				domainName: signingKey.domainName,
				keySelector: signingKey.selector,
				privateKey: signingKey.privateKey,
			},
		}),
	});

	try {
		const compiled = await compiler.sendMail({
			from: {
				name: account.displayName,
				address: account.email,
			},
			to: message.to,
			...(message.cc && { cc: message.cc }),
			...(options.keepBcc && message.bcc && { bcc: message.bcc }),
			subject: message.subject,
			text: message.text,
			...(message.html && { html: message.html }),
			date: sentAt,
			...(message.inReplyTo && { inReplyTo: message.inReplyTo }),
			...(message.references && { references: message.references }),
			...(message.headers && { headers: message.headers }),
			...(message.attachments && {
				attachments: message.attachments.map((attachment) => ({
					filename: attachment.filename,
					contentType: attachment.contentType,
					contentDisposition: "attachment" as const,
					content: Buffer.from(attachment.content.buffer, attachment.content.byteOffset, attachment.content.byteLength),
				})),
			}),
			envelope: {
				from: account.email,
				to: outgoingRecipients(message).length > 0 ? outgoingRecipients(message) : [account.email],
			},
			disableFileAccess: true,
			disableUrlAccess: true,
		});

		if (!Buffer.isBuffer(compiled.message)) {
			throw new TypeError("Mail composer did not return a message buffer");
		}

		return {
			messageId: compiled.messageId,
			raw: compiled.message,
			sentAt: sentAt.toISOString(),
		};
	} finally {
		compiler.close();
	}
}

export async function signRawMail(raw: Uint8Array, signingKey: MailSigningKey): Promise<Buffer> {
	const signer = createTransport({
		streamTransport: true,
		buffer: true,
		newline: "windows",
		dkim: {
			domainName: signingKey.domainName,
			keySelector: signingKey.selector,
			privateKey: signingKey.privateKey,
		},
	});

	try {
		const signed = await signer.sendMail({
			envelope: { from: "signer@localhost", to: ["signer@localhost"] },
			raw: Buffer.from(raw),
			disableFileAccess: true,
			disableUrlAccess: true,
		});

		if (!Buffer.isBuffer(signed.message)) {
			throw new TypeError("Mail signer did not return a message buffer");
		}

		return signed.message;
	} finally {
		signer.close();
	}
}

function addresses(values: Array<string | { address?: string }>): string[] {
	return values.flatMap((value) => {
		if (typeof value === "string") {
			return [value];
		}

		return value.address ? [value.address] : [];
	});
}

export class SmtpMailSender implements MailSender {
	readonly #allowPrivateHosts: boolean;

	constructor(allowPrivateHosts = false) {
		this.#allowPrivateHosts = allowPrivateHosts;
	}

	async send(account: MailAccount, credentials: MailAccountCredentials, message: OutgoingMailMessage): Promise<MailDelivery> {
		const host = await resolveAllowedMailHost(account.smtp.host, this.#allowPrivateHosts);
		const envelope = {
			from: account.email,
			to: outgoingRecipients(message),
		};
		const composed = await composeRawMail(account, message);
		const raw = composed.raw;
		const transport = createTransport({
			host: host.address,
			port: account.smtp.port,
			secure: account.smtp.security === "tls",
			requireTLS: account.smtp.security === "starttls",
			auth: {
				user: account.smtp.username,
				pass: credentials.smtpPassword,
			},
			connectionTimeout: 10_000,
			greetingTimeout: 10_000,
			socketTimeout: 30_000,
			dnsTimeout: 10_000,
			maxRecipients: 50,
			maxResponseSize: 1024 * 1024,
			disableFileAccess: true,
			disableUrlAccess: true,
			logger: false,
			debug: false,
			tls: {
				rejectUnauthorized: true,
				...(host.servername && { servername: host.servername }),
			},
		});

		let delivered = false;

		try {
			const result = await transport.sendMail({
				envelope,
				raw,
				disableFileAccess: true,
				disableUrlAccess: true,
			});
			delivered = true;

			return {
				messageId: composed.messageId,
				accepted: addresses(result.accepted),
				rejected: addresses(result.rejected),
				raw,
				sentAt: composed.sentAt,
			};
		} finally {
			transport.close();

			if (!delivered) {
				raw.fill(0);
			}
		}
	}
}
