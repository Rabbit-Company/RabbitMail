import type { SQL } from "bun";

interface MailSyncStateRow {
	owner_id: string;
	mail_account_id: string;
	mailbox: string;
	uid_validity: string;
	last_uid: number | bigint | string;
	updated_at: string;
}

export interface MailSyncState {
	ownerId: string;
	mailAccountId: string;
	mailbox: string;
	uidValidity: string;
	lastUid: number;
	updatedAt: string;
}

function fromRow(row: MailSyncStateRow): MailSyncState {
	const lastUid = Number(row.last_uid);

	if (!Number.isSafeInteger(lastUid) || lastUid < 0) {
		throw new TypeError("Stored mail sync UID is invalid");
	}

	return {
		ownerId: row.owner_id,
		mailAccountId: row.mail_account_id,
		mailbox: row.mailbox,
		uidValidity: row.uid_validity,
		lastUid,
		updatedAt: row.updated_at,
	};
}

function validate(uidValidity: string, lastUid: number): void {
	if (!/^[0-9]+$/u.test(uidValidity)) {
		throw new TypeError("Mail sync UIDVALIDITY is invalid");
	}

	if (!Number.isSafeInteger(lastUid) || lastUid < 0) {
		throw new TypeError("Mail sync UID is invalid");
	}
}

export class MailSyncStateRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async get(ownerId: string, mailAccountId: string, mailbox: string): Promise<MailSyncState | null> {
		const rows = await this.#database<MailSyncStateRow[]>`
      SELECT owner_id, mail_account_id, mailbox, uid_validity, last_uid, updated_at
      FROM rabbitmail_mail_sync_state
      WHERE owner_id = ${ownerId}
        AND mail_account_id = ${mailAccountId}
        AND mailbox = ${mailbox}
      LIMIT 1
    `;
		return rows[0] ? fromRow(rows[0]) : null;
	}

	async save(ownerId: string, mailAccountId: string, mailbox: string, uidValidity: string, lastUid: number, now = new Date()): Promise<MailSyncState> {
		validate(uidValidity, lastUid);
		const updatedAt = now.toISOString();
		const current = await this.get(ownerId, mailAccountId, mailbox);

		if (current) {
			await this.#database`
        UPDATE rabbitmail_mail_sync_state
        SET uid_validity = ${uidValidity}, last_uid = ${lastUid}, updated_at = ${updatedAt}
        WHERE owner_id = ${ownerId}
          AND mail_account_id = ${mailAccountId}
          AND mailbox = ${mailbox}
      `;
		} else {
			await this.#database`
        INSERT INTO rabbitmail_mail_sync_state (
          owner_id, mail_account_id, mailbox, uid_validity, last_uid, updated_at
        ) VALUES (
          ${ownerId}, ${mailAccountId}, ${mailbox}, ${uidValidity}, ${lastUid}, ${updatedAt}
        )
      `;
		}

		return {
			ownerId,
			mailAccountId,
			mailbox,
			uidValidity,
			lastUid,
			updatedAt,
		};
	}
}
