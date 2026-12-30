import type { SQL } from "bun";
import { buildVCard, parseVCard, type ContactCard, type ContactCardInput } from "@rabbitmail/protocol";

export const MAX_CONTACTS = 5000;
const RESOURCE = /^[A-Za-z0-9._-]{1,250}\.vcf$/u;

export interface StoredContact extends ContactCard {
	id: string;
	resourceName: string;
	vcard: string;
	etag: string;
	updatedAt: string;
}

interface ContactRow {
	id: string;
	resource_name: string;
	vcard: string;
	etag: string;
	updated_at: string;
}

export class ContactError extends Error {}

export type ContactChange = (accountId: string, id: string, action: "c" | "u" | "d") => Promise<void>;

function contactFromRow(row: ContactRow): StoredContact | null {
	const card = parseVCard(row.vcard);
	return card ? { ...card, id: row.id, resourceName: row.resource_name, vcard: row.vcard, etag: row.etag, updatedAt: row.updated_at } : null;
}

export function validResourceName(value: string): boolean {
	return RESOURCE.test(value);
}

export class ContactRepository {
	readonly #database: SQL;
	readonly #changed: ContactChange | undefined;

	constructor(database: SQL, changed?: ContactChange) {
		this.#database = database;
		this.#changed = changed;
	}

	async list(accountId: string): Promise<StoredContact[]> {
		const rows = await this.#database<ContactRow[]>`
      SELECT id, resource_name, vcard, etag, updated_at FROM rabbitmail_contacts WHERE account_id = ${accountId}
    `;
		return rows
			.map(contactFromRow)
			.filter((contact): contact is StoredContact => contact !== null)
			.sort((left, right) => (left.name || left.emails[0] || "").localeCompare(right.name || right.emails[0] || "", undefined, { sensitivity: "base" }));
	}

	async byResource(accountId: string, resourceName: string): Promise<StoredContact | null> {
		const [row] = await this.#database<ContactRow[]>`
      SELECT id, resource_name, vcard, etag, updated_at FROM rabbitmail_contacts WHERE account_id = ${accountId} AND resource_name = ${resourceName}
    `;
		return row ? contactFromRow(row) : null;
	}

	async byId(accountId: string, id: string): Promise<StoredContact | null> {
		const [row] = await this.#database<ContactRow[]>`
      SELECT id, resource_name, vcard, etag, updated_at FROM rabbitmail_contacts WHERE account_id = ${accountId} AND id = ${id}
    `;
		return row ? contactFromRow(row) : null;
	}

	async tag(accountId: string): Promise<string> {
		const rows = await this.#database<Array<{ resource_name: string; etag: string }>>`
      SELECT resource_name, etag FROM rabbitmail_contacts WHERE account_id = ${accountId}
    `;
		const joined = rows
			.map((row) => `${row.resource_name}=${row.etag}`)
			.sort()
			.join("|");
		return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(joined))).toString("hex");
	}

	async put(accountId: string, resourceName: string, vcard: string): Promise<{ contact: StoredContact; created: boolean }> {
		const card = parseVCard(vcard);

		if (!validResourceName(resourceName) || !card) {
			throw new ContactError("Contact card is invalid");
		}

		const existing = await this.byResource(accountId, resourceName);
		const uid = card.uid || resourceName.slice(0, -4);

		if (existing && existing.uid !== uid) {
			throw new ContactError("Contact UID cannot change");
		}

		if (!existing) {
			const others = await this.list(accountId);

			if (others.length >= MAX_CONTACTS) {
				throw new ContactError(`An address book holds at most ${MAX_CONTACTS} contacts`);
			}

			if (others.some((contact) => contact.uid === uid)) {
				throw new ContactError("Contact UID is already in this address book");
			}
		}

		const etag = `"${Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(vcard))).toString("hex")}"`;
		const updatedAt = new Date().toISOString();
		const name = (card.name || card.emails[0] || "").slice(0, 255);

		if (existing) {
			await this.#database`
        UPDATE rabbitmail_contacts SET vcard = ${vcard}, name = ${name}, etag = ${etag}, updated_at = ${updatedAt}
        WHERE account_id = ${accountId} AND id = ${existing.id}
      `;
		} else {
			await this.#database`
        INSERT INTO rabbitmail_contacts (id, account_id, resource_name, uid, vcard, name, etag, updated_at)
        VALUES (${crypto.randomUUID()}, ${accountId}, ${resourceName}, ${uid}, ${vcard}, ${name}, ${etag}, ${updatedAt})
      `;
		}

		const contact = (await this.byResource(accountId, resourceName))!;
		await this.#changed?.(accountId, contact.id, existing ? "u" : "c");
		return { contact, created: !existing };
	}

	async create(accountId: string, input: ContactCardInput): Promise<StoredContact> {
		const uid = crypto.randomUUID();
		return (await this.put(accountId, `${uid}.vcf`, buildVCard(uid, input))).contact;
	}

	async update(accountId: string, id: string, input: ContactCardInput): Promise<StoredContact | null> {
		const existing = await this.byId(accountId, id);
		return existing ? (await this.put(accountId, existing.resourceName, buildVCard(existing.uid, input, existing.vcard))).contact : null;
	}

	async delete(accountId: string, resourceName: string): Promise<boolean> {
		const existing = await this.byResource(accountId, resourceName);

		if (!existing) {
			return false;
		}

		await this.#database`DELETE FROM rabbitmail_contacts WHERE account_id = ${accountId} AND id = ${existing.id}`;
		await this.#changed?.(accountId, existing.id, "d");
		return true;
	}
}
