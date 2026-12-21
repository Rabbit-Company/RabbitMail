import type { SQL } from "bun";
import type { CredentialCipher } from "../auth/credential-cipher.ts";
import {
	parseMailAccountConfiguration,
	type CreateMailAccountInput,
	type MailAccount,
	type MailAccountCredentials,
	type MailAccountConfiguration,
} from "../mail/types.ts";

interface MailAccountRow {
	id: string;
	owner_id: string;
	label: string;
	email: string;
	display_name: string;
	imap_host: string;
	imap_port: number;
	imap_security: string;
	imap_username: string;
	smtp_host: string;
	smtp_port: number;
	smtp_security: string;
	smtp_username: string;
	encrypted_credentials: string;
	sync_interval_minutes: number;
	last_synced_at: string | null;
	last_sync_error: string | null;
	created_at: string;
	updated_at: string;
}

export const SYNC_INTERVALS = [0, 5, 10, 30, 60] as const;
export const DEFAULT_SYNC_INTERVAL = 10;

export interface MailAccountSync {
	intervalMinutes: number;
	lastSyncedAt: string | null;
	lastError: string | null;
}

export interface ListedMailAccount extends MailAccount {
	sync: MailAccountSync;
}

export interface DueMailAccount {
	ownerId: string;
	id: string;
}

export interface MailAccountWithCredentials {
	account: MailAccount;
	credentials: MailAccountCredentials;
}

function configurationFromRow(row: MailAccountRow): MailAccountConfiguration {
	return parseMailAccountConfiguration({
		label: row.label,
		email: row.email,
		displayName: row.display_name,
		imap: {
			host: row.imap_host,
			port: Number(row.imap_port),
			security: row.imap_security,
			username: row.imap_username,
		},
		smtp: {
			host: row.smtp_host,
			port: Number(row.smtp_port),
			security: row.smtp_security,
			username: row.smtp_username,
		},
	});
}

function publicAccount(row: MailAccountRow): ListedMailAccount {
	return {
		id: row.id,
		...configurationFromRow(row),
		sync: {
			intervalMinutes: Number(row.sync_interval_minutes),
			lastSyncedAt: row.last_synced_at,
			lastError: row.last_sync_error,
		},
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export function syncIsDue(intervalMinutes: number, lastSyncedAt: string | null, now: Date): boolean {
	if (intervalMinutes <= 0) {
		return false;
	}

	const last = lastSyncedAt ? Date.parse(lastSyncedAt) : Number.NaN;
	return Number.isNaN(last) || now.getTime() - last >= intervalMinutes * 60_000;
}

export class MailAccountRepository {
	readonly #database: SQL;
	readonly #credentials: CredentialCipher;

	constructor(database: SQL, credentials: CredentialCipher) {
		this.#database = database;
		this.#credentials = credentials;
	}

	async create(ownerId: string, input: CreateMailAccountInput, now = new Date()): Promise<ListedMailAccount> {
		const id = crypto.randomUUID();
		const createdAt = now.toISOString();
		const encryptedCredentials = await this.#credentials.encrypt(ownerId, id, input.credentials);

		await this.#database`
      INSERT INTO rabbitmail_mail_accounts (
        id, owner_id, label, email, display_name,
        imap_host, imap_port, imap_security, imap_username,
        smtp_host, smtp_port, smtp_security, smtp_username,
        encrypted_credentials, created_at, updated_at
      ) VALUES (
        ${id}, ${ownerId}, ${input.label}, ${input.email}, ${input.displayName},
        ${input.imap.host}, ${input.imap.port}, ${input.imap.security}, ${input.imap.username},
        ${input.smtp.host}, ${input.smtp.port}, ${input.smtp.security}, ${input.smtp.username},
        ${encryptedCredentials}, ${createdAt}, ${createdAt}
      )
    `;

		return {
			id,
			label: input.label,
			email: input.email,
			displayName: input.displayName,
			imap: input.imap,
			smtp: input.smtp,
			sync: { intervalMinutes: DEFAULT_SYNC_INTERVAL, lastSyncedAt: null, lastError: null },
			createdAt,
			updatedAt: createdAt,
		};
	}

	async list(ownerId: string): Promise<ListedMailAccount[]> {
		const rows = await this.#database<MailAccountRow[]>`
      SELECT id, owner_id, label, email, display_name,
             imap_host, imap_port, imap_security, imap_username,
             smtp_host, smtp_port, smtp_security, smtp_username,
             encrypted_credentials, sync_interval_minutes, last_synced_at, last_sync_error,
             created_at, updated_at
      FROM rabbitmail_mail_accounts
      WHERE owner_id = ${ownerId}
      ORDER BY created_at ASC, id ASC
    `;
		return rows.map(publicAccount);
	}

	async find(ownerId: string, id: string): Promise<ListedMailAccount | null> {
		const row = await this.#findRow(ownerId, id);
		return row ? publicAccount(row) : null;
	}

	async withCredentials(ownerId: string, id: string): Promise<MailAccountWithCredentials | null> {
		const row = await this.#findRow(ownerId, id);

		if (!row) {
			return null;
		}

		return {
			account: publicAccount(row),
			credentials: await this.#credentials.decrypt(ownerId, id, row.encrypted_credentials),
		};
	}

	async setSyncInterval(ownerId: string, id: string, minutes: number, now = new Date()): Promise<ListedMailAccount | null> {
		if (!(SYNC_INTERVALS as readonly number[]).includes(minutes)) {
			throw new TypeError("Choose how often to check: off, 5, 10, 30 or 60 minutes");
		}

		if (!(await this.find(ownerId, id))) {
			return null;
		}

		await this.#database`
      UPDATE rabbitmail_mail_accounts
      SET sync_interval_minutes = ${minutes}, updated_at = ${now.toISOString()}
      WHERE owner_id = ${ownerId} AND id = ${id}
    `;
		return this.find(ownerId, id);
	}

	async update(ownerId: string, id: string, input: CreateMailAccountInput, now = new Date()): Promise<ListedMailAccount | null> {
		if (!(await this.find(ownerId, id))) {
			return null;
		}

		const encryptedCredentials = await this.#credentials.encrypt(ownerId, id, input.credentials);
		await this.#database`
      UPDATE rabbitmail_mail_accounts
      SET label = ${input.label}, email = ${input.email}, display_name = ${input.displayName},
          imap_host = ${input.imap.host}, imap_port = ${input.imap.port}, imap_security = ${input.imap.security}, imap_username = ${input.imap.username},
          smtp_host = ${input.smtp.host}, smtp_port = ${input.smtp.port}, smtp_security = ${input.smtp.security}, smtp_username = ${input.smtp.username},
          encrypted_credentials = ${encryptedCredentials}, last_sync_error = ${null}, updated_at = ${now.toISOString()}
      WHERE owner_id = ${ownerId} AND id = ${id}
    `;
		return this.find(ownerId, id);
	}

	async recordSync(ownerId: string, id: string, error: string | null, now = new Date()): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_mail_accounts
      SET last_synced_at = ${now.toISOString()}, last_sync_error = ${error === null ? null : error.slice(0, 300)}
      WHERE owner_id = ${ownerId} AND id = ${id}
    `;
	}

	async dueForSync(now = new Date()): Promise<DueMailAccount[]> {
		const rows = await this.#database<Array<{ id: string; owner_id: string; sync_interval_minutes: number; last_synced_at: string | null }>>`
      SELECT id, owner_id, sync_interval_minutes, last_synced_at
      FROM rabbitmail_mail_accounts
      WHERE sync_interval_minutes > 0
      ORDER BY last_synced_at ASC, id ASC
    `;
		return rows.filter((row) => syncIsDue(Number(row.sync_interval_minutes), row.last_synced_at, now)).map((row) => ({ ownerId: row.owner_id, id: row.id }));
	}

	async delete(ownerId: string, id: string): Promise<boolean> {
		const current = await this.find(ownerId, id);

		if (!current) {
			return false;
		}

		await this.#database`
      DELETE FROM rabbitmail_mail_accounts
      WHERE owner_id = ${ownerId} AND id = ${id}
    `;
		return true;
	}

	async #findRow(ownerId: string, id: string): Promise<MailAccountRow | null> {
		if (!/^[0-9a-f-]{36}$/u.test(id)) {
			return null;
		}

		const rows = await this.#database<MailAccountRow[]>`
      SELECT id, owner_id, label, email, display_name,
             imap_host, imap_port, imap_security, imap_username,
             smtp_host, smtp_port, smtp_security, smtp_username,
             encrypted_credentials, sync_interval_minutes, last_synced_at, last_sync_error,
             created_at, updated_at
      FROM rabbitmail_mail_accounts
      WHERE owner_id = ${ownerId} AND id = ${id}
      LIMIT 1
    `;
		return rows[0] ?? null;
	}
}
