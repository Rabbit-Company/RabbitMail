import type { SQL } from "bun";
import { parseEncryptedVaultObject, type EncryptedVaultObject, type VaultObjectDescriptor, type VaultObjectPurpose } from "@rabbitmail/protocol";

interface VaultObjectRow {
	owner_id: string;
	record_id: string;
	object_id: string;
	mail_account_id: string;
	purpose: string;
	key_id: string;
	plaintext_size: number | bigint | string;
	created_at: string;
	updated_at: string;
}

interface SummaryRow {
	record_id: string;
	summary: string | null;
}

export const MAX_STORED_SUMMARY_LENGTH = 60_000;

export class InvalidSummaryError extends TypeError {
	constructor(message = "Message summary is invalid") {
		super(message);
		this.name = "InvalidSummaryError";
	}
}

export function summaryMatches(record: Pick<VaultObjectRecord, "descriptor" | "keyId">, summary: EncryptedVaultObject): boolean {
	return (
		record.descriptor.purpose === "message" &&
		summary.descriptor.purpose === "summary" &&
		summary.descriptor.accountId === record.descriptor.accountId &&
		summary.descriptor.objectId === record.descriptor.objectId &&
		summary.keyId === record.keyId
	);
}

function serializedSummary(record: Pick<VaultObjectRecord, "descriptor" | "keyId">, summary: EncryptedVaultObject | undefined): string | null {
	if (!summary) {
		return null;
	}

	if (!summaryMatches(record, summary)) {
		throw new InvalidSummaryError("Message summary does not belong to this message");
	}

	const serialized = JSON.stringify(summary);

	if (serialized.length > MAX_STORED_SUMMARY_LENGTH) {
		throw new InvalidSummaryError("Message summary is too large");
	}

	return serialized;
}

export interface DateRange {
	since?: string;
	until?: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/u;

export function parseDateRange(since: string | null, until: string | null): DateRange {
	const parse = (value: string | null, name: string): string | undefined => {
		if (value === null || value === "") {
			return undefined;
		}

		const time = ISO_DATE.test(value) ? Date.parse(value) : Number.NaN;

		if (!Number.isFinite(time)) {
			throw new RangeError(`${name} must be a date`);
		}

		return new Date(time).toISOString();
	};
	const range = { since: parse(since, "since"), until: parse(until, "until") };

	if (range.since && range.until && range.since >= range.until) {
		throw new RangeError("since must be earlier than until");
	}

	return {
		...(range.since && { since: range.since }),
		...(range.until && { until: range.until }),
	};
}

export interface VaultObjectRecord {
	id: string;
	descriptor: VaultObjectDescriptor;
	keyId: string;
	plaintextSize: number;
	createdAt: string;
	updatedAt: string;
}

const PURPOSES = new Set<VaultObjectPurpose>(["message", "attachment", "draft", "private-key", "public-key"]);

async function recordId(descriptor: VaultObjectDescriptor): Promise<string> {
	const canonical = JSON.stringify([descriptor.accountId, descriptor.objectId, descriptor.purpose]);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
	return Buffer.from(digest).toString("base64url");
}

function fromRow(row: VaultObjectRow): VaultObjectRecord {
	if (!PURPOSES.has(row.purpose as VaultObjectPurpose)) {
		throw new TypeError("Stored vault object purpose is invalid");
	}

	const plaintextSize = Number(row.plaintext_size);

	if (!Number.isSafeInteger(plaintextSize) || plaintextSize < 0) {
		throw new TypeError("Stored vault object size is invalid");
	}

	return {
		id: row.record_id,
		descriptor: {
			accountId: row.mail_account_id,
			objectId: row.object_id,
			purpose: row.purpose as VaultObjectPurpose,
		},
		keyId: row.key_id,
		plaintextSize,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export class VaultObjectRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async save(
		ownerId: string,
		object: Pick<EncryptedVaultObject, "descriptor" | "keyId"> & { payload: { plaintextSize: number } },
		now = new Date(),
		summary?: EncryptedVaultObject,
	): Promise<VaultObjectRecord> {
		const id = await recordId(object.descriptor);
		const existing = await this.find(ownerId, id);
		const updatedAt = now.toISOString();
		const storedSummary = serializedSummary(object, summary);

		if (existing) {
			await this.#database`
        UPDATE rabbitmail_vault_objects
        SET key_id = ${object.keyId},
            plaintext_size = ${object.payload.plaintextSize},
            summary = ${storedSummary},
            updated_at = ${updatedAt}
        WHERE owner_id = ${ownerId} AND record_id = ${id}
      `;

			return {
				...existing,
				keyId: object.keyId,
				plaintextSize: object.payload.plaintextSize,
				updatedAt,
			};
		}

		await this.#database`
      INSERT INTO rabbitmail_vault_objects (
        owner_id,
        record_id,
        object_id,
        mail_account_id,
        purpose,
        key_id,
        plaintext_size,
        summary,
        created_at,
        updated_at
      ) VALUES (
        ${ownerId},
        ${id},
        ${object.descriptor.objectId},
        ${object.descriptor.accountId},
        ${object.descriptor.purpose},
        ${object.keyId},
        ${object.payload.plaintextSize},
        ${storedSummary},
        ${updatedAt},
        ${updatedAt}
      )
    `;

		return {
			id,
			descriptor: object.descriptor,
			keyId: object.keyId,
			plaintextSize: object.payload.plaintextSize,
			createdAt: updatedAt,
			updatedAt,
		};
	}

	async find(ownerId: string, id: string): Promise<VaultObjectRecord | null> {
		if (!/^[a-zA-Z0-9_-]{43}$/u.test(id)) {
			return null;
		}

		const rows = await this.#database<VaultObjectRow[]>`
      SELECT owner_id, record_id, object_id, mail_account_id, purpose,
             key_id, plaintext_size, created_at, updated_at
      FROM rabbitmail_vault_objects
      WHERE owner_id = ${ownerId} AND record_id = ${id}
      LIMIT 1
    `;
		const row = rows[0];
		return row ? fromRow(row) : null;
	}

	async findMany(ownerId: string, ids: string[]): Promise<VaultObjectRecord[]> {
		const wanted = [...new Set(ids.filter((id) => /^[a-zA-Z0-9_-]{43}$/u.test(id)))];
		const found = new Map<string, VaultObjectRecord>();

		for (let start = 0; start < wanted.length; start += 100) {
			const rows = await this.#database<VaultObjectRow[]>`
        SELECT owner_id, record_id, object_id, mail_account_id, purpose,
               key_id, plaintext_size, created_at, updated_at
        FROM rabbitmail_vault_objects
        WHERE owner_id = ${ownerId} AND record_id IN ${this.#database(wanted.slice(start, start + 100))}
      `;

			for (const row of rows) {
				found.set(row.record_id, fromRow(row));
			}
		}

		return wanted.flatMap((id) => {
			const record = found.get(id);
			return record ? [record] : [];
		});
	}

	async keyCounts(ownerId: string): Promise<Map<string, number>> {
		const rows = await this.#database<Array<{ key_id: string; total: number | string }>>`
      SELECT key_id, COUNT(*) AS total
      FROM rabbitmail_vault_objects
      WHERE owner_id = ${ownerId}
      GROUP BY key_id
    `;
		return new Map(rows.map((row) => [row.key_id, Number(row.total)]));
	}

	async listByKey(ownerId: string, keyId: string, limit: number): Promise<VaultObjectRecord[]> {
		const rows = await this.#database<VaultObjectRow[]>`
      SELECT owner_id, record_id, object_id, mail_account_id, purpose,
             key_id, plaintext_size, created_at, updated_at
      FROM rabbitmail_vault_objects
      WHERE owner_id = ${ownerId} AND key_id = ${keyId}
      ORDER BY created_at DESC, record_id ASC
      LIMIT ${limit}
    `;
		return rows.map(fromRow);
	}

	async findByDescriptor(ownerId: string, descriptor: VaultObjectDescriptor): Promise<VaultObjectRecord | null> {
		return this.find(ownerId, await recordId(descriptor));
	}

	async list(ownerId: string, limit = 100, offset = 0, range: DateRange = {}, withoutAccount: string | null = null): Promise<VaultObjectRecord[]> {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
			throw new RangeError("Vault object list limit must be from 1 to 500");
		}

		if (!Number.isSafeInteger(offset) || offset < 0) {
			throw new RangeError("Vault object list offset is invalid");
		}

		const rows = await this.#database<VaultObjectRow[]>`
      SELECT stored.owner_id, stored.record_id, stored.object_id, stored.mail_account_id,
             stored.purpose, stored.key_id, stored.plaintext_size,
             stored.created_at, stored.updated_at
      FROM rabbitmail_vault_objects stored
      LEFT JOIN (
        SELECT record_id, MIN(internal_date) AS internal_date
        FROM rabbitmail_imap_messages
        WHERE account_id = ${ownerId}
        GROUP BY record_id
      ) listed ON listed.record_id = stored.record_id
      WHERE stored.owner_id = ${ownerId}
        AND (stored.purpose <> 'message' OR stored.mail_account_id <> ${withoutAccount ?? ""})
        AND COALESCE(listed.internal_date, stored.created_at) >= ${range.since ?? ""}
        AND COALESCE(listed.internal_date, stored.created_at) < ${range.until ?? "9999"}
      ORDER BY COALESCE(listed.internal_date, stored.created_at) DESC, stored.record_id ASC
      LIMIT ${limit} OFFSET ${offset}
    `;
		return rows.map(fromRow);
	}

	async summaries(ownerId: string, ids: string[]): Promise<Map<string, EncryptedVaultObject | null>> {
		const wanted = [...new Set(ids.filter((id) => /^[a-zA-Z0-9_-]{43}$/u.test(id)))];
		const found = new Map<string, EncryptedVaultObject | null>();

		for (let start = 0; start < wanted.length; start += 100) {
			const rows = await this.#database<SummaryRow[]>`
        SELECT record_id, summary
        FROM rabbitmail_vault_objects
        WHERE owner_id = ${ownerId} AND purpose = 'message' AND record_id IN ${this.#database(wanted.slice(start, start + 100))}
      `;

			for (const row of rows) {
				let summary: EncryptedVaultObject | null = null;

				try {
					summary = row.summary ? parseEncryptedVaultObject(JSON.parse(row.summary)) : null;
				} catch {
					summary = null;
				}

				found.set(row.record_id, summary);
			}
		}

		return found;
	}

	async saveSummary(ownerId: string, id: string, summary: EncryptedVaultObject): Promise<boolean> {
		const record = await this.find(ownerId, id);

		if (!record) {
			return false;
		}

		const serialized = serializedSummary(record, summary);
		await this.#database`
      UPDATE rabbitmail_vault_objects
      SET summary = ${serialized}
      WHERE owner_id = ${ownerId} AND record_id = ${id} AND summary IS NULL
    `;
		return true;
	}

	async delete(ownerId: string, id: string): Promise<void> {
		if (!/^[a-zA-Z0-9_-]{43}$/u.test(id)) {
			return;
		}

		await this.#database`
      DELETE FROM rabbitmail_vault_objects
      WHERE owner_id = ${ownerId} AND record_id = ${id}
    `;
	}
}
