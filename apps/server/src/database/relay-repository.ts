import type { SQL } from "bun";
import type { SmtpRelaySecurity } from "@rabbitmail/smtp";
import type { SecretCipher } from "../auth/secret-cipher.ts";

export interface RelaySettings {
	enabled: boolean;
	host: string;
	port: number;
	security: SmtpRelaySecurity;
	username: string;
	password: string;
	relayForwarded: boolean;
}

interface StoredRelaySettings {
	enabled: boolean;
	host: string;
	port: number;
	security: SmtpRelaySecurity;
	username: string;
	passwordEnvelope: string | null;
	relayForwarded: boolean;
}

export const DEFAULT_RELAY_SETTINGS: RelaySettings = {
	enabled: false,
	host: "",
	port: 465,
	security: "tls",
	username: "",
	password: "",
	relayForwarded: false,
};

const ROW_ID = "outbound-relay";
const PASSWORD_CONTEXT = "outbound-relay-password";

function stored(value: unknown): StoredRelaySettings | null {
	if (typeof value !== "object" || value === null) {
		return null;
	}

	const record = value as Record<string, unknown>;

	if (
		typeof record.enabled !== "boolean" ||
		typeof record.host !== "string" ||
		!Number.isSafeInteger(record.port) ||
		(record.security !== "tls" && record.security !== "starttls") ||
		typeof record.username !== "string" ||
		(record.passwordEnvelope !== null && typeof record.passwordEnvelope !== "string") ||
		typeof record.relayForwarded !== "boolean"
	) {
		return null;
	}

	return record as unknown as StoredRelaySettings;
}

export class RelayRepository {
	readonly #database: SQL;
	readonly #cipher: SecretCipher;

	constructor(database: SQL, cipher: SecretCipher) {
		this.#database = database;
		this.#cipher = cipher;
	}

	async settings(): Promise<RelaySettings> {
		const rows = await this.#database<Array<{ settings_json: string }>>`
      SELECT settings_json FROM rabbitmail_server_settings WHERE id = ${ROW_ID} LIMIT 1
    `;
		let saved: StoredRelaySettings | null = null;

		try {
			saved = rows[0] ? stored(JSON.parse(rows[0].settings_json)) : null;
		} catch {
			saved = null;
		}

		if (!saved) {
			return { ...DEFAULT_RELAY_SETTINGS };
		}

		const password = saved.passwordEnvelope
			? new TextDecoder().decode(await this.#cipher.decrypt(PASSWORD_CONTEXT, Buffer.from(saved.passwordEnvelope, "base64")))
			: "";
		return {
			enabled: saved.enabled,
			host: saved.host,
			port: saved.port,
			security: saved.security,
			username: saved.username,
			password,
			relayForwarded: saved.relayForwarded,
		};
	}

	async update(settings: RelaySettings, now = new Date()): Promise<void> {
		const passwordEnvelope = settings.password
			? Buffer.from(await this.#cipher.encrypt(PASSWORD_CONTEXT, new TextEncoder().encode(settings.password))).toString("base64")
			: null;
		const serialized = JSON.stringify({
			enabled: settings.enabled,
			host: settings.host,
			port: settings.port,
			security: settings.security,
			username: settings.username,
			passwordEnvelope,
			relayForwarded: settings.relayForwarded,
		} satisfies StoredRelaySettings);
		const updatedAt = now.toISOString();

		await this.#database.begin(async (transaction) => {
			const rows = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_server_settings WHERE id = ${ROW_ID} LIMIT 1
      `;

			if (rows.length > 0) {
				await transaction`
          UPDATE rabbitmail_server_settings SET settings_json = ${serialized}, updated_at = ${updatedAt}
          WHERE id = ${ROW_ID}
        `;
				return;
			}

			await transaction`
        INSERT INTO rabbitmail_server_settings (id, settings_json, updated_at)
        VALUES (${ROW_ID}, ${serialized}, ${updatedAt})
      `;
		});
	}
}
