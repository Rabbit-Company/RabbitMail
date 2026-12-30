import { LETS_ENCRYPT_DIRECTORY } from "@rabbitmail/acme";
import { parseDaneDnsConfig, parseDnsServer, type DaneDnsConfig, type DnsServer } from "@rabbitmail/smtp";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { isClusterAddress, readClusterSettings, readSharedSettings, type SharedStorage } from "./cluster/settings.ts";
function publicUrl(value: string | undefined, hostname: string): string {
	const source = value ?? `https://${hostname}`;
	let url: URL;

	try {
		url = new URL(source);
	} catch {
		throw new Error("RABBITMAIL_PUBLIC_URL must be an absolute URL");
	}

	if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search || url.hash) {
		throw new Error("RABBITMAIL_PUBLIC_URL must be a plain http or https URL");
	}

	return url.origin + url.pathname.replace(/\/+$/u, "");
}

export const PROXY_PRESETS = ["cloudflare", "gcp", "aws", "azure", "vercel", "nginx", "burrowgate"] as const;
export type ProxyPreset = (typeof PROXY_PRESETS)[number];

export interface HttpsSettings {
	host: string;
	port: number;
	publicPort: number;
	redirectPort: number | null;
	http2: boolean;
	trustedProxies: string[];
}

export function proxyPreset(name: string, value: string | undefined): ProxyPreset | null {
	const preset = value?.trim().toLowerCase();

	if (!preset) {
		return null;
	}

	if (!(PROXY_PRESETS as readonly string[]).includes(preset)) {
		throw new Error(`${name} must be one of ${PROXY_PRESETS.join(", ")}`);
	}

	return preset as ProxyPreset;
}

export function proxyAddresses(name: string, value: string | undefined): string[] {
	const addresses = (value ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter(Boolean);

	for (const address of addresses) {
		const [host = "", prefix, ...rest] = address.split("/");
		const family = isIP(host);

		if (family === 0 || rest.length > 0 || (prefix !== undefined && (!/^\d{1,3}$/u.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128)))) {
			throw new Error(`${name}: ${address} is not an address or a network such as 10.0.0.5 or 2001:db8::/32`);
		}
	}

	return addresses;
}

export interface ClusterSettings {
	name: string | undefined;
	host: string;
	port: number;
	address: string | undefined;
	join: string | undefined;
	directory: string;
	locked: boolean;
	reset: boolean;
	joining: boolean;
}

export interface ServerConfig {
	cluster: ClusterSettings | undefined;
	clusterSetup: ClusterSettings;
	storageFromEnvironment: boolean;
	host: string;
	port: number;
	allowedOrigins: string[];
	databaseUrl: string;
	sessionCookieSecure: boolean;
	sessionCookieSameSite: "Lax" | "None" | "Strict";
	credentialKey: string | undefined;
	credentialKeyPath: string;
	allowPrivateMailServers: boolean;
	dnssecResolver: DnsServer | null;
	daneDns: DaneDnsConfig | null;
	senderIconsEnabled: boolean;
	mailSyncInitialLimit: number;
	defaultStorageLimitBytes: number;
	freeMonthlySendLimit: number;
	hourlySendLimit: number;
	registrationRequiresInvite: boolean;
	mailPublicIpv4: string | undefined;
	mailPublicIpv6: string | undefined;
	blocklistChecks: boolean;
	spamhausDqsKey: string | null;
	smtpEnabled: boolean;
	smtpHost: string;
	smtpPort: number;
	smtpHostname: string;
	smtpMaxMessageBytes: number;
	smtpMaxRecipients: number;
	smtpMaxConnections: number;
	receiveMemoryBytes: number;
	smtpMaxConnectionsPerIp: number;
	smtpMessagesPerIpPerMinute: number;
	smtpMessagesPerRecipientPerMinute: number;
	smtpTls: { certPath: string; keyPath: string } | undefined;
	turnstile: { siteKey: string; secretKey: string } | undefined;
	smtpOutboundEnabled: boolean;
	smtpOutboundPort: number;
	smtpSubmissionEnabled: boolean;
	smtpSubmissionHost: string;
	smtpSubmissionPort: number;
	smtpSubmissionPublicPort: number;
	smtpSubmissionTlsPort: number | null;
	smtpSubmissionTlsPublicPort: number | null;
	imapEnabled: boolean;
	jmapEnabled: boolean;
	imapHost: string;
	imapPort: number;
	imapPublicPort: number;
	imapSearchDays: number;
	acmeDirectory: string;
	acmeCaPath: string | undefined;
	clientDirectory: string | undefined;
	publicUrl: string;
	adminDirectory: string | undefined;
	trustedProxies: string[];
	proxyPreset: ProxyPreset | null;
	https: HttpsSettings | undefined;
	credentialRateLimit: number;
	credentialRateWindowSeconds: number;
	proxyProtocolTrusted: string[];
	rspamd:
		| {
				url: string;
				password: string | undefined;
				timeoutMs: number;
				onError: "tempfail" | "accept";
		  }
		| undefined;
	storage:
		| {
				driver: "filesystem";
				path: string;
		  }
		| {
				driver: "s3";
				accessKeyId?: string;
				secretAccessKey?: string;
				sessionToken?: string;
				bucket: string;
				endpoint?: string;
				region?: string;
		  };
}

function optional(name: string): string | undefined {
	const value = Bun.env[name]?.trim();
	return value ? value : undefined;
}

function required(name: string): string {
	const value = optional(name);

	if (!value) {
		throw new Error(`${name} is required`);
	}

	return value;
}

function cookieSameSite(): "Lax" | "None" | "Strict" {
	const value = optional("RABBITMAIL_COOKIE_SAME_SITE") ?? "Lax";

	if (value === "Lax" || value === "None" || value === "Strict") {
		return value;
	}

	throw new Error("RABBITMAIL_COOKIE_SAME_SITE must be Lax, None, or Strict");
}

function cookieSecure(): boolean {
	const value = optional("RABBITMAIL_COOKIE_SECURE") ?? "false";

	if (value === "true") {
		return true;
	}

	if (value === "false") {
		return false;
	}

	throw new Error("RABBITMAIL_COOKIE_SECURE must be true or false");
}

function booleanSetting(name: string, fallback: boolean): boolean {
	const value = optional(name);

	if (value === undefined) {
		return fallback;
	}

	if (value === "true") {
		return true;
	}

	if (value === "false") {
		return false;
	}

	throw new Error(`${name} must be true or false`);
}

function spamhausDqsKey(): string | null {
	const value = optional("RABBITMAIL_SPAMHAUS_DQS_KEY");

	if (value === undefined) {
		return null;
	}

	if (!/^[a-z0-9]{26}$/iu.test(value)) {
		throw new Error("RABBITMAIL_SPAMHAUS_DQS_KEY must be the 26 character key from Spamhaus");
	}

	return value.toLowerCase();
}

function integerSetting(name: string, fallback: number, minimum: number, maximum: number): number {
	const value = Number(optional(name) ?? fallback);

	if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
		throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
	}

	return value;
}

function httpsSettings(hostname: string): HttpsSettings | undefined {
	if (optional("RABBITMAIL_HTTPS_PORT") === undefined) {
		return undefined;
	}

	if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/u.test(hostname)) {
		throw new Error("RABBITMAIL_HTTPS_PORT needs RABBITMAIL_SMTP_HOSTNAME to be the public name of this server");
	}

	const port = integerSetting("RABBITMAIL_HTTPS_PORT", 443, 1, 65535);

	return {
		host: optional("RABBITMAIL_HTTPS_HOST") ?? "0.0.0.0",
		port,
		publicPort: integerSetting("RABBITMAIL_HTTPS_PUBLIC_PORT", port, 1, 65535),
		redirectPort: optional("RABBITMAIL_HTTP_REDIRECT_PORT") === undefined ? null : integerSetting("RABBITMAIL_HTTP_REDIRECT_PORT", 80, 1, 65535),
		http2: booleanSetting("RABBITMAIL_HTTPS_HTTP2", true),
		trustedProxies: proxyAddresses("RABBITMAIL_HTTPS_TRUSTED_PROXIES", optional("RABBITMAIL_HTTPS_TRUSTED_PROXIES")),
	};
}

function clusterDirectory(credentialKeyPath: string): string {
	return optional("RABBITMAIL_CLUSTER_DIRECTORY") ?? join(dirname(credentialKeyPath), "cluster");
}

function clusterSetup(credentialKeyPath: string): { settings: ClusterSettings; enabled: boolean } {
	const directory = clusterDirectory(credentialKeyPath);
	const stored = readClusterSettings(directory);
	const forced = optional("RABBITMAIL_CLUSTER") === undefined ? undefined : booleanSetting("RABBITMAIL_CLUSTER", false);
	const join = optional("RABBITMAIL_CLUSTER_JOIN");
	const name = optional("RABBITMAIL_CLUSTER_NAME");

	if (name !== undefined && !/^[a-z0-9][a-z0-9._-]{0,62}$/iu.test(name)) {
		throw new Error("RABBITMAIL_CLUSTER_NAME must be up to 63 letters, digits, dots, dashes or underscores");
	}

	const address = optional("RABBITMAIL_CLUSTER_ADDRESS");

	if (address !== undefined && !isClusterAddress(address)) {
		throw new Error("RABBITMAIL_CLUSTER_ADDRESS must be a host and a port, such as mail-1.example.com:8026");
	}

	return {
		enabled: forced ?? stored?.enabled ?? join !== undefined,
		settings: {
			name,
			host: optional("RABBITMAIL_CLUSTER_HOST") ?? "0.0.0.0",
			port: integerSetting("RABBITMAIL_CLUSTER_PORT", 8026, 1, 65535),
			address: address ?? stored?.address,
			join,
			directory,
			locked: forced !== undefined,
			reset: stored?.reset === true,
			joining: stored?.joining === true,
		},
	};
}

export function filesystemStoragePath(): string {
	return optional("RABBITMAIL_STORAGE_PATH") ?? "./data/blobs";
}

function credentialKeyPath(): string {
	return optional("RABBITMAIL_CREDENTIAL_KEY_PATH") ?? "./data/credential.key";
}

export function clusterEnabled(): boolean {
	return clusterSetup(credentialKeyPath()).enabled;
}

function baseConfig() {
	const sessionCookieSameSite = cookieSameSite();
	const sessionCookieSecure = cookieSecure();

	if (sessionCookieSameSite === "None" && !sessionCookieSecure) {
		throw new Error("SameSite=None requires a secure session cookie");
	}

	const smtpHostname = optional("RABBITMAIL_SMTP_HOSTNAME") ?? "localhost";

	if (!/^[a-z0-9.-]{1,253}$/iu.test(smtpHostname)) {
		throw new Error("RABBITMAIL_SMTP_HOSTNAME is invalid");
	}

	const turnstileSiteKey = optional("RABBITMAIL_TURNSTILE_SITE_KEY");
	const turnstileSecretKey = optional("RABBITMAIL_TURNSTILE_SECRET_KEY");

	if (Boolean(turnstileSiteKey) !== Boolean(turnstileSecretKey)) {
		throw new Error("RABBITMAIL_TURNSTILE_SITE_KEY and RABBITMAIL_TURNSTILE_SECRET_KEY must be set together");
	}

	const smtpTlsCertPath = optional("RABBITMAIL_SMTP_TLS_CERT_PATH");
	const smtpTlsKeyPath = optional("RABBITMAIL_SMTP_TLS_KEY_PATH");

	if (Boolean(smtpTlsCertPath) !== Boolean(smtpTlsKeyPath)) {
		throw new Error("RABBITMAIL_SMTP_TLS_CERT_PATH and RABBITMAIL_SMTP_TLS_KEY_PATH must be set together");
	}

	const rspamdUrl = optional("RABBITMAIL_RSPAMD_URL");
	const rspamdOnError = optional("RABBITMAIL_RSPAMD_ON_ERROR") ?? "tempfail";

	if (rspamdUrl && !/^https?:\/\//iu.test(rspamdUrl)) {
		throw new Error("RABBITMAIL_RSPAMD_URL must be an http or https URL");
	}

	if (rspamdOnError !== "tempfail" && rspamdOnError !== "accept") {
		throw new Error("RABBITMAIL_RSPAMD_ON_ERROR must be tempfail or accept");
	}

	return {
		host: optional("RABBITMAIL_HOST") ?? "127.0.0.1",
		port: Number(optional("RABBITMAIL_PORT") ?? "3000"),
		allowedOrigins: (optional("RABBITMAIL_ALLOWED_ORIGINS") ?? "http://localhost:3001,http://127.0.0.1:3001,http://localhost:3002,http://127.0.0.1:3002")
			.split(",")
			.map((origin) => origin.trim())
			.filter(Boolean),
		databaseUrl: optional("RABBITMAIL_DATABASE_URL") ?? "sqlite://./data/rabbitmail.db",
		credentialKey: optional("RABBITMAIL_CREDENTIAL_KEY"),
		credentialKeyPath: optional("RABBITMAIL_CREDENTIAL_KEY_PATH") ?? "./data/credential.key",
		allowPrivateMailServers: booleanSetting("RABBITMAIL_ALLOW_PRIVATE_MAIL_SERVERS", false),
		dnssecResolver: optional("RABBITMAIL_DNSSEC_RESOLVER") ? parseDnsServer(optional("RABBITMAIL_DNSSEC_RESOLVER")!) : null,
		daneDns: parseDaneDnsConfig("RABBITMAIL_", optional),
		senderIconsEnabled: booleanSetting("RABBITMAIL_SENDER_ICONS", true),
		mailSyncInitialLimit: integerSetting("RABBITMAIL_MAIL_SYNC_INITIAL_LIMIT", 25, 1, 100),
		defaultStorageLimitBytes: 1024 * 1024 * 1024,
		freeMonthlySendLimit: 100,
		hourlySendLimit: integerSetting("RABBITMAIL_SEND_HOURLY_LIMIT", 100, 0, 1_000_000),
		registrationRequiresInvite: true,
		mailPublicIpv4: optional("RABBITMAIL_MAIL_PUBLIC_IPV4"),
		mailPublicIpv6: optional("RABBITMAIL_MAIL_PUBLIC_IPV6"),
		blocklistChecks: booleanSetting("RABBITMAIL_BLOCKLIST_CHECKS", true),
		spamhausDqsKey: spamhausDqsKey(),
		smtpEnabled: booleanSetting("RABBITMAIL_SMTP_ENABLED", false),
		smtpHost: optional("RABBITMAIL_SMTP_HOST") ?? "0.0.0.0",
		smtpPort: integerSetting("RABBITMAIL_SMTP_PORT", 2525, 1, 65535),
		smtpHostname,
		smtpMaxMessageBytes: integerSetting("RABBITMAIL_SMTP_MAX_MESSAGE_BYTES", 32 * 1024 * 1024, 1024, 1024 * 1024 * 1024),
		smtpMaxRecipients: integerSetting("RABBITMAIL_SMTP_MAX_RECIPIENTS", 50, 1, 1000),
		smtpMaxConnections: integerSetting("RABBITMAIL_SMTP_MAX_CONNECTIONS", 1000, 1, 100000),
		receiveMemoryBytes: integerSetting("RABBITMAIL_RECEIVE_MEMORY_MB", 512, 16, 1_048_576) * 1024 * 1024,
		smtpMaxConnectionsPerIp: integerSetting("RABBITMAIL_SMTP_MAX_CONNECTIONS_PER_IP", 20, 1, 1000),
		smtpMessagesPerIpPerMinute: integerSetting("RABBITMAIL_SMTP_MESSAGES_PER_IP_PER_MINUTE", 300, 0, 100_000),
		smtpMessagesPerRecipientPerMinute: integerSetting("RABBITMAIL_SMTP_MESSAGES_PER_RECIPIENT_PER_MINUTE", 300, 0, 100_000),
		smtpTls: smtpTlsCertPath && smtpTlsKeyPath ? { certPath: smtpTlsCertPath, keyPath: smtpTlsKeyPath } : undefined,
		turnstile: turnstileSiteKey && turnstileSecretKey ? { siteKey: turnstileSiteKey, secretKey: turnstileSecretKey } : undefined,
		smtpOutboundEnabled: booleanSetting("RABBITMAIL_SMTP_OUTBOUND_ENABLED", false),
		smtpOutboundPort: integerSetting("RABBITMAIL_SMTP_OUTBOUND_PORT", 25, 1, 65535),
		smtpSubmissionEnabled: booleanSetting("RABBITMAIL_SMTP_SUBMISSION_ENABLED", false),
		smtpSubmissionHost: optional("RABBITMAIL_SMTP_SUBMISSION_HOST") ?? "0.0.0.0",
		smtpSubmissionPort: integerSetting("RABBITMAIL_SMTP_SUBMISSION_PORT", 587, 1, 65535),
		smtpSubmissionPublicPort: integerSetting(
			"RABBITMAIL_SMTP_SUBMISSION_PUBLIC_PORT",
			integerSetting("RABBITMAIL_SMTP_SUBMISSION_PORT", 587, 1, 65535),
			1,
			65535,
		),
		smtpSubmissionTlsPort: optional("RABBITMAIL_SMTP_SUBMISSION_TLS_PORT") ? integerSetting("RABBITMAIL_SMTP_SUBMISSION_TLS_PORT", 465, 1, 65535) : null,
		smtpSubmissionTlsPublicPort: optional("RABBITMAIL_SMTP_SUBMISSION_TLS_PORT")
			? integerSetting("RABBITMAIL_SMTP_SUBMISSION_TLS_PUBLIC_PORT", integerSetting("RABBITMAIL_SMTP_SUBMISSION_TLS_PORT", 465, 1, 65535), 1, 65535)
			: null,
		imapEnabled: booleanSetting("RABBITMAIL_IMAP_ENABLED", false),
		jmapEnabled: booleanSetting("RABBITMAIL_JMAP_ENABLED", false),
		imapHost: optional("RABBITMAIL_IMAP_HOST") ?? "0.0.0.0",
		imapPort: integerSetting("RABBITMAIL_IMAP_PORT", 993, 1, 65535),
		imapPublicPort: integerSetting("RABBITMAIL_IMAP_PUBLIC_PORT", integerSetting("RABBITMAIL_IMAP_PORT", 993, 1, 65535), 1, 65535),
		imapSearchDays: integerSetting("RABBITMAIL_IMAP_SEARCH_DAYS", 365, 0, 36500),
		acmeDirectory: optional("RABBITMAIL_ACME_DIRECTORY") ?? LETS_ENCRYPT_DIRECTORY,
		acmeCaPath: optional("RABBITMAIL_ACME_CA_PATH"),
		clientDirectory: optional("RABBITMAIL_CLIENT_DIR"),
		publicUrl: publicUrl(optional("RABBITMAIL_PUBLIC_URL"), smtpHostname),
		adminDirectory: optional("RABBITMAIL_ADMIN_DIR"),
		credentialRateLimit: integerSetting("RABBITMAIL_CREDENTIAL_RATE_LIMIT", 10, 1, 100_000),
		credentialRateWindowSeconds: integerSetting("RABBITMAIL_CREDENTIAL_RATE_WINDOW", 900, 1, 86_400),
		trustedProxies: (optional("RABBITMAIL_TRUSTED_PROXIES") ?? "")
			.split(",")
			.map((proxy) => proxy.trim())
			.filter(Boolean),
		proxyPreset: proxyPreset("RABBITMAIL_PROXY_PRESET", optional("RABBITMAIL_PROXY_PRESET")),
		https: httpsSettings(smtpHostname),
		proxyProtocolTrusted: (optional("RABBITMAIL_PROXY_PROTOCOL_TRUSTED") ?? "")
			.split(",")
			.map((proxy) => proxy.trim())
			.filter(Boolean),
		rspamd: rspamdUrl
			? {
					url: rspamdUrl,
					password: optional("RABBITMAIL_RSPAMD_PASSWORD"),
					timeoutMs: integerSetting("RABBITMAIL_RSPAMD_TIMEOUT_MS", 15_000, 1000, 120_000),
					onError: rspamdOnError as "tempfail" | "accept",
				}
			: undefined,
		sessionCookieSecure,
		sessionCookieSameSite,
	};
}

export function loadServerConfig(): ServerConfig {
	const settings = baseConfig();
	const setup = clusterSetup(settings.credentialKeyPath);
	const cluster = setup.enabled ? setup.settings : undefined;
	const chosen = optional("RABBITMAIL_STORAGE_DRIVER");
	const shared: SharedStorage | undefined = chosen === undefined ? readSharedSettings(setup.settings.directory)?.storage : undefined;
	const driver = chosen ?? shared?.driver ?? "filesystem";
	const base = { ...settings, cluster, clusterSetup: setup.settings, storageFromEnvironment: chosen !== undefined };

	if (cluster && !/^(?:sqlite|file):/u.test(base.databaseUrl)) {
		throw new Error("A cluster needs a SQLite database, because every server keeps its own copy of the data");
	}

	if (cluster && /:memory:/u.test(base.databaseUrl)) {
		throw new Error("A cluster needs a SQLite database in a file");
	}

	if (base.smtpSubmissionTlsPort !== null && !base.smtpSubmissionEnabled) {
		throw new Error("RABBITMAIL_SMTP_SUBMISSION_TLS_PORT requires RABBITMAIL_SMTP_SUBMISSION_ENABLED");
	}

	if (base.smtpSubmissionEnabled && !base.smtpOutboundEnabled) {
		throw new Error("RABBITMAIL_SMTP_SUBMISSION_ENABLED requires RABBITMAIL_SMTP_OUTBOUND_ENABLED");
	}

	if (driver === "filesystem") {
		return {
			...base,
			storage: {
				driver,
				path: filesystemStoragePath(),
			},
		};
	}

	if (shared?.driver === "s3") {
		return { ...base, storage: shared };
	}

	if (driver === "s3") {
		const accessKeyId = optional("S3_ACCESS_KEY_ID");
		const secretAccessKey = optional("S3_SECRET_ACCESS_KEY");
		const sessionToken = optional("S3_SESSION_TOKEN");
		const endpoint = optional("S3_ENDPOINT");
		const region = optional("S3_REGION");

		return {
			...base,
			storage: {
				driver,
				bucket: required("S3_BUCKET"),
				...(accessKeyId && { accessKeyId }),
				...(secretAccessKey && { secretAccessKey }),
				...(sessionToken && { sessionToken }),
				...(endpoint && { endpoint }),
				...(region && { region }),
			},
		};
	}

	throw new Error(`Unsupported storage driver: ${driver}`);
}
