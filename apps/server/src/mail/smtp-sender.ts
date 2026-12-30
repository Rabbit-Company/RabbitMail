import { randomUUID } from "node:crypto";
import { createTransport } from "nodemailer";
import MimeNode from "nodemailer/lib/mime-node";
import { resolveAllowedMailHost } from "@rabbitmail/smtp";
import { MAX_OUTGOING_RECIPIENTS, outgoingRecipients, type MailAccount, type MailAccountCredentials, type OutgoingMailMessage } from "./types.ts";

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

export const DKIM_SIGNED_HEADERS = [
	"From",
	"Sender",
	"Reply-To",
	"Subject",
	"Date",
	"Message-ID",
	"To",
	"Cc",
	"MIME-Version",
	"Content-Type",
	"Content-Transfer-Encoding",
	"Content-ID",
	"Content-Description",
	"Resent-Date",
	"Resent-From",
	"Resent-Sender",
	"Resent-To",
	"Resent-Cc",
	"Resent-Message-ID",
	"In-Reply-To",
	"References",
	"List-Id",
	"List-Help",
	"List-Unsubscribe",
	"List-Unsubscribe-Post",
	"List-Subscribe",
	"List-Post",
	"List-Owner",
	"List-Archive",
	"Feedback-ID",
	"CFBL-Address",
	"CFBL-Feedback-ID",
	"X-CSA-Complaints",
].join(":");

export interface ComposeOptions {
	keepBcc?: boolean;
	autocrypt?: string;
}

function withHeaderNames(raw: Buffer, names: string[]): Buffer {
	const end = raw.indexOf("\r\n\r\n");

	if (names.length === 0 || end < 0) {
		return raw;
	}

	let head = raw.subarray(0, end).toString("latin1");

	for (const name of names) {
		head = head.replace(new RegExp(`^${name.replace(/[^A-Za-z0-9-]/gu, "")}:`, "gimu"), `${name}:`);
	}

	const result = Buffer.concat([Buffer.from(head, "latin1"), raw.subarray(end)]);
	raw.fill(0);
	return result;
}

export async function composeRawMail(
	account: MailIdentity,
	message: OutgoingMailMessage,
	sentAt = new Date(),
	signingKey?: MailSigningKey,
	options: ComposeOptions = {},
): Promise<ComposedMail> {
	if (message.openpgp || message.smime || message.openpgpSigned) {
		return composeSealedMail(account, message, sentAt, signingKey, options);
	}

	const compiler = createTransport({
		streamTransport: true,
		buffer: true,
		newline: "windows",
		...(signingKey && {
			dkim: {
				domainName: signingKey.domainName,
				keySelector: signingKey.selector,
				privateKey: signingKey.privateKey,
				headerFieldNames: DKIM_SIGNED_HEADERS,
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
			...(message.replyTo && { replyTo: message.replyTo }),
			subject: message.subject,
			text: message.text,
			...(message.html && { html: message.html }),
			...(message.calendar && { icalEvent: { method: message.calendar.method, content: message.calendar.content } }),
			date: sentAt,
			...(message.inReplyTo && { inReplyTo: message.inReplyTo }),
			...(message.references && { references: message.references }),
			...((message.headers || options.autocrypt) && {
				headers: { ...message.headers, ...(options.autocrypt && { Autocrypt: { prepared: true, value: options.autocrypt } }) },
			}),
			...(message.attachments && {
				attachments: message.attachments.map((attachment) => ({
					filename: attachment.filename,
					contentType: attachment.contentType,
					...(attachment.contentId ? { cid: attachment.contentId, contentDisposition: "inline" as const } : { contentDisposition: "attachment" as const }),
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
			raw: withHeaderNames(compiled.message, Object.keys(message.headers ?? {})),
			sentAt: sentAt.toISOString(),
		};
	} finally {
		compiler.close();
	}
}

function sealedType(message: OutgoingMailMessage): string {
	const smime = message.smime;
	if (message.openpgpSigned) return `multipart/signed; protocol="application/pgp-signature"; micalg=${message.openpgpSigned.micalg}`;
	if (!smime) return 'multipart/encrypted; protocol="application/pgp-encrypted"';
	if (smime.type === "signed") return `multipart/signed; protocol="application/pkcs7-signature"; micalg=${smime.micalg}`;
	return `application/pkcs7-mime; smime-type=${smime.type === "enveloped" ? "enveloped-data" : "authEnveloped-data"}; name="smime.p7m"`;
}

async function composeSealedMail(
	account: MailIdentity,
	message: OutgoingMailMessage,
	sentAt: Date,
	signingKey: MailSigningKey | undefined,
	options: ComposeOptions,
): Promise<ComposedMail> {
	const root = new MimeNode(sealedType(message), {
		newline: "\r\n",
		disableFileAccess: true,
		disableUrlAccess: true,
		keepBcc: options.keepBcc === true,
	});
	const domain = account.email.slice(account.email.lastIndexOf("@") + 1) || "localhost";
	const messageId = `<${randomUUID()}@${domain}>`;
	root.setHeader("From", [{ name: account.displayName, address: account.email }]);
	root.setHeader("To", message.to);

	if (message.cc) {
		root.setHeader("Cc", message.cc);
	}

	if (options.keepBcc && message.bcc) {
		root.setHeader("Bcc", message.bcc);
	}

	if (message.replyTo) {
		root.setHeader("Reply-To", message.replyTo);
	}

	root.setHeader("Subject", message.subject);
	root.setHeader("Date", sentAt.toUTCString().replace(/GMT$/u, "+0000"));
	root.setHeader("Message-ID", messageId);

	if (message.inReplyTo) {
		root.setHeader("In-Reply-To", message.inReplyTo);
	}

	if (message.references) {
		root.setHeader("References", message.references.join(" "));
	}

	for (const [name, value] of Object.entries(message.headers ?? {})) {
		root.setHeader(name, value);
	}

	if (options.autocrypt) {
		root.setHeader("Autocrypt", { prepared: true, value: options.autocrypt });
	}

	const smime = message.smime;
	const signedMail = message.openpgpSigned;

	if (signedMail) {
		root.createChild("text/plain").setRaw(signedMail.content);
		const signature = root.createChild('application/pgp-signature; name="signature.asc"');
		signature.setHeader("Content-Description", "OpenPGP digital signature");
		signature.setHeader("Content-Disposition", 'attachment; filename="signature.asc"');
		signature.setHeader("Content-Transfer-Encoding", "7bit");
		signature.setContent(signedMail.signature.replace(/\r?\n/gu, "\r\n"));
	} else if (smime?.type === "signed") {
		root.createChild("text/plain").setRaw(smime.content!);
		const signature = root.createChild('application/pkcs7-signature; name="smime.p7s"');
		signature.setHeader("Content-Disposition", 'attachment; filename="smime.p7s"');
		signature.setHeader("Content-Transfer-Encoding", "base64");
		signature.setContent(Buffer.from(smime.data, "base64"));
	} else if (smime) {
		root.setHeader("Content-Disposition", 'attachment; filename="smime.p7m"');
		root.setHeader("Content-Transfer-Encoding", "base64");
		root.setContent(Buffer.from(smime.data, "base64"));
	} else {
		const version = root.createChild("application/pgp-encrypted");
		version.setHeader("Content-Description", "PGP/MIME version identification");
		version.setHeader("Content-Transfer-Encoding", "7bit");
		version.setContent("Version: 1\r\n");
		const body = root.createChild('application/octet-stream; name="encrypted.asc"');
		body.setHeader("Content-Description", "OpenPGP encrypted message");
		body.setHeader("Content-Disposition", 'inline; filename="encrypted.asc"');
		body.setHeader("Content-Transfer-Encoding", "7bit");
		body.setContent(message.openpgp!.replace(/\r?\n/gu, "\r\n"));
	}

	const raw = await new Promise<Buffer>((resolve, reject) => {
		root.build((error, built) => (error ? reject(error) : resolve(built)));
	});

	const signed = signingKey ? await signRawMail(raw, signingKey) : raw;
	return {
		messageId,
		raw: withHeaderNames(signed, Object.keys(message.headers ?? {})),
		sentAt: sentAt.toISOString(),
	};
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
			headerFieldNames: DKIM_SIGNED_HEADERS,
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
			maxRecipients: MAX_OUTGOING_RECIPIENTS,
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
