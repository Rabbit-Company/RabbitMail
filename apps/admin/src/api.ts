import type { AuthenticationResponseJSON, CreationOptionsJSON, RegistrationResponseJSON, RequestOptionsJSON } from "@rabbit-company/webauthn";
import { markTurnstileRequired, solveTurnstile, turnstileFields, type TurnstileAction } from "./turnstile.ts";

export class ApiError extends Error {
	readonly status: number;
	readonly twoFactorRequired: boolean;
	readonly turnstileRequired: boolean;

	constructor(status: number, message: string, twoFactorRequired = false, turnstileRequired = false) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.twoFactorRequired = twoFactorRequired;
		this.turnstileRequired = turnstileRequired;
	}
}

async function withTurnstile<T>(serverUrl: string, action: TurnstileAction, send: (fields: { turnstileToken?: string }) => Promise<T>): Promise<T> {
	const fields = await turnstileFields(serverUrl, action);

	try {
		return await send(fields);
	} catch (error) {
		if (!(error instanceof ApiError) || !error.turnstileRequired || fields.turnstileToken) {
			throw error;
		}

		markTurnstileRequired(serverUrl);
		return await send({ turnstileToken: await solveTurnstile(serverUrl, action) });
	}
}

export interface EdgeStatus {
	state: "connecting" | "online" | "offline";
	hostname: string | null;
	version: string | null;
	sendsMail: boolean;
	relaysMailApps: boolean;
	mailAppConnections: number;
	connectedAt: string | null;
	lastSeenAt: string | null;
	latencyMs: number | null;
	error: string | null;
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

export interface EdgeSettings {
	outboundAvailable: boolean;
	sendThroughEdges: boolean;
	holdMail: boolean;
}

export type RelaySecurity = "tls" | "starttls";

export interface RelaySettings {
	enabled: boolean;
	host: string;
	port: number;
	security: RelaySecurity;
	username: string;
	hasPassword: boolean;
	relayForwarded: boolean;
}

export interface RelayView {
	relay: RelaySettings;
	outboundAvailable: boolean;
}

export type MetricGroup = "received" | "sent" | "signins" | "queue" | "edges" | "health" | "process" | "storage";

export interface MetricsSettings {
	enabled: boolean;
	requireToken: boolean;
	groups: MetricGroup[];
	hasToken: boolean;
	tokenCreatedAt: string | null;
}

export interface MetricsView {
	metrics: MetricsSettings;
	groups: MetricGroup[];
	token?: string;
}

export interface RelayInput {
	enabled: boolean;
	host: string;
	port: number;
	security: RelaySecurity;
	username: string;
	password: string;
	relayForwarded: boolean;
}

export interface EdgeList {
	edges: EdgeServer[];
	settings: EdgeSettings;
}

export interface EdgeServer {
	id: string;
	name: string;
	address: string;
	hostname: string;
	createdAt: string;
	status: EdgeStatus;
	lastConnectionAt: string | null;
	trafficThisMonth: EdgeTraffic;
}

export interface EdgeTrafficDay extends EdgeTraffic {
	day: string;
}

export interface TwoFactorStatus {
	enabled: boolean;
	recoveryCodesLeft: number;
}

export interface TwoFactorEnrollment {
	secret: string;
	uri: string;
}

export interface AdminSession {
	id: string;
	email: string;
}

export interface AdminOverview {
	mailboxes: number;
	domains: number;
	verifiedDomains: number;
	storageUsedBytes: number;
	sentThisMonth: number;
	receivedThisMonth: number;
	queuedDeliveries: number;
}

export interface MailboxLimits {
	storageLimitBytes: number | null;
	monthlySendLimit: number | null;
	hourlySendLimit: number | null;
}

export interface AdminMailbox {
	id: string;
	email: string;
	createdAt: string;
	enabled: boolean;
	mode: "standard" | "zero-access";
	domainId: string | null;
	domainName: string | null;
	limits: MailboxLimits;
	effectiveLimits: {
		storageLimitBytes: number;
		monthlySendLimit: number;
		hourlySendLimit: number;
	};
	storageUsedBytes: number;
	sentThisMonth: number;
	receivedThisMonth: number;
	twoFactor: boolean;
	aliases: string[];
	privateAliases: number;
}

export interface ActivityDay {
	day: string;
	received: number;
	junk: number;
	sent: number;
}

export type ActivityScope = { kind: "server" } | { kind: "domain"; id: string } | { kind: "mailbox"; id: string };

export interface DomainDnsRecord {
	type: "A" | "AAAA" | "MX" | "TXT" | "CNAME" | "SRV" | "TLSA";
	host: string;
	value: string;
	priority?: number;
	purpose: string;
	phase: "verification" | "native-mail" | "extras";
}

export interface DomainDnsCheck {
	scope: string;
	index: number;
	expected: string;
	check: {
		status: "match" | "missing" | "mismatch" | "proxy" | "error";
		detail: string;
		observed: string[];
	};
}

export interface AdminDomain {
	id: string;
	name: string;
	verifiedAt: string | null;
	createdAt: string;
	dane: Array<{
		hostname: string;
		enabled: boolean;
		automated: boolean;
		dnsConfigured: boolean;
		phase: "idle" | "publishing" | "waiting" | "cleaning" | "error";
		record: { type: "TLSA"; host: string; value: string } | null;
		status:
			| "off"
			| "no-certificate"
			| "resolver-required"
			| "mx-insecure"
			| "mx-mismatch"
			| "tlsa-missing"
			| "tlsa-insecure"
			| "tlsa-unusable"
			| "tlsa-mismatch"
			| "ready"
			| "dns-error";
	}>;
	maxAccounts: number;
	storageLimitBytes: number;
	monthlySendLimit: number;
	usage: {
		mailboxes: number;
		storageUsedBytes: number;
		sentThisMonth: number;
		receivedThisMonth: number;
	};
	dns: {
		ownershipVerified: boolean;
		nativeMailAvailable: boolean;
		mtaStsMode: MtaStsMode;
		mtaStsAutomatic: boolean;
		mtaStsDetail: string | null;
		records: DomainDnsRecord[];
	};
	tlsReports: TlsReportSummary | null;
	dmarcReports: DmarcSummary | null;
	publicEndpoints: EndpointCheck | null;
	catchAll: string | null;
	alternatives: Array<{ name: string; verifiedAt: string | null; records: DomainDnsRecord[] }>;
}

export type MtaStsMode = "testing" | "enforce" | "none";

export interface EndpointResult {
	name: "mta-sts" | "autoconfig" | "openpgpkey" | "autodiscover";
	host: string;
	status: "ok" | "unpublished" | "warning" | "failed";
	detail: string;
}

export interface EndpointCheck {
	checkedAt: string;
	results: EndpointResult[];
}
export type MtaStsSetting = MtaStsMode | "automatic";

export interface TlsReport {
	organization: string;
	reportId: string;
	startAt: string;
	endAt: string;
	policyType: string;
	successful: number;
	failed: number;
	failures: { resultType: string; sendingMtaIp: string; receivingMxHostname: string; failedSessions: number; reason: string }[];
	receivedAt: string;
}

export interface DmarcDay {
	day: string;
	passed: number;
	failed: number;
}

export interface DmarcSource {
	sourceIp: string;
	headerFrom: string;
	messages: number;
	passed: number;
	failed: number;
	dkimPassed: number;
	spfPassed: number;
	dkimDomains: string[];
	reporters: string[];
	lastSeen: string;
}

export interface DmarcSummary {
	address: string;
	reports: number;
	messages: number;
	passed: number;
	failed: number;
	policy: string | null;
	days: DmarcDay[];
	sources: DmarcSource[];
}

export interface TlsReportSummary {
	successful: number;
	failed: number;
	reports: TlsReport[];
}

export interface AccountInvitation {
	id: string;
	email: string;
	expiresAt: string;
	limits: MailboxLimits;
	usedBy: string | null;
	usedAt: string | null;
	createdAt: string;
}

export interface CreatedAccountInvitation extends AccountInvitation {
	secret: string;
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

export interface AuditEntry {
	id: string;
	createdAt: string;
	actorKind: "administrator" | "account" | "system";
	actor: string;
	action: string;
	target: string;
	address: string;
}

export interface MailTraceEntry {
	id: string;
	createdAt: string;
	direction: "in" | "out";
	result: string;
	sender: string;
	recipients: string[];
	remote: string;
	helo: string;
	tls: boolean | null;
	via: string;
	messageId: string;
	bytes: number | null;
	rating: string;
	attempt: number | null;
	detail: string;
}

export interface MailTraceFilter {
	search: string;
	direction: "" | "in" | "out";
	problems: boolean;
}

export interface MailTraceSettings {
	mailTraceDays: number;
	mailTraceRows: number;
}

export interface QueueEntry {
	id: string;
	messageId: string;
	recipient: string;
	sender: string;
	headerMessageId: string;
	sizeBytes: number;
	attempts: number;
	createdAt: string;
	nextAttemptAt: string;
	expiresAt: string;
	lastError: string;
	sending: boolean;
}

export interface QueueDestination {
	domain: string;
	recipients: number;
	oldestAt: string;
	lastError: string;
}

export interface QueueSummary {
	recipients: number;
	messages: number;
	oldestAt: string | null;
	destinations: QueueDestination[];
	counted: number;
}

export interface QueueView {
	available: boolean;
	entries: QueueEntry[];
	summary: QueueSummary | null;
}

export type QueueSelection = { ids: string[] } | { domain: string } | { all: true };

export type BlocklistState = "clear" | "listed" | "unavailable";

export interface BlocklistResult {
	list: string;
	name: string;
	state: BlocklistState;
	detail: string;
	lookupUrl: string;
}

export interface BlocklistTarget {
	kind: "address" | "domain";
	value: string;
	sources: string[];
	results: BlocklistResult[];
}

export interface BlocklistListStatus {
	id: string;
	name: string;
	kind: "address" | "domain";
	working: boolean;
	detail: string;
	lookupUrl: string;
}

export interface BlocklistReport {
	enabled: boolean;
	checking: boolean;
	checkedAt: string | null;
	route: "direct" | "edges" | "relay" | "off";
	relayForMailboxes: boolean;
	spamhausKey: boolean;
	lists: BlocklistListStatus[];
	targets: BlocklistTarget[];
	listed: number;
	notes: string[];
}

export interface MailAppsView {
	host: string;
	defaultHost: string;
	certificate: {
		hostname: string;
		state: "working" | "ready" | "failed";
		notAfter: string | null;
		error: string | null;
		nextAttemptAt: string | null;
	} | null;
	ownCertificateExpiresAt: string | null;
}

export interface DomainManagerInvitation {
	id: string;
	domainId: string;
	label: string;
	expiresAt: string | null;
	redeemedBy: string | null;
	redeemedAt: string | null;
	revokedAt: string | null;
	createdAt: string;
}

export interface CreatedDomainManagerInvitation extends DomainManagerInvitation {
	key: string;
}

export interface DomainSetupInvitation {
	id: string;
	label: string;
	maxAccounts: number;
	storageLimitBytes: number;
	monthlySendLimit: number;
	expiresAt: string | null;
	usedBy: string | null;
	usedDomainId: string | null;
	usedAt: string | null;
	revokedAt: string | null;
	createdAt: string;
}

export interface CreatedDomainSetupInvitation extends DomainSetupInvitation {
	secret: string;
}

export type LicenseKind = "storage" | "send";

export interface LicenseKey {
	id: string;
	kind: LicenseKind;
	storageBytes: number | null;
	durationDays: number | null;
	sendCredits: number | null;
	label: string;
	redeemedBy: string | null;
	redeemedDomainId: string | null;
	redeemedAt: string | null;
	entitlementExpiresAt: string | null;
	revokedAt: string | null;
	createdAt: string;
}

export interface CreatedLicenseKey extends LicenseKey {
	key: string;
}

export async function serverVersion(serverUrl: string): Promise<string | null> {
	try {
		const response = await fetch(endpoint(serverUrl, "/api/v1/capabilities"), { credentials: "omit" });
		const body = (await response.json()) as { serverVersion?: unknown };
		return typeof body.serverVersion === "string" ? body.serverVersion.slice(0, 40) : null;
	} catch {
		return null;
	}
}

function endpoint(serverUrl: string, path: string): string {
	return `${serverUrl.replace(/\/+$/u, "")}${path}`;
}

async function request<T>(serverUrl: string, path: string, options: RequestInit = {}): Promise<T> {
	const response = await fetch(endpoint(serverUrl, path), {
		...options,
		credentials: "include",
		headers: {
			...(options.body ? { "Content-Type": "application/json" } : {}),
			...options.headers,
		},
	});
	const body = response.status === 204 ? {} : ((await response.json().catch(() => ({}))) as Record<string, unknown>);

	if (!response.ok) {
		throw new ApiError(
			response.status,
			typeof body.error === "string" ? body.error : `Request failed with status ${response.status}`,
			body.twoFactorRequired === true,
			body.turnstileRequired === true,
		);
	}

	return body as T;
}

export async function login(serverUrl: string, email: string, password: string, code?: string): Promise<void> {
	await withTurnstile(serverUrl, "admin_login", (fields) =>
		request(serverUrl, "/api/v1/admin/login", {
			method: "POST",
			body: JSON.stringify({ email, password, ...(code !== undefined && { code }), ...fields }),
		}),
	);
}

export interface AdminPasskey {
	id: string;
	label: string;
	rpId: string;
	createdAt: string;
	lastUsedAt: string | null;
}

export async function adminPasskeys(serverUrl: string): Promise<AdminPasskey[]> {
	return (await request<{ passkeys: AdminPasskey[] }>(serverUrl, "/api/v1/admin/passkeys")).passkeys;
}

export async function adminPasskeyOptions(serverUrl: string, password: string, code?: string): Promise<CreationOptionsJSON> {
	const body = code === undefined ? { password } : { password, code };
	return (await request<{ options: CreationOptionsJSON }>(serverUrl, "/api/v1/admin/passkeys/options", { method: "POST", body: JSON.stringify(body) })).options;
}

export async function addAdminPasskey(serverUrl: string, label: string, credential: RegistrationResponseJSON): Promise<AdminPasskey[]> {
	return (await request<{ passkeys: AdminPasskey[] }>(serverUrl, "/api/v1/admin/passkeys", { method: "POST", body: JSON.stringify({ label, credential }) }))
		.passkeys;
}

export async function removeAdminPasskey(serverUrl: string, id: string): Promise<AdminPasskey[]> {
	return (await request<{ passkeys: AdminPasskey[] }>(serverUrl, `/api/v1/admin/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" })).passkeys;
}

export type SsoAudience = "mailboxes" | "administrators" | "both";

export interface SsoProvider {
	id: string;
	name: string;
	issuer: string;
	clientId: string;
	hasClientSecret: boolean;
	audience: SsoAudience;
	domains: string[];
	enabled: boolean;
	createdAt: string;
	updatedAt: string;
	logoutUri: string;
}

export interface SsoProvidersView {
	providers: SsoProvider[];
	redirectUri: string;
	maxProviders: number;
}

export interface SsoProviderInput {
	name: string;
	issuer: string;
	clientId: string;
	clientSecret?: string | null;
	audience: SsoAudience;
	domains: string[];
	enabled: boolean;
}

export interface AdminSsoIdentity {
	id: string;
	providerId: string;
	providerName: string;
	label: string;
	createdAt: string;
	lastUsedAt: string | null;
}

export interface AdminSsoView {
	identities: AdminSsoIdentity[];
	providers: Array<{ id: string; name: string }>;
}

export async function ssoProviders(serverUrl: string): Promise<SsoProvidersView> {
	return request<SsoProvidersView>(serverUrl, "/api/v1/admin/sso/providers");
}

export async function createSsoProvider(serverUrl: string, input: SsoProviderInput): Promise<void> {
	await request(serverUrl, "/api/v1/admin/sso/providers", { method: "POST", body: JSON.stringify(input) });
}

export async function updateSsoProvider(serverUrl: string, id: string, input: SsoProviderInput): Promise<void> {
	await request(serverUrl, `/api/v1/admin/sso/providers/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(input) });
}

export async function removeSsoProvider(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/sso/providers/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function adminSso(serverUrl: string): Promise<AdminSsoView> {
	return request<AdminSsoView>(serverUrl, "/api/v1/admin/sso/identities");
}

export async function linkAdminSso(serverUrl: string, provider: string, returnTo: string, password: string, code?: string): Promise<string> {
	const body = code ? { provider, returnTo, password, code } : { provider, returnTo, password };
	return (await request<{ url: string }>(serverUrl, "/api/v1/admin/sso/link", { method: "POST", body: JSON.stringify(body) })).url;
}

export async function unlinkAdminSso(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/sso/identities/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function ssoSignInProviders(serverUrl: string): Promise<Array<{ id: string; name: string }>> {
	return (await request<{ providers: Array<{ id: string; name: string }> }>(serverUrl, "/api/v1/sso/providers?for=administrators")).providers;
}

export async function startAdminSso(serverUrl: string, provider: string, challenge: string, returnTo: string): Promise<string> {
	return (await request<{ url: string }>(serverUrl, "/api/v1/admin/sso/start", { method: "POST", body: JSON.stringify({ provider, challenge, returnTo }) }))
		.url;
}

export async function completeAdminSso(serverUrl: string, handoff: string, verifier: string, code?: string): Promise<void> {
	await request(serverUrl, "/api/v1/admin/sso/complete", { method: "POST", body: JSON.stringify(code ? { handoff, verifier, code } : { handoff, verifier }) });
}

export async function passkeySignInOptions(serverUrl: string): Promise<RequestOptionsJSON> {
	return (await request<{ options: RequestOptionsJSON }>(serverUrl, "/api/v1/admin/passkeys/sign-in/options", { method: "POST", body: "{}" })).options;
}

export async function passkeySignIn(serverUrl: string, credential: AuthenticationResponseJSON): Promise<void> {
	await request(serverUrl, "/api/v1/admin/passkeys/sign-in", { method: "POST", body: JSON.stringify({ credential }) });
}

export interface AdminTokenArea {
	id: string;
	label: string;
	description: string;
}

export interface AdminApiToken {
	id: string;
	name: string;
	prefix: string;
	scopes: string[];
	allowedAddresses: string[];
	createdAt: string;
	expiresAt: string | null;
	lastUsedAt: string | null;
	lastUsedAddress: string | null;
	expired: boolean;
}

export interface AdminTokensView {
	tokens: AdminApiToken[];
	areas: AdminTokenArea[];
	expiryDays: number[];
	maxTokens: number;
	maxAllowedAddresses: number;
}

export interface AdminTokenInput {
	name: string;
	scopes: string[];
	expiresInDays: number | null;
	allowedAddresses: string[];
	password: string;
	code?: string;
}

export async function adminTokens(serverUrl: string): Promise<AdminTokensView> {
	return await request<AdminTokensView>(serverUrl, "/api/v1/admin/api-tokens");
}

export async function createAdminToken(serverUrl: string, input: AdminTokenInput): Promise<{ token: AdminApiToken; secret: string }> {
	return await request<{ token: AdminApiToken; secret: string }>(serverUrl, "/api/v1/admin/api-tokens", { method: "POST", body: JSON.stringify(input) });
}

export async function revokeAdminToken(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/api-tokens/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export interface ServerWebhook {
	id: string;
	url: string;
	events: string[];
	createdAt: string;
	lastAttemptAt: string | null;
	lastResult: string | null;
}

export interface ServerWebhooksView {
	webhooks: ServerWebhook[];
	events: string[];
	maxWebhooks: number;
}

export async function serverWebhooks(serverUrl: string): Promise<ServerWebhooksView> {
	return await request<ServerWebhooksView>(serverUrl, "/api/v1/admin/webhooks");
}

export async function createServerWebhook(serverUrl: string, url: string, events: string[]): Promise<ServerWebhook & { secret: string }> {
	return (
		await request<{ webhook: ServerWebhook & { secret: string } }>(serverUrl, "/api/v1/admin/webhooks", {
			method: "POST",
			body: JSON.stringify({ url, events }),
		})
	).webhook;
}

export async function testServerWebhook(serverUrl: string, id: string): Promise<{ ok: boolean; result: string }> {
	return await request<{ ok: boolean; result: string }>(serverUrl, `/api/v1/admin/webhooks/${encodeURIComponent(id)}/test`, { method: "POST" });
}

export async function removeServerWebhook(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/webhooks/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function twoFactorStatus(serverUrl: string): Promise<TwoFactorStatus> {
	return await request<TwoFactorStatus>(serverUrl, "/api/v1/admin/two-factor");
}

export async function beginTwoFactor(serverUrl: string, password: string): Promise<TwoFactorEnrollment> {
	return await request<TwoFactorEnrollment>(serverUrl, "/api/v1/admin/two-factor/setup", {
		method: "POST",
		body: JSON.stringify({ password }),
	});
}

export async function confirmTwoFactor(serverUrl: string, code: string): Promise<string[]> {
	const response = await request<{ recoveryCodes: string[] }>(serverUrl, "/api/v1/admin/two-factor/confirm", {
		method: "POST",
		body: JSON.stringify({ code }),
	});
	return response.recoveryCodes;
}

export async function regenerateRecoveryCodes(serverUrl: string, password: string, code: string): Promise<string[]> {
	const response = await request<{ recoveryCodes: string[] }>(serverUrl, "/api/v1/admin/two-factor/recovery-codes", {
		method: "POST",
		body: JSON.stringify({ password, code }),
	});
	return response.recoveryCodes;
}

export async function disableTwoFactor(serverUrl: string, password: string, code: string): Promise<void> {
	await request(serverUrl, "/api/v1/admin/two-factor/disable", {
		method: "POST",
		body: JSON.stringify({ password, code }),
	});
}

export async function logout(serverUrl: string): Promise<void> {
	await request(serverUrl, "/api/v1/admin/logout", { method: "POST" });
}

export async function updateCredentials(serverUrl: string, email: string, currentPassword: string, newPassword: string): Promise<void> {
	await request(serverUrl, "/api/v1/admin/credentials", {
		method: "PUT",
		body: JSON.stringify({ email, currentPassword, newPassword }),
	});
}

export async function serverSettings(serverUrl: string): Promise<RuntimeServerSettings> {
	const response = await request<{ settings: RuntimeServerSettings }>(serverUrl, "/api/v1/admin/settings");
	return response.settings;
}

export async function updateServerSettings(serverUrl: string, settings: RuntimeServerSettings): Promise<RuntimeServerSettings> {
	const response = await request<{ settings: RuntimeServerSettings }>(serverUrl, "/api/v1/admin/settings", {
		method: "PUT",
		body: JSON.stringify(settings),
	});
	return response.settings;
}

export type SharedRole = "read" | "reply" | "manage";

export interface SharedMailboxView {
	id: string;
	email: string;
	displayName: string;
	showMemberName: boolean;
	createdBy: string;
	createdAt: string;
	members: Array<{ id: string; email: string; displayName: string; role: SharedRole; addedBy: string; createdAt: string }>;
}

export async function sharedMailboxes(serverUrl: string): Promise<SharedMailboxView[]> {
	return (await request<{ sharedMailboxes: SharedMailboxView[] }>(serverUrl, "/api/v1/admin/shared-mailboxes")).sharedMailboxes;
}

export async function createSharedMailbox(serverUrl: string, email: string, displayName: string): Promise<SharedMailboxView> {
	return (
		await request<{ sharedMailbox: SharedMailboxView }>(serverUrl, "/api/v1/admin/shared-mailboxes", {
			method: "POST",
			body: JSON.stringify({ email, displayName }),
		})
	).sharedMailbox;
}

export async function setSharedMemberName(serverUrl: string, id: string, showMemberName: boolean): Promise<SharedMailboxView> {
	return (
		await request<{ sharedMailbox: SharedMailboxView }>(serverUrl, `/api/v1/admin/shared-mailboxes/${encodeURIComponent(id)}`, {
			method: "PUT",
			body: JSON.stringify({ showMemberName }),
		})
	).sharedMailbox;
}

export async function setSharedMember(serverUrl: string, id: string, email: string, role: SharedRole): Promise<SharedMailboxView> {
	return (
		await request<{ sharedMailbox: SharedMailboxView }>(serverUrl, `/api/v1/admin/shared-mailboxes/${encodeURIComponent(id)}/members`, {
			method: "POST",
			body: JSON.stringify({ email, role }),
		})
	).sharedMailbox;
}

export async function removeSharedMember(serverUrl: string, id: string, memberId: string): Promise<SharedMailboxView> {
	return (
		await request<{ sharedMailbox: SharedMailboxView }>(
			serverUrl,
			`/api/v1/admin/shared-mailboxes/${encodeURIComponent(id)}/members/${encodeURIComponent(memberId)}`,
			{
				method: "DELETE",
			},
		)
	).sharedMailbox;
}

export async function auditLog(serverUrl: string, before?: string): Promise<AuditEntry[]> {
	const query = new URLSearchParams({ limit: "100", ...(before && { before }) });
	const response = await request<{ entries: AuditEntry[] }>(serverUrl, `/api/v1/admin/audit-log?${query}`);
	return response.entries;
}

export async function mailTrace(
	serverUrl: string,
	filter: MailTraceFilter,
	before?: string,
): Promise<{ entries: MailTraceEntry[]; settings: MailTraceSettings }> {
	const query = new URLSearchParams({
		limit: "100",
		...(filter.search.trim() && { search: filter.search.trim() }),
		...(filter.direction && { direction: filter.direction }),
		...(filter.problems && { problems: "1" }),
		...(before && { before }),
	});
	return request<{ entries: MailTraceEntry[]; settings: MailTraceSettings }>(serverUrl, `/api/v1/admin/mail-trace?${query}`);
}

export async function outgoingQueue(serverUrl: string, search: string): Promise<QueueView> {
	const query = new URLSearchParams({ limit: "200", ...(search.trim() && { search: search.trim() }) });
	return request<QueueView>(serverUrl, `/api/v1/admin/queue?${query}`);
}

export async function retryQueued(serverUrl: string, selection: QueueSelection): Promise<number> {
	return (await request<{ changed: number }>(serverUrl, "/api/v1/admin/queue/retry", { method: "POST", body: JSON.stringify(selection) })).changed;
}

export async function removeQueued(serverUrl: string, selection: Exclude<QueueSelection, { all: true }>): Promise<number> {
	return (await request<{ changed: number }>(serverUrl, "/api/v1/admin/queue/remove", { method: "POST", body: JSON.stringify(selection) })).changed;
}

export async function blocklists(serverUrl: string): Promise<BlocklistReport> {
	return (await request<{ blocklists: BlocklistReport }>(serverUrl, "/api/v1/admin/blocklists")).blocklists;
}

export async function checkBlocklists(serverUrl: string): Promise<BlocklistReport> {
	return (await request<{ blocklists: BlocklistReport }>(serverUrl, "/api/v1/admin/blocklists/check", { method: "POST" })).blocklists;
}

export async function mailApps(serverUrl: string): Promise<MailAppsView> {
	return (await request<{ mailApps: MailAppsView }>(serverUrl, "/api/v1/admin/mail-apps")).mailApps;
}

export async function retryCertificate(serverUrl: string): Promise<void> {
	await request(serverUrl, "/api/v1/admin/mail-apps/certificate", { method: "POST" });
}

export interface WebCertificate {
	hostname: string;
	state: "waiting" | "working" | "ready" | "failed";
	notAfter: string | null;
	error: string | null;
	nextAttemptAt: string | null;
}

export interface WebCertificatesView {
	enabled: boolean;
	certificates: WebCertificate[];
}

export async function webCertificates(serverUrl: string): Promise<WebCertificatesView> {
	return (await request<{ webCertificates: WebCertificatesView }>(serverUrl, "/api/v1/admin/web-certificates")).webCertificates;
}

export async function retryWebCertificates(serverUrl: string): Promise<WebCertificatesView> {
	return (await request<{ webCertificates: WebCertificatesView }>(serverUrl, "/api/v1/admin/web-certificates/retry", { method: "POST" })).webCertificates;
}

export async function domainManagerInvitations(serverUrl: string): Promise<DomainManagerInvitation[]> {
	const response = await request<{ licenses: DomainManagerInvitation[] }>(serverUrl, "/api/v1/admin/domain-manager-invitations");
	return response.licenses;
}

export async function createDomainManagerInvitation(
	serverUrl: string,
	domainId: string,
	label: string,
	validDays: number | null,
): Promise<CreatedDomainManagerInvitation> {
	const response = await request<{ license: CreatedDomainManagerInvitation }>(
		serverUrl,
		`/api/v1/admin/domains/${encodeURIComponent(domainId)}/manager-invitations`,
		{
			method: "POST",
			body: JSON.stringify({ label, validDays }),
		},
	);
	return response.license;
}

export async function revokeDomainManagerInvitation(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/domain-manager-invitations/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function domainSetupInvitations(serverUrl: string): Promise<DomainSetupInvitation[]> {
	const response = await request<{ invitations: DomainSetupInvitation[] }>(serverUrl, "/api/v1/admin/domain-setups");
	return response.invitations;
}

export async function createDomainSetupInvitation(
	serverUrl: string,
	input: {
		label: string;
		maxAccounts: number;
		storageLimitBytes: number;
		monthlySendLimit: number;
		validDays: number | null;
	},
): Promise<CreatedDomainSetupInvitation> {
	const response = await request<{ invitation: CreatedDomainSetupInvitation }>(serverUrl, "/api/v1/admin/domain-setups", {
		method: "POST",
		body: JSON.stringify(input),
	});
	return response.invitation;
}

export async function revokeDomainSetupInvitation(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/domain-setups/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function licenses(serverUrl: string): Promise<LicenseKey[]> {
	const response = await request<{ licenses: LicenseKey[] }>(serverUrl, "/api/v1/admin/licenses");
	return response.licenses;
}

export async function createLicenseBatch(
	serverUrl: string,
	input: {
		kind: LicenseKind;
		storageMegabytes: number | null;
		durationDays: number | null;
		sendCredits: number | null;
		quantity: number;
		label: string;
	},
): Promise<CreatedLicenseKey[]> {
	const response = await request<{ licenses: CreatedLicenseKey[] }>(serverUrl, "/api/v1/admin/licenses", { method: "POST", body: JSON.stringify(input) });
	return response.licenses;
}

export async function revokeLicense(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/licenses/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function adminSession(serverUrl: string): Promise<AdminSession> {
	const response = await request<{ admin: AdminSession }>(serverUrl, "/api/v1/admin/session");
	return response.admin;
}

export async function overview(serverUrl: string): Promise<AdminOverview> {
	const response = await request<{ overview: AdminOverview }>(serverUrl, "/api/v1/admin/overview");
	return response.overview;
}

export async function activity(serverUrl: string, scope: ActivityScope, days: number): Promise<ActivityDay[]> {
	const query = new URLSearchParams({ scope: scope.kind, days: String(days) });

	if (scope.kind !== "server") {
		query.set("id", scope.id);
	}

	const response = await request<{ activity: ActivityDay[] }>(serverUrl, `/api/v1/admin/activity?${query}`);
	return response.activity;
}

export type StatsRange = "24h" | "7d" | "30d";

export interface ServerStatsView {
	range: StatsRange;
	step: number;
	start: number;
	series: Record<string, Array<number | null>>;
	totals: Record<string, number | null>;
	previous: Record<string, number | null>;
	now: { memoryBytes: number; heapBytes: number; uptimeSeconds: number };
}

export async function serverStats(serverUrl: string, range: StatsRange): Promise<ServerStatsView | null> {
	try {
		return (await request<{ stats: ServerStatsView | null }>(serverUrl, `/api/v1/admin/stats?range=${range}`)).stats;
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) {
			return null;
		}

		throw error;
	}
}

export async function mailboxes(serverUrl: string): Promise<AdminMailbox[]> {
	const response = await request<{ mailboxes: AdminMailbox[] }>(serverUrl, "/api/v1/admin/mailboxes");
	return response.mailboxes;
}

export type NewMailbox =
	| { email: string; mode: "standard"; password: string; limits: MailboxLimits }
	| { email: string; mode: "zero-access"; validDays: number; limits: MailboxLimits };

export async function createMailbox(serverUrl: string, input: NewMailbox): Promise<CreatedAccountInvitation | null> {
	const response = await request<{ invitation?: CreatedAccountInvitation }>(serverUrl, "/api/v1/admin/mailboxes", {
		method: "POST",
		body: JSON.stringify(input),
	});
	return response.invitation ?? null;
}

export interface SendingReputation {
	days: number;
	sent: number;
	delivered: number;
	bounced: number;
	hardBounced: number;
	complained: number;
	suppressed: number;
	hardBounceRate: number;
	complaintRate: number;
	hardBounceRateLimit: number;
	complaintRateLimit: number;
}

export async function mailboxReputation(serverUrl: string, id: string): Promise<SendingReputation | null> {
	const response = await request<{ reputation?: SendingReputation }>(serverUrl, `/api/v1/admin/mailboxes/${encodeURIComponent(id)}`);
	return response.reputation ?? null;
}

export async function updateMailboxLimits(serverUrl: string, id: string, limits: MailboxLimits): Promise<void> {
	await request(serverUrl, `/api/v1/admin/mailboxes/${encodeURIComponent(id)}/limits`, {
		method: "PUT",
		body: JSON.stringify(limits),
	});
}

export async function setMailboxEnabled(serverUrl: string, id: string, enabled: boolean): Promise<void> {
	await request(serverUrl, `/api/v1/admin/mailboxes/${encodeURIComponent(id)}/status`, {
		method: "PUT",
		body: JSON.stringify({ enabled }),
	});
}

export async function resetMailboxPassword(serverUrl: string, id: string): Promise<string> {
	const response = await request<{ password: string }>(serverUrl, `/api/v1/admin/mailboxes/${encodeURIComponent(id)}/password`, { method: "POST" });
	return response.password;
}

export async function disableMailboxTwoFactor(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/mailboxes/${encodeURIComponent(id)}/two-factor/disable`, { method: "POST" });
}

export async function addMailboxAlias(serverUrl: string, id: string, address: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/mailboxes/${encodeURIComponent(id)}/aliases`, { method: "POST", body: JSON.stringify({ address }) });
}

export async function removeMailboxAlias(serverUrl: string, id: string, address: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/mailboxes/${encodeURIComponent(id)}/aliases/${encodeURIComponent(address)}`, { method: "DELETE" });
}

export async function deleteMailbox(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/mailboxes/${encodeURIComponent(id)}`, {
		method: "DELETE",
	});
}

export async function deleteDomain(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}`, {
		method: "DELETE",
	});
}

export async function revokeInvitation(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/invitations/${encodeURIComponent(id)}`, {
		method: "DELETE",
	});
}

export async function domains(serverUrl: string): Promise<AdminDomain[]> {
	const response = await request<{ domains: AdminDomain[] }>(serverUrl, "/api/v1/admin/domains");
	return response.domains;
}

export async function addDomain(
	serverUrl: string,
	name: string,
	maxAccounts: number,
	storageLimitBytes: number,
	monthlySendLimit: number,
): Promise<AdminDomain> {
	const response = await request<{ domain: AdminDomain }>(serverUrl, "/api/v1/admin/domains", {
		method: "POST",
		body: JSON.stringify({ name, maxAccounts, storageLimitBytes, monthlySendLimit }),
	});
	return response.domain;
}

export async function setMtaStsMode(serverUrl: string, id: string, mode: MtaStsSetting): Promise<void> {
	await request(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}/mta-sts`, { method: "PUT", body: JSON.stringify({ mode }) });
}

export async function setDaneHost(serverUrl: string, id: string, hostname: string, enabled: boolean): Promise<void> {
	await request(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}/dane/${encodeURIComponent(hostname)}`, {
		method: "PUT",
		body: JSON.stringify({ enabled }),
	});
}

export async function daneHosts(serverUrl: string, id: string): Promise<AdminDomain["dane"]> {
	const response = await request<{ dane: AdminDomain["dane"] }>(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}/dane`);
	return response.dane;
}

export async function setCatchAll(serverUrl: string, id: string, accountId: string | null): Promise<void> {
	await request(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}/catch-all`, { method: "PUT", body: JSON.stringify({ accountId }) });
}

export async function addAlternativeDomain(serverUrl: string, id: string, name: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}/alternatives`, { method: "POST", body: JSON.stringify({ name }) });
}

export async function verifyAlternativeDomain(serverUrl: string, id: string, name: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}/alternatives/${encodeURIComponent(name)}/verify`, { method: "POST" });
}

export async function removeAlternativeDomain(serverUrl: string, id: string, name: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}/alternatives/${encodeURIComponent(name)}`, { method: "DELETE" });
}

export async function updateDomain(
	serverUrl: string,
	id: string,
	maxAccounts: number,
	storageLimitBytes: number,
	monthlySendLimit: number,
): Promise<AdminDomain> {
	const response = await request<{ domain: AdminDomain }>(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}`, {
		method: "PUT",
		body: JSON.stringify({ maxAccounts, storageLimitBytes, monthlySendLimit }),
	});
	return response.domain;
}

export async function verifyDomain(serverUrl: string, id: string): Promise<AdminDomain> {
	const response = await request<{ domain: AdminDomain }>(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}/verify`, { method: "POST" });
	return response.domain;
}

export async function checkDomainEndpoints(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}/endpoint-check`, { method: "POST" });
}

export async function checkDomainDns(serverUrl: string, id: string, scope?: string, index?: number): Promise<DomainDnsCheck[]> {
	const query = scope === undefined ? "" : `?scope=${encodeURIComponent(scope)}&index=${index}`;
	const response = await request<{ checks: DomainDnsCheck[] }>(serverUrl, `/api/v1/admin/domains/${encodeURIComponent(id)}/dns-check${query}`);
	return response.checks;
}

export async function invitations(serverUrl: string): Promise<AccountInvitation[]> {
	const response = await request<{ invitations: AccountInvitation[] }>(serverUrl, "/api/v1/admin/invitations");
	return response.invitations;
}

export async function edges(serverUrl: string): Promise<EdgeList> {
	return await request<EdgeList>(serverUrl, "/api/v1/admin/edges");
}

export async function updateEdgeSettings(serverUrl: string, settings: { sendThroughEdges: boolean; holdMail: boolean }): Promise<EdgeSettings> {
	const response = await request<{ settings: EdgeSettings }>(serverUrl, "/api/v1/admin/edges/settings", {
		method: "PUT",
		body: JSON.stringify(settings),
	});
	return response.settings;
}

export async function relaySettings(serverUrl: string): Promise<RelayView> {
	return await request<RelayView>(serverUrl, "/api/v1/admin/relay");
}

export async function updateRelaySettings(serverUrl: string, input: RelayInput): Promise<RelayView> {
	return await request<RelayView>(serverUrl, "/api/v1/admin/relay", { method: "PUT", body: JSON.stringify(input) });
}

export async function metricsSettings(serverUrl: string): Promise<MetricsView> {
	return await request<MetricsView>(serverUrl, "/api/v1/admin/metrics");
}

export async function updateMetricsSettings(
	serverUrl: string,
	input: { enabled: boolean; requireToken: boolean; groups: MetricGroup[] },
): Promise<MetricsView> {
	return await request<MetricsView>(serverUrl, "/api/v1/admin/metrics", { method: "PUT", body: JSON.stringify(input) });
}

export async function createMetricsToken(serverUrl: string): Promise<MetricsView> {
	return await request<MetricsView>(serverUrl, "/api/v1/admin/metrics/token", { method: "POST" });
}

export async function testRelay(serverUrl: string, input: RelayInput): Promise<string> {
	const response = await request<{ detail: string }>(serverUrl, "/api/v1/admin/relay/test", { method: "POST", body: JSON.stringify(input) });
	return response.detail;
}

export async function addEdge(serverUrl: string, name: string, address: string, pairingCode: string): Promise<EdgeServer> {
	const response = await request<{ edge: EdgeServer }>(serverUrl, "/api/v1/admin/edges", {
		method: "POST",
		body: JSON.stringify({ name, address, pairingCode }),
	});
	return response.edge;
}

export interface ClusterMember {
	id: string;
	kind: "node" | "witness";
	voter: boolean;
	address: string | null;
	self: boolean;
	leader: boolean;
	connected: boolean;
	roundTripMs: number | null;
	behind: number | null;
	lastSeenMs: number | null;
	clockOffsetMs: number | null;
	version: string | null;
}

export interface ClusterView {
	id: string;
	role: string;
	leaderId: string | null;
	term: number;
	degraded: boolean;
	address: string | null;
	port: number;
	lastIndex: number;
	commitIndex: number;
	files: { adopted: boolean; queued: number; sweeping: boolean } | null;
	members: ClusterMember[];
}

export interface ClusterSetup {
	available: boolean;
	reason: string | null;
	locked: boolean;
	port: number;
	suggestedAddress: string | null;
	restarts: boolean;
}

export type ClusterState = { enabled: false; setup?: ClusterSetup } | { enabled: true; locked?: boolean; cluster: ClusterView };

async function clusterChange(serverUrl: string, action: string, body: Record<string, string | undefined>): Promise<boolean> {
	const response = await request<{ restarting: boolean }>(serverUrl, `/api/v1/admin/cluster/${action}`, { method: "POST", body: JSON.stringify(body) });
	return response.restarting;
}

export async function enableCluster(serverUrl: string, address: string, password: string, code?: string): Promise<boolean> {
	return await clusterChange(serverUrl, "enable", { address, password, code });
}

export async function joinCluster(serverUrl: string, joinCode: string, address: string | undefined, password: string, code?: string): Promise<boolean> {
	return await clusterChange(serverUrl, "join", { joinCode, address, password, code });
}

export async function disableCluster(serverUrl: string, password: string, code?: string): Promise<boolean> {
	return await clusterChange(serverUrl, "disable", { password, code });
}

export async function clusterState(serverUrl: string): Promise<ClusterState> {
	return await request<ClusterState>(serverUrl, "/api/v1/admin/cluster");
}

export async function createClusterJoinCode(serverUrl: string): Promise<string> {
	const response = await request<{ code: string }>(serverUrl, "/api/v1/admin/cluster/join-codes", { method: "POST" });
	return response.code;
}

export async function removeClusterMember(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/cluster/members/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function makeClusterLeader(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, "/api/v1/admin/cluster/leader", { method: "POST", body: JSON.stringify({ id }) });
}

export async function removeEdge(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/admin/edges/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function edgeActivity(serverUrl: string, id: string, days: number): Promise<EdgeTrafficDay[]> {
	const response = await request<{ activity: EdgeTrafficDay[] }>(serverUrl, `/api/v1/admin/edges/${encodeURIComponent(id)}/activity?days=${days}`);
	return response.activity;
}

export type AiProvider = "anthropic" | "openai";

export interface SpamSettings {
	junkScore: number;
	rejectScore: number;
	blockedExtensions: string[];
	attachmentAction: "reject" | "junk" | "warn";
	injectionAction: "junk" | "warn";
	allowedSenders: string[];
	blockedSenders: string[];
	blockedAction: "reject" | "junk";
	ai: {
		enabled: boolean;
		provider: AiProvider;
		baseUrl: string;
		model: string;
		scope: "uncertain" | "all";
		uncertainScore: number;
		includeZeroAccess: boolean;
		maxCharacters: number;
		timeoutSeconds: number;
		maxPerMinute: number;
		junkThreshold: number;
	};
}

export interface SpamView {
	settings: SpamSettings;
	hasApiKey: boolean;
	filterConnected: boolean;
	defaults: { settings: SpamSettings; baseUrls: Record<AiProvider, string> };
}

export interface SpamTestResult {
	review: { model: string; spam: number; phishing: number; malware: number; trust: number; summary: string; injection: boolean };
	milliseconds: number;
	sample: { subject: string; from: string };
}

export async function spamSettings(serverUrl: string): Promise<SpamView> {
	return await request<SpamView>(serverUrl, "/api/v1/admin/spam");
}

export async function updateSpamSettings(serverUrl: string, settings: SpamSettings, apiKey?: string | null): Promise<SpamView> {
	return await request<SpamView>(serverUrl, "/api/v1/admin/spam", {
		method: "PUT",
		body: JSON.stringify(apiKey === undefined ? { settings } : { settings, apiKey }),
	});
}

export async function testSpamAi(serverUrl: string, settings: SpamSettings, apiKey?: string | null): Promise<SpamTestResult> {
	return await request<SpamTestResult>(serverUrl, "/api/v1/admin/spam/test", {
		method: "POST",
		body: JSON.stringify(apiKey === undefined ? { settings } : { settings, apiKey }),
	});
}
