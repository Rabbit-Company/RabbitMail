import type { SQL } from "bun";
import {
	decodeStoredMailMessage,
	encodeLocalStoredMailMessage,
	isFlag,
	isKeyword,
	labelKeywords,
	type VaultObjectDescriptor,
	type VaultRegistration,
} from "@rabbitmail/protocol";
import { decryptVaultObject, type UnlockedVault } from "@rabbitmail/vault";
import type { DateRange, VaultObjectRepository } from "../database/vault-object-repository.ts";
import type { EncryptedMessageStore } from "../services/encrypted-message-store.ts";
import type { StorageQuotaPolicy } from "../services/quota-service.ts";
import { encryptedMailSummary } from "../mail/mail-summary.ts";

interface MailboxRow {
	name: string;
	uid_validity: number | bigint | string;
	uid_next: number | bigint | string;
}

interface MessageRow {
	uid: number | bigint | string;
	record_id: string;
	flags: string;
	internal_date: string;
	size: number | bigint | string;
}

interface UnindexedRow {
	record_id: string;
	object_id: string;
	mail_account_id: string;
}

interface CountRow {
	amount: number | bigint | string | null;
}

export interface ImapMailbox {
	name: string;
	specialUse: string | null;
	uidValidity: number;
	uidNext: number;
}

export interface ImapMessage {
	uid: number;
	recordId: string;
	flags: string[];
	internalDate: string;
	size: number;
}

export interface ImapMailboxEntry extends ImapMessage {
	mailbox: string;
}

interface EntryRow extends MessageRow {
	mailbox: string;
}

interface RecordIdRow {
	record_id: string;
}

const SYSTEM_FLAGS = ["\\Answered", "\\Flagged", "\\Deleted", "\\Seen", "\\Draft"];

function keywordPattern(keyword: string): string {
	return `% ${keyword.replace(/[!%_]/gu, (char) => `!${char}`)} %`;
}

export function normalizeFlags(values: string[]): string[] {
	const flags = new Set<string>();

	for (const value of values) {
		const system = SYSTEM_FLAGS.find((flag) => flag.toLowerCase() === value.toLowerCase());

		if (system) {
			flags.add(system);
		} else if (isKeyword(value)) {
			flags.add(value);
		} else {
			throw new ImapMailboxError("Flag is invalid");
		}
	}

	if (flags.size > 50) {
		throw new ImapMailboxError("Too many flags");
	}

	return [...flags];
}

export interface ImapMailboxStatus extends ImapMailbox {
	messages: number;
	unseen: number;
}

export class ImapMailboxError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ImapMailboxError";
	}
}

const DEFAULT_MAILBOXES: Array<[string, string | null]> = [
	["INBOX", null],
	["Drafts", "\\Drafts"],
	["Sent", "\\Sent"],
	["Archive", "\\Archive"],
	["Junk", "\\Junk"],
	["Trash", "\\Trash"],
];
const SPECIAL_USE = new Map(DEFAULT_MAILBOXES);
const MAX_MAILBOXES = 500;
const SYNC_BATCH = 500;

function nativeAccount(accountId: string): string {
	return `native:${accountId}`;
}

export function normalizeMailboxName(value: string): string {
	const name = value.replace(/\/+$/u, "");
	return name.toUpperCase() === "INBOX" ? "INBOX" : name;
}

function validMailboxName(name: string): boolean {
	return name.length >= 1 && name.length <= 200 && !/[\x00-\x1f\x7f%*"\\]/u.test(name) && !name.startsWith("/") && !name.includes("//");
}

function mailboxFromRow(row: MailboxRow): ImapMailbox {
	return {
		name: row.name,
		specialUse: SPECIAL_USE.get(row.name) ?? null,
		uidValidity: Number(row.uid_validity),
		uidNext: Number(row.uid_next),
	};
}

function messageFromRow(row: MessageRow): ImapMessage {
	return {
		uid: Number(row.uid),
		recordId: row.record_id,
		flags: row.flags ? row.flags.split(" ") : [],
		internalDate: row.internal_date,
		size: Number(row.size),
	};
}

export class ImapMailboxStore {
	readonly #database: SQL;
	readonly #objects: VaultObjectRepository;
	readonly #messages: EncryptedMessageStore;
	readonly #quota: StorageQuotaPolicy | undefined;
	readonly #locks = new Map<string, Promise<unknown>>();

	constructor(database: SQL, objects: VaultObjectRepository, messages: EncryptedMessageStore, quota?: StorageQuotaPolicy) {
		this.#database = database;
		this.#objects = objects;
		this.#messages = messages;
		this.#quota = quota;
	}

	#exclusive<T>(accountId: string, task: () => Promise<T>): Promise<T> {
		const previous = this.#locks.get(accountId) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(task);
		const settled = next.catch(() => undefined);
		this.#locks.set(accountId, settled);
		void settled.then(() => {
			if (this.#locks.get(accountId) === settled) {
				this.#locks.delete(accountId);
			}
		});
		return next;
	}

	async #ensureDefaults(accountId: string): Promise<void> {
		const rows = await this.#database<MailboxRow[]>`
      SELECT name, uid_validity, uid_next FROM rabbitmail_imap_mailboxes
      WHERE account_id = ${accountId}
    `;
		const existing = new Set(rows.map((row) => row.name));
		const uidValidity = Math.floor(Date.now() / 1000);

		for (const [name] of DEFAULT_MAILBOXES) {
			if (!existing.has(name)) {
				await this.#database`
          INSERT INTO rabbitmail_imap_mailboxes (account_id, name, uid_validity, uid_next)
          VALUES (${accountId}, ${name}, ${uidValidity}, 1)
        `.catch(() => undefined);
			}
		}
	}

	async mailboxes(accountId: string): Promise<ImapMailbox[]> {
		await this.#ensureDefaults(accountId);
		const rows = await this.#database<MailboxRow[]>`
      SELECT name, uid_validity, uid_next FROM rabbitmail_imap_mailboxes
      WHERE account_id = ${accountId}
      ORDER BY name ASC
    `;
		const order = new Map(DEFAULT_MAILBOXES.map(([name], index) => [name, index]));
		return rows.map(mailboxFromRow).sort((left, right) => (order.get(left.name) ?? 99) - (order.get(right.name) ?? 99) || left.name.localeCompare(right.name));
	}

	async mailbox(accountId: string, nameValue: string): Promise<ImapMailbox | null> {
		await this.#ensureDefaults(accountId);
		const rows = await this.#database<MailboxRow[]>`
      SELECT name, uid_validity, uid_next FROM rabbitmail_imap_mailboxes
      WHERE account_id = ${accountId} AND name = ${normalizeMailboxName(nameValue)}
      LIMIT 1
    `;
		return rows[0] ? mailboxFromRow(rows[0]) : null;
	}

	async status(accountId: string, name: string): Promise<ImapMailboxStatus | null> {
		const mailbox = await this.mailbox(accountId, name);

		if (!mailbox) {
			return null;
		}

		const messages = await this.messages(accountId, mailbox.name);
		return {
			...mailbox,
			messages: messages.length,
			unseen: messages.filter((message) => !message.flags.includes("\\Seen")).length,
		};
	}

	async messages(accountId: string, mailbox: string): Promise<ImapMessage[]> {
		const rows = await this.#database<MessageRow[]>`
      SELECT uid, record_id, flags, internal_date, size
      FROM rabbitmail_imap_messages
      WHERE account_id = ${accountId} AND mailbox = ${mailbox}
      ORDER BY uid ASC
    `;
		return rows.map(messageFromRow);
	}

	async createMailbox(accountId: string, nameValue: string): Promise<void> {
		const name = normalizeMailboxName(nameValue);

		if (!validMailboxName(name)) {
			throw new ImapMailboxError("Mailbox name is invalid");
		}

		const existing = await this.mailboxes(accountId);

		if (existing.some((mailbox) => mailbox.name === name)) {
			throw new ImapMailboxError("Mailbox already exists");
		}

		if (existing.length >= MAX_MAILBOXES) {
			throw new ImapMailboxError("Mailbox limit has been reached");
		}

		await this.#database`
      INSERT INTO rabbitmail_imap_mailboxes (account_id, name, uid_validity, uid_next)
      VALUES (${accountId}, ${name}, ${Math.floor(Date.now() / 1000)}, 1)
    `;
	}

	async deleteMailbox(accountId: string, nameValue: string): Promise<void> {
		const mailbox = await this.mailbox(accountId, nameValue);

		if (!mailbox) {
			throw new ImapMailboxError("Mailbox does not exist");
		}

		if (SPECIAL_USE.has(mailbox.name)) {
			throw new ImapMailboxError("This mailbox cannot be deleted");
		}

		const messages = await this.messages(accountId, mailbox.name);
		await this.expunge(
			accountId,
			mailbox.name,
			messages.map((message) => message.uid),
		);
		await this.#database`
      DELETE FROM rabbitmail_imap_mailboxes
      WHERE account_id = ${accountId} AND name = ${mailbox.name}
    `;
	}

	async renameMailbox(accountId: string, fromValue: string, toValue: string): Promise<void> {
		const from = await this.mailbox(accountId, fromValue);
		const to = normalizeMailboxName(toValue);

		if (!from) {
			throw new ImapMailboxError("Mailbox does not exist");
		}

		if (SPECIAL_USE.has(from.name)) {
			throw new ImapMailboxError("This mailbox cannot be renamed");
		}

		if (!validMailboxName(to) || (await this.mailbox(accountId, to))) {
			throw new ImapMailboxError("Mailbox name is invalid or already in use");
		}

		await this.#database.begin(async (transaction) => {
			await transaction`
        UPDATE rabbitmail_imap_mailboxes SET name = ${to}
        WHERE account_id = ${accountId} AND name = ${from.name}
      `;
			await transaction`
        UPDATE rabbitmail_imap_messages SET mailbox = ${to}
        WHERE account_id = ${accountId} AND mailbox = ${from.name}
      `;
		});
	}

	async #insert(
		accountId: string,
		mailbox: string,
		recordId: string,
		flags: string[],
		internalDate: string,
		size: number,
		onlyIfUnindexed: boolean,
	): Promise<number | null> {
		let assigned: number | null = null;

		await this.#database.begin(async (transaction) => {
			await transaction`
        UPDATE rabbitmail_imap_mailboxes SET uid_next = uid_next + 1
        WHERE account_id = ${accountId} AND name = ${mailbox}
      `;
			const rows = await transaction<MailboxRow[]>`
        SELECT name, uid_validity, uid_next FROM rabbitmail_imap_mailboxes
        WHERE account_id = ${accountId} AND name = ${mailbox}
        LIMIT 1
      `;

			if (!rows[0]) {
				throw new ImapMailboxError("Mailbox does not exist");
			}

			if (onlyIfUnindexed) {
				const indexed = await transaction<CountRow[]>`
          SELECT COUNT(*) AS amount FROM rabbitmail_imap_messages
          WHERE account_id = ${accountId} AND record_id = ${recordId}
        `;

				if (Number(indexed[0]?.amount ?? 0) > 0) {
					return;
				}
			}

			const uid = Number(rows[0].uid_next) - 1;
			await transaction`
        INSERT INTO rabbitmail_imap_messages (
          account_id, mailbox, uid, record_id, flags, internal_date, size
        ) VALUES (
          ${accountId}, ${mailbox}, ${uid}, ${recordId},
          ${flags.join(" ")}, ${internalDate}, ${size}
        )
      `;
			assigned = uid;
		});

		return assigned;
	}

	sync(accountId: string, vault: UnlockedVault): Promise<number> {
		return this.#exclusive(accountId, async () => {
			const names = new Map((await this.mailboxes(accountId)).map((mailbox) => [mailbox.name.toLowerCase(), mailbox.name]));
			const rows = await this.#database<UnindexedRow[]>`
        SELECT stored.record_id, stored.object_id, stored.mail_account_id
        FROM rabbitmail_vault_objects stored
        LEFT JOIN rabbitmail_imap_messages listed
          ON listed.account_id = stored.owner_id AND listed.record_id = stored.record_id
        WHERE stored.owner_id = ${accountId}
          AND stored.purpose = 'message'
          AND stored.mail_account_id = ${nativeAccount(accountId)}
          AND listed.record_id IS NULL
        ORDER BY stored.created_at ASC, stored.record_id ASC
        LIMIT ${SYNC_BATCH}
      `;
			let indexed = 0;

			for (const row of rows) {
				try {
					const descriptor: VaultObjectDescriptor = {
						accountId: row.mail_account_id,
						objectId: row.object_id,
						purpose: "message",
					};
					const plaintext = await decryptVaultObject(vault, await this.#messages.get(accountId, descriptor));

					try {
						const { metadata } = decodeStoredMailMessage(plaintext);
						const uid = await this.#insert(
							accountId,
							names.get(metadata.mailbox.toLowerCase()) ?? "INBOX",
							row.record_id,
							metadata.flags.filter(isFlag),
							metadata.internalDate ?? new Date().toISOString(),
							metadata.rawSize,
							true,
						);
						indexed += uid === null ? 0 : 1;
					} finally {
						plaintext.fill(0);
					}
				} catch (error) {
					console.error("Vault message could not be indexed for IMAP", error);
				}
			}

			return indexed;
		});
	}

	async load(accountId: string, vault: UnlockedVault, recordId: string): Promise<Buffer | null> {
		const record = await this.#objects.find(accountId, recordId);

		if (!record) {
			return null;
		}

		const plaintext = await decryptVaultObject(vault, await this.#messages.get(accountId, record.descriptor));

		try {
			return Buffer.from(decodeStoredMailMessage(plaintext).raw);
		} finally {
			plaintext.fill(0);
		}
	}

	async setFlags(accountId: string, mailbox: string, uid: number, flags: string[]): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_imap_messages SET flags = ${flags.join(" ")}
      WHERE account_id = ${accountId} AND mailbox = ${mailbox} AND uid = ${uid}
    `;
	}

	async append(
		accountId: string,
		registration: VaultRegistration,
		mailboxName: string,
		raw: Uint8Array,
		flags: string[],
		internalDate: Date,
	): Promise<{ uid: number; uidValidity: number; recordId: string }> {
		const mailbox = await this.mailbox(accountId, mailboxName);

		if (!mailbox) {
			throw new ImapMailboxError("Mailbox does not exist");
		}

		const descriptor: VaultObjectDescriptor = {
			accountId: nativeAccount(accountId),
			objectId: `imap:${crypto.randomUUID()}`,
			purpose: "message",
		};
		const plaintext = encodeLocalStoredMailMessage(
			{
				mailbox: mailbox.name,
				uidValidity: "1",
				uid: Math.max(1, internalDate.valueOf()),
				flags,
				internalDate: internalDate.toISOString(),
			},
			raw,
		);

		try {
			const reservation = await this.#quota?.reserveStorage(accountId, plaintext.byteLength);

			try {
				const encrypted = await this.#messages.put(accountId, registration, descriptor, plaintext);
				const summary = await encryptedMailSummary(registration, descriptor, plaintext);
				let uid: number | null;
				let recordId = "";

				try {
					uid = await this.#exclusive(accountId, async () => {
						const record = await this.#objects.save(accountId, encrypted, undefined, summary);
						recordId = record.id;
						const assigned = await this.#insert(accountId, mailbox.name, record.id, flags, internalDate.toISOString(), raw.byteLength, true);

						if (assigned !== null) {
							return assigned;
						}

						const rows = await this.#database<MessageRow[]>`
              SELECT uid, record_id, flags, internal_date, size
              FROM rabbitmail_imap_messages
              WHERE account_id = ${accountId} AND record_id = ${record.id}
              LIMIT 1
            `;
						return rows[0] ? Number(rows[0].uid) : null;
					});
				} catch (error) {
					await this.#messages.delete(accountId, descriptor).catch(() => undefined);
					throw error;
				}

				if (uid === null) {
					throw new ImapMailboxError("Message could not be indexed");
				}

				await reservation?.complete();
				return { uid, uidValidity: mailbox.uidValidity, recordId };
			} catch (error) {
				await reservation?.cancel().catch(() => undefined);
				throw error;
			}
		} finally {
			plaintext.fill(0);
		}
	}

	async copy(accountId: string, from: string, uids: number[], toName: string): Promise<{ uidValidity: number; pairs: Array<[number, number]> }> {
		const to = await this.mailbox(accountId, toName);

		if (!to) {
			throw new ImapMailboxError("Mailbox does not exist");
		}

		const wanted = new Set(uids);
		const pairs: Array<[number, number]> = [];

		for (const message of await this.messages(accountId, from)) {
			if (!wanted.has(message.uid)) {
				continue;
			}

			const uid = await this.#insert(accountId, to.name, message.recordId, message.flags, message.internalDate, message.size, false);

			if (uid !== null) {
				pairs.push([message.uid, uid]);
			}
		}

		return { uidValidity: to.uidValidity, pairs };
	}

	async move(accountId: string, from: string, uids: number[], toName: string): Promise<{ uidValidity: number; pairs: Array<[number, number]> }> {
		const result = await this.copy(accountId, from, uids, toName);

		for (const [uid] of result.pairs) {
			await this.#database`
        DELETE FROM rabbitmail_imap_messages
        WHERE account_id = ${accountId} AND mailbox = ${from} AND uid = ${uid}
      `;
		}

		return result;
	}

	async expunge(accountId: string, mailbox: string, uids: number[]): Promise<void> {
		const wanted = new Set(uids);

		for (const message of await this.messages(accountId, mailbox)) {
			if (!wanted.has(message.uid)) {
				continue;
			}

			await this.#database`
        DELETE FROM rabbitmail_imap_messages
        WHERE account_id = ${accountId} AND mailbox = ${mailbox} AND uid = ${message.uid}
      `;
			const remaining = await this.#database<CountRow[]>`
        SELECT COUNT(*) AS amount FROM rabbitmail_imap_messages
        WHERE account_id = ${accountId} AND record_id = ${message.recordId}
      `;

			if (Number(remaining[0]?.amount ?? 0) > 0) {
				continue;
			}

			const record = await this.#objects.find(accountId, message.recordId);

			if (record) {
				await this.#messages.delete(accountId, record.descriptor).catch(() => undefined);
				await this.#objects.delete(accountId, record.id);
			}
		}
	}

	async entries(accountId: string): Promise<ImapMailboxEntry[]> {
		const rows = await this.#database<EntryRow[]>`
      SELECT mailbox, uid, record_id, flags, internal_date, size
      FROM rabbitmail_imap_messages
      WHERE account_id = ${accountId}
      ORDER BY mailbox ASC, uid ASC
    `;
		return rows.map((row) => ({ ...messageFromRow(row), mailbox: row.mailbox }));
	}

	async folderCounts(accountId: string, range: DateRange = {}): Promise<Map<string, { total: number; unread: number }>> {
		const rows = await this.#database<Array<{ mailbox: string; total: number | string; unread: number | string | null }>>`
      SELECT mailbox, COUNT(*) AS total,
             SUM(CASE WHEN flags LIKE ${"%\\Seen%"} ESCAPE '!' THEN 0 ELSE 1 END) AS unread
      FROM rabbitmail_imap_messages
      WHERE account_id = ${accountId}
        AND internal_date >= ${range.since ?? ""} AND internal_date < ${range.until ?? "9999"}
      GROUP BY mailbox
    `;
		return new Map(rows.map((row) => [row.mailbox, { total: Number(row.total), unread: Number(row.unread ?? 0) }]));
	}

	async labelCounts(accountId: string, range: DateRange = {}): Promise<Map<string, { total: number; unread: number }>> {
		const rows = await this.#database<Array<{ flags: string; total: number | string; unread: number | string | null }>>`
      SELECT flags, COUNT(*) AS total,
             SUM(CASE WHEN flags LIKE ${"%\\Seen%"} ESCAPE '!' THEN 0 ELSE 1 END) AS unread
      FROM rabbitmail_imap_messages
      WHERE account_id = ${accountId} AND mailbox <> ${"Trash"} AND mailbox <> ${"Junk"}
        AND internal_date >= ${range.since ?? ""} AND internal_date < ${range.until ?? "9999"}
      GROUP BY flags
    `;
		const counts = new Map<string, { total: number; unread: number }>();

		for (const row of rows) {
			for (const keyword of labelKeywords(row.flags ? row.flags.split(" ") : [])) {
				const current = counts.get(keyword) ?? { total: 0, unread: 0 };
				counts.set(keyword, { total: current.total + Number(row.total), unread: current.unread + Number(row.unread ?? 0) });
			}
		}

		return counts;
	}

	async flagCount(accountId: string, flag: string, range: DateRange = {}): Promise<{ total: number; unread: number }> {
		const rows = await this.#database<Array<{ total: number | string; unread: number | string | null }>>`
      SELECT COUNT(*) AS total,
             SUM(CASE WHEN flags LIKE ${"%\\Seen%"} ESCAPE '!' THEN 0 ELSE 1 END) AS unread
      FROM rabbitmail_imap_messages
      WHERE account_id = ${accountId} AND mailbox <> ${"Trash"} AND mailbox <> ${"Junk"}
        AND (' ' || flags || ' ') LIKE ${keywordPattern(flag)} ESCAPE '!'
        AND internal_date >= ${range.since ?? ""} AND internal_date < ${range.until ?? "9999"}
    `;
		return { total: Number(rows[0]?.total ?? 0), unread: Number(rows[0]?.unread ?? 0) };
	}

	async labelPage(
		accountId: string,
		keyword: string,
		limit: number,
		range: DateRange = {},
		before: { internalDate: string; recordId: string } | null = null,
	): Promise<ImapMailboxEntry[]> {
		const date = before?.internalDate ?? "9999";
		const recordId = before?.recordId ?? "";
		const rows = await this.#database<EntryRow[]>`
      SELECT mailbox, uid, record_id, flags, internal_date, size
      FROM rabbitmail_imap_messages
      WHERE account_id = ${accountId} AND mailbox <> ${"Trash"} AND mailbox <> ${"Junk"}
        AND (' ' || flags || ' ') LIKE ${keywordPattern(keyword)} ESCAPE '!'
        AND internal_date >= ${range.since ?? ""} AND internal_date < ${range.until ?? "9999"}
        AND (internal_date < ${date} OR (internal_date = ${date} AND record_id < ${recordId}))
      ORDER BY internal_date DESC, record_id DESC
      LIMIT ${limit}
    `;
		return rows.map((row) => ({ ...messageFromRow(row), mailbox: row.mailbox })).filter((entry) => entry.flags.includes(keyword));
	}

	async removeKeyword(accountId: string, keyword: string): Promise<number> {
		const rows = await this.#database<RecordIdRow[]>`
      SELECT record_id FROM rabbitmail_imap_messages
      WHERE account_id = ${accountId} AND (' ' || flags || ' ') LIKE ${keywordPattern(keyword)} ESCAPE '!'
    `;
		const ids = [...new Set(rows.map((row) => row.record_id))];

		if (ids.length > 0) {
			await this.changeFlags(accountId, ids, [], [keyword]);
		}

		return ids.length;
	}

	async page(
		accountId: string,
		mailboxName: string,
		limit: number,
		range: DateRange = {},
		before: { internalDate: string; recordId: string } | null = null,
	): Promise<ImapMailboxEntry[]> {
		const mailbox = normalizeMailboxName(mailboxName);
		const date = before?.internalDate ?? "9999";
		const recordId = before?.recordId ?? "";
		const rows = await this.#database<EntryRow[]>`
      SELECT mailbox, uid, record_id, flags, internal_date, size
      FROM rabbitmail_imap_messages
      WHERE account_id = ${accountId} AND mailbox = ${mailbox}
        AND internal_date >= ${range.since ?? ""} AND internal_date < ${range.until ?? "9999"}
        AND (internal_date < ${date} OR (internal_date = ${date} AND record_id < ${recordId}))
      ORDER BY internal_date DESC, record_id DESC
      LIMIT ${limit}
    `;
		return rows.map((row) => ({ ...messageFromRow(row), mailbox: row.mailbox }));
	}

	async recordMailboxes(accountId: string, recordId: string): Promise<string[]> {
		const rows = await this.#database<Array<{ mailbox: string }>>`
      SELECT mailbox FROM rabbitmail_imap_messages
      WHERE account_id = ${accountId} AND record_id = ${recordId}
    `;
		return rows.map((row) => row.mailbox);
	}

	async unindexed(accountId: string): Promise<string[]> {
		const rows = await this.#database<RecordIdRow[]>`
      SELECT stored.record_id
      FROM rabbitmail_vault_objects stored
      LEFT JOIN rabbitmail_imap_messages listed
        ON listed.account_id = stored.owner_id AND listed.record_id = stored.record_id
      WHERE stored.owner_id = ${accountId}
        AND stored.purpose = 'message'
        AND stored.mail_account_id = ${nativeAccount(accountId)}
        AND listed.record_id IS NULL
      ORDER BY stored.created_at ASC, stored.record_id ASC
      LIMIT ${SYNC_BATCH}
    `;
		return rows.map((row) => row.record_id);
	}

	async indexRecord(accountId: string, recordId: string, mailboxName: string, flags: string[], internalDate: Date, size: number): Promise<boolean> {
		const record = await this.#objects.find(accountId, recordId);

		if (!record || record.descriptor.purpose !== "message" || record.descriptor.accountId !== nativeAccount(accountId)) {
			return false;
		}

		if (!Number.isSafeInteger(size) || size < 0 || !Number.isFinite(internalDate.valueOf())) {
			throw new ImapMailboxError("Message details are invalid");
		}

		const mailbox = await this.mailbox(accountId, mailboxName);
		const uid = await this.#exclusive(accountId, () =>
			this.#insert(accountId, mailbox?.name ?? "INBOX", record.id, normalizeFlags(flags), internalDate.toISOString(), size, true),
		);
		return uid !== null;
	}

	async recordEntries(accountId: string, recordId: string): Promise<ImapMailboxEntry[]> {
		const rows = await this.#database<EntryRow[]>`
      SELECT mailbox, uid, record_id, flags, internal_date, size
      FROM rabbitmail_imap_messages
      WHERE account_id = ${accountId} AND record_id = ${recordId}
      ORDER BY mailbox ASC, uid ASC
    `;
		return rows.map((row) => ({ ...messageFromRow(row), mailbox: row.mailbox }));
	}

	async #entriesFor(accountId: string, recordIds: string[]): Promise<ImapMailboxEntry[]> {
		const wanted = new Set(recordIds);
		return (await this.entries(accountId)).filter((entry) => wanted.has(entry.recordId));
	}

	async changeFlags(accountId: string, recordIds: string[], add: string[], remove: string[]): Promise<void> {
		const added = normalizeFlags(add);
		const removed = new Set(normalizeFlags(remove));

		for (const entry of await this.#entriesFor(accountId, recordIds)) {
			const next = [...new Set([...entry.flags, ...added])].filter((flag) => !removed.has(flag));
			await this.setFlags(accountId, entry.mailbox, entry.uid, next);
		}
	}

	async moveRecords(accountId: string, recordIds: string[], toName: string): Promise<void> {
		const target = await this.mailbox(accountId, toName);

		if (!target) {
			throw new ImapMailboxError("Mailbox does not exist");
		}

		const byMailbox = new Map<string, number[]>();

		for (const entry of await this.#entriesFor(accountId, recordIds)) {
			if (entry.mailbox !== target.name) {
				byMailbox.set(entry.mailbox, [...(byMailbox.get(entry.mailbox) ?? []), entry.uid]);
			}
		}

		for (const [mailbox, uids] of byMailbox) {
			await this.move(accountId, mailbox, uids, target.name);
		}
	}

	async returnRecord(accountId: string, recordId: string, fromName: string, toName: string, internalDate: Date, removeFlags: string[] = []): Promise<boolean> {
		const from = await this.mailbox(accountId, fromName);
		const to = await this.mailbox(accountId, toName);

		if (!from || !to) {
			throw new ImapMailboxError("Mailbox does not exist");
		}

		const removed = new Set(normalizeFlags(removeFlags));
		const entries = (await this.messages(accountId, from.name)).filter((message) => message.recordId === recordId);

		for (const entry of entries) {
			const flags = entry.flags.filter((flag) => !removed.has(flag));
			await this.#database.begin(async (transaction) => {
				await transaction`
          UPDATE rabbitmail_imap_mailboxes SET uid_next = uid_next + 1
          WHERE account_id = ${accountId} AND name = ${to.name}
        `;
				const rows = await transaction<MailboxRow[]>`
          SELECT name, uid_validity, uid_next FROM rabbitmail_imap_mailboxes
          WHERE account_id = ${accountId} AND name = ${to.name}
          LIMIT 1
        `;

				if (!rows[0]) {
					throw new ImapMailboxError("Mailbox does not exist");
				}

				await transaction`
          INSERT INTO rabbitmail_imap_messages (
            account_id, mailbox, uid, record_id, flags, internal_date, size
          ) VALUES (
            ${accountId}, ${to.name}, ${Number(rows[0].uid_next) - 1}, ${recordId},
            ${flags.join(" ")}, ${internalDate.toISOString()}, ${entry.size}
          )
        `;
				await transaction`
          DELETE FROM rabbitmail_imap_messages
          WHERE account_id = ${accountId} AND mailbox = ${from.name} AND uid = ${entry.uid}
        `;
			});
		}

		return entries.length > 0;
	}

	async deleteRecords(accountId: string, recordIds: string[]): Promise<void> {
		const byMailbox = new Map<string, number[]>();

		for (const entry of await this.#entriesFor(accountId, recordIds)) {
			byMailbox.set(entry.mailbox, [...(byMailbox.get(entry.mailbox) ?? []), entry.uid]);
		}

		for (const [mailbox, uids] of byMailbox) {
			await this.expunge(accountId, mailbox, uids);
		}
	}

	async emptyTrash(accountId: string): Promise<number> {
		const messages = await this.messages(accountId, "Trash");
		await this.expunge(
			accountId,
			"Trash",
			messages.map((message) => message.uid),
		);
		return messages.length;
	}
}
