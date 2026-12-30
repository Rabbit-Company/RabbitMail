import type { SQL } from "bun";

export type SignInKind = "web" | "app";
export type SignInProtocol = "web" | "imap" | "smtp" | "caldav" | "carddav" | "jmap";

export interface SignInDevice {
	deviceKey: string;
	kind: SignInKind;
	label: string;
	protocols: SignInProtocol[];
	address: string;
	firstAt: string;
	lastAt: string;
}

export interface SignInFailureDay {
	day: string;
	protocol: SignInProtocol;
	attempts: number;
	address: string;
	lastAt: string;
}

export type AuditActorKind = "administrator" | "account" | "system";

export interface AuditEntry {
	id: string;
	createdAt: string;
	actorKind: AuditActorKind;
	actor: string;
	action: string;
	target: string;
	address: string;
}

export interface NewAuditEntry {
	actorKind: AuditActorKind;
	actor: string;
	action: string;
	target?: string;
	address?: string;
}

interface DeviceRow {
	device_key: string;
	kind: string;
	label: string;
	protocols: string;
	address: string;
	first_at: string;
	last_at: string;
}

interface FailureRow {
	day: string;
	protocol: string;
	attempts: number | string | bigint;
	address: string;
	last_at: string;
}

interface AuditRow {
	id: string;
	created_at: string;
	actor_kind: string;
	actor: string;
	action: string;
	target: string;
	address: string;
}

const PROTOCOLS: SignInProtocol[] = ["web", "imap", "smtp", "caldav", "carddav", "jmap"];

function clip(value: string, length: number): string {
	return value
		.replace(/[\r\n\0]/gu, " ")
		.trim()
		.slice(0, length);
}

function protocolList(value: string): SignInProtocol[] {
	const wanted = new Set(value.split(","));
	return PROTOCOLS.filter((protocol) => wanted.has(protocol));
}

function deviceFromRow(row: DeviceRow): SignInDevice {
	return {
		deviceKey: row.device_key,
		kind: row.kind === "web" ? "web" : "app",
		label: row.label,
		protocols: protocolList(row.protocols),
		address: row.address,
		firstAt: row.first_at,
		lastAt: row.last_at,
	};
}

function auditFromRow(row: AuditRow): AuditEntry {
	return {
		id: row.id,
		createdAt: row.created_at,
		actorKind: row.actor_kind === "administrator" || row.actor_kind === "account" ? row.actor_kind : "system",
		actor: row.actor,
		action: row.action,
		target: row.target,
		address: row.address,
	};
}

export class SecurityLogRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async device(accountId: string, deviceKey: string): Promise<SignInDevice | null> {
		const rows = await this.#database<DeviceRow[]>`
      SELECT device_key, kind, label, protocols, address, first_at, last_at
      FROM rabbitmail_sign_ins
      WHERE account_id = ${accountId} AND device_key = ${deviceKey}
      LIMIT 1
    `;
		return rows[0] ? deviceFromRow(rows[0]) : null;
	}

	async devices(accountId: string, limit = 500): Promise<SignInDevice[]> {
		const rows = await this.#database<DeviceRow[]>`
      SELECT device_key, kind, label, protocols, address, first_at, last_at
      FROM rabbitmail_sign_ins
      WHERE account_id = ${accountId}
      ORDER BY last_at DESC, device_key ASC
      LIMIT ${limit}
    `;
		return rows.map(deviceFromRow);
	}

	async countDevices(accountId: string, kind?: SignInKind): Promise<number> {
		const rows = kind
			? await this.#database<Array<{ total: number | string | bigint }>>`
          SELECT COUNT(*) AS total FROM rabbitmail_sign_ins WHERE account_id = ${accountId} AND kind = ${kind}
        `
			: await this.#database<Array<{ total: number | string | bigint }>>`
          SELECT COUNT(*) AS total FROM rabbitmail_sign_ins WHERE account_id = ${accountId}
        `;
		return Number(rows[0]?.total ?? 0);
	}

	async saveDevice(accountId: string, device: SignInDevice): Promise<void> {
		const label = clip(device.label, 120) || "Unknown device";
		const protocols = protocolList(device.protocols.join(",")).join(",");
		const address = clip(device.address, 64);
		const updated = await this.#database`
      UPDATE rabbitmail_sign_ins
      SET label = ${label}, protocols = ${protocols}, address = ${address}, last_at = ${device.lastAt}
      WHERE account_id = ${accountId} AND device_key = ${device.deviceKey}
    `;

		if (updated.count > 0) {
			return;
		}

		try {
			await this.#database`
        INSERT INTO rabbitmail_sign_ins (account_id, device_key, kind, label, protocols, address, first_at, last_at)
        VALUES (${accountId}, ${device.deviceKey}, ${device.kind}, ${label}, ${protocols}, ${address}, ${device.firstAt}, ${device.lastAt})
      `;
		} catch (error) {
			if (!(await this.device(accountId, device.deviceKey))) {
				throw error;
			}
		}
	}

	async trimDevices(accountId: string, keep: number): Promise<number> {
		const total = await this.countDevices(accountId);

		if (total <= keep) {
			return 0;
		}

		const rows = await this.#database<Array<{ device_key: string }>>`
      SELECT device_key FROM rabbitmail_sign_ins
      WHERE account_id = ${accountId}
      ORDER BY last_at ASC, device_key ASC
      LIMIT ${total - keep}
    `;

		for (const row of rows) {
			await this.#database`
        DELETE FROM rabbitmail_sign_ins WHERE account_id = ${accountId} AND device_key = ${row.device_key}
      `;
		}

		return rows.length;
	}

	async accountsOver(keep: number): Promise<string[]> {
		const rows = await this.#database<Array<{ account_id: string }>>`
      SELECT account_id FROM rabbitmail_sign_ins
      GROUP BY account_id
      HAVING COUNT(*) > ${keep}
    `;
		return rows.map((row) => row.account_id);
	}

	async removeDevicesBefore(cutoff: Date): Promise<number> {
		const result = await this.#database`
      DELETE FROM rabbitmail_sign_ins WHERE last_at < ${cutoff.toISOString()}
    `;
		return result.count;
	}

	async addFailures(accountId: string, protocol: SignInProtocol, attempts: number, address: string, at: Date): Promise<void> {
		const day = at.toISOString().slice(0, 10);
		const lastAt = at.toISOString();
		const clipped = clip(address, 64);
		const updated = await this.#database`
      UPDATE rabbitmail_sign_in_failures
      SET attempts = attempts + ${attempts}, address = ${clipped}, last_at = ${lastAt}
      WHERE account_id = ${accountId} AND day = ${day} AND protocol = ${protocol}
    `;

		if (updated.count > 0) {
			return;
		}

		try {
			await this.#database`
        INSERT INTO rabbitmail_sign_in_failures (account_id, day, protocol, attempts, address, last_at)
        VALUES (${accountId}, ${day}, ${protocol}, ${attempts}, ${clipped}, ${lastAt})
      `;
		} catch {
			await this.#database`
        UPDATE rabbitmail_sign_in_failures
        SET attempts = attempts + ${attempts}, address = ${clipped}, last_at = ${lastAt}
        WHERE account_id = ${accountId} AND day = ${day} AND protocol = ${protocol}
      `;
		}
	}

	async failures(accountId: string, since: Date): Promise<SignInFailureDay[]> {
		const rows = await this.#database<FailureRow[]>`
      SELECT day, protocol, attempts, address, last_at
      FROM rabbitmail_sign_in_failures
      WHERE account_id = ${accountId} AND day >= ${since.toISOString().slice(0, 10)}
      ORDER BY day DESC, protocol ASC
    `;
		return rows.map((row) => ({
			day: row.day,
			protocol: protocolList(row.protocol)[0] ?? "web",
			attempts: Number(row.attempts),
			address: row.address,
			lastAt: row.last_at,
		}));
	}

	async removeFailuresBefore(cutoff: Date): Promise<number> {
		const result = await this.#database`
      DELETE FROM rabbitmail_sign_in_failures WHERE day < ${cutoff.toISOString().slice(0, 10)}
    `;
		return result.count;
	}

	async audit(entry: NewAuditEntry, now = new Date()): Promise<AuditEntry> {
		const stored: AuditEntry = {
			id: crypto.randomUUID(),
			createdAt: now.toISOString(),
			actorKind: entry.actorKind,
			actor: clip(entry.actor, 320),
			action: clip(entry.action, 80),
			target: clip(entry.target ?? "", 320),
			address: clip(entry.address ?? "", 64),
		};
		await this.#database`
      INSERT INTO rabbitmail_audit_log (id, created_at, actor_kind, actor, action, target, address)
      VALUES (${stored.id}, ${stored.createdAt}, ${stored.actorKind}, ${stored.actor}, ${stored.action}, ${stored.target}, ${stored.address})
    `;
		return stored;
	}

	async auditLog(limit: number, before?: string): Promise<AuditEntry[]> {
		const rows = before
			? await this.#database<AuditRow[]>`
          SELECT id, created_at, actor_kind, actor, action, target, address
          FROM rabbitmail_audit_log
          WHERE created_at < ${before}
          ORDER BY created_at DESC, id DESC
          LIMIT ${limit}
        `
			: await this.#database<AuditRow[]>`
          SELECT id, created_at, actor_kind, actor, action, target, address
          FROM rabbitmail_audit_log
          ORDER BY created_at DESC, id DESC
          LIMIT ${limit}
        `;
		return rows.map(auditFromRow);
	}

	async removeAuditBefore(cutoff: Date): Promise<number> {
		const result = await this.#database`
      DELETE FROM rabbitmail_audit_log WHERE created_at < ${cutoff.toISOString()}
    `;
		return result.count;
	}

	async trimAudit(keep: number): Promise<number> {
		const rows = await this.#database<Array<{ created_at: string }>>`
      SELECT created_at FROM rabbitmail_audit_log
      ORDER BY created_at DESC, id DESC
      LIMIT 1 OFFSET ${keep}
    `;
		const oldestKept = rows[0]?.created_at;

		if (!oldestKept) {
			return 0;
		}

		const result = await this.#database`
      DELETE FROM rabbitmail_audit_log WHERE created_at <= ${oldestKept}
    `;
		return result.count;
	}
}
