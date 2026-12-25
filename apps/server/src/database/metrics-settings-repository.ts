import type { SQL } from "bun";

export const METRIC_GROUPS = ["received", "sent", "signins", "queue", "edges", "health", "process", "storage"] as const;

export type MetricGroup = (typeof METRIC_GROUPS)[number];

export const DEFAULT_METRIC_GROUPS: readonly MetricGroup[] = METRIC_GROUPS.filter((group) => group !== "storage");

export interface MetricsSettings {
	enabled: boolean;
	requireToken: boolean;
	groups: MetricGroup[];
	tokenHash: string | null;
	tokenCreatedAt: string | null;
}

export interface MetricsSettingsInput {
	enabled: boolean;
	requireToken: boolean;
	groups: MetricGroup[];
}

interface SettingsRow {
	enabled: number | string | boolean;
	require_token: number | string | boolean;
	groups_json: string;
	token_hash: string | null;
	token_created_at: string | null;
}

export const DEFAULT_METRICS_SETTINGS: MetricsSettings = {
	enabled: false,
	requireToken: true,
	groups: [...DEFAULT_METRIC_GROUPS],
	tokenHash: null,
	tokenCreatedAt: null,
};

export function isMetricGroup(value: unknown): value is MetricGroup {
	return typeof value === "string" && (METRIC_GROUPS as readonly string[]).includes(value);
}

export function metricGroups(value: unknown): MetricGroup[] | null {
	if (!Array.isArray(value) || value.length > METRIC_GROUPS.length * 2 || !value.every(isMetricGroup)) {
		return null;
	}

	return METRIC_GROUPS.filter((group) => value.includes(group));
}

function flag(value: number | string | boolean): boolean {
	return value === true || Number(value) === 1;
}

function storedGroups(json: string): MetricGroup[] {
	try {
		return metricGroups(JSON.parse(json)) ?? [...DEFAULT_METRIC_GROUPS];
	} catch {
		return [...DEFAULT_METRIC_GROUPS];
	}
}

export class MetricsSettingsRepository {
	readonly #database: SQL;

	constructor(database: SQL) {
		this.#database = database;
	}

	async get(): Promise<MetricsSettings> {
		const rows = await this.#database<SettingsRow[]>`
      SELECT enabled, require_token, groups_json, token_hash, token_created_at
      FROM rabbitmail_metrics_settings
      WHERE id = 'primary'
      LIMIT 1
    `;
		const row = rows[0];

		if (!row) {
			return { ...DEFAULT_METRICS_SETTINGS, groups: [...DEFAULT_METRICS_SETTINGS.groups] };
		}

		return {
			enabled: flag(row.enabled),
			requireToken: flag(row.require_token),
			groups: storedGroups(row.groups_json),
			tokenHash: row.token_hash,
			tokenCreatedAt: row.token_created_at,
		};
	}

	async update(input: MetricsSettingsInput, now = new Date()): Promise<MetricsSettings> {
		const current = await this.get();
		await this.#save({ ...current, ...input, groups: metricGroups(input.groups) ?? current.groups }, now);
		return await this.get();
	}

	async setToken(tokenHash: string | null, now = new Date()): Promise<MetricsSettings> {
		const current = await this.get();
		await this.#save({ ...current, tokenHash, tokenCreatedAt: tokenHash ? now.toISOString() : null }, now);
		return await this.get();
	}

	async #save(settings: MetricsSettings, now: Date): Promise<void> {
		const updatedAt = now.toISOString();
		const enabled = settings.enabled ? 1 : 0;
		const requireToken = settings.requireToken ? 1 : 0;
		const groups = JSON.stringify(settings.groups);
		const existing = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_metrics_settings WHERE id = 'primary' LIMIT 1
    `;

		if (existing.length > 0) {
			await this.#database`
        UPDATE rabbitmail_metrics_settings
        SET enabled = ${enabled}, require_token = ${requireToken}, groups_json = ${groups},
            token_hash = ${settings.tokenHash}, token_created_at = ${settings.tokenCreatedAt}, updated_at = ${updatedAt}
        WHERE id = 'primary'
      `;
			return;
		}

		await this.#database`
      INSERT INTO rabbitmail_metrics_settings (id, enabled, require_token, groups_json, token_hash, token_created_at, updated_at)
      VALUES ('primary', ${enabled}, ${requireToken}, ${groups}, ${settings.tokenHash}, ${settings.tokenCreatedAt}, ${updatedAt})
    `;
	}
}
