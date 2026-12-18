import type { SQL } from "bun";
import type { SecretCipher } from "../auth/secret-cipher.ts";

export type AttachmentAction = "reject" | "junk" | "warn";
export type InjectionAction = "junk" | "warn";
export type BlockedSenderAction = "reject" | "junk";
export type AiProvider = "anthropic" | "openai";
export type AiScope = "uncertain" | "all";

export interface AiReviewSettings {
	enabled: boolean;
	provider: AiProvider;
	baseUrl: string;
	model: string;
	scope: AiScope;
	uncertainScore: number;
	includeZeroAccess: boolean;
	maxCharacters: number;
	timeoutSeconds: number;
	maxPerMinute: number;
	junkThreshold: number;
}

export interface SpamSettings {
	junkScore: number;
	rejectScore: number;
	blockedExtensions: string[];
	attachmentAction: AttachmentAction;
	injectionAction: InjectionAction;
	allowedSenders: string[];
	blockedSenders: string[];
	blockedAction: BlockedSenderAction;
	ai: AiReviewSettings;
}

export interface StoredSpamSettings {
	settings: SpamSettings;
	apiKey: string | null;
}

export const DEFAULT_BLOCKED_EXTENSIONS = [
	"exe",
	"scr",
	"com",
	"pif",
	"bat",
	"cmd",
	"msi",
	"msix",
	"msp",
	"vbs",
	"vbe",
	"js",
	"jse",
	"wsf",
	"wsh",
	"hta",
	"cpl",
	"jar",
	"ps1",
	"lnk",
	"iso",
	"img",
	"vhd",
	"vhdx",
	"reg",
	"dll",
	"appx",
	"appxbundle",
	"application",
	"gadget",
	"scf",
	"chm",
	"xll",
];

export const DEFAULT_AI_BASE_URLS: Record<AiProvider, string> = {
	anthropic: "https://api.anthropic.com",
	openai: "https://api.openai.com/v1",
};

export const DEFAULT_SPAM_SETTINGS: SpamSettings = {
	junkScore: 6,
	rejectScore: 15,
	blockedExtensions: DEFAULT_BLOCKED_EXTENSIONS,
	attachmentAction: "reject",
	injectionAction: "junk",
	allowedSenders: [],
	blockedSenders: [],
	blockedAction: "junk",
	ai: {
		enabled: false,
		provider: "anthropic",
		baseUrl: DEFAULT_AI_BASE_URLS.anthropic,
		model: "claude-opus-5-5",
		scope: "uncertain",
		uncertainScore: 2,
		includeZeroAccess: false,
		maxCharacters: 12_000,
		timeoutSeconds: 20,
		maxPerMinute: 30,
		junkThreshold: 80,
	},
};

const MAX_LIST_ENTRIES = 1000;
const API_KEY_CONTEXT = "spam-ai-key";
const CACHE_MS = 3000;

export class SpamSettingsError extends TypeError {}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: string[]): boolean {
	return Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => key in value);
}

function number(value: unknown, minimum: number, maximum: number, name: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) {
		throw new SpamSettingsError(`${name} must be a number from ${minimum} to ${maximum}`);
	}

	return Math.round(value * 100) / 100;
}

function integer(value: unknown, minimum: number, maximum: number, name: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
		throw new SpamSettingsError(`${name} must be a whole number from ${minimum} to ${maximum}`);
	}

	return value as number;
}

function choice<T extends string>(value: unknown, options: readonly T[], name: string): T {
	if (!options.includes(value as T)) {
		throw new SpamSettingsError(`${name} must be one of ${options.join(", ")}`);
	}

	return value as T;
}

function flag(value: unknown, name: string): boolean {
	if (typeof value !== "boolean") {
		throw new SpamSettingsError(`${name} must be true or false`);
	}

	return value;
}

function extensions(value: unknown): string[] {
	if (!Array.isArray(value) || value.length > 200) {
		throw new SpamSettingsError("Blocked extensions must be a list of at most 200 entries");
	}

	const result = new Set<string>();

	for (const entry of value) {
		const extension =
			typeof entry === "string"
				? entry
						.trim()
						.toLowerCase()
						.replace(/^\*?\./u, "")
				: "";

		if (!/^[a-z0-9][a-z0-9_-]{0,19}$/u.test(extension)) {
			throw new SpamSettingsError(`Extension ${String(entry).slice(0, 30)} is not valid`);
		}

		result.add(extension);
	}

	return [...result].sort();
}

export function senderPattern(value: string): string | null {
	const entry = value.trim().toLowerCase().replace(/^@/u, "");
	const domain = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/u;
	const at = entry.lastIndexOf("@");

	if (at < 0) {
		return domain.test(entry) ? entry : null;
	}

	const local = entry.slice(0, at);
	return local.length > 0 && local.length <= 64 && /^[^\s@<>"]+$/u.test(local) && domain.test(entry.slice(at + 1)) ? entry : null;
}

function senders(value: unknown, name: string): string[] {
	if (!Array.isArray(value) || value.length > MAX_LIST_ENTRIES) {
		throw new SpamSettingsError(`${name} must be a list of at most ${MAX_LIST_ENTRIES} entries`);
	}

	const result = new Set<string>();

	for (const entry of value) {
		const pattern = typeof entry === "string" ? senderPattern(entry) : null;

		if (!pattern) {
			throw new SpamSettingsError(`${String(entry).slice(0, 60)} is not an email address or domain`);
		}

		result.add(pattern);
	}

	return [...result].sort();
}

function baseUrl(value: unknown): string {
	if (typeof value !== "string" || value.length > 500) {
		throw new SpamSettingsError("AI address must be a URL");
	}

	let url: URL;

	try {
		url = new URL(value.trim());
	} catch {
		throw new SpamSettingsError("AI address must be a URL");
	}

	if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) {
		throw new SpamSettingsError("AI address must be a plain http or https URL");
	}

	return url.toString().replace(/\/+$/u, "");
}

function parseAi(value: unknown): AiReviewSettings {
	const keys = Object.keys(DEFAULT_SPAM_SETTINGS.ai);

	if (!record(value) || !exact(value, keys)) {
		throw new SpamSettingsError("AI settings are invalid");
	}

	const model = typeof value.model === "string" ? value.model.trim() : "";

	if (!/^[\x21-\x7e]{1,200}$/u.test(model)) {
		throw new SpamSettingsError("AI model must be a name without spaces");
	}

	return {
		enabled: flag(value.enabled, "AI review"),
		provider: choice(value.provider, ["anthropic", "openai"] as const, "AI provider"),
		baseUrl: baseUrl(value.baseUrl),
		model,
		scope: choice(value.scope, ["uncertain", "all"] as const, "AI scope"),
		uncertainScore: number(value.uncertainScore, -100, 100, "Uncertain score"),
		includeZeroAccess: flag(value.includeZeroAccess, "Zero-access review"),
		maxCharacters: integer(value.maxCharacters, 1000, 200_000, "Characters sent"),
		timeoutSeconds: integer(value.timeoutSeconds, 3, 120, "AI timeout"),
		maxPerMinute: integer(value.maxPerMinute, 1, 10_000, "AI reviews per minute"),
		junkThreshold: integer(value.junkThreshold, 1, 100, "AI junk threshold"),
	};
}

export function parseSpamSettings(value: unknown): SpamSettings {
	if (!record(value) || !exact(value, Object.keys(DEFAULT_SPAM_SETTINGS))) {
		throw new SpamSettingsError("Spam settings are invalid");
	}

	const settings: SpamSettings = {
		junkScore: number(value.junkScore, -100, 1000, "Junk score"),
		rejectScore: number(value.rejectScore, -100, 1000, "Reject score"),
		blockedExtensions: extensions(value.blockedExtensions),
		attachmentAction: choice(value.attachmentAction, ["reject", "junk", "warn"] as const, "Attachment action"),
		injectionAction: choice(value.injectionAction, ["junk", "warn"] as const, "Prompt injection action"),
		allowedSenders: senders(value.allowedSenders, "Allowed senders"),
		blockedSenders: senders(value.blockedSenders, "Blocked senders"),
		blockedAction: choice(value.blockedAction, ["reject", "junk"] as const, "Blocked sender action"),
		ai: parseAi(value.ai),
	};

	if (settings.rejectScore <= settings.junkScore) {
		throw new SpamSettingsError("Reject score must be higher than junk score");
	}

	if (settings.ai.uncertainScore >= settings.junkScore) {
		throw new SpamSettingsError("Uncertain score must be lower than junk score");
	}

	return settings;
}

interface SettingsRow {
	settings_json: string;
}

export class SpamSettingsRepository {
	readonly #database: SQL;
	readonly #cipher: SecretCipher;
	#cached: { value: StoredSpamSettings; expiresAt: number } | undefined;

	constructor(database: SQL, cipher: SecretCipher) {
		this.#database = database;
		this.#cipher = cipher;
	}

	async load(): Promise<StoredSpamSettings> {
		if (this.#cached && this.#cached.expiresAt > Date.now()) {
			return this.#cached.value;
		}

		const rows = await this.#database<SettingsRow[]>`
      SELECT settings_json FROM rabbitmail_server_settings WHERE id = 'spam' LIMIT 1
    `;
		let value: StoredSpamSettings = { settings: DEFAULT_SPAM_SETTINGS, apiKey: null };

		if (rows[0]) {
			try {
				const stored = JSON.parse(rows[0].settings_json) as { settings: unknown; apiKey: string | null };
				const apiKey = stored.apiKey ? new TextDecoder().decode(await this.#cipher.decrypt(API_KEY_CONTEXT, Buffer.from(stored.apiKey, "base64url"))) : null;
				value = { settings: parseSpamSettings(stored.settings), apiKey };
			} catch (error) {
				console.error("Spam settings could not be read, using defaults", error instanceof Error ? error.message : error);
			}
		}

		this.#cached = { value, expiresAt: Date.now() + CACHE_MS };
		return value;
	}

	async save(settings: SpamSettings, apiKey: string | null | undefined, now = new Date()): Promise<StoredSpamSettings> {
		const current = await this.load();
		const key = apiKey === undefined ? current.apiKey : apiKey;
		const envelope = key ? Buffer.from(await this.#cipher.encrypt(API_KEY_CONTEXT, new TextEncoder().encode(key))).toString("base64url") : null;
		const serialized = JSON.stringify({ settings, apiKey: envelope });
		const updatedAt = now.toISOString();
		await this.#database.begin(async (transaction) => {
			const rows = await transaction<Array<{ id: string }>>`
        SELECT id FROM rabbitmail_server_settings WHERE id = 'spam' LIMIT 1
      `;

			if (rows.length > 0) {
				await transaction`
          UPDATE rabbitmail_server_settings SET settings_json = ${serialized}, updated_at = ${updatedAt} WHERE id = 'spam'
        `;
			} else {
				await transaction`
          INSERT INTO rabbitmail_server_settings (id, settings_json, updated_at) VALUES ('spam', ${serialized}, ${updatedAt})
        `;
			}
		});
		const value = { settings, apiKey: key };
		this.#cached = { value, expiresAt: Date.now() + CACHE_MS };
		return value;
	}
}
