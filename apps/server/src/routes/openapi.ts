import type { Web } from "@rabbit-company/web";
import { ADMIN_TOKEN_AREAS, ADMIN_TOKEN_ROUTES } from "../services/admin-tokens.ts";
import { registerApiReferenceRoute } from "./api-docs.ts";
import { MAX_WEBHOOKS } from "../database/webhook-repository.ts";
import { ADMIN_WEBHOOK_EVENTS } from "../services/server-alerts.ts";
import { STATS_SERIES } from "../services/server-stats.ts";

export type Schema = Record<string, unknown>;

interface Operation {
	summary: string;
	description?: string;
	query?: Array<{ name: string; schema: Schema; description: string }>;
	body?: Schema;
	status?: number;
	response?: Schema | null;
	conflict?: string;
	unprocessable?: string;
}

export const string = (extra: Schema = {}): Schema => ({ type: "string", ...extra });
export const integer = (extra: Schema = {}): Schema => ({ type: "integer", ...extra });
export const boolean: Schema = { type: "boolean" };
export const time: Schema = { type: "string", format: "date-time" };
export const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
export const array = (items: Schema, extra: Schema = {}): Schema => ({ type: "array", items, ...extra });

export function nullable(schema: Schema): Schema {
	if ("$ref" in schema || "oneOf" in schema || "allOf" in schema) {
		return { anyOf: [schema, { type: "null" }] };
	}

	return { ...schema, type: [schema.type, "null"], ...(Array.isArray(schema.enum) && { enum: [...schema.enum, null] }) };
}

export function object(properties: Record<string, Schema>, optional: string[] = []): Schema {
	return { type: "object", properties, required: Object.keys(properties).filter((key) => !optional.includes(key)) };
}

export function input(properties: Record<string, Schema>, optional: string[] = []): Schema {
	return { ...object(properties, optional), additionalProperties: false };
}

const id = string({ format: "uuid" });
const email = string({ format: "email", maxLength: 320 });
const bytes = integer({ minimum: 0, description: "Bytes" });
const success = object({ success: { const: true } });
const statValue: Schema = { type: ["number", "null"] };
const limitValue = (description: string) => nullable(integer({ minimum: 0, description: `${description}. null uses the default` }));
const domainPolicy = {
	maxAccounts: integer({ minimum: 0, description: "Most mailboxes the domain can have" }),
	storageLimitBytes: integer({ minimum: 0, description: "Storage shared by every mailbox of the domain" }),
	monthlySendLimit: integer({ minimum: 0, description: "Messages the domain can send each month" }),
};
const dnsRecord = object(
	{
		type: string({ enum: ["A", "AAAA", "MX", "TXT", "CNAME", "SRV", "TLSA"] }),
		host: string(),
		value: string(),
		priority: integer(),
		purpose: string(),
		phase: string({ enum: ["verification", "native-mail", "extras"] }),
	},
	["priority"],
);
const edgeTraffic = {
	connections: integer(),
	accepted: integer(),
	refused: integer(),
	deferred: integer(),
	recipientsRefused: integer(),
	bytes,
	sent: integer(),
	sendDeferred: integer(),
	sendFailed: integer(),
	held: integer(),
};
const spamAi = object({
	enabled: boolean,
	provider: string({ enum: ["anthropic", "openai"] }),
	baseUrl: string(),
	model: string(),
	scope: string({ enum: ["uncertain", "all"] }),
	uncertainScore: { type: "number" },
	includeZeroAccess: boolean,
	maxCharacters: integer(),
	timeoutSeconds: integer(),
	maxPerMinute: integer(),
	junkThreshold: { type: "number" },
});

function alertEvent(type: string, data: Record<string, Schema>): Schema {
	return object({
		type: { const: type },
		timestamp: time,
		data: object(
			{
				...data,
				resolved: { type: "boolean", description: "false when the problem starts, true when it is gone" },
				startedAt: time,
				resolvedAt: time,
			},
			["resolvedAt"],
		),
	});
}

export function webhookOperation(summary: string, description: string, schema: Schema): Schema {
	return {
		post: {
			summary,
			description: `${description}\n\nSigned the Standard Webhooks way in the webhook-id, webhook-timestamp and webhook-signature headers.`,
			requestBody: { required: true, content: { "application/json": { schema } } },
			responses: { "200": { description: "Any 2xx answer marks the event as delivered" } },
		},
	};
}

const schemas: Record<string, Schema> = {
	Error: object({ error: string({ description: "What went wrong, written for people" }), twoFactorRequired: boolean }, ["twoFactorRequired"]),
	Success: success,
	MailboxLimits: input({
		storageLimitBytes: limitValue("Storage in bytes"),
		monthlySendLimit: limitValue("Messages each month"),
		hourlySendLimit: limitValue("Messages each hour"),
	}),
	Mailbox: object({
		id,
		email,
		createdAt: time,
		enabled: boolean,
		mode: string({ enum: ["standard", "zero-access"] }),
		domainId: nullable(id),
		domainName: nullable(string()),
		limits: ref("MailboxLimits"),
		effectiveLimits: object({ storageLimitBytes: bytes, monthlySendLimit: integer(), hourlySendLimit: integer() }),
		storageUsedBytes: bytes,
		sentThisMonth: integer(),
		receivedThisMonth: integer(),
		twoFactor: boolean,
		aliases: array(email, { description: "Aliases added by an administrator" }),
		privateAliases: integer({ description: "How many private aliases the mailbox made for itself" }),
	}),
	Invitation: object({
		id,
		email,
		expiresAt: time,
		limits: ref("MailboxLimits"),
		usedBy: nullable(string()),
		usedAt: nullable(time),
		createdAt: time,
	}),
	CreatedInvitation: {
		allOf: [ref("Invitation"), object({ secret: string({ description: "Shown once. The person needs it to create the mailbox" }) })],
	},
	SharedMailbox: object({
		id,
		email,
		displayName: string(),
		showMemberName: boolean,
		createdBy: string(),
		createdAt: time,
		members: array(object({ id, email, displayName: string(), role: string({ enum: ["read", "reply", "manage"] }), addedBy: string(), createdAt: time })),
	}),
	DnsRecord: dnsRecord,
	DnsCheck: object({
		scope: string(),
		index: integer(),
		expected: string(),
		check: object({
			status: string({ enum: ["match", "missing", "mismatch", "proxy", "error"] }),
			detail: string(),
			observed: array(string()),
		}),
	}),
	Dane: object({
		hostname: string(),
		enabled: boolean,
		automated: boolean,
		dnsConfigured: boolean,
		phase: string({ enum: ["idle", "publishing", "waiting", "cleaning", "error"] }),
		record: nullable(object({ type: { const: "TLSA" }, host: string(), value: string() })),
		status: string({
			enum: [
				"off",
				"no-certificate",
				"resolver-required",
				"mx-insecure",
				"mx-mismatch",
				"tlsa-missing",
				"tlsa-insecure",
				"tlsa-unusable",
				"tlsa-mismatch",
				"ready",
				"dns-error",
			],
		}),
	}),
	EndpointCheck: object({
		checkedAt: time,
		results: array(
			object({
				name: string({ enum: ["mta-sts", "autoconfig", "openpgpkey", "autodiscover"] }),
				host: string(),
				status: string({ enum: ["ok", "unpublished", "warning", "failed"] }),
				detail: string(),
			}),
		),
	}),
	TlsReportSummary: object({
		successful: integer(),
		failed: integer(),
		reports: array(
			object({
				organization: string(),
				reportId: string(),
				startAt: time,
				endAt: time,
				policyType: string(),
				successful: integer(),
				failed: integer(),
				failures: array(object({ resultType: string(), sendingMtaIp: string(), receivingMxHostname: string(), failedSessions: integer(), reason: string() })),
				receivedAt: time,
			}),
		),
	}),
	DmarcSummary: object({
		address: email,
		reports: integer(),
		messages: integer(),
		passed: integer(),
		failed: integer(),
		policy: nullable(string()),
		days: array(object({ day: string({ format: "date" }), passed: integer(), failed: integer() })),
		sources: array(
			object({
				sourceIp: string(),
				headerFrom: string(),
				messages: integer(),
				passed: integer(),
				failed: integer(),
				dkimPassed: integer(),
				spfPassed: integer(),
				dkimDomains: array(string()),
				reporters: array(string()),
				lastSeen: time,
			}),
		),
	}),
	Domain: object({
		id,
		name: string(),
		verifiedAt: nullable(time),
		createdAt: time,
		...domainPolicy,
		usage: object({ mailboxes: integer(), storageUsedBytes: bytes, sentThisMonth: integer(), receivedThisMonth: integer() }),
		dane: array(ref("Dane")),
		dns: object({
			ownershipVerified: boolean,
			nativeMailAvailable: boolean,
			mtaStsMode: string({ enum: ["testing", "enforce", "none"] }),
			mtaStsAutomatic: boolean,
			mtaStsDetail: nullable(string()),
			records: array(ref("DnsRecord"), { description: "The records to publish for this domain" }),
		}),
		tlsReports: nullable(ref("TlsReportSummary")),
		dmarcReports: nullable(ref("DmarcSummary")),
		publicEndpoints: nullable(ref("EndpointCheck")),
		catchAll: nullable(id),
		alternatives: array(object({ name: string(), verifiedAt: nullable(time), records: array(ref("DnsRecord")) })),
	}),
	DomainSetup: object({
		id,
		label: string(),
		...domainPolicy,
		expiresAt: nullable(time),
		usedBy: nullable(string()),
		usedDomainId: nullable(id),
		usedAt: nullable(time),
		revokedAt: nullable(time),
		createdAt: time,
	}),
	CreatedDomainSetup: { allOf: [ref("DomainSetup"), object({ secret: string({ description: "Shown once" }) })] },
	DomainManagerInvitation: object({
		id,
		domainId: id,
		label: string(),
		expiresAt: nullable(time),
		redeemedBy: nullable(string()),
		redeemedAt: nullable(time),
		revokedAt: nullable(time),
		createdAt: time,
	}),
	CreatedDomainManagerInvitation: { allOf: [ref("DomainManagerInvitation"), object({ key: string({ description: "Shown once" }) })] },
	Overview: object({
		mailboxes: integer(),
		domains: integer(),
		verifiedDomains: integer(),
		storageUsedBytes: bytes,
		sentThisMonth: integer(),
		receivedThisMonth: integer(),
		queuedDeliveries: integer(),
	}),
	ActivityDay: object({ day: string({ format: "date" }), received: integer(), junk: integer(), sent: integer() }),
	Stats: object({
		range: string({ enum: ["24h", "7d", "30d"] }),
		step: integer({ description: "Seconds covered by each value of a series" }),
		start: integer({ description: "Unix time in seconds at which the first value of every series starts" }),
		series: object(Object.fromEntries(STATS_SERIES.map((name) => [name, array(statValue)]))),
		totals: object(Object.fromEntries(STATS_SERIES.map((name) => [name, statValue]))),
		previous: object(Object.fromEntries(STATS_SERIES.map((name) => [name, statValue]))),
		now: object({ memoryBytes: bytes, heapBytes: bytes, uptimeSeconds: integer({ minimum: 0 }) }),
	}),
	AuditEntry: object({
		id,
		createdAt: time,
		actorKind: string({ enum: ["administrator", "account", "system"] }),
		actor: string({ description: "Email of the administrator or mailbox, or API token followed by the token name" }),
		action: string(),
		target: string(),
		address: string({ description: "IP address of the client" }),
	}),
	MailTraceEntry: object({
		id,
		createdAt: time,
		direction: string({ enum: ["in", "out"] }),
		result: string(),
		sender: string(),
		recipients: array(string()),
		remote: string(),
		helo: string(),
		tls: nullable(boolean),
		via: string(),
		messageId: string(),
		bytes: nullable(bytes),
		rating: string(),
		attempt: nullable(integer()),
		detail: string(),
	}),
	QueueView: object({
		available: boolean,
		entries: array(
			object({
				id,
				messageId: string(),
				recipient: string(),
				sender: string(),
				headerMessageId: string(),
				sizeBytes: bytes,
				attempts: integer(),
				createdAt: time,
				nextAttemptAt: time,
				expiresAt: time,
				lastError: string(),
				sending: boolean,
			}),
		),
		summary: nullable(
			object({
				recipients: integer(),
				messages: integer(),
				oldestAt: nullable(time),
				destinations: array(object({ domain: string(), recipients: integer(), oldestAt: time, lastError: string() })),
				counted: integer(),
			}),
		),
	}),
	BlocklistReport: object({
		enabled: boolean,
		checking: boolean,
		checkedAt: nullable(time),
		route: string({ enum: ["direct", "edges", "relay", "off"] }),
		relayForMailboxes: boolean,
		spamhausKey: boolean,
		lists: array(
			object({ id: string(), name: string(), kind: string({ enum: ["address", "domain"] }), working: boolean, detail: string(), lookupUrl: string() }),
		),
		targets: array(
			object({
				kind: string({ enum: ["address", "domain"] }),
				value: string(),
				sources: array(string()),
				results: array(
					object({ list: string(), name: string(), state: string({ enum: ["clear", "listed", "unavailable"] }), detail: string(), lookupUrl: string() }),
				),
			}),
		),
		listed: integer(),
		notes: array(string()),
	}),
	Edge: object({
		id,
		name: string(),
		address: string(),
		hostname: string(),
		createdAt: time,
		status: object({
			state: string({ enum: ["connecting", "online", "offline"] }),
			hostname: nullable(string()),
			version: nullable(string()),
			sendsMail: boolean,
			relaysMailApps: boolean,
			mailAppConnections: integer(),
			connectedAt: nullable(time),
			lastSeenAt: nullable(time),
			latencyMs: nullable(integer()),
			error: nullable(string()),
		}),
		lastConnectionAt: nullable(time),
		trafficThisMonth: object(edgeTraffic),
	}),
	EdgeSettings: object({ outboundAvailable: boolean, sendThroughEdges: boolean, holdMail: boolean }),
	ClusterMember: object({
		id: string({ description: "Name of the member" }),
		kind: string({ enum: ["node", "witness"], description: "node holds a full copy, witness only helps choose the leader" }),
		voter: boolean,
		address: nullable(string({ description: "Host and port the other members reach it at" })),
		self: boolean,
		leader: boolean,
		connected: boolean,
		roundTripMs: nullable({ type: "number" }),
		behind: nullable(integer({ minimum: 0, description: "Changes the member has not received yet. null for a witness or when unknown" })),
		lastSeenMs: nullable({ type: "number", description: "Milliseconds since the leader last heard from it" }),
		clockOffsetMs: nullable({ type: "number", description: "How far its clock is from the leader's" }),
		version: nullable(string({ description: "RabbitMail version, null for a witness or a member that does not answer" })),
	}),
	ClusterSetup: object({
		available: { type: "boolean", description: "false when this server cannot be part of a cluster, with the reason" },
		reason: nullable(string()),
		locked: { type: "boolean", description: "true when RABBITMAIL_CLUSTER is set to false in the environment" },
		port: integer(),
		suggestedAddress: nullable(string({ description: "Host and port this server seems to be reached at" })),
		restarts: { type: "boolean", description: "Whether the server restarts on its own after the cluster is turned on" },
	}),
	Cluster: object({
		id: string({ description: "Name of the server that answered, which is the leader" }),
		role: string({ enum: ["leader", "follower", "candidate"] }),
		leaderId: nullable(string()),
		term: integer({ minimum: 0 }),
		degraded: { type: "boolean", description: "true while no second server holds a copy of new changes" },
		address: nullable(string()),
		port: integer(),
		lastIndex: integer({ minimum: 0 }),
		commitIndex: integer({ minimum: 0 }),
		files: nullable(
			object({
				adopted: boolean,
				queued: integer({ minimum: 0, description: "Files this server still has to copy or remove" }),
				sweeping: boolean,
			}),
		),
		members: array(ref("ClusterMember")),
	}),
	EdgeTrafficDay: object({ day: string({ format: "date" }), ...edgeTraffic }),
	Settings: input(
		{
			defaultStorageLimitBytes: integer({ minimum: 1_048_576, description: "Storage of a mailbox outside a domain" }),
			freeMonthlySendLimit: integer({ minimum: 0, description: "Messages each month for a mailbox outside a domain" }),
			registrationRequiresInvite: boolean,
			hourlySendLimit: integer({ minimum: 0, maximum: 1_000_000, description: "0 turns the hourly limit off" }),
			maxMessageBytes: integer({ minimum: 1_048_576, maximum: 157_286_400 }),
			imapSearchDays: integer({ minimum: 0, maximum: 36_500 }),
			scheduledMessageLimit: integer({ minimum: 0, maximum: 10_000 }),
			senderIcons: boolean,
			requireOutboundTls: { ...boolean, description: "Send mail to other servers only over TLS and return it to the sender when a server offers none" },
			mailAppHost: string(),
			mailAppsThroughEdges: boolean,
			automaticCertificate: boolean,
			certificateEmail: string({ maxLength: 320 }),
			signInHistoryDays: integer({ minimum: 1, maximum: 365 }),
			signInHistoryRows: integer({ minimum: 5, maximum: 500 }),
			signInAlerts: boolean,
			auditLogDays: integer({ minimum: 1, maximum: 3650 }),
			auditLogRows: integer({ minimum: 100, maximum: 1_000_000 }),
			mailTraceDays: integer({ minimum: 0, maximum: 90 }),
			mailTraceRows: integer({ minimum: 1000, maximum: 1_000_000 }),
		},
		[
			"hourlySendLimit",
			"maxMessageBytes",
			"imapSearchDays",
			"scheduledMessageLimit",
			"senderIcons",
			"requireOutboundTls",
			"mailAppHost",
			"mailAppsThroughEdges",
			"automaticCertificate",
			"certificateEmail",
			"signInHistoryDays",
			"signInHistoryRows",
			"signInAlerts",
			"auditLogDays",
			"auditLogRows",
			"mailTraceDays",
			"mailTraceRows",
		],
	),
	SpamSettings: object({
		junkScore: { type: "number" },
		rejectScore: { type: "number" },
		blockedExtensions: array(string()),
		attachmentAction: string({ enum: ["reject", "junk", "warn"] }),
		injectionAction: string({ enum: ["junk", "warn"] }),
		allowedSenders: array(string()),
		blockedSenders: array(string()),
		blockedAction: string({ enum: ["reject", "junk"] }),
		ai: spamAi,
	}),
	SpamView: object({
		settings: ref("SpamSettings"),
		hasApiKey: boolean,
		filterConnected: boolean,
		defaults: object({ settings: ref("SpamSettings"), baseUrls: object({ anthropic: string(), openai: string() }) }),
	}),
	RelayView: object({
		relay: object({
			enabled: boolean,
			host: string(),
			port: integer(),
			security: string({ enum: ["tls", "starttls"] }),
			username: string(),
			hasPassword: boolean,
			relayForwarded: boolean,
		}),
		outboundAvailable: boolean,
	}),
	MailApps: object({
		host: string(),
		defaultHost: string(),
		certificate: nullable(
			object({
				hostname: string(),
				state: string({ enum: ["working", "ready", "failed"] }),
				notAfter: nullable(time),
				error: nullable(string()),
				nextAttemptAt: nullable(time),
			}),
		),
		ownCertificateExpiresAt: nullable(time),
	}),
	WebCertificates: object({
		enabled: boolean,
		certificates: array(
			object({
				hostname: string(),
				state: string({
					enum: ["waiting", "working", "ready", "failed"],
					description: "waiting means the name has no DNS record yet, working that a certificate is being requested",
				}),
				notAfter: nullable(time),
				error: nullable(string()),
				nextAttemptAt: nullable(time),
			}),
		),
	}),
	MetricsView: object(
		{
			metrics: object({
				enabled: boolean,
				requireToken: boolean,
				groups: array(ref("MetricGroup")),
				hasToken: boolean,
				tokenCreatedAt: nullable(time),
			}),
			groups: array(ref("MetricGroup")),
			token: string({ description: "Only when turning on the token created one. Shown once" }),
		},
		["token"],
	),
	MetricGroup: string({ enum: ["received", "sent", "signins", "queue", "edges", "health", "process", "storage"] }),
	Token: object({
		id,
		name: string(),
		prefix: string(),
		scopes: array(string()),
		allowedAddresses: array(string()),
		createdAt: time,
		expiresAt: nullable(time),
		lastUsedAt: nullable(time),
		lastUsedAddress: nullable(string()),
		expired: boolean,
	}),
	AdminWebhook: object({
		id,
		url: string({ format: "uri" }),
		events: array(string({ enum: [...ADMIN_WEBHOOK_EVENTS] })),
		createdAt: time,
		lastAttemptAt: nullable(time),
		lastResult: nullable(string()),
	}),
	MailboxEvent: object({
		type: string({ enum: ["mailbox.created", "mailbox.deleted"] }),
		timestamp: time,
		data: object({ mailboxId: id, email, createdAt: time, deletedAt: time }, ["createdAt", "deletedAt"]),
	}),
	StorageEvent: alertEvent("mailbox.storage_near_limit", {
		mailboxId: id,
		email,
		usedBytes: bytes,
		limitBytes: bytes,
		percent: integer({ minimum: 0 }),
	}),
	SendingEvent: alertEvent("mailbox.sending_near_limit", {
		mailboxId: id,
		email,
		month: string({ pattern: "^\\d{4}-\\d{2}$" }),
		sent: integer({ minimum: 0 }),
		limit: integer({ minimum: 0 }),
		percent: integer({ minimum: 0 }),
	}),
	SendingReputation: object({
		days: integer({ minimum: 1 }),
		sent: integer({ minimum: 0, description: "Recipients of API mail a receiving server answered for" }),
		delivered: integer({ minimum: 0 }),
		bounced: integer({ minimum: 0 }),
		hardBounced: integer({ minimum: 0, description: "Bounces because the mailbox does not exist" }),
		complained: integer({ minimum: 0 }),
		suppressed: integer({ minimum: 0, description: "Recipients left out because they were on the suppression list" }),
		hardBounceRate: { type: "number", minimum: 0, maximum: 1 },
		complaintRate: { type: "number", minimum: 0, maximum: 1 },
		hardBounceRateLimit: { type: "number" },
		complaintRateLimit: { type: "number" },
	}),
	BounceRateEvent: alertEvent("mailbox.bounce_rate_high", {
		mailboxId: id,
		email,
		days: integer({ minimum: 1 }),
		sent: integer({ minimum: 0 }),
		hardBounced: integer({ minimum: 0 }),
		percent: { type: "number", minimum: 0 },
		limitPercent: { type: "number", minimum: 0 },
	}),
	ComplaintRateEvent: alertEvent("mailbox.complaint_rate_high", {
		mailboxId: id,
		email,
		days: integer({ minimum: 1 }),
		delivered: integer({ minimum: 0 }),
		complained: integer({ minimum: 0 }),
		percent: { type: "number", minimum: 0 },
		limitPercent: { type: "number", minimum: 0 },
	}),
	DeliveryFailingEvent: alertEvent("delivery.failing", {
		domain: string({ description: "The receiving domain" }),
		recipients: integer({ minimum: 0 }),
		oldestAt: time,
		lastError: string(),
	}),
	BlocklistEvent: alertEvent("blocklist.listed", {
		kind: string({ enum: ["address", "domain"] }),
		value: string({ description: "The IP address or domain that is listed" }),
		list: string(),
		listName: string(),
		detail: string(),
		lookupUrl: string({ format: "uri" }),
	}),
	DnsEvent: alertEvent("domain.dns_failing", {
		domainId: id,
		domain: string(),
		records: array(object({ type: string(), host: string(), purpose: string(), status: string({ enum: ["missing", "mismatch"] }), detail: string() })),
	}),
	CertificateEvent: alertEvent("certificate.expiring", {
		hostname: string(),
		kind: string({ enum: ["automatic", "own"], description: "automatic for certificates RabbitMail requests, own for one you gave it" }),
		notAfter: nullable(time),
		daysLeft: nullable(integer()),
		error: nullable(string({ description: "Why the last renewal failed" })),
	}),
	EdgeEvent: alertEvent("edge.offline", {
		edgeId: id,
		name: string(),
		hostname: string(),
		offlineSince: time,
		error: nullable(string()),
	}),
	AdminTestEvent: object({ type: { const: "webhook.test" }, timestamp: time, data: object({ webhookId: id }) }),
};

const domain = object({ domain: ref("Domain") });
const sharedMailbox = object({ sharedMailbox: ref("SharedMailbox") });
const queueIds = input({ ids: array(id, { minItems: 1, maxItems: 500 }) });
const queueDomain = input({ domain: string({ description: "Every delivery waiting for this domain" }) });
const days = (values: number[], fallback: number) => integer({ enum: values, default: fallback });

const OPERATIONS: Record<string, Operation> = {
	"GET /api/v1/admin/session": {
		summary: "Who is signed in",
		description: "Tells which token is in use, what it can reach and when it expires.",
		response: object({ admin: object({ id, email }), token: ref("Token") }, ["token"]),
	},

	"GET /api/v1/admin/overview": { summary: "Server totals", response: object({ overview: ref("Overview") }) },
	"GET /api/v1/admin/activity": {
		summary: "Mail received, junked and sent per day",
		query: [
			{ name: "scope", schema: string({ enum: ["server", "domain", "mailbox"], default: "server" }), description: "What to count" },
			{ name: "id", schema: id, description: "Domain or mailbox id when scope is domain or mailbox" },
			{ name: "days", schema: days([7, 30, 90, 365], 30), description: "How many days back" },
		],
		response: object({ activity: array(ref("ActivityDay")) }),
	},
	"GET /api/v1/admin/stats": {
		summary: "Recent history of mail, security and the server itself",
		description:
			"Every series has one value per step. Counts are totals for the step, memory, queue and storage are the highest value seen in it, and times are averages in milliseconds. A value is null when nothing was measured. totals covers the whole range and previous covers the range before it, for comparison.",
		query: [{ name: "range", schema: string({ enum: ["24h", "7d", "30d"], default: "24h" }), description: "How far back" }],
		response: object({ stats: nullable(ref("Stats")) }),
	},
	"GET /api/v1/admin/audit-log": {
		summary: "Changes made by administrators, tokens and domain managers",
		query: [
			{ name: "limit", schema: integer({ minimum: 1, maximum: 500, default: 100 }), description: "Most entries to return" },
			{ name: "before", schema: time, description: "createdAt of the last entry of the previous page" },
		],
		response: object({
			entries: array(ref("AuditEntry")),
			settings: object({ signInHistoryDays: integer(), signInHistoryRows: integer(), signInAlerts: boolean, auditLogDays: integer(), auditLogRows: integer() }),
		}),
	},
	"GET /api/v1/admin/edges": {
		summary: "Edge servers with their status and traffic",
		response: object({ edges: array(ref("Edge")), settings: ref("EdgeSettings") }),
	},
	"GET /api/v1/admin/edges/:id/activity": {
		summary: "Traffic of an edge server per day",
		query: [{ name: "days", schema: days([7, 30, 90, 365], 30), description: "How many days back" }],
		response: object({ activity: array(ref("EdgeTrafficDay")) }),
	},
	"GET /api/v1/admin/cluster": {
		summary: "Whether the server is part of a cluster, and its members",
		response: object({ enabled: boolean, locked: boolean, cluster: ref("Cluster"), setup: ref("ClusterSetup") }, ["locked", "cluster", "setup"]),
	},

	"GET /api/v1/admin/queue": {
		summary: "Mail waiting to be sent",
		query: [
			{ name: "search", schema: string({ maxLength: 320 }), description: "Matches senders, recipients and Message-ID headers" },
			{ name: "limit", schema: integer({ minimum: 1, maximum: 500, default: 200 }), description: "Most deliveries to return" },
		],
		response: ref("QueueView"),
	},
	"GET /api/v1/admin/mail-trace": {
		summary: "What happened to recent mail",
		query: [
			{ name: "search", schema: string(), description: "Matches addresses, domains, server names, network addresses and message IDs" },
			{ name: "direction", schema: string({ enum: ["in", "out"] }), description: "Only incoming or only outgoing mail" },
			{ name: "problems", schema: string({ enum: ["1"] }), description: "Only refused, rejected, deferred and bounced mail" },
			{ name: "limit", schema: integer({ minimum: 1, maximum: 500, default: 100 }), description: "Most entries to return" },
			{ name: "before", schema: time, description: "createdAt of the last entry of the previous page" },
		],
		response: object({ entries: array(ref("MailTraceEntry")), settings: object({ mailTraceDays: integer(), mailTraceRows: integer() }) }),
	},
	"GET /api/v1/admin/blocklists": {
		summary: "Blocklist listings of the sending addresses and domains",
		response: object({ blocklists: ref("BlocklistReport") }),
	},
	"POST /api/v1/admin/queue/retry": {
		summary: "Send queued mail now",
		body: { oneOf: [queueIds, queueDomain, input({ all: { const: true } })] },
		response: object({ changed: integer({ description: "How many deliveries will be tried now" }) }),
	},
	"POST /api/v1/admin/queue/remove": {
		summary: "Remove queued mail without sending it",
		description: "The sender is not told. Meant for stuck mail and spam from a hacked mailbox.",
		body: { oneOf: [queueIds, queueDomain] },
		response: object({ changed: integer({ description: "How many deliveries were removed" }) }),
	},
	"POST /api/v1/admin/blocklists/check": { summary: "Check the blocklists now", response: object({ blocklists: ref("BlocklistReport") }) },

	"GET /api/v1/admin/mailboxes": {
		summary: "Mailboxes, sorted by address",
		description: "Without `limit` every matching mailbox is returned. `total` counts every match, so a client can page with `limit` and `offset`.",
		query: [
			{ name: "domain", schema: string(), description: "Only mailboxes with an address at this domain" },
			{ name: "search", schema: string(), description: "Only mailboxes whose address or one of whose aliases contains this text" },
			{ name: "limit", schema: integer({ minimum: 1, maximum: 500 }), description: "Most mailboxes to return" },
			{ name: "offset", schema: integer({ minimum: 0, default: 0 }), description: "How many matching mailboxes to skip" },
		],
		response: object({ mailboxes: array(ref("Mailbox")), total: integer({ minimum: 0 }) }),
	},
	"GET /api/v1/admin/mailboxes/:id": {
		summary: "One mailbox with its limits, usage and how its API mail did in the last seven days",
		response: object({ mailbox: ref("Mailbox"), reputation: ref("SendingReputation") }, ["reputation"]),
	},
	"GET /api/v1/admin/invitations": { summary: "Invitations for zero-access mailboxes", response: object({ invitations: array(ref("Invitation")) }) },
	"GET /api/v1/admin/shared-mailboxes": { summary: "Shared mailboxes and their members", response: object({ sharedMailboxes: array(ref("SharedMailbox")) }) },
	"POST /api/v1/admin/mailboxes": {
		summary: "Add a standard mailbox or invite someone to a zero-access mailbox",
		description:
			"A standard mailbox is created right away on a hosted domain. A zero-access mailbox cannot be created for someone, because only they may know the password that protects their mail, so the response holds a one-time invitation secret instead.",
		body: {
			oneOf: [
				input({ email, mode: { const: "standard" }, password: string({ minLength: 10 }), limits: ref("MailboxLimits") }),
				input({ email, mode: { const: "zero-access" }, validDays: integer({ minimum: 1, maximum: 30 }), limits: ref("MailboxLimits") }),
			],
		},
		status: 201,
		response: {
			oneOf: [object({ mailbox: object({ id, email, mode: { const: "standard" } }) }), object({ invitation: ref("CreatedInvitation") })],
		},
		conflict: "A mailbox with this address already exists, or the domain has no mailboxes left",
	},
	"PUT /api/v1/admin/mailboxes/:id/limits": {
		summary: "Change the limits of a mailbox",
		body: ref("MailboxLimits"),
		response: object({ limits: ref("MailboxLimits") }),
	},
	"PUT /api/v1/admin/mailboxes/:id/status": {
		summary: "Turn a mailbox on or off",
		description: "A mailbox that is off cannot sign in or receive mail.",
		body: input({ enabled: boolean }),
		response: ref("Success"),
	},
	"POST /api/v1/admin/mailboxes/:id/password": {
		summary: "Give a mailbox a new random password",
		description: "Signs the mailbox out everywhere and removes its passkeys. Not possible for shared mailboxes.",
		response: object({ password: string() }),
		conflict: "Shared mailboxes have no password",
	},
	"POST /api/v1/admin/mailboxes/:id/aliases": {
		summary: "Add an alias",
		body: input({ address: email }),
		status: 201,
		response: object({ aliases: array(email) }),
		conflict: "The address is taken",
	},
	"DELETE /api/v1/admin/mailboxes/:id/aliases/:address": { summary: "Remove an alias", response: object({ aliases: array(email) }) },
	"POST /api/v1/admin/mailboxes/:id/two-factor/disable": {
		summary: "Turn off two-factor sign-in of a mailbox",
		description: "For an owner who lost both the phone and the recovery codes. Ends every session of the mailbox.",
		response: ref("Success"),
	},
	"DELETE /api/v1/admin/mailboxes/:id": { summary: "Delete a mailbox and all its mail", status: 204, response: null },
	"DELETE /api/v1/admin/invitations/:id": { summary: "Revoke an unused invitation", status: 204, response: null },
	"POST /api/v1/admin/shared-mailboxes": {
		summary: "Add a shared mailbox",
		body: input({ email, displayName: string({ maxLength: 200 }) }),
		status: 201,
		response: sharedMailbox,
		conflict: "A mailbox with this address already exists",
	},
	"PUT /api/v1/admin/shared-mailboxes/:id": {
		summary: "Choose whether replies show the member's name",
		body: input({ showMemberName: boolean }),
		response: sharedMailbox,
	},
	"POST /api/v1/admin/shared-mailboxes/:id/members": {
		summary: "Add a member or change their role",
		body: input({ email, role: string({ enum: ["read", "reply", "manage"] }) }),
		response: sharedMailbox,
	},
	"DELETE /api/v1/admin/shared-mailboxes/:id/members/:member": { summary: "Remove a member", response: sharedMailbox },

	"GET /api/v1/admin/domains": { summary: "Domains with their DNS records, reports and usage", response: object({ domains: array(ref("Domain")) }) },
	"GET /api/v1/admin/domains/:id/dns-check": {
		summary: "Look up the domain's DNS records now",
		query: [
			{ name: "scope", schema: string(), description: "Check one record only, together with index" },
			{ name: "index", schema: integer({ minimum: 0 }), description: "Position of the record within scope" },
		],
		response: object({ checks: array(ref("DnsCheck")) }),
	},
	"GET /api/v1/admin/domains/:id/dane": { summary: "DANE status of the mail hosts", response: object({ dane: array(ref("Dane")) }) },
	"GET /api/v1/admin/domain-setups": { summary: "Invitations to add a domain", response: object({ invitations: array(ref("DomainSetup")) }) },
	"GET /api/v1/admin/domain-manager-invitations": {
		summary: "Invitations to manage a domain",
		response: object({ licenses: array(ref("DomainManagerInvitation")) }),
	},
	"POST /api/v1/admin/domains": {
		summary: "Add a domain",
		description: "The domain is verified later with the ownership TXT record listed in dns.records.",
		body: input({ name: string(), ...domainPolicy }),
		status: 201,
		response: domain,
		conflict: "The domain is already on the server",
	},
	"PUT /api/v1/admin/domains/:id": { summary: "Change the limits of a domain", body: input(domainPolicy), response: domain },
	"DELETE /api/v1/admin/domains/:id": {
		summary: "Delete a domain",
		status: 204,
		response: null,
		conflict: "The domain still has mailboxes",
	},
	"POST /api/v1/admin/domains/:id/verify": {
		summary: "Check the ownership TXT record and verify the domain",
		response: domain,
		unprocessable: "The ownership TXT record was not found",
	},
	"POST /api/v1/admin/domains/:id/endpoint-check": {
		summary: "Check the domain's public addresses from the internet",
		response: domain,
		conflict: "The domain is not verified yet",
	},
	"PUT /api/v1/admin/domains/:id/catch-all": {
		summary: "Choose the mailbox that gets mail for unknown addresses",
		body: input({ accountId: nullable(id) }),
		response: domain,
	},
	"PUT /api/v1/admin/domains/:id/mta-sts": {
		summary: "Change the MTA-STS mode",
		body: input({ mode: string({ enum: ["automatic", "testing", "enforce", "none"] }) }),
		response: domain,
	},
	"PUT /api/v1/admin/domains/:id/dane/:hostname": { summary: "Turn DANE on or off for a mail host", body: input({ enabled: boolean }), response: domain },
	"POST /api/v1/admin/domains/:id/alternatives": {
		summary: "Add an alternative domain",
		body: input({ name: string() }),
		response: domain,
		conflict: "The domain is already on the server",
	},
	"POST /api/v1/admin/domains/:id/alternatives/:name/verify": { summary: "Verify an alternative domain", response: domain },
	"DELETE /api/v1/admin/domains/:id/alternatives/:name": { summary: "Remove an alternative domain", response: domain },
	"POST /api/v1/admin/domains/:id/manager-invitations": {
		summary: "Invite someone to manage a domain",
		body: input({ label: string(), validDays: nullable(integer({ minimum: 1, maximum: 3650 })) }),
		status: 201,
		response: object({ license: ref("CreatedDomainManagerInvitation") }),
	},
	"DELETE /api/v1/admin/domain-manager-invitations/:id": { summary: "Revoke a domain manager invitation", response: ref("Success") },
	"POST /api/v1/admin/domain-setups": {
		summary: "Invite someone to add a domain",
		body: input({ label: string(), ...domainPolicy, validDays: nullable(integer({ minimum: 1, maximum: 3650 })) }),
		status: 201,
		response: object({ invitation: ref("CreatedDomainSetup") }),
	},
	"DELETE /api/v1/admin/domain-setups/:id": { summary: "Revoke a domain setup invitation", response: ref("Success") },

	"GET /api/v1/admin/settings": { summary: "Server settings", response: object({ settings: ref("Settings") }) },
	"GET /api/v1/admin/spam": { summary: "Spam filter settings", response: ref("SpamView") },
	"GET /api/v1/admin/relay": { summary: "Outgoing mail relay. The password is never returned", response: ref("RelayView") },
	"GET /api/v1/admin/mail-apps": { summary: "Host name and certificate for IMAP and SMTP", response: object({ mailApps: ref("MailApps") }) },
	"GET /api/v1/admin/web-certificates": {
		summary: "Certificates of the built-in HTTPS listener",
		description: "enabled is false when RabbitMail runs behind a reverse proxy, and the list is then empty.",
		response: object({ webCertificates: ref("WebCertificates") }),
	},
	"GET /api/v1/admin/metrics": { summary: "Metrics settings", response: ref("MetricsView") },
	"PUT /api/v1/admin/settings": {
		summary: "Replace the server settings",
		description: "Send the whole settings object from GET with your changes. Optional fields that are left out go back to their defaults.",
		body: ref("Settings"),
		response: object({ settings: ref("Settings") }),
	},
	"POST /api/v1/admin/mail-apps/certificate": {
		summary: "Ask for a new certificate for mail apps now",
		status: 202,
		response: object({ mailApps: ref("MailApps") }),
		conflict: "Automatic certificates are turned off",
	},
	"POST /api/v1/admin/web-certificates/retry": {
		summary: "Try the failed and waiting web certificates again now",
		status: 202,
		response: object({ webCertificates: ref("WebCertificates") }),
		conflict: "Built-in HTTPS is turned off",
	},
	"GET /api/v1/admin/webhooks": {
		summary: "Server webhooks",
		response: object({ webhooks: array(ref("AdminWebhook")), events: array(string({ enum: [...ADMIN_WEBHOOK_EVENTS] })), maxWebhooks: integer() }),
	},
	"POST /api/v1/admin/webhooks": {
		summary: "Add a server webhook",
		description: `RabbitMail posts the chosen events to the address, signed with the secret that the answer holds once. The address must use https and point to a public server. A server can have ${MAX_WEBHOOKS} webhooks.`,
		body: input({
			url: string({ format: "uri", maxLength: 2048 }),
			events: array(string({ enum: [...ADMIN_WEBHOOK_EVENTS] }), { minItems: 1, uniqueItems: true }),
		}),
		status: 201,
		response: object({ webhook: { allOf: [ref("AdminWebhook"), object({ secret: string({ pattern: "^whsec_" }) })] } }),
		conflict: `The server already has ${MAX_WEBHOOKS} webhooks`,
	},
	"POST /api/v1/admin/webhooks/:id/test": {
		summary: "Send a test event to a server webhook",
		response: object({ ok: boolean, result: string() }),
	},
	"DELETE /api/v1/admin/webhooks/:id": { summary: "Remove a server webhook", status: 204, response: null },
	"PUT /api/v1/admin/metrics": {
		summary: "Change the metrics settings",
		body: input({ enabled: boolean, requireToken: boolean, groups: array(ref("MetricGroup")) }),
		response: ref("MetricsView"),
	},
};

export function adminOperationKeys(): string[] {
	return Object.keys(OPERATIONS);
}

function errorResponse(description: string): Schema {
	return { description, content: { "application/json": { schema: ref("Error") } } };
}

function pathParameters(path: string): Schema[] {
	return [...path.matchAll(/:([a-zA-Z]+)/gu)].map(([, name]) => ({
		name,
		in: "path",
		required: true,
		schema: name === "address" ? email : name === "hostname" || name === "name" ? string() : id,
	}));
}

function operationObject(method: string, path: string, scope: string | null, operation: Operation): Schema {
	const status = operation.status ?? 200;
	const parameters = [
		...pathParameters(path),
		...(operation.query ?? []).map((parameter) => ({
			name: parameter.name,
			in: "query",
			required: false,
			schema: parameter.schema,
			description: parameter.description,
		})),
	];
	const responses: Record<string, Schema> = {
		[String(status)]:
			operation.response === null
				? { description: "Done" }
				: { description: "Done", content: { "application/json": { schema: operation.response ?? ref("Success") } } },
		...((operation.body || operation.query) && { "400": errorResponse("The request is invalid") }),
		"401": { $ref: "#/components/responses/Unauthorized" },
		"403": { $ref: "#/components/responses/Forbidden" },
		...(path.includes(":") && { "404": errorResponse("Not found") }),
		...(operation.conflict && { "409": errorResponse(operation.conflict) }),
		...(operation.body && { "415": errorResponse("Content-Type is not application/json") }),
		...(operation.unprocessable && { "422": errorResponse(operation.unprocessable) }),
		"429": { $ref: "#/components/responses/TooManyRequests" },
	};
	const area = scope?.split(":")[0];
	return {
		operationId: `${method.toLowerCase()}${path
			.replace("/api/v1/admin", "")
			.split(/[/-]/u)
			.filter(Boolean)
			.map((part) => (part.startsWith(":") ? `By${part.slice(1, 2).toUpperCase()}${part.slice(2)}` : `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`))
			.join("")}`,
		summary: operation.summary,
		description: [operation.description, scope ? `Needs the \`${scope}\` scope.` : "Works with every token."].filter(Boolean).join("\n\n"),
		tags: [area ? (ADMIN_TOKEN_AREAS.find((candidate) => candidate.id === area)?.label ?? area) : "Session"],
		security: [{ adminToken: scope ? [scope] : [] }],
		...(parameters.length > 0 && { parameters }),
		...(operation.body && { requestBody: { required: true, content: { "application/json": { schema: operation.body } } } }),
		responses,
	};
}

export function adminOpenApi(version: string): Schema {
	const paths: Record<string, Record<string, Schema>> = {};

	for (const route of ADMIN_TOKEN_ROUTES) {
		const key = `${route.method} ${route.path}`;
		const operation = OPERATIONS[key];

		if (!operation) {
			throw new Error(`The OpenAPI document has no entry for ${key}`);
		}

		const path = route.path.replace(/:([a-zA-Z]+)/gu, "{$1}");
		paths[path] = { ...paths[path], [route.method.toLowerCase()]: operationObject(route.method, route.path, route.scope, operation) };
	}

	return {
		openapi: "3.1.0",
		info: {
			title: "RabbitMail administration API",
			version,
			description:
				"Manage a RabbitMail server with API tokens. Create a token in the administration console under Settings, API tokens, and send it in the Authorization header as a bearer token. Each operation names the scope it needs. Every change made with a token is written to the audit log with the token's name. Each token can make 300 requests a minute.",
			license: { name: "EUPL-1.2", identifier: "EUPL-1.2" },
		},
		externalDocs: { description: "Administration API guide", url: "https://github.com/Rabbit-Company/RabbitMail/blob/main/docs/api.md" },
		servers: [{ url: "/", description: "The server that served this document" }],
		tags: [{ name: "Session", description: "The token in use" }, ...ADMIN_TOKEN_AREAS.map((area) => ({ name: area.label, description: area.description }))],
		paths,
		webhooks: {
			"mailbox.created": webhookOperation(
				"A mailbox was created",
				"Sent for mailboxes made in the console, with a token, by a domain manager, from an invitation or as a shared mailbox. Needs the mailboxes event.",
				ref("MailboxEvent"),
			),
			"mailbox.deleted": webhookOperation("A mailbox was deleted with all its mail", "Needs the mailboxes event.", ref("MailboxEvent")),
			"mailbox.storage_near_limit": webhookOperation(
				"A mailbox uses 90% of its storage",
				"Sent again with resolved true once it is below 90%. Needs the limits event.",
				ref("StorageEvent"),
			),
			"mailbox.sending_near_limit": webhookOperation(
				"A mailbox sent 90% of its monthly messages",
				"Resolved when the month ends. Needs the limits event.",
				ref("SendingEvent"),
			),
			"mailbox.bounce_rate_high": webhookOperation(
				"More than 1% of the mail a mailbox sent through the API went to addresses that do not exist",
				"Counted over the last seven days once the mailbox sent to 100 recipients. Resolved once the rate is at 1% or below. Needs the delivery event.",
				ref("BounceRateEvent"),
			),
			"mailbox.complaint_rate_high": webhookOperation(
				"More than 0.3% of the mail a mailbox sent through the API was reported as unwanted",
				"Counted over the last seven days once the mailbox sent to 100 recipients. Resolved once the rate is at 0.3% or below. Needs the delivery event.",
				ref("ComplaintRateEvent"),
			),
			"delivery.failing": webhookOperation(
				"Mail to a domain has waited in the queue for an hour",
				"Resolved once that domain's queue is empty or younger than an hour. Needs the delivery event.",
				ref("DeliveryFailingEvent"),
			),
			"blocklist.listed": webhookOperation(
				"A sending address or domain is on a blocklist",
				"Comes from the blocklist checks that run every six hours. Resolved once the listing is gone. Needs the blocklists event.",
				ref("BlocklistEvent"),
			),
			"domain.dns_failing": webhookOperation(
				"A record of a verified domain is missing or wrong",
				"DNS is checked every six hours. Resolved once every record matches. Needs the dns event.",
				ref("DnsEvent"),
			),
			"certificate.expiring": webhookOperation(
				"A TLS certificate expires within 14 days or failed to renew",
				"Covers the certificate RabbitMail requests itself for mail apps and a certificate you gave it. Resolved once a certificate with more time is in use. Needs the certificates event.",
				ref("CertificateEvent"),
			),
			"edge.offline": webhookOperation(
				"An edge server has been offline for 10 minutes",
				"Only edges that connected before. Resolved when it is back online. Needs the edges event.",
				ref("EdgeEvent"),
			),
			"webhook.test": webhookOperation("The Test button or the test endpoint was used", "Sent only to the webhook that was tested.", ref("AdminTestEvent")),
		},
		components: {
			securitySchemes: {
				adminToken: {
					type: "http",
					scheme: "bearer",
					bearerFormat: "rma_ followed by 43 base64url characters",
					description: "Create an API token in the administration console under Settings, API tokens",
				},
			},
			responses: {
				Unauthorized: {
					description: "The token is missing, unknown, revoked or expired",
					headers: { "WWW-Authenticate": { schema: string() } },
					content: { "application/json": { schema: ref("Error") } },
				},
				Forbidden: errorResponse("The token lacks the scope, is used from an address it does not allow, or the endpoint is only for the console"),
				TooManyRequests: errorResponse("Too many requests with this token, or too many failed token attempts from this address"),
			},
			schemas,
		},
	};
}

export function registerOpenApiRoute(app: Web, version: string): void {
	let document: string | undefined;
	registerApiReferenceRoute(app, "/api/v1/admin/docs", "/api/v1/admin/openapi.json", () => adminOpenApi(version));

	app.get("/api/v1/admin/openapi.json", () => {
		document ??= JSON.stringify(adminOpenApi(version));
		return new Response(document, {
			headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
		});
	});
}
