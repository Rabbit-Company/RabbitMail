import type { SQL } from "bun";

export interface StoredSubmission {
	id: string;
	emailId: string;
	threadId: string;
	identityId: string;
	sendAt: string;
}

interface SubmissionRow {
	id: string;
	email_id: string;
	thread_id: string;
	identity_id: string;
	send_at: string;
}

const MAX_SUBMISSIONS = 2000;

function fromRow(row: SubmissionRow): StoredSubmission {
	return { id: row.id, emailId: row.email_id, threadId: row.thread_id, identityId: row.identity_id, sendAt: row.send_at };
}

export class JmapSubmissionRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async list(accountId: string): Promise<StoredSubmission[]> {
		const rows = await this.#database<SubmissionRow[]>`
      SELECT id, email_id, thread_id, identity_id, send_at FROM rabbitmail_jmap_submissions
      WHERE account_id = ${accountId}
      ORDER BY send_at DESC, id ASC
      LIMIT ${MAX_SUBMISSIONS}
    `;
		return rows.map(fromRow);
	}

	async add(accountId: string, submission: Omit<StoredSubmission, "id">): Promise<StoredSubmission> {
		const id = `S${Buffer.from(crypto.getRandomValues(new Uint8Array(15))).toString("base64url")}`;
		await this.#database`
      INSERT INTO rabbitmail_jmap_submissions (id, account_id, email_id, thread_id, identity_id, send_at)
      VALUES (${id}, ${accountId}, ${submission.emailId}, ${submission.threadId}, ${submission.identityId}, ${submission.sendAt})
    `;
		return { id, ...submission };
	}

	async remove(accountId: string, id: string): Promise<boolean> {
		const rows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_jmap_submissions WHERE account_id = ${accountId} AND id = ${id} LIMIT 1
    `;

		if (!rows[0]) {
			return false;
		}

		await this.#database`DELETE FROM rabbitmail_jmap_submissions WHERE account_id = ${accountId} AND id = ${id}`;
		return true;
	}

	async prune(before: Date): Promise<void> {
		await this.#database`DELETE FROM rabbitmail_jmap_submissions WHERE send_at < ${before.toISOString()}`;
	}
}
