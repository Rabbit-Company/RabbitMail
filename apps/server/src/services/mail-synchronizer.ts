import type { VaultObjectDescriptor, VaultRegistration } from "@rabbitmail/protocol";
import { encodeStoredMailMessage } from "@rabbitmail/protocol";
import {
	needsPush,
	parseRemoteObjectId,
	syncedFlags,
	type ConnectedMessage,
	type MailAccountMessageRepository,
} from "../database/mail-account-message-repository.ts";
import type { MailSyncStateRepository } from "../database/mail-sync-state-repository.ts";
import type { VaultObjectRepository } from "../database/vault-object-repository.ts";
import type { MailSource, MailSourceResult } from "../mail/imap-source.ts";
import type { MailAccount, MailAccountCredentials } from "../mail/types.ts";
import type { EncryptedMessageStore } from "./encrypted-message-store.ts";
import type { StorageQuotaPolicy } from "./quota-service.ts";
import { encryptedMailSummary } from "../mail/mail-summary.ts";

export interface MailSyncResult {
	mailbox: string;
	imported: number;
	alreadyStored: number;
	scanned: number;
	lastUid: number;
}

export interface MailSyncService {
	sync(ownerId: string, registration: VaultRegistration, account: MailAccount, credentials: MailAccountCredentials): Promise<MailSyncResult>;
	pushChanges?(ownerId: string, account: MailAccount, credentials: MailAccountCredentials): Promise<boolean>;
}

export class MailSyncRunningError extends Error {
	constructor() {
		super("Mail synchronization is already running for this account");
		this.name = "MailSyncRunningError";
	}
}

interface MailSynchronizerOptions {
	maxMessages: number;
	maxMessageBytes: number;
}

function objectId(mailbox: string, uidValidity: string, uid: number): string {
	const encodedMailbox = Buffer.from(mailbox, "utf8").toString("base64url");
	return `imap:${encodedMailbox}:${uidValidity}:${uid}`;
}

export class MailSynchronizer implements MailSyncService {
	readonly #source: MailSource;
	readonly #state: MailSyncStateRepository;
	readonly #objects: VaultObjectRepository;
	readonly #messages: EncryptedMessageStore;
	readonly #options: MailSynchronizerOptions;
	readonly #quota: StorageQuotaPolicy | undefined;
	readonly #tracked: MailAccountMessageRepository | undefined;
	readonly #active = new Set<string>();

	constructor(
		source: MailSource,
		state: MailSyncStateRepository,
		objects: VaultObjectRepository,
		messages: EncryptedMessageStore,
		options: MailSynchronizerOptions,
		quota?: StorageQuotaPolicy,
		tracked?: MailAccountMessageRepository,
	) {
		this.#source = source;
		this.#state = state;
		this.#objects = objects;
		this.#messages = messages;
		this.#options = options;
		this.#quota = quota;
		this.#tracked = tracked;
	}

	async sync(ownerId: string, registration: VaultRegistration, account: MailAccount, credentials: MailAccountCredentials): Promise<MailSyncResult> {
		const key = `${ownerId}:${account.id}`;

		if (this.#active.has(key)) {
			throw new MailSyncRunningError();
		}

		this.#active.add(key);

		try {
			await this.#push(ownerId, account, credentials);
			return await this.#synchronize(ownerId, registration, account, credentials);
		} finally {
			this.#active.delete(key);
		}
	}

	async pushChanges(ownerId: string, account: MailAccount, credentials: MailAccountCredentials): Promise<boolean> {
		const key = `${ownerId}:${account.id}`;

		if (this.#active.has(key)) {
			return false;
		}

		this.#active.add(key);

		try {
			await this.#push(ownerId, account, credentials);
			return true;
		} finally {
			this.#active.delete(key);
		}
	}

	async #push(ownerId: string, account: MailAccount, credentials: MailAccountCredentials): Promise<void> {
		const tracked = this.#tracked;

		if (!tracked) {
			return;
		}

		const pending = (await tracked.forAccount(ownerId, account.id)).filter(needsPush);
		const reachable: ConnectedMessage[] = [];

		for (const message of pending) {
			if (message.remote) {
				reachable.push(message);
			} else if (message.deleted) {
				await tracked.forget(ownerId, message.id);
			} else {
				await tracked.pushed(ownerId, message, null);
			}
		}

		if (reachable.length === 0) {
			return;
		}

		const results = await this.#source.applyChanges(
			account,
			credentials,
			reachable.map((message) => ({
				recordId: message.id,
				at: message.remote!,
				folder: message.folder,
				remoteFolder: message.remoteFolder,
				flags: message.flags,
				remoteFlags: message.remoteFlags,
				expunge: message.deleted,
			})),
		);
		const byId = new Map(reachable.map((message) => [message.id, message]));

		for (const result of results) {
			const message = byId.get(result.recordId);

			if (!message || (result.error && result.at)) {
				continue;
			}

			if (message.deleted) {
				await tracked.forget(ownerId, message.id);
			} else {
				await tracked.pushed(ownerId, message, result.at);
			}
		}
	}

	async #flagsFrom(ownerId: string, accountId: string): Promise<number | undefined> {
		const tracked = this.#tracked;

		if (!tracked) {
			return undefined;
		}

		const uids = [
			...(await tracked.forAccount(ownerId, accountId))
				.filter((message) => !message.deleted && message.remote?.mailbox === "INBOX")
				.map((message) => message.remote!.uid),
			...(await tracked.untracked(ownerId, accountId))
				.map((record) => parseRemoteObjectId(record.objectId))
				.flatMap((location) => (location?.mailbox === "INBOX" ? [location.uid] : [])),
		];
		return uids.length > 0 ? Math.min(...uids) : undefined;
	}

	async #reconcile(ownerId: string, accountId: string, result: MailSourceResult, flagsFrom: number | undefined): Promise<void> {
		const tracked = this.#tracked;

		if (!tracked) {
			return;
		}

		const checked = (uid: number) => flagsFrom !== undefined && uid >= flagsFrom && uid <= result.flagsThrough;
		const sameFolder = (mailbox: string, uidValidity: string) => mailbox === result.mailbox && uidValidity === result.uidValidity;

		for (const message of await tracked.forAccount(ownerId, accountId)) {
			if (
				message.deleted ||
				needsPush(message) ||
				!message.remote ||
				!sameFolder(message.remote.mailbox, message.remote.uidValidity) ||
				!checked(message.remote.uid)
			) {
				continue;
			}

			const flags = result.flags.get(message.remote.uid);

			if (!flags) {
				await tracked.remoteChanged(ownerId, message.id, { leftInbox: true });
			} else if (syncedFlags(flags).join(" ") !== message.flags.join(" ")) {
				await tracked.remoteChanged(ownerId, message.id, { flags });
			}
		}

		for (const record of await tracked.untracked(ownerId, accountId)) {
			const location = parseRemoteObjectId(record.objectId);

			if (!location) {
				continue;
			}

			if (sameFolder(location.mailbox, location.uidValidity) && checked(location.uid)) {
				const flags = result.flags.get(location.uid);
				await (flags
					? tracked.track(ownerId, accountId, record.recordId, location, flags)
					: tracked.track(ownerId, accountId, record.recordId, null, [], "Archive"));
			} else {
				await tracked.track(ownerId, accountId, record.recordId, location, []);
			}
		}
	}

	async #synchronize(ownerId: string, registration: VaultRegistration, account: MailAccount, credentials: MailAccountCredentials): Promise<MailSyncResult> {
		const mailbox = "INBOX";
		const storedState = await this.#state.get(ownerId, account.id, mailbox);
		let imported = 0;
		let alreadyStored = 0;
		const flagsFrom = await this.#flagsFrom(ownerId, account.id);
		const sourceResult = await this.#source.readInbox(
			account,
			credentials,
			storedState && {
				uidValidity: storedState.uidValidity,
				lastUid: storedState.lastUid,
			},
			{ ...this.#options, ...(flagsFrom !== undefined && { flagsFrom }) },
			async (message) => {
				const descriptor: VaultObjectDescriptor = {
					accountId: account.id,
					objectId: objectId(message.mailbox, message.uidValidity, message.uid),
					purpose: "message",
				};
				const existing = await this.#objects.findByDescriptor(ownerId, descriptor);
				const location = { mailbox: message.mailbox, uidValidity: message.uidValidity, uid: message.uid };

				if (existing) {
					await this.#tracked?.track(ownerId, account.id, existing.id, location, message.flags);
					alreadyStored += 1;
					return;
				}

				const plaintext = encodeStoredMailMessage(
					{
						mailbox: message.mailbox,
						uidValidity: message.uidValidity,
						uid: message.uid,
						flags: message.flags,
						internalDate: message.internalDate,
					},
					message.raw,
				);

				try {
					const reservation = this.#quota ? await this.#quota.reserveStorage(ownerId, plaintext.byteLength) : undefined;

					try {
						const encrypted = await this.#messages.put(ownerId, registration, descriptor, plaintext);
						const record = await this.#objects.save(ownerId, encrypted, undefined, await encryptedMailSummary(registration, descriptor, plaintext));
						await this.#tracked?.track(ownerId, account.id, record.id, location, message.flags);
						await reservation?.complete();
						imported += 1;
					} catch (error) {
						await reservation?.cancel().catch(() => undefined);
						throw error;
					}
				} finally {
					plaintext.fill(0);
				}
			},
		);

		await this.#state.save(ownerId, account.id, sourceResult.mailbox, sourceResult.uidValidity, sourceResult.lastUid);
		await this.#reconcile(ownerId, account.id, sourceResult, flagsFrom);

		return {
			mailbox: sourceResult.mailbox,
			imported,
			alreadyStored,
			scanned: sourceResult.scanned,
			lastUid: sourceResult.lastUid,
		};
	}
}
