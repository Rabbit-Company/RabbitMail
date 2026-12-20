import { parseDaneDnsConfig, parseDnsServer, type DaneDnsConfig, type DnsServer } from "@rabbitmail/smtp";
import { LETS_ENCRYPT_DIRECTORY } from "@rabbitmail/acme";
import { loopbackHost } from "@rabbitmail/edge-link";

export interface EdgeConfig {
	hostname: string;
	smtpHost: string;
	smtpPort: number;
	linkHost: string;
	linkPort: number;
	tlsCertPath: string | undefined;
	tlsKeyPath: string | undefined;
	dataDirectory: string;
	maxConnections: number;
	maxConnectionsPerIp: number;
	maxRecipients: number;
	messagesPerIpPerMinute: number;
	messagesPerRecipientPerMinute: number;
	receiveMemoryBytes: number;
	proxyProtocolTrusted: string[];
	sendMail: boolean;
	mailApps: boolean;
	imapPort: number;
	submissionsPort: number;
	submissionPort: number;
	mailAppConnectionsPerIp: number;
	outboundPort: number;
	dnssecResolver: DnsServer | null;
	daneDns: DaneDnsConfig | null;
	holdMaxBytes: number;
	certificates: "files" | "acme" | "none";
	acmeDirectory: string;
	acmeEmail: string | undefined;
	acmeCaPath: string | undefined;
	httpHost: string;
	httpPort: number;
}

function value(name: string): string | undefined {
	const raw = Bun.env[name]?.trim();
	return raw ? raw : undefined;
}

function flag(name: string, fallback: boolean): boolean {
	const raw = value(name)?.toLowerCase();

	if (raw === undefined) {
		return fallback;
	}

	if (raw === "true" || raw === "false") {
		return raw === "true";
	}

	throw new Error(`${name} must be true or false`);
}

function number(name: string, fallback: number, minimum: number, maximum: number): number {
	const raw = value(name);

	if (raw === undefined) {
		return fallback;
	}

	const parsed = Number(raw);

	if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
		throw new Error(`${name} must be a whole number from ${minimum} to ${maximum}`);
	}

	return parsed;
}

export function loadEdgeConfig(): EdgeConfig {
	const hostname = value("RABBITMAIL_EDGE_HOSTNAME")?.toLowerCase();

	if (!hostname || !/^[a-z0-9.-]{1,253}$/u.test(hostname)) {
		throw new Error("Set RABBITMAIL_EDGE_HOSTNAME to this edge server's mail host name, for example mx1.example.com");
	}

	const config: EdgeConfig = {
		hostname,
		smtpHost: value("RABBITMAIL_EDGE_SMTP_HOST") ?? "0.0.0.0",
		smtpPort: number("RABBITMAIL_EDGE_SMTP_PORT", 2525, 1, 65_535),
		linkHost: value("RABBITMAIL_EDGE_LINK_HOST") ?? "0.0.0.0",
		linkPort: number("RABBITMAIL_EDGE_LINK_PORT", 8025, 0, 65_535),
		tlsCertPath: value("RABBITMAIL_EDGE_TLS_CERT_PATH"),
		tlsKeyPath: value("RABBITMAIL_EDGE_TLS_KEY_PATH"),
		dataDirectory: value("RABBITMAIL_EDGE_DATA_DIR") ?? "./data",
		maxConnections: number("RABBITMAIL_EDGE_MAX_CONNECTIONS", 1000, 1, 100_000),
		maxConnectionsPerIp: number("RABBITMAIL_EDGE_MAX_CONNECTIONS_PER_IP", 20, 1, 10_000),
		maxRecipients: number("RABBITMAIL_EDGE_MAX_RECIPIENTS", 100, 1, 1000),
		messagesPerIpPerMinute: number("RABBITMAIL_EDGE_MESSAGES_PER_IP_PER_MINUTE", 300, 0, 100_000),
		messagesPerRecipientPerMinute: number("RABBITMAIL_EDGE_MESSAGES_PER_RECIPIENT_PER_MINUTE", 300, 0, 100_000),
		receiveMemoryBytes: number("RABBITMAIL_EDGE_RECEIVE_MEMORY_MB", 256, 16, 1_048_576) * 1024 * 1024,
		proxyProtocolTrusted: (value("RABBITMAIL_EDGE_PROXY_PROTOCOL_TRUSTED") ?? "")
			.split(",")
			.map((entry) => entry.trim())
			.filter(Boolean),
		sendMail: flag("RABBITMAIL_EDGE_SEND_MAIL", true),
		mailApps: flag("RABBITMAIL_EDGE_MAIL_APPS", true),
		imapPort: number("RABBITMAIL_EDGE_IMAP_PORT", 2993, 0, 65_535),
		submissionsPort: number("RABBITMAIL_EDGE_SUBMISSIONS_PORT", 2465, 0, 65_535),
		submissionPort: number("RABBITMAIL_EDGE_SUBMISSION_PORT", 2587, 0, 65_535),
		mailAppConnectionsPerIp: number("RABBITMAIL_EDGE_MAIL_APP_CONNECTIONS_PER_IP", 50, 1, 10_000),
		outboundPort: number("RABBITMAIL_EDGE_OUTBOUND_PORT", 25, 1, 65_535),
		dnssecResolver: value("RABBITMAIL_EDGE_DNSSEC_RESOLVER") ? parseDnsServer(value("RABBITMAIL_EDGE_DNSSEC_RESOLVER")!) : null,
		daneDns: parseDaneDnsConfig("RABBITMAIL_EDGE_", value),
		holdMaxBytes: number("RABBITMAIL_EDGE_HOLD_MAX_MB", 1024, 0, 1_048_576) * 1024 * 1024,
		certificates: "none",
		acmeDirectory: value("RABBITMAIL_EDGE_ACME_DIRECTORY") ?? LETS_ENCRYPT_DIRECTORY,
		acmeEmail: value("RABBITMAIL_EDGE_ACME_EMAIL"),
		acmeCaPath: value("RABBITMAIL_EDGE_ACME_CA_PATH"),
		httpHost: value("RABBITMAIL_EDGE_HTTP_HOST") ?? "0.0.0.0",
		httpPort: number("RABBITMAIL_EDGE_HTTP_PORT", 80, 0, 65_535),
	};

	if (Boolean(config.tlsCertPath) !== Boolean(config.tlsKeyPath)) {
		throw new Error("Set both RABBITMAIL_EDGE_TLS_CERT_PATH and RABBITMAIL_EDGE_TLS_KEY_PATH");
	}

	if (config.tlsCertPath) {
		config.certificates = "files";
	} else if (flag("RABBITMAIL_EDGE_ACME", !loopbackHost(config.linkHost))) {
		config.certificates = "acme";
	} else if (!loopbackHost(config.linkHost)) {
		throw new Error("The home link needs a certificate. Leave RABBITMAIL_EDGE_ACME on or set RABBITMAIL_EDGE_TLS_CERT_PATH and RABBITMAIL_EDGE_TLS_KEY_PATH");
	}

	if (config.acmeEmail !== undefined && !/^[^\s@]+@[^\s@]+$/u.test(config.acmeEmail)) {
		throw new Error("RABBITMAIL_EDGE_ACME_EMAIL must be an email address");
	}

	return config;
}
