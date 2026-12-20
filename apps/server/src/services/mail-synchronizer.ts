import type { VaultObjectDescriptor, VaultRegistration } from "@rabbitmail/protocol";
import { encodeStoredMailMessage } from "@rabbitmail/protocol";
import type { MailSyncStateRepository } from "../database/mail-sync-state-repository.ts";
import type { VaultObjectRepository } from "../database/vault-object-repository.ts";
import type { MailSource } from "../mail/imap-source.ts";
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
	readonly #active = new Set<string>();

	constructor(
		source: MailSource,
		state: MailSyncStateRepository,
		objects: VaultObjectRepository,
		messages: EncryptedMessageStore,
		options: MailSynchronizerOptions,
		quota?: StorageQuotaPolicy,
	) {
		this.#source = source;
		this.#state = state;
		this.#objects = objects;
		this.#messages = messages;
		this.#options = options;
		this.#quota = quota;
	}

	async sync(ownerId: string, registration: VaultRegistration, account: MailAccount, credentials: MailAccountCredentials): Promise<MailSyncResult> {
		const key = `${ownerId}:${account.id}`;

		if (this.#active.has(key)) {
			throw new MailSyncRunningError();
		}

		this.#active.add(key);

		try {
			return await this.#synchronize(ownerId, registration, account, credentials);
		} finally {
			this.#active.delete(key);
		}
	}

	async #synchronize(ownerId: string, registration: VaultRegistration, account: MailAccount, credentials: MailAccountCredentials): Promise<MailSyncResult> {
		const mailbox = "INBOX";
		const storedState = await this.#state.get(ownerId, account.id, mailbox);
		let imported = 0;
		let alreadyStored = 0;
		const sourceResult = await this.#source.readInbox(
			account,
			credentials,
			storedState && {
				uidValidity: storedState.uidValidity,
				lastUid: storedState.lastUid,
			},
			this.#options,
			async (message) => {
				const descriptor: VaultObjectDescriptor = {
					accountId: account.id,
					objectId: objectId(message.mailbox, message.uidValidity, message.uid),
					purpose: "message",
				};
				const existing = await this.#objects.findByDescriptor(ownerId, descriptor);

				if (existing) {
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
						await this.#objects.save(ownerId, encrypted, undefined, await encryptedMailSummary(registration, descriptor, plaintext));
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

		return {
			mailbox: sourceResult.mailbox,
			imported,
			alreadyStored,
			scanned: sourceResult.scanned,
			lastUid: sourceResult.lastUid,
		};
	}
}
