import type { SQL } from "bun";
import { publicHostname } from "../services/mail-apps.ts";

interface SettingsRow {
	settings_json: string;
}

export interface RuntimeServerSettings {
	defaultStorageLimitBytes: number;
	freeMonthlySendLimit: number;
	registrationRequiresInvite: boolean;
	hourlySendLimit?: number;
	maxMessageBytes?: number;
	imapSearchDays?: number;
	senderIcons?: boolean;
	requireOutboundTls?: boolean;
	mailAppHost?: string;
	mailAppsThroughEdges?: boolean;
	automaticCertificate?: boolean;
	certificateEmail?: string;
	scheduledMessageLimit?: number;
	signInHistoryDays?: number;
	signInHistoryRows?: number;
	signInAlerts?: boolean;
	auditLogDays?: number;
	auditLogRows?: number;
	mailTraceDays?: number;
	mailTraceRows?: number;
}

export const SECURITY_LOG_DEFAULTS = {
	signInHistoryDays: 30,
	signInHistoryRows: 30,
	signInAlerts: true,
	auditLogDays: 90,
	auditLogRows: 10_000,
} as const;

export const SECURITY_LOG_LIMITS = {
	signInHistoryDays: [1, 365],
	signInHistoryRows: [5, 500],
	auditLogDays: [1, 3650],
	auditLogRows: [100, 1_000_000],
} as const;

export const MAIL_TRACE_DEFAULTS = {
	mailTraceDays: 7,
	mailTraceRows: 100_000,
} as const;

export const MAIL_TRACE_LIMITS = {
	mailTraceDays: [0, 90],
	mailTraceRows: [1000, 1_000_000],
} as const;

export type OptionalServerSettings = Pick<RuntimeServerSettings, "hourlySendLimit" | "maxMessageBytes" | "imapSearchDays" | "senderIcons">;

const MIN_MESSAGE_BYTES = 1024 * 1024;
const MAX_MESSAGE_BYTES = 150 * 1024 * 1024;
const CACHE_MS = 3000;

const KNOWN_SETTINGS = [
	"defaultStorageLimitBytes",
	"freeMonthlySendLimit",
	"registrationRequiresInvite",
	"hourlySendLimit",
	"maxMessageBytes",
	"imapSearchDays",
	"senderIcons",
	"requireOutboundTls",
	"mailAppHost",
	"mailAppsThroughEdges",
	"automaticCertificate",
	"certificateEmail",
	"scheduledMessageLimit",
	"signInHistoryDays",
	"signInHistoryRows",
	"signInAlerts",
	"auditLogDays",
	"auditLogRows",
	"mailTraceDays",
	"mailTraceRows",
];

function optionalBoolean(value: unknown): boolean {
	return value === undefined || typeof value === "boolean";
}

function integerWithin(value: unknown, minimum: number, maximum: number): boolean {
	return value === undefined || (Number.isSafeInteger(value) && Number(value) >= minimum && Number(value) <= maximum);
}

function validSettings(value: unknown): value is RuntimeServerSettings {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}

	const record = value as Record<string, unknown>;
	return (
		Object.keys(record).every((key) => KNOWN_SETTINGS.includes(key)) &&
		Number.isSafeInteger(record.defaultStorageLimitBytes) &&
		Number(record.defaultStorageLimitBytes) >= 1024 * 1024 &&
		Number.isSafeInteger(record.freeMonthlySendLimit) &&
		Number(record.freeMonthlySendLimit) >= 0 &&
		typeof record.registrationRequiresInvite === "boolean" &&
		integerWithin(record.hourlySendLimit, 0, 1_000_000) &&
		integerWithin(record.maxMessageBytes, MIN_MESSAGE_BYTES, MAX_MESSAGE_BYTES) &&
		integerWithin(record.imapSearchDays, 0, 36_500) &&
		integerWithin(record.scheduledMessageLimit, 0, 10_000) &&
		integerWithin(record.signInHistoryDays, ...SECURITY_LOG_LIMITS.signInHistoryDays) &&
		integerWithin(record.signInHistoryRows, ...SECURITY_LOG_LIMITS.signInHistoryRows) &&
		integerWithin(record.auditLogDays, ...SECURITY_LOG_LIMITS.auditLogDays) &&
		integerWithin(record.auditLogRows, ...SECURITY_LOG_LIMITS.auditLogRows) &&
		integerWithin(record.mailTraceDays, ...MAIL_TRACE_LIMITS.mailTraceDays) &&
		integerWithin(record.mailTraceRows, ...MAIL_TRACE_LIMITS.mailTraceRows) &&
		optionalBoolean(record.signInAlerts) &&
		optionalBoolean(record.senderIcons) &&
		optionalBoolean(record.requireOutboundTls) &&
		optionalBoolean(record.mailAppsThroughEdges) &&
		optionalBoolean(record.automaticCertificate) &&
		(record.mailAppHost === undefined || record.mailAppHost === "" || publicHostname(record.mailAppHost)) &&
		(record.certificateEmail === undefined ||
			record.certificateEmail === "" ||
			(typeof record.certificateEmail === "string" && record.certificateEmail.length <= 320 && /^[^\s@]+@[^\s@]+$/u.test(record.certificateEmail)))
	);
}

export class ServerSettingsRepository {
	readonly #database: SQL;
	readonly #fallbacks: OptionalServerSettings;
	#cached: { stored: RuntimeServerSettings | null; expiresAt: number } | undefined;

	constructor(database: SQL, fallbacks: OptionalServerSettings = {}) {
		this.#database = database;
		this.#fallbacks = fallbacks;
	}

	async #stored(): Promise<RuntimeServerSettings | null> {
		if (this.#cached && this.#cached.expiresAt > Date.now()) {
			return this.#cached.stored;
		}

		const rows = await this.#database<SettingsRow[]>`
      SELECT settings_json
      FROM rabbitmail_server_settings
      WHERE id = 'primary'
      LIMIT 1
    `;
		let stored: RuntimeServerSettings | null = null;

		try {
			const parsed: unknown = rows[0] ? JSON.parse(rows[0].settings_json) : null;
			stored = validSettings(parsed) ? parsed : null;
		} catch {
			stored = null;
		}

		this.#cached = { stored, expiresAt: Date.now() + CACHE_MS };
		return stored;
	}

	async get(defaults: RuntimeServerSettings): Promise<RuntimeServerSettings> {
		return { ...this.#fallbacks, ...defaults, ...(await this.#stored()) };
	}

	async update(value: unknown, now = new Date()): Promise<RuntimeServerSettings> {
		if (!validSettings(value)) {
			throw new TypeError("Server settings are invalid");
		}

		const current = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_server_settings WHERE id = 'primary' LIMIT 1
    `;
		const serialized = JSON.stringify(value);
		const updatedAt = now.toISOString();

		if (current.length > 0) {
			await this.#database`
        UPDATE rabbitmail_server_settings
        SET settings_json = ${serialized}, updated_at = ${updatedAt}
        WHERE id = 'primary'
      `;
		} else {
			await this.#database`
        INSERT INTO rabbitmail_server_settings (id, settings_json, updated_at)
        VALUES ('primary', ${serialized}, ${updatedAt})
      `;
		}

		this.#cached = undefined;
		return value;
	}
}
