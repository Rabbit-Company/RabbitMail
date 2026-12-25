import type { SQL } from "bun";
import type { Transport } from "@rabbit-company/webauthn";

export type PasskeyOwner = { kind: "account"; id: string } | { kind: "administrator"; id: string };

export const MAX_PASSKEYS = 10;

export interface Passkey {
	id: string;
	owner: PasskeyOwner;
	credentialId: string;
	publicKey: string;
	algorithm: number;
	signCount: number;
	transports: Transport[];
	rpId: string;
	label: string;
	backedUp: boolean;
	createdAt: string;
	lastUsedAt: string | null;
}

export interface NewPasskey {
	credentialId: string;
	publicKey: string;
	algorithm: number;
	signCount: number;
	transports: Transport[];
	rpId: string;
	label: string;
	backedUp: boolean;
}

export interface PasskeyView {
	id: string;
	credentialId: string;
	label: string;
	rpId: string;
	backedUp: boolean;
	createdAt: string;
	lastUsedAt: string | null;
}

interface PasskeyRow {
	id: string;
	account_id: string | null;
	administrator_id: string | null;
	credential_id: string;
	public_key: string;
	algorithm: number | string;
	sign_count: number | bigint | string;
	transports: string;
	rp_id: string;
	label: string;
	backed_up: number | string | boolean;
	created_at: string;
	last_used_at: string | null;
}

const TRANSPORTS = new Set<string>(["usb", "nfc", "ble", "smart-card", "hybrid", "internal"]);

export class PasskeyLimitError extends Error {
	constructor() {
		super(`At most ${MAX_PASSKEYS} passkeys can be added`);
		this.name = "PasskeyLimitError";
	}
}

export class PasskeyExistsError extends Error {
	constructor() {
		super("This passkey is already added");
		this.name = "PasskeyExistsError";
	}
}

export function normalizePasskeyLabel(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}

	const label = value.replace(/\s+/gu, " ").trim();
	return label.length > 0 && label.length <= 64 && !/\p{Cc}/u.test(label) ? label : null;
}

function passkeyFromRow(row: PasskeyRow): Passkey {
	return {
		id: row.id,
		owner: row.account_id ? { kind: "account", id: row.account_id } : { kind: "administrator", id: row.administrator_id ?? "" },
		credentialId: row.credential_id,
		publicKey: row.public_key,
		algorithm: Number(row.algorithm),
		signCount: Number(row.sign_count),
		transports: row.transports.split(",").filter((transport): transport is Transport => TRANSPORTS.has(transport)),
		rpId: row.rp_id,
		label: row.label,
		backedUp: row.backed_up === true || Number(row.backed_up) === 1,
		createdAt: row.created_at,
		lastUsedAt: row.last_used_at,
	};
}

export function passkeyView(passkey: Passkey): PasskeyView {
	return {
		id: passkey.id,
		credentialId: passkey.credentialId,
		label: passkey.label,
		rpId: passkey.rpId,
		backedUp: passkey.backedUp,
		createdAt: passkey.createdAt,
		lastUsedAt: passkey.lastUsedAt,
	};
}

export class PasskeyRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async list(owner: PasskeyOwner): Promise<Passkey[]> {
		const rows =
			owner.kind === "account"
				? await this.#database<PasskeyRow[]>`SELECT * FROM rabbitmail_passkeys WHERE account_id = ${owner.id} ORDER BY created_at, id`
				: await this.#database<PasskeyRow[]>`SELECT * FROM rabbitmail_passkeys WHERE administrator_id = ${owner.id} ORDER BY created_at, id`;
		return rows.map(passkeyFromRow);
	}

	async count(owner: PasskeyOwner): Promise<number> {
		return (await this.list(owner)).length;
	}

	async findByCredential(credentialId: string): Promise<Passkey | null> {
		const rows = await this.#database<PasskeyRow[]>`SELECT * FROM rabbitmail_passkeys WHERE credential_id = ${credentialId} LIMIT 1`;
		return rows[0] ? passkeyFromRow(rows[0]) : null;
	}

	async add(owner: PasskeyOwner, passkey: NewPasskey, now = new Date()): Promise<Passkey> {
		const id = crypto.randomUUID();
		const createdAt = now.toISOString();

		await this.#database.begin(async (transaction) => {
			const existing =
				owner.kind === "account"
					? await transaction<Array<{ id: string }>>`SELECT id FROM rabbitmail_passkeys WHERE account_id = ${owner.id}`
					: await transaction<Array<{ id: string }>>`SELECT id FROM rabbitmail_passkeys WHERE administrator_id = ${owner.id}`;

			if (existing.length >= MAX_PASSKEYS) {
				throw new PasskeyLimitError();
			}

			const duplicate = await transaction<Array<{ id: string }>>`SELECT id FROM rabbitmail_passkeys WHERE credential_id = ${passkey.credentialId} LIMIT 1`;

			if (duplicate.length > 0) {
				throw new PasskeyExistsError();
			}

			await transaction`
        INSERT INTO rabbitmail_passkeys (
          id, account_id, administrator_id, credential_id, public_key, algorithm, sign_count,
          transports, rp_id, label, backed_up, created_at, last_used_at
        ) VALUES (
          ${id}, ${owner.kind === "account" ? owner.id : null}, ${owner.kind === "administrator" ? owner.id : null},
          ${passkey.credentialId}, ${passkey.publicKey}, ${passkey.algorithm}, ${passkey.signCount},
          ${passkey.transports.join(",")}, ${passkey.rpId}, ${passkey.label}, ${passkey.backedUp ? 1 : 0}, ${createdAt}, ${null}
        )
      `;
		});

		return {
			id,
			owner,
			...passkey,
			createdAt,
			lastUsedAt: null,
		};
	}

	async recordUse(id: string, previousCount: number, signCount: number, backedUp: boolean, now = new Date()): Promise<boolean> {
		const result = await this.#database`
      UPDATE rabbitmail_passkeys
      SET sign_count = ${signCount}, backed_up = ${backedUp ? 1 : 0}, last_used_at = ${now.toISOString()}
      WHERE id = ${id} AND sign_count = ${previousCount}
    `;
		return result.count > 0;
	}

	async removeAll(owner: PasskeyOwner): Promise<number> {
		const result =
			owner.kind === "account"
				? await this.#database`DELETE FROM rabbitmail_passkeys WHERE account_id = ${owner.id}`
				: await this.#database`DELETE FROM rabbitmail_passkeys WHERE administrator_id = ${owner.id}`;
		return result.count;
	}

	async remove(owner: PasskeyOwner, id: string): Promise<Passkey | null> {
		const passkey = (await this.list(owner)).find((candidate) => candidate.id === id);

		if (!passkey) {
			return null;
		}

		if (owner.kind === "account") {
			await this.#database`DELETE FROM rabbitmail_passkeys WHERE id = ${id} AND account_id = ${owner.id}`;
		} else {
			await this.#database`DELETE FROM rabbitmail_passkeys WHERE id = ${id} AND administrator_id = ${owner.id}`;
		}

		return passkey;
	}
}
