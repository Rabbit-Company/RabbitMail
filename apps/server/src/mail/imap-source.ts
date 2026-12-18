import { ImapFlow } from "imapflow";
import { resolveAllowedMailHost } from "@rabbitmail/smtp";
import type { MailAccount, MailAccountCredentials } from "./types.ts";

export interface MailSyncCursor {
	uidValidity: string;
	lastUid: number;
}

export interface InboundMailMessage {
	mailbox: string;
	uidValidity: string;
	uid: number;
	flags: string[];
	internalDate: string | null;
	raw: Uint8Array;
}

export interface MailSourceResult {
	mailbox: string;
	uidValidity: string;
	lastUid: number;
	scanned: number;
}

export interface MailSourceOptions {
	maxMessages: number;
	maxMessageBytes: number;
}

export interface MailSource {
	readInbox(
		account: MailAccount,
		credentials: MailAccountCredentials,
		cursor: MailSyncCursor | null,
		options: MailSourceOptions,
		receive: (message: InboundMailMessage) => Promise<void>,
	): Promise<MailSourceResult>;
}

function dateValue(value: Date | string | undefined): string | null {
	if (value === undefined) {
		return null;
	}

	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export class ImapMailSource implements MailSource {
	readonly #allowPrivateHosts: boolean;

	constructor(allowPrivateHosts = false) {
		this.#allowPrivateHosts = allowPrivateHosts;
	}

	async readInbox(
		account: MailAccount,
		credentials: MailAccountCredentials,
		cursor: MailSyncCursor | null,
		options: MailSourceOptions,
		receive: (message: InboundMailMessage) => Promise<void>,
	): Promise<MailSourceResult> {
		const resolved = await resolveAllowedMailHost(account.imap.host, this.#allowPrivateHosts);
		const client = new ImapFlow({
			host: resolved.address,
			port: account.imap.port,
			secure: account.imap.security === "tls",
			doSTARTTLS: account.imap.security === "starttls",
			auth: {
				user: account.imap.username,
				pass: credentials.imapPassword,
			},
			logger: false,
			disableAutoIdle: true,
			connectionTimeout: 10_000,
			greetingTimeout: 10_000,
			socketTimeout: 30_000,
			maxLineLength: 1024 * 1024,
			maxLiteralSize: options.maxMessageBytes + 1,
			maxResponseSize: options.maxMessageBytes + 1024 * 1024,
			tls: {
				rejectUnauthorized: true,
				...(resolved.servername && { servername: resolved.servername }),
			},
		});
		let release: (() => void) | undefined;

		try {
			await client.connect();
			const lock = await client.getMailboxLock("INBOX", {
				readOnly: true,
				acquireTimeout: 10_000,
			});
			release = () => lock.release();

			if (!client.mailbox) {
				throw new Error("IMAP INBOX could not be opened");
			}

			const mailbox = client.mailbox.path;
			const uidValidity = client.mailbox.uidValidity.toString();
			const latestUid = Math.max(0, client.mailbox.uidNext - 1);
			const currentCursor = cursor?.uidValidity === uidValidity ? cursor : null;
			let range: string | undefined;
			let uidRange = false;
			let scannedThrough = 0;

			if (currentCursor) {
				if (currentCursor.lastUid >= latestUid) {
					return {
						mailbox,
						uidValidity,
						lastUid: currentCursor.lastUid,
						scanned: 0,
					};
				}

				const firstUid = currentCursor.lastUid + 1;
				scannedThrough = Math.min(latestUid, firstUid + options.maxMessages - 1);
				range = `${firstUid}:${scannedThrough}`;
				uidRange = true;
			} else if (client.mailbox.exists > 0) {
				const firstSequence = Math.max(1, client.mailbox.exists - options.maxMessages + 1);
				range = `${firstSequence}:${client.mailbox.exists}`;
			}

			if (!range) {
				return { mailbox, uidValidity, lastUid: 0, scanned: 0 };
			}

			const messages = await client.fetchAll(range, { uid: true, size: true, flags: true, internalDate: true }, { uid: uidRange });
			messages.sort((left, right) => left.uid - right.uid);

			for (const message of messages) {
				if (message.size !== undefined && message.size > options.maxMessageBytes) {
					throw new RangeError(`IMAP message ${message.uid} exceeds the configured size limit`);
				}

				const fetched = await client.fetchOne(String(message.uid), { source: { maxLength: options.maxMessageBytes + 1 } }, { uid: true });

				if (!fetched || !fetched.source) {
					throw new Error(`IMAP message ${message.uid} could not be downloaded`);
				}

				try {
					if (fetched.source.length > options.maxMessageBytes) {
						throw new RangeError(`IMAP message ${message.uid} exceeds the configured size limit`);
					}

					await receive({
						mailbox,
						uidValidity,
						uid: message.uid,
						flags: [...(message.flags ?? [])].sort(),
						internalDate: dateValue(message.internalDate),
						raw: fetched.source,
					});
				} finally {
					fetched.source.fill(0);
				}
			}

			return {
				mailbox,
				uidValidity,
				lastUid: uidRange ? scannedThrough : messages.reduce((maximum, message) => Math.max(maximum, message.uid), 0),
				scanned: messages.length,
			};
		} finally {
			release?.();

			if (!client.isClosed) {
				await client.logout().catch(() => client.close());
			}
		}
	}
}
