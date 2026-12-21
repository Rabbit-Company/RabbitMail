import type { SQL } from "bun";

export const SYNCED_FLAGS = ["\\Flagged", "\\Seen"] as const;
export const CONNECTED_FOLDERS = ["INBOX", "Archive", "Junk", "Trash"] as const;

export type ConnectedFolder = (typeof CONNECTED_FOLDERS)[number];

export interface RemoteLocation {
	mailbox: string;
	uidValidity: string;
	uid: number;
}

export interface ConnectedMessageState {
	id: string;
	accountId: string;
	folder: ConnectedFolder;
	flags: string[];
}

export interface ConnectedMessage extends ConnectedMessageState {
	remoteFolder: ConnectedFolder;
	remoteFlags: string[];
	remote: RemoteLocation | null;
	deleted: boolean;
}

interface ConnectedMessageRow {
	record_id: string;
	mail_account_id: string;
	folder: string;
	flags: string;
	remote_folder: string;
	remote_flags: string;
	remote_mailbox: string | null;
	remote_uid_validity: string | null;
	remote_uid: number | bigint | string | null;
	deleted: number | bigint | string | boolean;
}

export function syncedFlags(flags: readonly string[]): string[] {
	const wanted = new Set(flags.map((flag) => flag.toLowerCase()));
	return SYNCED_FLAGS.filter((flag) => wanted.has(flag.toLowerCase()));
}

export function isConnectedFolder(value: unknown): value is ConnectedFolder {
	return typeof value === "string" && (CONNECTED_FOLDERS as readonly string[]).includes(value);
}

function folderOf(value: string): ConnectedFolder {
	return isConnectedFolder(value) ? value : "INBOX";
}

function flagsOf(value: string): string[] {
	return syncedFlags(value.split(" ").filter(Boolean));
}

function fromRow(row: ConnectedMessageRow): ConnectedMessage {
	const uid = row.remote_uid === null ? null : Number(row.remote_uid);
	const remote =
		row.remote_mailbox !== null && row.remote_uid_validity !== null && uid !== null && Number.isSafeInteger(uid) && uid > 0
			? { mailbox: row.remote_mailbox, uidValidity: row.remote_uid_validity, uid }
			: null;

	return {
		id: row.record_id,
		accountId: row.mail_account_id,
		folder: folderOf(row.folder),
		flags: flagsOf(row.flags),
		remoteFolder: folderOf(row.remote_folder),
		remoteFlags: flagsOf(row.remote_flags),
		remote,
		deleted: Boolean(Number(row.deleted)),
	};
}

export function needsPush(message: ConnectedMessage): boolean {
	return message.deleted || message.folder !== message.remoteFolder || message.flags.join(" ") !== message.remoteFlags.join(" ");
}

export function parseRemoteObjectId(objectId: string): RemoteLocation | null {
	const match = /^imap:([A-Za-z0-9_-]+):([0-9]+):([0-9]+)$/u.exec(objectId);

	if (!match) {
		return null;
	}

	const uid = Number(match[3]);
	const mailbox = Buffer.from(match[1]!, "base64url").toString("utf8");
	return mailbox && Number.isSafeInteger(uid) && uid > 0 ? { mailbox, uidValidity: match[2]!, uid } : null;
}

export class MailAccountMessageRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async #rows(ownerId: string, accountId?: string): Promise<ConnectedMessage[]> {
		const rows = accountId
			? await this.#database<ConnectedMessageRow[]>`
          SELECT record_id, mail_account_id, folder, flags, remote_folder, remote_flags, remote_mailbox, remote_uid_validity, remote_uid, deleted
          FROM rabbitmail_mail_account_messages
          WHERE owner_id = ${ownerId} AND mail_account_id = ${accountId}
        `
			: await this.#database<ConnectedMessageRow[]>`
          SELECT record_id, mail_account_id, folder, flags, remote_folder, remote_flags, remote_mailbox, remote_uid_validity, remote_uid, deleted
          FROM rabbitmail_mail_account_messages
          WHERE owner_id = ${ownerId}
        `;
		return rows.map(fromRow);
	}

	async states(ownerId: string): Promise<ConnectedMessageState[]> {
		return (await this.#rows(ownerId))
			.filter((message) => !message.deleted)
			.map((message) => ({ id: message.id, accountId: message.accountId, folder: message.folder, flags: message.flags }));
	}

	async forAccount(ownerId: string, accountId: string): Promise<ConnectedMessage[]> {
		return this.#rows(ownerId, accountId);
	}

	async find(ownerId: string, recordId: string): Promise<ConnectedMessage | null> {
		const rows = await this.#database<ConnectedMessageRow[]>`
      SELECT record_id, mail_account_id, folder, flags, remote_folder, remote_flags, remote_mailbox, remote_uid_validity, remote_uid, deleted
      FROM rabbitmail_mail_account_messages
      WHERE owner_id = ${ownerId} AND record_id = ${recordId}
      LIMIT 1
    `;
		return rows[0] ? fromRow(rows[0]) : null;
	}

	async track(
		ownerId: string,
		accountId: string,
		recordId: string,
		remote: RemoteLocation | null,
		flags: readonly string[],
		folder: ConnectedFolder = "INBOX",
		now = new Date(),
	): Promise<void> {
		if (await this.find(ownerId, recordId)) {
			return;
		}

		const kept = syncedFlags(flags).join(" ");
		await this.#database`
      INSERT INTO rabbitmail_mail_account_messages (
        owner_id, record_id, mail_account_id, folder, flags, remote_folder, remote_flags,
        remote_mailbox, remote_uid_validity, remote_uid, deleted, updated_at
      ) VALUES (
        ${ownerId}, ${recordId}, ${accountId}, ${folder}, ${kept}, ${folder}, ${kept},
        ${remote?.mailbox ?? null}, ${remote?.uidValidity ?? null}, ${remote?.uid ?? null}, ${0}, ${now.toISOString()}
      )
    `;
	}

	async #update(ownerId: string, message: ConnectedMessage, now: Date): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_mail_account_messages
      SET folder = ${message.folder}, flags = ${message.flags.join(" ")},
          remote_folder = ${message.remoteFolder}, remote_flags = ${message.remoteFlags.join(" ")},
          remote_mailbox = ${message.remote?.mailbox ?? null}, remote_uid_validity = ${message.remote?.uidValidity ?? null},
          remote_uid = ${message.remote?.uid ?? null}, deleted = ${message.deleted ? 1 : 0}, updated_at = ${now.toISOString()}
      WHERE owner_id = ${ownerId} AND record_id = ${message.id}
    `;
	}

	async #change(ownerId: string, ids: readonly string[], apply: (message: ConnectedMessage) => ConnectedMessage, now: Date): Promise<string[]> {
		const wanted = new Set(ids);
		const accounts = new Set<string>();

		for (const message of await this.#rows(ownerId)) {
			if (!wanted.has(message.id) || message.deleted) {
				continue;
			}

			const changed = apply(message);

			if (changed.folder !== message.folder || changed.flags.join(" ") !== message.flags.join(" ")) {
				await this.#update(ownerId, changed, now);
				accounts.add(message.accountId);
			}
		}

		return [...accounts];
	}

	changeFlags(ownerId: string, ids: readonly string[], add: readonly string[], remove: readonly string[], now = new Date()): Promise<string[]> {
		const added = syncedFlags(add);
		const removed = new Set(syncedFlags(remove));
		return this.#change(
			ownerId,
			ids,
			(message) => ({ ...message, flags: syncedFlags([...message.flags, ...added].filter((flag) => !removed.has(flag))) }),
			now,
		);
	}

	move(ownerId: string, ids: readonly string[], folder: ConnectedFolder, now = new Date()): Promise<string[]> {
		return this.#change(ownerId, ids, (message) => ({ ...message, folder }), now);
	}

	async markDeleted(ownerId: string, recordId: string, now = new Date()): Promise<string | null> {
		const message = await this.find(ownerId, recordId);

		if (!message || message.deleted) {
			return null;
		}

		if (!message.remote) {
			await this.forget(ownerId, recordId);
			return null;
		}

		await this.#update(ownerId, { ...message, deleted: true }, now);
		return message.accountId;
	}

	async pushed(ownerId: string, message: ConnectedMessage, remote: RemoteLocation | null, now = new Date()): Promise<void> {
		const current = await this.find(ownerId, message.id);

		if (!current) {
			return;
		}

		await this.#update(
			ownerId,
			{
				...current,
				remoteFolder: message.folder,
				remoteFlags: message.flags,
				remote,
			},
			now,
		);
	}

	async remoteChanged(ownerId: string, recordId: string, change: { flags?: readonly string[]; leftInbox?: boolean }, now = new Date()): Promise<void> {
		const current = await this.find(ownerId, recordId);

		if (!current || current.deleted || needsPush(current)) {
			return;
		}

		const flags = change.flags ? syncedFlags(change.flags) : current.flags;
		const folder = change.leftInbox ? "Archive" : current.folder;
		await this.#update(
			ownerId,
			{
				...current,
				folder,
				flags,
				remoteFolder: folder,
				remoteFlags: flags,
				remote: change.leftInbox ? null : current.remote,
			},
			now,
		);
	}

	async forget(ownerId: string, recordId: string): Promise<void> {
		await this.#database`
      DELETE FROM rabbitmail_mail_account_messages
      WHERE owner_id = ${ownerId} AND record_id = ${recordId}
    `;
	}

	async untracked(ownerId: string, accountId: string): Promise<Array<{ recordId: string; objectId: string }>> {
		const rows = await this.#database<Array<{ record_id: string; object_id: string }>>`
      SELECT stored.record_id, stored.object_id
      FROM rabbitmail_vault_objects stored
      LEFT JOIN rabbitmail_mail_account_messages tracked
        ON tracked.owner_id = stored.owner_id AND tracked.record_id = stored.record_id
      WHERE stored.owner_id = ${ownerId}
        AND stored.mail_account_id = ${accountId}
        AND stored.purpose = 'message'
        AND tracked.record_id IS NULL
    `;
		return rows.map((row) => ({ recordId: row.record_id, objectId: row.object_id }));
	}
}
