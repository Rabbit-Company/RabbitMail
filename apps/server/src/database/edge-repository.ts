import type { SQL } from "bun";
import { generateSealingKeyPair } from "@rabbitmail/vault";
import type { SecretCipher } from "../auth/secret-cipher.ts";

interface EdgeRow {
	id: string;
	name: string;
	address: string;
	hostname: string;
	pairing_envelope: string;
	created_at: string;
}

interface StatsRow {
	edge_id?: string;
	day: string;
	connections: number | string;
	accepted: number | string;
	refused: number | string;
	deferred: number | string;
	recipients_refused: number | string;
	bytes: number | string;
	sent: number | string;
	send_deferred: number | string;
	send_failed: number | string;
	held: number | string;
}

export interface EdgeServer {
	id: string;
	name: string;
	address: string;
	hostname: string;
	createdAt: string;
}

export interface EdgeTraffic {
	connections: number;
	accepted: number;
	refused: number;
	deferred: number;
	recipientsRefused: number;
	bytes: number;
	sent: number;
	sendDeferred: number;
	sendFailed: number;
	held: number;
}

export interface EdgeTrafficDay extends EdgeTraffic {
	day: string;
}

export const EMPTY_EDGE_TRAFFIC: EdgeTraffic = {
	connections: 0,
	accepted: 0,
	refused: 0,
	deferred: 0,
	recipientsRefused: 0,
	bytes: 0,
	sent: 0,
	sendDeferred: 0,
	sendFailed: 0,
	held: 0,
};

export class EdgeExistsError extends Error {
	constructor() {
		super("This edge server is already added");
	}
}

function fromRow(row: EdgeRow): EdgeServer {
	return {
		id: row.id,
		name: row.name,
		address: row.address,
		hostname: row.hostname,
		createdAt: row.created_at,
	};
}

function traffic(row: StatsRow): EdgeTraffic {
	return {
		connections: Number(row.connections),
		accepted: Number(row.accepted),
		refused: Number(row.refused),
		deferred: Number(row.deferred),
		recipientsRefused: Number(row.recipients_refused),
		bytes: Number(row.bytes),
		sent: Number(row.sent),
		sendDeferred: Number(row.send_deferred),
		sendFailed: Number(row.send_failed),
		held: Number(row.held),
	};
}

function addTraffic(left: EdgeTraffic, right: EdgeTraffic): EdgeTraffic {
	return {
		connections: left.connections + right.connections,
		accepted: left.accepted + right.accepted,
		refused: left.refused + right.refused,
		deferred: left.deferred + right.deferred,
		recipientsRefused: left.recipientsRefused + right.recipientsRefused,
		bytes: left.bytes + right.bytes,
		sent: left.sent + right.sent,
		sendDeferred: left.sendDeferred + right.sendDeferred,
		sendFailed: left.sendFailed + right.sendFailed,
		held: left.held + right.held,
	};
}

interface SettingsRow {
	settings_json: string;
}

export interface EdgeSettings {
	sendThroughEdges: boolean;
	holdMail: boolean;
}

export interface EdgeHoldingKeys {
	publicKey: Uint8Array;
	privateKey: Uint8Array;
}

const HOLDING_KEY_CONTEXT = "edge-holding-key";

function pairingContext(id: string): string {
	return `edge-pairing:${id}`;
}

export class EdgeRepository {
	readonly #database: SQL;
	readonly #cipher: SecretCipher;

	constructor(database: SQL, cipher: SecretCipher) {
		this.#database = database;
		this.#cipher = cipher;
	}

	async list(): Promise<EdgeServer[]> {
		const rows = await this.#database<EdgeRow[]>`
      SELECT id, name, address, hostname, pairing_envelope, created_at
      FROM rabbitmail_edges
      ORDER BY created_at, name
    `;
		return rows.map(fromRow);
	}

	async find(id: string): Promise<EdgeServer | null> {
		const rows = await this.#database<EdgeRow[]>`
      SELECT id, name, address, hostname, pairing_envelope, created_at
      FROM rabbitmail_edges
      WHERE id = ${id}
      LIMIT 1
    `;
		return rows[0] ? fromRow(rows[0]) : null;
	}

	async pairingCode(id: string): Promise<string | null> {
		const rows = await this.#database<Array<{ pairing_envelope: string }>>`
      SELECT pairing_envelope FROM rabbitmail_edges WHERE id = ${id} LIMIT 1
    `;

		if (!rows[0]) {
			return null;
		}

		const plaintext = await this.#cipher.decrypt(pairingContext(id), Buffer.from(rows[0].pairing_envelope, "base64"));
		return new TextDecoder().decode(plaintext);
	}

	async create(input: { name: string; address: string; hostname: string; pairingCode: string }, now = new Date()): Promise<EdgeServer> {
		const existing = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_edges WHERE address = ${input.address} LIMIT 1
    `;

		if (existing.length > 0) {
			throw new EdgeExistsError();
		}

		const id = crypto.randomUUID();
		const envelope = Buffer.from(await this.#cipher.encrypt(pairingContext(id), new TextEncoder().encode(input.pairingCode))).toString("base64");
		const createdAt = now.toISOString();

		await this.#database`
      INSERT INTO rabbitmail_edges (id, name, address, hostname, pairing_envelope, created_at)
      VALUES (${id}, ${input.name}, ${input.address}, ${input.hostname}, ${envelope}, ${createdAt})
    `;
		return { id, name: input.name, address: input.address, hostname: input.hostname, createdAt };
	}

	async updateHostname(id: string, hostname: string): Promise<void> {
		await this.#database`
      UPDATE rabbitmail_edges SET hostname = ${hostname} WHERE id = ${id} AND hostname <> ${hostname}
    `;
	}

	async remove(id: string): Promise<boolean> {
		if (!(await this.find(id))) {
			return false;
		}

		await this.#database.begin(async (transaction) => {
			await transaction`DELETE FROM rabbitmail_edge_daily_stats WHERE edge_id = ${id}`;
			await transaction`DELETE FROM rabbitmail_edges WHERE id = ${id}`;
		});
		return true;
	}

	async addTraffic(edgeId: string, day: string, delta: EdgeTraffic): Promise<void> {
		await this.#database.begin(async (transaction) => {
			const rows = await transaction<StatsRow[]>`
        SELECT day, connections, accepted, refused, deferred, recipients_refused, bytes, sent, send_deferred, send_failed, held
        FROM rabbitmail_edge_daily_stats
        WHERE edge_id = ${edgeId} AND day = ${day}
      `;

			if (rows[0]) {
				const total = addTraffic(traffic(rows[0]), delta);
				await transaction`
          UPDATE rabbitmail_edge_daily_stats
          SET connections = ${total.connections}, accepted = ${total.accepted},
              refused = ${total.refused}, deferred = ${total.deferred},
              recipients_refused = ${total.recipientsRefused}, bytes = ${total.bytes},
              sent = ${total.sent}, send_deferred = ${total.sendDeferred}, send_failed = ${total.sendFailed},
              held = ${total.held}
          WHERE edge_id = ${edgeId} AND day = ${day}
        `;
				return;
			}

			await transaction`
        INSERT INTO rabbitmail_edge_daily_stats (
          edge_id, day, connections, accepted, refused, deferred, recipients_refused, bytes,
          sent, send_deferred, send_failed, held
        ) VALUES (
          ${edgeId}, ${day}, ${delta.connections}, ${delta.accepted}, ${delta.refused},
          ${delta.deferred}, ${delta.recipientsRefused}, ${delta.bytes},
          ${delta.sent}, ${delta.sendDeferred}, ${delta.sendFailed}, ${delta.held}
        )
      `;
		});
	}

	async traffic(since: string): Promise<Map<string, EdgeTraffic>> {
		const rows = await this.#database<Array<StatsRow & { edge_id: string }>>`
      SELECT edge_id, day, connections, accepted, refused, deferred, recipients_refused, bytes, sent, send_deferred, send_failed, held
      FROM rabbitmail_edge_daily_stats
      WHERE day >= ${since}
    `;
		const totals = new Map<string, EdgeTraffic>();

		for (const row of rows) {
			totals.set(row.edge_id, addTraffic(totals.get(row.edge_id) ?? EMPTY_EDGE_TRAFFIC, traffic(row)));
		}

		return totals;
	}

	async settings(): Promise<EdgeSettings> {
		const rows = await this.#database<SettingsRow[]>`
      SELECT settings_json FROM rabbitmail_server_settings WHERE id = 'edges' LIMIT 1
    `;

		try {
			const parsed = rows[0] ? (JSON.parse(rows[0].settings_json) as Partial<EdgeSettings>) : {};
			return { sendThroughEdges: parsed.sendThroughEdges === true, holdMail: parsed.holdMail === true };
		} catch {
			return { sendThroughEdges: false, holdMail: false };
		}
	}

	async updateSettings(settings: EdgeSettings, now = new Date()): Promise<void> {
		await this.#writeRow(
			"edges",
			JSON.stringify({
				sendThroughEdges: settings.sendThroughEdges,
				holdMail: settings.holdMail,
			}),
			now,
		);
	}

	async holdingKeys(now = new Date()): Promise<EdgeHoldingKeys> {
		const rows = await this.#database<SettingsRow[]>`
      SELECT settings_json FROM rabbitmail_server_settings WHERE id = 'edge-holding-key' LIMIT 1
    `;

		if (rows[0]) {
			const stored = JSON.parse(rows[0].settings_json) as { publicKey: string; privateEnvelope: string };
			return {
				publicKey: Buffer.from(stored.publicKey, "base64url"),
				privateKey: await this.#cipher.decrypt(HOLDING_KEY_CONTEXT, Buffer.from(stored.privateEnvelope, "base64url")),
			};
		}

		const pair = await generateSealingKeyPair();
		const privateEnvelope = Buffer.from(await this.#cipher.encrypt(HOLDING_KEY_CONTEXT, pair.privateKey)).toString("base64url");
		const inserted = await this.#writeRow(
			"edge-holding-key",
			JSON.stringify({
				publicKey: Buffer.from(pair.publicKey).toString("base64url"),
				privateEnvelope,
			}),
			now,
			false,
		);
		return inserted ? pair : await this.holdingKeys(now);
	}

	async #writeRow(id: string, serialized: string, now: Date, replace = true): Promise<boolean> {
		const updatedAt = now.toISOString();
		return await this.#database.begin(async (transaction) => {
			const rows = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_server_settings WHERE id = ${id} LIMIT 1
      `;

			if (rows.length > 0) {
				if (!replace) {
					return false;
				}

				await transaction`
          UPDATE rabbitmail_server_settings SET settings_json = ${serialized}, updated_at = ${updatedAt}
          WHERE id = ${id}
        `;
				return true;
			}

			await transaction`
        INSERT INTO rabbitmail_server_settings (id, settings_json, updated_at)
        VALUES (${id}, ${serialized}, ${updatedAt})
      `;
			return true;
		});
	}

	async activity(edgeId: string, days: number, now = new Date()): Promise<EdgeTrafficDay[]> {
		const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1)));
		const rows = await this.#database<StatsRow[]>`
      SELECT day, connections, accepted, refused, deferred, recipients_refused, bytes, sent, send_deferred, send_failed, held
      FROM rabbitmail_edge_daily_stats
      WHERE edge_id = ${edgeId} AND day >= ${start.toISOString().slice(0, 10)}
    `;
		const byDay = new Map(rows.map((row) => [row.day, traffic(row)]));
		const series: EdgeTrafficDay[] = [];

		for (let index = 0; index < days; index += 1) {
			const day = new Date(start.valueOf() + index * 86_400_000).toISOString().slice(0, 10);
			series.push({ day, ...(byDay.get(day) ?? EMPTY_EDGE_TRAFFIC) });
		}

		return series;
	}
}
