import { composeRawMail } from "../mail/smtp-sender.ts";
import type { AppPasswordIdentity } from "../database/app-password-repository.ts";
import { SECURITY_LOG_DEFAULTS, SECURITY_LOG_LIMITS, type RuntimeServerSettings } from "../database/server-settings-repository.ts";
import type { AuditEntry, NewAuditEntry, SecurityLogRepository, SignInDevice, SignInProtocol } from "../database/security-log-repository.ts";

export interface SecurityLogSettings {
	signInHistoryDays: number;
	signInHistoryRows: number;
	signInAlerts: boolean;
	auditLogDays: number;
	auditLogRows: number;
}

export interface AppPasswordAuthenticator {
	authenticate(username: string, password: string): Promise<AppPasswordIdentity | null>;
}

export interface SignInAccount {
	id: string;
	email: string;
	createdAt?: string;
}

export interface SignInView {
	retentionDays: number;
	devices: Array<{
		id: string;
		kind: "web" | "app";
		label: string;
		protocols: SignInProtocol[];
		address: string;
		firstAt: string;
		lastAt: string;
		current: boolean;
	}>;
	failures: {
		attempts: number;
		lastAt: string | null;
		address: string;
		days: Array<{ day: string; attempts: number }>;
		protocols: Array<{ protocol: SignInProtocol; attempts: number }>;
	};
}

export interface SecurityLogOptions {
	repository: SecurityLogRepository;
	settings: () => Promise<Partial<RuntimeServerSettings>>;
	accounts: { findByEmail(email: string): Promise<SignInAccount | null> };
	deliver?: (recipient: string, raw: Uint8Array) => Promise<void>;
	serverName: string;
	onFailure?: (protocol: SignInProtocol | "admin") => void;
	log?: (message: string) => void;
	now?: () => Date;
}

interface PendingFailure {
	email: string;
	protocol: SignInProtocol;
	attempts: number;
	address: string;
	lastAt: Date;
}

const DEVICE_TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const WRITE_INTERVAL_MS = 10 * 60 * 1000;
const ALERT_INTERVAL_MS = 10 * 60 * 1000;
const UNFINISHED_SIGN_IN_MS = 10 * 60 * 1000;
const NEW_ACCOUNT_MS = 60 * 60 * 1000;
const FLUSH_INTERVAL_MS = 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const ADMIN_FAILURE_INTERVAL_MS = 60 * 60 * 1000;
const MAX_PENDING_FAILURES = 5000;
const MAX_CACHED_DEVICES = 20_000;
const MAX_AUDIT_PAGE = 200;

function within(value: unknown, [minimum, maximum]: readonly [number, number], fallback: number): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : fallback;
}

export function securityLogSettings(settings: Partial<RuntimeServerSettings>): SecurityLogSettings {
	return {
		signInHistoryDays: within(settings.signInHistoryDays, SECURITY_LOG_LIMITS.signInHistoryDays, SECURITY_LOG_DEFAULTS.signInHistoryDays),
		signInHistoryRows: within(settings.signInHistoryRows, SECURITY_LOG_LIMITS.signInHistoryRows, SECURITY_LOG_DEFAULTS.signInHistoryRows),
		signInAlerts: typeof settings.signInAlerts === "boolean" ? settings.signInAlerts : SECURITY_LOG_DEFAULTS.signInAlerts,
		auditLogDays: within(settings.auditLogDays, SECURITY_LOG_LIMITS.auditLogDays, SECURITY_LOG_DEFAULTS.auditLogDays),
		auditLogRows: within(settings.auditLogRows, SECURITY_LOG_LIMITS.auditLogRows, SECURITY_LOG_DEFAULTS.auditLogRows),
	};
}

async function webDeviceKey(accountId: string, token: string): Promise<string> {
	return `web:${await sha256(`${accountId}\n${token}`)}`;
}

async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return Buffer.from(digest).toString("hex");
}

function plainAddress(value: string | undefined | null): string {
	return (value ?? "")
		.trim()
		.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/iu, "")
		.slice(0, 64);
}

function signInName(value: string): string | null {
	const normalized = value.trim().toLowerCase();
	return normalized.length >= 3 && normalized.length <= 320 && /^[^\s@]+@[^\s@]+$/u.test(normalized) ? normalized : null;
}

export function deviceLabel(userAgent: string): string {
	const agent = userAgent.slice(0, 512);
	const browser = /Edg(?:e|A|iOS)?\//u.test(agent)
		? "Edge"
		: /OPR\//u.test(agent)
			? "Opera"
			: /Firefox\/|FxiOS\//u.test(agent)
				? "Firefox"
				: /Chrome\/|CriOS\//u.test(agent)
					? "Chrome"
					: /Safari\//u.test(agent)
						? "Safari"
						: "";
	const system = /iPhone/u.test(agent)
		? "iPhone"
		: /iPad/u.test(agent)
			? "iPad"
			: /Android/u.test(agent)
				? "Android"
				: /Windows/u.test(agent)
					? "Windows"
					: /Mac OS X|Macintosh/u.test(agent)
						? "macOS"
						: /CrOS/u.test(agent)
							? "ChromeOS"
							: /Linux/u.test(agent)
								? "Linux"
								: "";
	const app = /Tauri|RabbitMail/u.test(agent) ? "RabbitMail app" : browser;

	if (app && system) {
		return `${app} on ${system}`;
	}

	return app || system || "Unknown browser";
}

function alertTime(date: Date): string {
	return `${date.toUTCString().replace(/:\d\d GMT$/u, "")} UTC`;
}

export class SecurityLog {
	readonly #repository: SecurityLogRepository;
	readonly #settings: () => Promise<Partial<RuntimeServerSettings>>;
	readonly #accounts: SecurityLogOptions["accounts"];
	readonly #deliver: SecurityLogOptions["deliver"];
	readonly #serverName: string;
	readonly #log: (message: string) => void;
	readonly #onFailure: SecurityLogOptions["onFailure"];
	readonly #now: () => Date;
	readonly #written = new Map<string, { at: number; address: string; protocols: string }>();
	readonly #alerted = new Map<string, number>();
	#pending = new Map<string, PendingFailure>();
	#adminFailures: { attempts: number; address: string; since: number } | null = null;
	readonly #awaitingCode = new Map<string, { account: SignInAccount; label: string; address: string; at: number }>();
	#flushTimer: ReturnType<typeof setInterval> | undefined;
	#pruneTimer: ReturnType<typeof setInterval> | undefined;
	#running: Promise<void> = Promise.resolve();

	constructor(options: SecurityLogOptions) {
		this.#repository = options.repository;
		this.#settings = options.settings;
		this.#accounts = options.accounts;
		this.#deliver = options.deliver;
		this.#serverName = options.serverName;
		this.#log = options.log ?? (() => undefined);
		this.#onFailure = options.onFailure;
		this.#now = options.now ?? (() => new Date());
	}

	async settings(): Promise<SecurityLogSettings> {
		return securityLogSettings(await this.#settings());
	}

	appPasswords(passwords: AppPasswordAuthenticator, protocol: Exclude<SignInProtocol, "web">, address: string | undefined | null): AppPasswordAuthenticator {
		return {
			authenticate: async (username, password) => {
				const identity = await passwords.authenticate(username, password);

				if (identity) {
					await this.#recordApp(identity, protocol, plainAddress(address)).catch((error: unknown) =>
						this.#log(`Sign-in could not be recorded: ${String(error)}`),
					);
				} else {
					this.failure(username, protocol, address);
				}

				return identity;
			},
		};
	}

	async #recordApp(identity: AppPasswordIdentity, protocol: SignInProtocol, address: string): Promise<void> {
		if (!identity.passwordId) {
			return;
		}

		const deviceKey = `app:${identity.passwordId}`;
		const cacheKey = `${identity.accountId}\n${deviceKey}`;
		const now = this.#now();
		const cached = this.#written.get(cacheKey);

		if (cached && now.valueOf() - cached.at < WRITE_INTERVAL_MS && cached.address === address && cached.protocols.split(",").includes(protocol)) {
			return;
		}

		const existing = await this.#repository.device(identity.accountId, deviceKey);
		const protocols = [...new Set([...(existing?.protocols ?? []), protocol])];
		await this.#repository.saveDevice(identity.accountId, {
			deviceKey,
			kind: "app",
			label: identity.label ?? existing?.label ?? "App password",
			protocols,
			address,
			firstAt: existing?.firstAt ?? now.toISOString(),
			lastAt: now.toISOString(),
		});
		this.#remember(cacheKey, { at: now.valueOf(), address, protocols: protocols.join(",") });

		if (!existing) {
			await this.#repository.trimDevices(identity.accountId, (await this.settings()).signInHistoryRows);
		}
	}

	#remember(key: string, value: { at: number; address: string; protocols: string }): void {
		if (this.#written.size >= MAX_CACHED_DEVICES) {
			this.#written.clear();
		}

		this.#written.set(key, value);
	}

	async webSignIn(
		account: SignInAccount,
		input: { device?: string | null | undefined; userAgent?: string | null | undefined; address?: string | null | undefined },
	): Promise<string> {
		const presented = input.device && DEVICE_TOKEN.test(input.device) ? input.device : null;
		const token = presented ?? Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

		try {
			const now = this.#now();
			const deviceKey = await webDeviceKey(account.id, token);
			this.#awaitingCode.delete(account.id);
			const address = plainAddress(input.address);
			const label = deviceLabel(input.userAgent ?? "");
			const [existing, known, settings] = await Promise.all([
				this.#repository.device(account.id, deviceKey),
				this.#repository.countDevices(account.id, "web"),
				this.settings(),
			]);
			await this.#repository.saveDevice(account.id, {
				deviceKey,
				kind: "web",
				label,
				protocols: ["web"],
				address,
				firstAt: existing?.firstAt ?? now.toISOString(),
				lastAt: now.toISOString(),
			});

			if (!existing) {
				await this.#repository.trimDevices(account.id, settings.signInHistoryRows);

				const established = known > 0 || now.valueOf() - new Date(account.createdAt ?? now.toISOString()).valueOf() > NEW_ACCOUNT_MS;

				if (established && settings.signInAlerts) {
					await this.#alert(account, "device", label, address, now);
				}
			}
		} catch (error) {
			this.#log(`Sign-in could not be recorded: ${String(error)}`);
		}

		return token;
	}

	webPasswordAccepted(account: SignInAccount, input: { userAgent?: string | null | undefined; address?: string | null | undefined }): void {
		if (this.#awaitingCode.has(account.id)) {
			return;
		}

		if (this.#awaitingCode.size >= MAX_CACHED_DEVICES) {
			this.#awaitingCode.delete(this.#awaitingCode.keys().next().value!);
		}

		this.#awaitingCode.set(account.id, { account, label: deviceLabel(input.userAgent ?? ""), address: plainAddress(input.address), at: this.#now().valueOf() });
	}

	async #unfinishedSignIns(): Promise<void> {
		const now = this.#now();

		for (const [accountId, item] of this.#awaitingCode) {
			if (now.valueOf() - item.at < UNFINISHED_SIGN_IN_MS) {
				continue;
			}

			this.#awaitingCode.delete(accountId);

			if ((await this.settings()).signInAlerts) {
				await this.#alert(item.account, "unfinished", item.label, item.address, now);
			}
		}
	}

	async webTwoFactorFailure(account: SignInAccount, input: { userAgent?: string | null | undefined; address?: string | null | undefined }): Promise<void> {
		this.#awaitingCode.delete(account.id);
		const address = plainAddress(input.address);
		this.failure(account.email, "web", address);

		try {
			if ((await this.settings()).signInAlerts) {
				await this.#alert(account, "two-factor", deviceLabel(input.userAgent ?? ""), address, this.#now());
			}
		} catch (error) {
			this.#log(`Sign-in alert could not be sent: ${String(error)}`);
		}
	}

	async passkeyAdded(
		account: SignInAccount,
		passkey: string,
		input: { userAgent?: string | null | undefined; address?: string | null | undefined },
	): Promise<void> {
		try {
			if ((await this.settings()).signInAlerts) {
				await this.#alert(account, "passkey", deviceLabel(input.userAgent ?? ""), plainAddress(input.address), this.#now(), passkey);
			}
		} catch (error) {
			this.#log(`Passkey alert could not be delivered: ${String(error)}`);
		}
	}

	async ssoLinked(
		account: SignInAccount,
		provider: string,
		input: { userAgent?: string | null | undefined; address?: string | null | undefined },
	): Promise<void> {
		try {
			if ((await this.settings()).signInAlerts) {
				await this.#alert(account, "sso", deviceLabel(input.userAgent ?? ""), plainAddress(input.address), this.#now(), provider);
			}
		} catch (error) {
			this.#log(`Single sign-on alert could not be delivered: ${String(error)}`);
		}
	}

	async #alert(
		account: SignInAccount,
		kind: "device" | "two-factor" | "unfinished" | "passkey" | "sso",
		label: string,
		address: string,
		at: Date,
		passkey = "",
	): Promise<void> {
		const key = `${account.id}\n${kind}`;
		const last = this.#alerted.get(key) ?? 0;

		if (!this.#deliver || (kind !== "passkey" && kind !== "sso" && at.valueOf() - last < ALERT_INTERVAL_MS)) {
			return;
		}

		this.#alerted.set(key, at.valueOf());
		const details = [`Device: ${label}`, `Address: ${address || "unknown"}`, `Time: ${alertTime(at)}`, ""];
		const lines =
			kind === "sso"
				? [
						`A ${passkey} sign-in was linked to ${account.email}. It can sign in without the password.`,
						"",
						...details,
						"If this was you, there is nothing to do.",
						"",
						`If it was not you, remove the ${passkey} sign-in in Settings, Security right away and change your password. That signs out every other device.`,
					]
				: kind === "passkey"
					? [
							`A passkey named ${JSON.stringify(passkey)} was added to ${account.email}. It can sign in without the password.`,
							"",
							...details,
							"If this was you, there is nothing to do.",
							"",
							"If it was not you, remove the passkey in Settings, Security right away and change your password. That signs out every other device.",
						]
					: kind === "device"
						? [
								`Someone signed in to ${account.email} from a browser or app that was not used before.`,
								"",
								...details,
								"If this was you, there is nothing to do.",
								"",
								"If it was not you, change your password in Settings, Security right away. That signs out every other device. Then turn on two-factor sign-in if it is still off.",
							]
						: kind === "unfinished"
							? [
									`Someone entered the correct password for ${account.email}, but did not finish signing in with the two-factor code.`,
									"",
									...details,
									"If this was you, there is nothing to do.",
									"",
									"If it was not you, your password is known to someone else. Change it in Settings, Security right away. Two-factor sign-in kept them out.",
								]
							: [
									`Someone entered the correct password for ${account.email}, but a wrong two-factor code.`,
									"",
									...details,
									"If this was you, there is nothing to do.",
									"",
									"If it was not you, your password is known to someone else. Change it in Settings, Security right away. Two-factor sign-in kept them out.",
								];
		const composed = await composeRawMail(
			{ email: `postmaster@${this.#serverName}`, displayName: "RabbitMail" },
			{
				to: [account.email],
				subject:
					kind === "sso"
						? "A single sign-on was linked to your account"
						: kind === "passkey"
							? "A passkey was added to your account"
							: kind === "device"
								? "New sign-in to your account"
								: kind === "unfinished"
									? "Unfinished sign-in to your account"
									: "Wrong two-factor code for your account",
				headers: { "Auto-Submitted": "auto-generated" },
				text: [...lines, "", "Recent sign-ins are listed in Settings, Security."].join("\n"),
			},
			at,
		);

		try {
			await this.#deliver(account.email, new Uint8Array(composed.raw));
		} catch (error) {
			this.#log(`Sign-in alert could not be delivered: ${String(error)}`);
		}
	}

	failure(username: string, protocol: SignInProtocol, address: string | undefined | null): void {
		this.#onFailure?.(protocol);
		const email = signInName(username);

		if (!email) {
			return;
		}

		const key = `${email}\n${protocol}`;
		const pending = this.#pending.get(key);
		const now = this.#now();

		if (pending) {
			pending.attempts += 1;
			pending.address = plainAddress(address);
			pending.lastAt = now;
			return;
		}

		if (this.#pending.size < MAX_PENDING_FAILURES) {
			this.#pending.set(key, { email, protocol, attempts: 1, address: plainAddress(address), lastAt: now });
		}
	}

	adminFailure(address: string | undefined | null): void {
		this.#onFailure?.("admin");
		const now = this.#now().valueOf();
		this.#adminFailures = this.#adminFailures
			? { ...this.#adminFailures, attempts: this.#adminFailures.attempts + 1, address: plainAddress(address) }
			: { attempts: 1, address: plainAddress(address), since: now };
	}

	async signIns(accountId: string, device?: string | null): Promise<SignInView> {
		const settings = await this.settings();
		const since = new Date(this.#now().valueOf() - settings.signInHistoryDays * 24 * 60 * 60 * 1000);
		const currentKey = device && DEVICE_TOKEN.test(device) ? await webDeviceKey(accountId, device) : "";
		const [devices, failures] = await Promise.all([
			this.#repository.devices(accountId, settings.signInHistoryRows),
			this.#repository.failures(accountId, since),
		]);
		const days = new Map<string, number>();
		const protocols = new Map<SignInProtocol, number>();
		let latest: (typeof failures)[number] | undefined;

		for (const failure of failures) {
			days.set(failure.day, (days.get(failure.day) ?? 0) + failure.attempts);
			protocols.set(failure.protocol, (protocols.get(failure.protocol) ?? 0) + failure.attempts);

			if (!latest || failure.lastAt > latest.lastAt) {
				latest = failure;
			}
		}

		return {
			retentionDays: settings.signInHistoryDays,
			devices: await Promise.all(
				devices
					.filter((item) => item.lastAt >= since.toISOString())
					.map(async (item: SignInDevice) => ({
						id: (await sha256(item.deviceKey)).slice(0, 16),
						kind: item.kind,
						label: item.label,
						protocols: item.protocols,
						address: item.address,
						firstAt: item.firstAt,
						lastAt: item.lastAt,
						current: item.deviceKey === currentKey,
					})),
			),
			failures: {
				attempts: [...days.values()].reduce((total, value) => total + value, 0),
				lastAt: latest?.lastAt ?? null,
				address: latest?.address ?? "",
				days: [...days].map(([day, attempts]) => ({ day, attempts })),
				protocols: [...protocols].map(([protocol, attempts]) => ({ protocol, attempts })),
			},
		};
	}

	async audit(entry: NewAuditEntry): Promise<void> {
		try {
			await this.#repository.audit({ ...entry, ...(entry.address !== undefined && { address: plainAddress(entry.address) }) }, this.#now());
		} catch (error) {
			this.#log(`Audit entry could not be saved: ${String(error)}`);
		}
	}

	async auditLog(limit = 100, before?: string): Promise<AuditEntry[]> {
		const size = Math.min(MAX_AUDIT_PAGE, Math.max(1, Math.floor(limit)));
		return this.#repository.auditLog(size, before && Number.isFinite(Date.parse(before)) ? new Date(before).toISOString() : undefined);
	}

	async flush(force = false): Promise<void> {
		await this.#unfinishedSignIns().catch((error: unknown) => this.#log(`Sign-in alert could not be sent: ${String(error)}`));
		const pending = [...this.#pending.values()];
		this.#pending = new Map();

		for (const item of pending) {
			try {
				const account = await this.#accounts.findByEmail(item.email);

				if (account) {
					await this.#repository.addFailures(account.id, item.protocol, item.attempts, item.address, item.lastAt);
				}
			} catch (error) {
				this.#log(`Failed sign-ins could not be counted: ${String(error)}`);
			}
		}

		const admin = this.#adminFailures;

		if (admin && (force || this.#now().valueOf() - admin.since >= ADMIN_FAILURE_INTERVAL_MS)) {
			this.#adminFailures = null;
			await this.audit({
				actorKind: "system",
				actor: "",
				action: "Failed administrator sign-ins",
				target: `${admin.attempts} ${admin.attempts === 1 ? "attempt" : "attempts"}`,
				address: admin.address,
			});
		}
	}

	async prune(): Promise<void> {
		const settings = await this.settings();
		const now = this.#now().valueOf();
		const day = 24 * 60 * 60 * 1000;
		const signInCutoff = new Date(now - settings.signInHistoryDays * day);
		await this.#repository.removeDevicesBefore(signInCutoff);
		await this.#repository.removeFailuresBefore(signInCutoff);

		for (const accountId of await this.#repository.accountsOver(settings.signInHistoryRows)) {
			await this.#repository.trimDevices(accountId, settings.signInHistoryRows);
		}

		await this.#repository.removeAuditBefore(new Date(now - settings.auditLogDays * day));
		await this.#repository.trimAudit(settings.auditLogRows);

		for (const [key, at] of this.#alerted) {
			if (now - at >= ALERT_INTERVAL_MS) {
				this.#alerted.delete(key);
			}
		}
	}

	pruneSoon(): void {
		this.#queue(() => this.prune(), "Security log cleanup failed");
	}

	#queue(task: () => Promise<void>, label: string): void {
		this.#running = this.#running.then(task).catch((error: unknown) => this.#log(`${label}: ${String(error)}`));
	}

	start(): void {
		if (this.#flushTimer) {
			return;
		}

		this.#queue(() => this.prune(), "Security log cleanup failed");
		this.#flushTimer = setInterval(() => this.#queue(() => this.flush(), "Failed sign-ins could not be counted"), FLUSH_INTERVAL_MS);
		this.#pruneTimer = setInterval(() => this.#queue(() => this.prune(), "Security log cleanup failed"), PRUNE_INTERVAL_MS);
		this.#flushTimer.unref?.();
		this.#pruneTimer.unref?.();
	}

	async stop(): Promise<void> {
		clearInterval(this.#flushTimer);
		clearInterval(this.#pruneTimer);
		this.#flushTimer = undefined;
		this.#pruneTimer = undefined;
		this.#queue(() => this.flush(true), "Failed sign-ins could not be counted");
		await this.#running;
	}
}
