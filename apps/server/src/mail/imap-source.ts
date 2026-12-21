import { ImapFlow } from "imapflow";
import { resolveAllowedMailHost } from "@rabbitmail/smtp";
import type { ConnectedFolder, RemoteLocation } from "../database/mail-account-message-repository.ts";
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
	flagsThrough: number;
	flags: Map<number, string[]>;
}

export interface RemoteChange {
	recordId: string;
	at: RemoteLocation;
	folder: ConnectedFolder;
	remoteFolder: ConnectedFolder;
	flags: string[];
	remoteFlags: string[];
	expunge: boolean;
}

export interface RemoteChangeResult {
	recordId: string;
	at: RemoteLocation | null;
	error?: string;
}

export interface MailSourceOptions {
	maxMessages: number;
	maxMessageBytes: number;
	flagsFrom?: number;
}

export interface MailSource {
	readInbox(
		account: MailAccount,
		credentials: MailAccountCredentials,
		cursor: MailSyncCursor | null,
		options: MailSourceOptions,
		receive: (message: InboundMailMessage) => Promise<void>,
	): Promise<MailSourceResult>;
	applyChanges(account: MailAccount, credentials: MailAccountCredentials, changes: RemoteChange[]): Promise<RemoteChangeResult[]>;
}

const SPECIAL_USE: Record<Exclude<ConnectedFolder, "INBOX">, string[]> = {
	Archive: ["\\Archive", "\\All"],
	Junk: ["\\Junk"],
	Trash: ["\\Trash"],
};

function dateValue(value: Date | string | undefined): string | null {
	if (value === undefined) {
		return null;
	}

	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export interface ImapTrust {
	ca: string;
	servername: string;
}

export class ImapMailSource implements MailSource {
	readonly #allowPrivateHosts: boolean;
	readonly #trust: ImapTrust | undefined;

	constructor(allowPrivateHosts = false, trust?: ImapTrust) {
		this.#allowPrivateHosts = allowPrivateHosts;
		this.#trust = trust;
	}

	async #connect(account: MailAccount, credentials: MailAccountCredentials, maxMessageBytes: number): Promise<ImapFlow> {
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
			maxLiteralSize: maxMessageBytes + 1,
			maxResponseSize: maxMessageBytes + 1024 * 1024,
			tls: {
				rejectUnauthorized: true,
				...(resolved.servername && { servername: resolved.servername }),
				...(this.#trust && { ca: this.#trust.ca, servername: this.#trust.servername }),
			},
		});
		client.on("error", () => undefined);
		await client.connect();
		return client;
	}

	async readInbox(
		account: MailAccount,
		credentials: MailAccountCredentials,
		cursor: MailSyncCursor | null,
		options: MailSourceOptions,
		receive: (message: InboundMailMessage) => Promise<void>,
	): Promise<MailSourceResult> {
		const client = await this.#connect(account, credentials, options.maxMessageBytes);
		let release: (() => void) | undefined;

		try {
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
			const flags = new Map<number, string[]>();
			const flagsThrough = currentCursor && options.flagsFrom && options.flagsFrom <= currentCursor.lastUid ? currentCursor.lastUid : 0;

			if (flagsThrough > 0) {
				for (const message of await client.fetchAll(`${options.flagsFrom}:${flagsThrough}`, { uid: true, flags: true }, { uid: true })) {
					flags.set(message.uid, [...(message.flags ?? [])].sort());
				}
			}

			if (currentCursor) {
				if (currentCursor.lastUid >= latestUid) {
					return {
						mailbox,
						uidValidity,
						lastUid: currentCursor.lastUid,
						scanned: 0,
						flagsThrough,
						flags,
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
				return { mailbox, uidValidity, lastUid: 0, scanned: 0, flagsThrough, flags };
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
				flagsThrough,
				flags,
			};
		} finally {
			release?.();

			if (!client.isClosed) {
				await client.logout().catch(() => client.close());
			}
		}
	}

	async applyChanges(account: MailAccount, credentials: MailAccountCredentials, changes: RemoteChange[]): Promise<RemoteChangeResult[]> {
		if (changes.length === 0) {
			return [];
		}

		const client = await this.#connect(account, credentials, 1024 * 1024);
		const results = new Map<string, RemoteChangeResult>();
		const purge = new Map<string, Array<{ recordId: string; uid: number }>>();

		try {
			const boxes = await client.list();
			const special = (folder: ConnectedFolder): string | null => {
				if (folder === "INBOX") {
					return "INBOX";
				}

				for (const use of SPECIAL_USE[folder]) {
					const box = boxes.find((item) => item.specialUse === use);

					if (box) {
						return box.path;
					}
				}

				return null;
			};
			const trash = special("Trash");
			const byMailbox = new Map<string, RemoteChange[]>();

			for (const change of changes) {
				byMailbox.set(change.at.mailbox, [...(byMailbox.get(change.at.mailbox) ?? []), change]);
			}

			for (const [mailbox, group] of byMailbox) {
				const lock = await client.getMailboxLock(mailbox, { acquireTimeout: 10_000 }).catch(() => null);

				if (!lock) {
					for (const change of group) {
						results.set(change.recordId, { recordId: change.recordId, at: null, error: "The folder no longer exists at the provider" });
					}

					continue;
				}

				try {
					const uidValidity = client.mailbox ? client.mailbox.uidValidity.toString() : "";

					for (const change of group) {
						if (change.at.uidValidity !== uidValidity) {
							results.set(change.recordId, { recordId: change.recordId, at: null, error: "The folder was reset at the provider" });
							continue;
						}

						try {
							let at: RemoteLocation | null = change.at;
							const add = change.flags.filter((flag) => !change.remoteFlags.includes(flag));
							const remove = change.remoteFlags.filter((flag) => !change.flags.includes(flag));

							if (!change.expunge && add.length > 0) {
								await client.messageFlagsAdd(String(at.uid), add, { uid: true });
							}

							if (!change.expunge && remove.length > 0) {
								await client.messageFlagsRemove(String(at.uid), remove, { uid: true });
							}

							const target = change.expunge ? trash : change.folder !== change.remoteFolder ? special(change.folder) : null;

							if (target && target !== mailbox) {
								const moved = await client.messageMove(String(at.uid), target, { uid: true });
								const uid = moved ? moved.uidMap?.get(at.uid) : undefined;
								at = moved && uid && moved.uidValidity !== undefined ? { mailbox: target, uidValidity: moved.uidValidity.toString(), uid } : null;
							}

							if (change.expunge && at) {
								purge.set(at.mailbox, [...(purge.get(at.mailbox) ?? []), { recordId: change.recordId, uid: at.uid }]);
							}

							results.set(change.recordId, { recordId: change.recordId, at });
						} catch (error) {
							results.set(change.recordId, {
								recordId: change.recordId,
								at: change.at,
								error: error instanceof Error ? error.message : "The change could not be applied",
							});
						}
					}
				} finally {
					lock.release();
				}
			}

			for (const [mailbox, targets] of purge) {
				const lock = await client.getMailboxLock(mailbox, { acquireTimeout: 10_000 });

				try {
					await client.messageDelete(targets.map((item) => item.uid).join(","), { uid: true });

					for (const item of targets) {
						results.set(item.recordId, { recordId: item.recordId, at: null });
					}
				} finally {
					lock.release();
				}
			}
		} finally {
			if (!client.isClosed) {
				await client.logout().catch(() => client.close());
			}
		}

		return changes.map((change) => results.get(change.recordId) ?? { recordId: change.recordId, at: change.at, error: "The change was not applied" });
	}
}
