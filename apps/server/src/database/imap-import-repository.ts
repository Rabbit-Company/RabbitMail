import type { SQL } from "bun";
import type { MailServerSettings } from "../mail/types.ts";

export type ImapImportStatus = "never" | "running" | "done" | "failed";

export interface ImapImport extends MailServerSettings {
	id: string;
	accountId: string;
	keepSyncing: boolean;
	includeJunk: boolean;
	createdAt: string;
	lastStartedAt: string | null;
	lastFinishedAt: string | null;
	lastStatus: ImapImportStatus;
	lastError: string | null;
}

export interface ImapImportFolder {
	source: string;
	target: string;
	uidValidity: string;
	lastUid: number;
	total: number;
	imported: number;
	skipped: number;
}

export interface ImportedMessage {
	recordId: string;
	uid: number;
	flags: string[];
}

interface ImportRow {
	id: string;
	account_id: string;
	host: string;
	port: number | bigint | string;
	security: string;
	username: string;
	keep_syncing: number | bigint | string | boolean;
	include_junk: number | bigint | string | boolean;
	created_at: string;
	last_started_at: string | null;
	last_finished_at: string | null;
	last_status: string;
	last_error: string | null;
}

interface FolderRow {
	source: string;
	target: string;
	uid_validity: string;
	last_uid: number | bigint | string;
	total: number | bigint | string;
	imported: number | bigint | string;
	skipped: number | bigint | string;
}

interface MessageRow {
	record_id: string;
	uid: number | bigint | string;
	flags: string;
}

function flag(value: number | bigint | string | boolean): boolean {
	return value === true || Number(value) === 1;
}

function importFromRow(row: ImportRow): ImapImport {
	return {
		id: row.id,
		accountId: row.account_id,
		host: row.host,
		port: Number(row.port),
		security: row.security === "starttls" ? "starttls" : "tls",
		username: row.username,
		keepSyncing: flag(row.keep_syncing),
		includeJunk: flag(row.include_junk),
		createdAt: row.created_at,
		lastStartedAt: row.last_started_at,
		lastFinishedAt: row.last_finished_at,
		lastStatus: (["never", "running", "done", "failed"] as const).find((status) => status === row.last_status) ?? "never",
		lastError: row.last_error,
	};
}

function folderFromRow(row: FolderRow): ImapImportFolder {
	return {
		source: row.source,
		target: row.target,
		uidValidity: row.uid_validity,
		lastUid: Number(row.last_uid),
		total: Number(row.total),
		imported: Number(row.imported),
		skipped: Number(row.skipped),
	};
}

export class ImapImportRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async get(accountId: string): Promise<ImapImport | null> {
		const rows = await this.#database<ImportRow[]>`
      SELECT id, account_id, host, port, security, username, keep_syncing, include_junk,
        created_at, last_started_at, last_finished_at, last_status, last_error
      FROM rabbitmail_imap_imports
      WHERE account_id = ${accountId}
      LIMIT 1
    `;
		return rows[0] ? importFromRow(rows[0]) : null;
	}

	async secret(accountId: string): Promise<{ id: string; secret: string } | null> {
		const rows = await this.#database<Array<{ id: string; secret: string }>>`
      SELECT id, secret FROM rabbitmail_imap_imports WHERE account_id = ${accountId} LIMIT 1
    `;
		return rows[0] ?? null;
	}

	async create(
		accountId: string,
		id: string,
		server: MailServerSettings,
		secret: string,
		options: { keepSyncing: boolean; includeJunk: boolean },
		now = new Date(),
	): Promise<ImapImport> {
		await this.#database.begin(async (transaction) => {
			await transaction`DELETE FROM rabbitmail_imap_imports WHERE account_id = ${accountId}`;
			await transaction`
        INSERT INTO rabbitmail_imap_imports (
          id, account_id, host, port, security, username, secret, keep_syncing, include_junk,
          created_at, last_started_at, last_finished_at, last_status, last_error
        ) VALUES (
          ${id}, ${accountId}, ${server.host}, ${server.port}, ${server.security}, ${server.username}, ${secret},
          ${options.keepSyncing ? 1 : 0}, ${options.includeJunk ? 1 : 0}, ${now.toISOString()}, ${null}, ${null}, ${"never"}, ${null}
        )
      `;
		});
		return (await this.get(accountId))!;
	}

	async setOptions(accountId: string, options: { keepSyncing?: boolean; includeJunk?: boolean }): Promise<ImapImport | null> {
		const current = await this.get(accountId);

		if (!current) {
			return null;
		}

		await this.#database`
      UPDATE rabbitmail_imap_imports
      SET keep_syncing = ${(options.keepSyncing ?? current.keepSyncing) ? 1 : 0},
        include_junk = ${(options.includeJunk ?? current.includeJunk) ? 1 : 0}
      WHERE account_id = ${accountId}
    `;
		return this.get(accountId);
	}

	async delete(accountId: string): Promise<void> {
		await this.#database`DELETE FROM rabbitmail_imap_imports WHERE account_id = ${accountId}`;
	}

	async markStarted(id: string, now = new Date()): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_imap_imports SET last_started_at = ${now.toISOString()}, last_status = ${"running"}, last_error = ${null}
      WHERE id = ${id}
    `;
	}

	async markFinished(id: string, error: string | null, now = new Date()): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_imap_imports
      SET last_finished_at = ${now.toISOString()}, last_status = ${error ? "failed" : "done"}, last_error = ${error ? error.slice(0, 500) : null}
      WHERE id = ${id}
    `;
	}

	async resetRunning(): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_imap_imports SET last_status = ${"failed"}, last_error = ${"The server restarted during the import. Run it again to continue."}
      WHERE last_status = ${"running"}
    `;
	}

	async due(before: Date): Promise<string[]> {
		const rows = await this.#database<Array<{ account_id: string }>>`
      SELECT account_id FROM rabbitmail_imap_imports
      WHERE keep_syncing = 1 AND last_status <> ${"running"}
        AND (last_finished_at IS NULL OR last_finished_at < ${before.toISOString()})
      ORDER BY last_finished_at ASC
    `;
		return rows.map((row) => row.account_id);
	}

	async folders(importId: string): Promise<ImapImportFolder[]> {
		const rows = await this.#database<FolderRow[]>`
      SELECT source, target, uid_validity, last_uid, total, imported, skipped
      FROM rabbitmail_imap_import_folders
      WHERE import_id = ${importId}
      ORDER BY source ASC
    `;
		return rows.map(folderFromRow);
	}

	async saveFolder(importId: string, folder: ImapImportFolder, now = new Date()): Promise<void> {
		await this.#database.begin(async (transaction) => {
			await transaction`DELETE FROM rabbitmail_imap_import_folders WHERE import_id = ${importId} AND source = ${folder.source}`;
			await transaction`
        INSERT INTO rabbitmail_imap_import_folders (
          import_id, source, target, uid_validity, last_uid, total, imported, skipped, updated_at
        ) VALUES (
          ${importId}, ${folder.source}, ${folder.target}, ${folder.uidValidity}, ${folder.lastUid},
          ${folder.total}, ${folder.imported}, ${folder.skipped}, ${now.toISOString()}
        )
      `;
		});
	}

	async known(accountId: string, digest: string): Promise<boolean> {
		const rows = await this.#database<Array<{ digest: string }>>`
      SELECT digest FROM rabbitmail_imap_import_messages WHERE account_id = ${accountId} AND digest = ${digest} LIMIT 1
    `;
		return rows.length > 0;
	}

	async remember(
		accountId: string,
		digest: string,
		recordId: string,
		importId: string,
		source: string,
		uidValidity: string,
		uid: number,
		flags: string[],
	): Promise<void> {
		await this.#database`
      INSERT INTO rabbitmail_imap_import_messages (account_id, digest, record_id, import_id, source, uid_validity, uid, flags)
      VALUES (${accountId}, ${digest}, ${recordId}, ${importId}, ${source}, ${uidValidity}, ${uid}, ${flags.join(" ").slice(0, 1000)})
    `;
	}

	async imported(importId: string, source: string, uidValidity: string): Promise<ImportedMessage[]> {
		const rows = await this.#database<MessageRow[]>`
      SELECT record_id, uid, flags FROM rabbitmail_imap_import_messages
      WHERE import_id = ${importId} AND source = ${source} AND uid_validity = ${uidValidity}
    `;
		return rows.map((row) => ({ recordId: row.record_id, uid: Number(row.uid), flags: row.flags ? row.flags.split(" ") : [] }));
	}

	async updateFlags(accountId: string, recordId: string, flags: string[]): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_imap_import_messages SET flags = ${flags.join(" ").slice(0, 1000)}
      WHERE account_id = ${accountId} AND record_id = ${recordId}
    `;
	}
}
