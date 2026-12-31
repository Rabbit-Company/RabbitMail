import { getClientIp } from "@rabbit-company/web-middleware/ip-extract";
import type { SecurityLog } from "../services/security-log.ts";
import { MailRoutingError, type AliasRepository, type CatchAllRepository } from "../database/mail-routing-repository.ts";
import type { MtaStsSettingsRepository, TlsReportRepository } from "../database/transport-security-repository.ts";
import type { DmarcReportRepository } from "../database/dmarc-report-repository.ts";
import { dmarcReportAddress } from "../services/dmarc-reports.ts";
import type { Context, Web } from "@rabbit-company/web";
import { createStandardVault } from "@rabbitmail/vault";
import { EMPTY_DOMAIN_USAGE, type ActivityScope, type AdminRepository, type DomainUsage } from "../database/admin-repository.ts";
import { HostedDomainRequiredError, type MailboxRepository } from "../database/mailbox-repository.ts";
import type { VaultKeyRepository } from "../database/vault-key-repository.ts";
import { DomainAccountExistsError, DomainAccountLimitError } from "../database/domain-access-repository.ts";
import type { InvitationRepository } from "../database/invitation-repository.ts";
import type { Administrator, AdministratorRepository, AdministratorSessionRepository } from "../database/administrator-repository.ts";
import {
	TwoFactorAlreadyEnabledError,
	TwoFactorNotPendingError,
	type AccountTwoFactorRepository,
	type AdministratorTwoFactorRepository,
	type TwoFactorCheck,
} from "../database/two-factor-repository.ts";
import type { EdgeRepository } from "../database/edge-repository.ts";
import type { EdgeManager } from "../services/edge-manager.ts";
import type { OutboundRelay } from "../services/outbound-relay.ts";
import { registerEdgeRoutes } from "./edges.ts";
import { registerClusterRoutes, type ClusterControl, type ClusterSetupControl } from "./cluster.ts";
import { registerRelayRoutes } from "./relay.ts";
import { registerSpamRoutes } from "./spam.ts";
import { registerMetricsAdminRoutes } from "./metrics.ts";
import { registerPasskeyRoutes } from "./passkeys.ts";
import { registerSsoAdminRoutes, registerSsoOwnerRoutes } from "./sso.ts";
import type { SingleSignOn } from "../services/single-sign-on.ts";
import type { PasskeyService } from "../services/passkeys.ts";
import { adminTokenView, bearerToken, type AdminTokenService } from "../services/admin-tokens.ts";
import type { AdminToken } from "../database/admin-token-repository.ts";
import { registerAdminTokenRoutes } from "./admin-tokens.ts";
import { registerAdminWebhookRoutes } from "./admin-webhooks.ts";
import type { DeliveryTracking } from "../services/delivery-tracking.ts";
import { serverAlertSources, type DomainDnsProblem, type MailboxReputation, type ServerAlertMonitor } from "../services/server-alerts.ts";
import type { MetricsService } from "../services/metrics.ts";
import { isStatsRange, type ServerStats } from "../services/server-stats.ts";
import { registerMailAppsRoutes, registerWebCertificateRoutes } from "./mail-apps.ts";
import type { WebCertificates } from "../services/web-certificates.ts";
import type { MailApps } from "../services/mail-apps.ts";
import type { SpamSettingsRepository } from "../database/spam-settings-repository.ts";
import { SECURITY_LOG_DEFAULTS, type ServerSettingsRepository } from "../database/server-settings-repository.ts";
import type { DomainAccessRepository } from "../database/domain-access-repository.ts";
import type { LicenseRepository } from "../database/license-repository.ts";
import type { DomainSetupRepository } from "../database/domain-setup-repository.ts";
import type { DkimKeyProvider } from "../database/dkim-key-repository.ts";
import type { AccountRepository } from "../database/account-repository.ts";
import { sessionTokenHash, type SessionRepository } from "../database/session-repository.ts";
import type { AccountRemover } from "../services/account-removal.ts";
import type { SharedMailboxService } from "../services/shared-mailboxes.ts";
import { registerSharedMailboxManagement } from "./shared-mailboxes.ts";
import { DomainAlreadyExistsError, DomainNotEmptyError, type DomainRepository, type HostedDomain } from "../database/domain-repository.ts";
import { alternativeDomainRecords, buildDomainDnsGuide, domainMailHost, type DomainDnsRecord, type DomainDnsVerifier } from "../services/domain-dns.ts";
import { checkDnsRecord } from "../services/dns-record-check.ts";
import type { DaneSetup } from "../services/dane-setup.ts";
import type { PublicEndpointRepository } from "../database/public-endpoint-repository.ts";
import type { PublicEndpointMonitor } from "../services/public-endpoints.ts";
import { AlternativeDomainLimitError, type AlternativeDomainRepository } from "../database/alternative-domain-repository.ts";
import { exactRecord, jsonRequest, originAllowed, requestBody, turnstileRejection, withoutTurnstileToken, type AuthRouteConfig } from "./auth.ts";
import type { TurnstileVerifier } from "../services/turnstile.ts";
import type { MailTrace } from "../services/mail-trace.ts";
import type { OutboundMailService } from "../services/outbound-mail.ts";
import type { BlocklistMonitor } from "../services/blocklists.ts";
import type { QueueSelection } from "../database/outbound-queue-repository.ts";

const ADMIN_SESSION_COOKIE = "rabbitmail_admin_session";
const ADMIN_SESSION_MAX_AGE = 12 * 60 * 60;

export interface AdminRouteConfig extends AuthRouteConfig {
	defaultStorageLimitBytes: number;
	freeMonthlySendLimit: number;
	mailPublicIpv4?: string;
	mailPublicIpv6?: string;
	mailHostname?: string;
	mailAppHost?: () => string;
	nativeMailAvailable?: boolean;
	outboundMailAvailable?: boolean;
	imapPublicPort?: number | null;
	submissionPublicPort?: number | null;
	submissionTlsPublicPort?: number | null;
}

export interface AdminServices {
	sso?: SingleSignOn;
	turnstile?: TurnstileVerifier;
	publicEndpoints?: PublicEndpointRepository;
	endpointMonitor?: PublicEndpointMonitor;
	admin: AdminRepository;
	domains: DomainRepository;
	domainDns: DomainDnsVerifier;
	invitations: InvitationRepository;
	administrators: AdministratorRepository;
	administratorSessions: AdministratorSessionRepository;
	administratorTwoFactor: AdministratorTwoFactorRepository;
	serverSettings: ServerSettingsRepository;
	domainAccess: DomainAccessRepository;
	licenses: LicenseRepository;
	domainSetups: DomainSetupRepository;
	dkimKeys?: DkimKeyProvider;
	mtaStsSettings?: MtaStsSettingsRepository;
	tlsReports?: TlsReportRepository;
	dmarcReports?: DmarcReportRepository;
	aliases?: AliasRepository;
	catchAll?: CatchAllRepository;
	alternativeDomains?: AlternativeDomainRepository;
	accounts?: AccountRepository;
	sessions?: SessionRepository;
	accountRemoval?: AccountRemover;
	sharedMailboxes?: SharedMailboxService;
	mailboxes?: MailboxRepository;
	vaultKeys?: VaultKeyRepository;
	edges?: EdgeRepository;
	edgeManager?: EdgeManager;
	outboundRelay?: OutboundRelay;
	cluster?: ClusterControl;
	clusterSetup?: ClusterSetupControl;
	restart?: (reason: string) => void;
	daneSetup?: DaneSetup;
	spamSettings?: SpamSettingsRepository;
	accountTwoFactor?: AccountTwoFactorRepository;
	spamFilterConnected?: boolean;
	mailApps?: MailApps;
	webCertificates?: WebCertificates;
	ownCertificateExpiresAt?: () => string | null;
	settingsChanged?: () => Promise<void>;
	securityLog?: SecurityLog;
	mailTrace?: MailTrace;
	outboundQueue?: Pick<OutboundMailService, "queue" | "retry" | "remove">;
	blocklists?: BlocklistMonitor;
	serverAlerts?: ServerAlertMonitor;
	deliveryTracking?: Pick<DeliveryTracking, "senders" | "reputation">;
	metrics?: MetricsService;
	serverStats?: ServerStats;
	passkeys?: PasskeyService;
	adminTokens?: AdminTokenService;
}

const QUEUE_DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

export function queueSelection(body: unknown, allowAll: boolean): QueueSelection | null {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return null;
	}

	const record = body as Record<string, unknown>;
	const keys = Object.keys(record);

	if (keys.length !== 1) {
		return null;
	}

	if (Array.isArray(record.ids)) {
		const ids = record.ids;
		return ids.length > 0 && ids.length <= 500 && ids.every((id) => typeof id === "string" && /^[0-9a-f-]{1,64}$/iu.test(id)) ? { ids: ids as string[] } : null;
	}

	if (typeof record.domain === "string") {
		const domain = record.domain.trim().toLowerCase();
		return QUEUE_DOMAIN.test(domain) ? { domain } : null;
	}

	return allowAll && record.all === true ? { all: true } : null;
}

export type AdminAuthorization =
	{ administrator: Administrator; token?: AdminToken; response?: never } | { administrator?: never; token?: never; response: Response };

function cookieValue(request: Request): string | null {
	const header = request.headers.get("cookie");

	if (!header) {
		return null;
	}

	for (const part of header.split(";")) {
		const [name, ...value] = part.trim().split("=");

		if (name === ADMIN_SESSION_COOKIE) {
			return value.join("=") || null;
		}
	}

	return null;
}

function sessionCookie(token: string, config: AdminRouteConfig): string {
	const attributes = [
		`${ADMIN_SESSION_COOKIE}=${token}`,
		"Path=/api/v1/admin",
		"HttpOnly",
		`SameSite=${config.sessionCookieSameSite}`,
		`Max-Age=${ADMIN_SESSION_MAX_AGE}`,
	];

	if (config.sessionCookieSecure) {
		attributes.push("Secure");
	}

	return attributes.join("; ");
}

function expiredCookie(config: AdminRouteConfig): string {
	const attributes = [`${ADMIN_SESSION_COOKIE}=`, "Path=/api/v1/admin", "HttpOnly", `SameSite=${config.sessionCookieSameSite}`, "Max-Age=0"];

	if (config.sessionCookieSecure) {
		attributes.push("Secure");
	}

	return attributes.join("; ");
}

export async function signedInAdministrator(
	request: Request,
	services: Pick<AdminServices, "administratorSessions" | "administrators">,
): Promise<Administrator | null> {
	const token = cookieValue(request);
	const administratorId = token ? await services.administratorSessions.resolve(token) : null;
	return administratorId ? services.administrators.findById(administratorId) : null;
}

async function authorizeToken(context: Context, services: AdminServices): Promise<AdminAuthorization> {
	const unauthorized = (status: 401 | 403 | 429, error: string) => ({
		response: context.json({ error }, status, status === 401 ? { "WWW-Authenticate": 'Bearer realm="rabbitmail-admin"' } : {}),
	});

	if (!services.adminTokens) {
		return unauthorized(401, "API tokens are not available");
	}

	const check = await services.adminTokens.authorize(context.req, getClientIp(context) ?? "");

	if (!check.ok) {
		return unauthorized(check.status, check.error);
	}

	const administrator = await services.administrators.findById(check.token.administratorId);
	return administrator ? { administrator, token: check.token } : unauthorized(401, "The API token is invalid or has expired");
}

async function authorizeAdmin(context: Context, config: AdminRouteConfig, services: AdminServices): Promise<AdminAuthorization> {
	if (bearerToken(context.req) !== null) {
		return authorizeToken(context, services);
	}

	const token = cookieValue(context.req);

	if (!token) {
		return { response: context.json({ error: "Authentication required" }, 401) };
	}

	const administratorId = await services.administratorSessions.resolve(token);
	const administrator = administratorId ? await services.administrators.findById(administratorId) : null;

	if (!administrator) {
		return { response: context.json({ error: "Authentication required" }, 401) };
	}

	return { administrator };
}

function twoFactorFailure(context: Context, check: Exclude<TwoFactorCheck, "accepted">): Response {
	return check === "locked"
		? context.json({ error: "Too many incorrect codes, try again in 15 minutes", twoFactorRequired: true }, 429)
		: context.json({ error: "The code is incorrect", twoFactorRequired: true }, 401);
}

async function dnsDetails(domain: HostedDomain, config: AdminRouteConfig, services: AdminServices) {
	const edgeHosts = services.edgeManager?.hostnames() ?? [];
	const dns = await buildDomainDnsGuide(
		domain,
		{
			...config,
			...(config.mailAppHost && { mailAppHostname: config.mailAppHost() }),
			edgeHosts,
			sendThroughEdges: services.edgeManager?.sendThroughEdges ?? false,
			nativeMailAvailable: Boolean(config.nativeMailAvailable || (edgeHosts.length > 0 && config.outboundMailAvailable)),
		},
		services.dkimKeys,
		services.mtaStsSettings,
	);
	const alternatives = services.alternativeDomains
		? (await services.alternativeDomains.list(domain.id)).map((alternative) => ({
				name: alternative.name,
				verifiedAt: alternative.verifiedAt,
				records: alternativeDomainRecords(domain, alternative, { ...(config.mailHostname && { mailHostname: config.mailHostname }), edgeHosts }),
			}))
		: [];
	return { dns, alternatives, edgeHosts };
}

async function domainView(domain: HostedDomain, config: AdminRouteConfig, services: AdminServices, usage: DomainUsage = EMPTY_DOMAIN_USAGE) {
	const { dns, alternatives, edgeHosts } = await dnsDetails(domain, config, services);
	const mxHosts = edgeHosts.length > 0 ? edgeHosts : [domainMailHost(domain, config.mailHostname)];
	return {
		usage,
		id: domain.id,
		name: domain.name,
		verifiedAt: domain.verifiedAt,
		createdAt: domain.createdAt,
		dane: services.daneSetup ? await services.daneSetup.view(domain.name, mxHosts, edgeHosts.length > 0) : [],
		maxAccounts: domain.maxAccounts,
		storageLimitBytes: domain.storageLimitBytes,
		monthlySendLimit: domain.monthlySendLimit,
		dns,
		tlsReports: services.tlsReports ? await services.tlsReports.summary(domain.id, new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)) : null,
		dmarcReports: services.dmarcReports
			? { address: dmarcReportAddress(domain.name), ...(await services.dmarcReports.summary(domain.id, new Date(Date.now() - 30 * 24 * 60 * 60 * 1000))) }
			: null,
		catchAll: services.catchAll ? ((await services.catchAll.get(domain.id))?.accountId ?? null) : null,
		alternatives,
		publicEndpoints: services.publicEndpoints ? await services.publicEndpoints.get(domain.id) : null,
	};
}

export function registerAdminRoutes(app: Web, config: AdminRouteConfig, services: AdminServices): void {
	const defaultSettings = {
		defaultStorageLimitBytes: config.defaultStorageLimitBytes,
		freeMonthlySendLimit: config.freeMonthlySendLimit,
		registrationRequiresInvite: config.registrationRequiresInvite ?? false,
		...SECURITY_LOG_DEFAULTS,
	};
	app.post("/api/v1/admin/login", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const submitted = withoutTurnstileToken(await requestBody(context));
		const value = submitted.value;
		const body = exactRecord(value, ["email", "password"]) ?? exactRecord(value, ["email", "password", "code"]);

		if (!body || typeof body.email !== "string" || typeof body.password !== "string" || (body.code !== undefined && typeof body.code !== "string")) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		const rejected = await turnstileRejection(context, services.turnstile, submitted.token, "admin_login");

		if (rejected) {
			return rejected;
		}

		const administrator = await services.administrators.authenticate(body.email, body.password);

		if (!administrator) {
			services.securityLog?.adminFailure(getClientIp(context));
			return context.json({ error: "Email or password is incorrect" }, 401);
		}

		if (await services.administratorTwoFactor.enabled(administrator.id)) {
			if (typeof body.code !== "string" || body.code.trim() === "") {
				return context.json({ error: "Enter the code from your authenticator app", twoFactorRequired: true }, 401);
			}

			const check = await services.administratorTwoFactor.verify(administrator.id, body.code);

			if (check !== "accepted") {
				await services.securityLog?.audit({
					actorKind: "administrator",
					actor: administrator.email,
					action: "Entered a wrong two-factor code",
					address: getClientIp(context) ?? "",
				});
				return twoFactorFailure(context, check);
			}
		}

		const session = await services.administratorSessions.create(administrator.id);
		await services.securityLog?.audit({ actorKind: "administrator", actor: administrator.email, action: "Signed in", address: getClientIp(context) ?? "" });
		return context.json({ administrator, sessionExpiresAt: session.expiresAt }, 200, {
			"Cache-Control": "no-store",
			"Set-Cookie": sessionCookie(session.token, config),
		});
	});

	app.post("/api/v1/admin/logout", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const token = cookieValue(context.req);

		if (token) {
			await services.administratorSessions.delete(token);
		}

		return context.json({ success: true }, 200, {
			"Cache-Control": "no-store",
			"Set-Cookie": expiredCookie(config),
		});
	});

	app.get("/api/v1/admin/session", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json(
			{
				admin: {
					id: authorization.administrator.id,
					email: authorization.administrator.email,
				},
				...(authorization.token && { token: adminTokenView(authorization.token) }),
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.put("/api/v1/admin/credentials", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["email", "currentPassword", "newPassword"]);

		if (!body || typeof body.email !== "string" || typeof body.currentPassword !== "string" || typeof body.newPassword !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const administrator = await services.administrators.updateCredentials(authorization.administrator.id, body.currentPassword, body.email, body.newPassword);

			if (!administrator) {
				return context.json({ error: "Current password is incorrect" }, 401);
			}

			await services.administratorSessions.deleteForAdministrator(administrator.id);
			return context.json({ administrator }, 200, {
				"Cache-Control": "no-store",
				"Set-Cookie": expiredCookie(config),
			});
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	const confirmIdentity = async (context: Context, administratorId: string, fields: string[]): Promise<Response | null> => {
		const body = exactRecord(await requestBody(context), fields);

		if (!body || fields.some((field) => typeof body[field] !== "string")) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		if (!(await services.administrators.checkPassword(administratorId, body.password as string))) {
			return context.json({ error: "Password is incorrect" }, 401);
		}

		if (fields.includes("code")) {
			const check = await services.administratorTwoFactor.verify(administratorId, body.code as string);

			if (check !== "accepted") {
				return twoFactorFailure(context, check);
			}
		}

		return null;
	};

	app.get("/api/v1/admin/two-factor", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json(await services.administratorTwoFactor.status(authorization.administrator.id), 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/admin/two-factor/setup", async (context) => {
		const authorization = await authorizedMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const failure = await confirmIdentity(context, authorization.administrator.id, ["password"]);

		if (failure) {
			return failure;
		}

		try {
			const enrollment = await services.administratorTwoFactor.begin(authorization.administrator.id, authorization.administrator.email);
			return context.json(enrollment, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof TwoFactorAlreadyEnabledError) {
				return context.json({ error: error.message }, 409);
			}

			throw error;
		}
	});

	app.post("/api/v1/admin/two-factor/confirm", async (context) => {
		const authorization = await authorizedMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["code"]);

		if (!body || typeof body.code !== "string") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const recoveryCodes = await services.administratorTwoFactor.confirm(authorization.administrator.id, body.code);

			if (!recoveryCodes) {
				return context.json({ error: "The code is incorrect" }, 400);
			}

			await services.administratorSessions.deleteOthers(authorization.administrator.id, cookieValue(context.req) ?? "");
			return context.json({ recoveryCodes }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof TwoFactorNotPendingError) {
				return context.json({ error: error.message }, 409);
			}

			throw error;
		}
	});

	app.post("/api/v1/admin/two-factor/recovery-codes", async (context) => {
		const authorization = await authorizedMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		if (!(await services.administratorTwoFactor.enabled(authorization.administrator.id))) {
			return context.json({ error: "Two-factor sign-in is turned off" }, 409);
		}

		const failure = await confirmIdentity(context, authorization.administrator.id, ["password", "code"]);

		if (failure) {
			return failure;
		}

		const recoveryCodes = await services.administratorTwoFactor.regenerateRecoveryCodes(authorization.administrator.id);
		return context.json({ recoveryCodes }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/admin/two-factor/disable", async (context) => {
		const authorization = await authorizedMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		if (!(await services.administratorTwoFactor.enabled(authorization.administrator.id))) {
			return context.json({ error: "Two-factor sign-in is turned off" }, 409);
		}

		const failure = await confirmIdentity(context, authorization.administrator.id, ["password", "code"]);

		if (failure) {
			return failure;
		}

		await services.administratorTwoFactor.disable(authorization.administrator.id);
		return context.json(await services.administratorTwoFactor.status(authorization.administrator.id), 200, { "Cache-Control": "no-store" });
	});

	const limitDefaults = async () => {
		const settings = await services.serverSettings.get(defaultSettings);
		return {
			storageLimitBytes: settings.defaultStorageLimitBytes,
			monthlySendLimit: settings.freeMonthlySendLimit,
			hourlySendLimit: settings.hourlySendLimit ?? 0,
		};
	};

	const authorizedMutation = async (context: Context, json: boolean): Promise<AdminAuthorization> => {
		if (!originAllowed(context, config)) {
			return { response: context.json({ error: "Origin is not allowed" }, 403) };
		}

		if (json && !jsonRequest(context)) {
			return {
				response: context.json({ error: "Content-Type must be application/json" }, 415),
			};
		}

		return authorizeAdmin(context, config, services);
	};

	app.get("/api/v1/admin/overview", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json(
			{
				overview: await services.admin.overview(),
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.get("/api/v1/admin/stats", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const range = new URL(context.req.url).searchParams.get("range") ?? "24h";

		if (!isStatsRange(range)) {
			return context.json({ error: "Range must be 24h, 7d or 30d" }, 400);
		}

		return context.json({ stats: services.serverStats ? await services.serverStats.view(range) : null }, 200, { "Cache-Control": "no-store" });
	});

	app.get("/api/v1/admin/activity", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const query = new URL(context.req.url).searchParams;
		const kind = query.get("scope") ?? "server";
		const id = query.get("id") ?? "";
		const days = Number(query.get("days") ?? "30");
		let scope: ActivityScope;

		if (kind === "server") {
			scope = { kind: "server" };
		} else if ((kind === "domain" || kind === "mailbox") && id) {
			scope = { kind, id };
		} else {
			return context.json({ error: "Activity scope is invalid" }, 400);
		}

		try {
			return context.json(
				{
					activity: await services.admin.activity(scope, days),
				},
				200,
				{ "Cache-Control": "no-store" },
			);
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.get("/api/v1/admin/audit-log", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		if (!services.securityLog) {
			return context.json({ error: "The audit log is unavailable" }, 503);
		}

		const query = new URL(context.req.url).searchParams;
		const limit = Number(query.get("limit") ?? "100");
		const entries = await services.securityLog.auditLog(Number.isFinite(limit) ? limit : 100, query.get("before") ?? undefined);
		return context.json({ entries, settings: await services.securityLog.settings() }, 200, { "Cache-Control": "no-store" });
	});

	app.get("/api/v1/admin/mail-trace", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		if (!services.mailTrace) {
			return context.json({ error: "The mail trace is unavailable" }, 503);
		}

		const query = new URL(context.req.url).searchParams;
		const direction = query.get("direction");
		const entries = await services.mailTrace.list({
			limit: Number(query.get("limit") ?? "100"),
			search: query.get("search") ?? "",
			problems: query.get("problems") === "1",
			...(query.get("before") && { before: query.get("before")! }),
			...((direction === "in" || direction === "out") && { direction }),
		});
		return context.json({ entries, settings: await services.mailTrace.settings() }, 200, { "Cache-Control": "no-store" });
	});

	app.get("/api/v1/admin/queue", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		if (!services.outboundQueue) {
			return context.json({ available: false, entries: [], summary: null }, 200, { "Cache-Control": "no-store" });
		}

		const query = new URL(context.req.url).searchParams;
		const limit = Math.min(Math.max(Math.trunc(Number(query.get("limit") ?? "200")) || 200, 1), 500);
		const { entries, summary } = await services.outboundQueue.queue((query.get("search") ?? "").slice(0, 320), limit);
		return context.json({ available: true, entries, summary }, 200, { "Cache-Control": "no-store" });
	});

	for (const action of ["retry", "remove"] as const) {
		app.post(`/api/v1/admin/queue/${action}`, async (context) => {
			if (!originAllowed(context, config)) {
				return context.json({ error: "Origin is not allowed" }, 403);
			}

			if (!jsonRequest(context)) {
				return context.json({ error: "Content-Type must be application/json" }, 415);
			}

			const authorization = await authorizeAdmin(context, config, services);

			if (authorization.response) {
				return authorization.response;
			}

			if (!services.outboundQueue) {
				return context.json({ error: "This server does not send mail itself" }, 503);
			}

			const selection = queueSelection(await requestBody(context), action === "retry");

			if (!selection || (action === "remove" && "all" in selection)) {
				return context.json({ error: "Request body is invalid" }, 400);
			}

			const changed =
				action === "retry"
					? await services.outboundQueue.retry(selection)
					: await services.outboundQueue.remove(selection as { ids: string[] } | { domain: string });
			return context.json({ changed }, 200, { "Cache-Control": "no-store" });
		});
	}

	app.get("/api/v1/admin/blocklists", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		if (!services.blocklists) {
			return context.json({ error: "Blocklist checks are unavailable" }, 503);
		}

		return context.json({ blocklists: services.blocklists.report() }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/admin/blocklists/check", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		if (!services.blocklists) {
			return context.json({ error: "Blocklist checks are unavailable" }, 503);
		}

		try {
			return context.json({ blocklists: await services.blocklists.checkNow() }, 200, { "Cache-Control": "no-store" });
		} catch (error) {
			console.error("Blocklist check failed", error);
			return context.json({ error: "The blocklist check failed, try again later" }, 502);
		}
	});

	if (services.sharedMailboxes) {
		registerSharedMailboxManagement(
			app,
			config,
			services.sharedMailboxes,
			"/api/v1/admin/shared-mailboxes",
			async (context) => {
				const authorization = await authorizeAdmin(context, config, services);
				if (authorization.response) {
					return { response: authorization.response };
				}

				return { actor: authorization.token ? `API token ${authorization.token.name}` : authorization.administrator.email };
			},
			async () => undefined,
		);
	}

	app.get("/api/v1/admin/mailboxes", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const query = new URL(context.req.url).searchParams;
		const limitText = query.get("limit");
		const offsetText = query.get("offset");
		const limit = limitText === null ? undefined : Number(limitText);
		const offset = offsetText === null ? 0 : Number(offsetText);

		if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 500)) {
			return context.json({ error: "limit must be a whole number from 1 to 500" }, 400);
		}

		if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
			return context.json({ error: "offset must be a whole number from 0" }, 400);
		}

		const filter = {
			domain: (query.get("domain") ?? "").slice(0, 253),
			search: (query.get("search") ?? "").slice(0, 320),
		};
		const [mailboxes, total] = await Promise.all([
			services.admin.listMailboxes(await limitDefaults(), { ...filter, ...(limit !== undefined && { limit }), offset }),
			services.admin.countMailboxes(filter),
		]);

		return context.json({ mailboxes, total }, 200, { "Cache-Control": "no-store" });
	});

	app.get("/api/v1/admin/mailboxes/:id", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const id = context.params.id ?? "";
		const [mailbox] = /^[A-Za-z0-9_-]{1,64}$/u.test(id) ? await services.admin.listMailboxes(await limitDefaults(), { id }) : [];

		if (!mailbox) {
			return context.json({ error: "Mailbox not found" }, 404);
		}

		const reputation = await services.deliveryTracking?.reputation(mailbox.id);
		return context.json({ mailbox, ...(reputation && { reputation }) }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/admin/mailboxes", async (context) => {
		const authorization = await authorizedMutation(context, true);

		if (authorization.response) {
			return authorization.response;
		}

		const value = await requestBody(context);
		const standard = exactRecord(value, ["email", "mode", "password", "limits"]);
		const zeroAccess = exactRecord(value, ["email", "mode", "validDays", "limits"]);

		try {
			if (standard?.mode === "standard" && typeof standard.email === "string" && typeof standard.password === "string") {
				if (!services.mailboxes || !services.vaultKeys || !services.accountRemoval) {
					return context.json({ error: "Standard mailboxes are unavailable" }, 503);
				}

				const vault = await createStandardVault();
				const account = await services.mailboxes.create({
					email: standard.email,
					authenticationPassword: standard.password,
					vaultRegistration: vault.registration,
					limits: standard.limits,
					requireHostedDomain: true,
				});

				try {
					await services.vaultKeys.store(account.id, account.vaultRegistration, vault.vaultKey);
				} catch (error) {
					await services.accountRemoval.remove(account.id);
					throw error;
				}

				return context.json(
					{
						mailbox: { id: account.id, email: account.email, mode: "standard" },
					},
					201,
					{ "Cache-Control": "no-store" },
				);
			}

			if (zeroAccess?.mode === "zero-access" && typeof zeroAccess.email === "string" && typeof zeroAccess.validDays === "number") {
				const invitation = await services.invitations.create(authorization.administrator.id, zeroAccess.email, zeroAccess.validDays, zeroAccess.limits);
				return context.json({ invitation }, 201, { "Cache-Control": "no-store" });
			}

			return context.json({ error: "Request body is invalid" }, 400);
		} catch (error) {
			if (error instanceof DomainAccountExistsError) {
				return context.json({ error: "A mailbox with this address already exists" }, 409);
			}

			if (error instanceof DomainAccountLimitError) {
				return context.json({ error: "This domain has reached its mailbox limit" }, 409);
			}

			if (error instanceof HostedDomainRequiredError || error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	const accountChange = async (context: Context, json: boolean, apply: (accountId: string, body: unknown) => Promise<Response>): Promise<Response> => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (json && !jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const accountId = context.params.id ?? "";

		if (!services.accounts || !services.sessions || !services.accountRemoval) {
			return context.json({ error: "Account management is unavailable" }, 503);
		}

		if (!(await services.accounts.findById(accountId))) {
			return context.json({ error: "Mailbox not found" }, 404);
		}

		return apply(accountId, json ? await requestBody(context) : undefined);
	};

	app.put("/api/v1/admin/mailboxes/:id/limits", (context) =>
		accountChange(context, true, async (accountId, value) => {
			if (!services.mailboxes) {
				return context.json({ error: "Mailbox management is unavailable" }, 503);
			}

			try {
				const limits = await services.mailboxes.setLimits(accountId, value);
				return context.json({ limits }, 200, { "Cache-Control": "no-store" });
			} catch (error) {
				if (error instanceof TypeError) {
					return context.json({ error: error.message }, 400);
				}

				throw error;
			}
		}),
	);

	app.put("/api/v1/admin/mailboxes/:id/status", (context) =>
		accountChange(context, true, async (accountId, value) => {
			const body = exactRecord(value, ["enabled"]);

			if (!body || typeof body.enabled !== "boolean") {
				return context.json({ error: "Request body is invalid" }, 400);
			}

			await services.accounts?.setEnabled(accountId, body.enabled);

			if (!body.enabled) {
				await services.sessions?.deleteForAccount(accountId);
			}

			return context.json({ success: true }, 200, { "Cache-Control": "no-store" });
		}),
	);

	app.post("/api/v1/admin/mailboxes/:id/password", (context) =>
		accountChange(context, false, async (accountId) => {
			if (await services.sharedMailboxes?.isShared(accountId)) {
				return context.json({ error: "Shared mailboxes have no password. Add members instead" }, 409);
			}

			const password = Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("base64url");
			await services.accounts?.setPassword(accountId, password);
			await services.sessions?.deleteForAccount(accountId);
			await services.passkeys?.repository.removeAll({ kind: "account", id: accountId });
			await services.sso?.repository.removeAll("account", accountId);
			return context.json({ password }, 200, { "Cache-Control": "no-store" });
		}),
	);

	app.post("/api/v1/admin/mailboxes/:id/aliases", (context) =>
		accountChange(context, true, async (accountId, value) => {
			const body = exactRecord(value, ["address"]);

			if (!services.aliases || !body || typeof body.address !== "string") {
				return context.json({ error: "Request body is invalid" }, 400);
			}

			try {
				await services.aliases.add(accountId, body.address);
			} catch (error) {
				if (error instanceof MailRoutingError) {
					return context.json({ error: error.message }, 400);
				}

				throw error;
			}

			return context.json(
				{ aliases: (await services.aliases.list(accountId)).filter((alias) => alias.createdBy === "admin").map((alias) => alias.address) },
				201,
				{ "Cache-Control": "no-store" },
			);
		}),
	);

	app.delete("/api/v1/admin/mailboxes/:id/aliases/:address", (context) =>
		accountChange(context, false, async (accountId) => {
			if (!services.aliases || !(await services.aliases.remove(accountId, decodeURIComponent(context.params.address ?? "")))) {
				return context.json({ error: "Alias not found" }, 404);
			}

			return context.json(
				{ aliases: (await services.aliases.list(accountId)).filter((alias) => alias.createdBy === "admin").map((alias) => alias.address) },
				200,
				{ "Cache-Control": "no-store" },
			);
		}),
	);

	app.post("/api/v1/admin/mailboxes/:id/two-factor/disable", (context) =>
		accountChange(context, false, async (accountId) => {
			if (!services.accountTwoFactor) {
				return context.json({ error: "Two-factor sign-in is unavailable" }, 503);
			}

			await services.accountTwoFactor.disable(accountId);
			await services.sessions?.deleteForAccount(accountId);
			return context.json({ success: true }, 200, { "Cache-Control": "no-store" });
		}),
	);

	app.delete("/api/v1/admin/mailboxes/:id", (context) =>
		accountChange(context, false, async (accountId) => {
			await services.accountRemoval?.remove(accountId);
			return new Response(null, { status: 204 });
		}),
	);

	app.get("/api/v1/admin/settings", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json(
			{
				settings: await services.serverSettings.get(defaultSettings),
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.put("/api/v1/admin/settings", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		try {
			await services.serverSettings.update(await requestBody(context));
			await services.settingsChanged?.();
			services.securityLog?.pruneSoon();
			return context.json(
				{
					settings: await services.serverSettings.get(defaultSettings),
				},
				200,
				{ "Cache-Control": "no-store" },
			);
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.get("/api/v1/admin/domains", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const [domains, usage] = await Promise.all([services.domains.list(), services.admin.domainUsage()]);
		return context.json(
			{
				domains: await Promise.all(domains.map((domain) => domainView(domain, config, services, usage.get(domain.id)))),
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.get("/api/v1/admin/domains/:id/dns-check", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);
		if (authorization.response) return authorization.response;
		const domain = await services.domains.findById(context.params.id ?? "");
		if (!domain) return context.json({ error: "Domain not found" }, 404);
		const view = await dnsDetails(domain, config, services);
		const groups: Array<[string, DomainDnsRecord[]]> = [
			...["verification", "native-mail", "extras"].map((phase): [string, DomainDnsRecord[]] => [
				phase,
				view.dns.records.filter((record) => record.phase === phase),
			]),
			...view.alternatives.map((alternative): [string, DomainDnsRecord[]] => [`alternative:${alternative.name}`, alternative.records]),
		];
		const parameters = new URL(context.req.url).searchParams;
		const scope = parameters.get("scope");
		const index = parameters.get("index");
		if ((scope === null) !== (index === null)) return context.json({ error: "DNS record selection is invalid" }, 400);
		const entries = groups.flatMap(([group, records]) => records.map((record, position) => ({ scope: group, index: position, record })));
		const selected =
			scope === null ? entries : /^\d{1,3}$/u.test(index ?? "") ? entries.filter((entry) => entry.scope === scope && entry.index === Number(index)) : [];
		if (selected.length === 0 || selected.length > 100) return context.json({ error: "DNS record selection is invalid" }, 400);
		const checks = await Promise.all(
			selected.map(async ({ scope: group, index: position, record }) => ({
				scope: group,
				index: position,
				expected: record.value,
				check: await checkDnsRecord(record),
			})),
		);
		return context.json({ checks }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/admin/domains/:id/endpoint-check", async (context) => {
		if (!originAllowed(context, config)) return context.json({ error: "Origin is not allowed" }, 403);
		const authorization = await authorizeAdmin(context, config, services);
		if (authorization.response) return authorization.response;
		const domain = await services.domains.findById(context.params.id ?? "");
		if (!domain || !services.endpointMonitor) return context.json({ error: "Domain not found" }, 404);
		if (!domain.verifiedAt) return context.json({ error: "Verify the domain before checking its public addresses" }, 409);
		await services.endpointMonitor.check(domain);
		return context.json({ domain: await domainView(domain, config, services) }, 200, { "Cache-Control": "no-store" });
	});

	app.put("/api/v1/admin/domains/:id/dane/:hostname", async (context) => {
		if (!originAllowed(context, config)) return context.json({ error: "Origin is not allowed" }, 403);
		if (!jsonRequest(context)) return context.json({ error: "Content-Type must be application/json" }, 415);
		const authorization = await authorizeAdmin(context, config, services);
		if (authorization.response) return authorization.response;
		const domain = await services.domains.findById(context.params.id ?? "");
		if (!domain || !services.daneSetup) return context.json({ error: "Domain not found" }, 404);
		const edgeHosts = services.edgeManager?.hostnames() ?? [];
		const hostname = (context.params.hostname ?? "").toLowerCase();
		const allowed = edgeHosts.length > 0 ? edgeHosts : [domainMailHost(domain, config.mailHostname)];
		if (!allowed.includes(hostname)) return context.json({ error: "MX host is not configured" }, 400);
		const body = exactRecord(await requestBody(context), ["enabled"]);
		if (!body || typeof body.enabled !== "boolean") return context.json({ error: "Request body is invalid" }, 400);
		await services.daneSetup.hosts.set(hostname, body.enabled);
		return context.json({ domain: await domainView(domain, config, services) }, 200, { "Cache-Control": "no-store" });
	});

	app.get("/api/v1/admin/domains/:id/dane", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);
		if (authorization.response) return authorization.response;
		const domain = await services.domains.findById(context.params.id ?? "");
		if (!domain || !services.daneSetup) return context.json({ error: "Domain not found" }, 404);
		const edgeHosts = services.edgeManager?.hostnames() ?? [];
		const mxHosts = edgeHosts.length > 0 ? edgeHosts : [domainMailHost(domain, config.mailHostname)];
		return context.json({ dane: await services.daneSetup.view(domain.name, mxHosts, edgeHosts.length > 0) }, 200, { "Cache-Control": "no-store" });
	});

	app.get("/api/v1/admin/invitations", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json(
			{
				invitations: await services.invitations.list(),
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.delete("/api/v1/admin/invitations/:id", async (context) => {
		const authorization = await authorizedMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		if (!(await services.invitations.revoke(context.params.id ?? ""))) {
			return context.json({ error: "Unused invitation not found" }, 404);
		}

		return new Response(null, { status: 204 });
	});

	app.get("/api/v1/admin/domain-setups", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json({ invitations: await services.domainSetups.list() }, 200, {
			"Cache-Control": "no-store",
		});
	});

	app.post("/api/v1/admin/domain-setups", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["label", "maxAccounts", "storageLimitBytes", "monthlySendLimit", "validDays"]);

		if (
			!body ||
			typeof body.label !== "string" ||
			typeof body.maxAccounts !== "number" ||
			typeof body.storageLimitBytes !== "number" ||
			typeof body.monthlySendLimit !== "number" ||
			!(body.validDays === null || typeof body.validDays === "number")
		) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const invitation = await services.domainSetups.create(
				authorization.administrator.id,
				body.label,
				{
					maxAccounts: body.maxAccounts,
					storageLimitBytes: body.storageLimitBytes,
					monthlySendLimit: body.monthlySendLimit,
				},
				body.validDays,
			);
			return context.json({ invitation }, 201, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.delete("/api/v1/admin/domain-setups/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const revoked = await services.domainSetups.revoke(context.params.id ?? "");

		if (!revoked) {
			return context.json({ error: "Unused domain setup invitation not found" }, 404);
		}

		return context.json({ success: true }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/admin/domains", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["name", "maxAccounts", "storageLimitBytes", "monthlySendLimit"]);

		if (
			!body ||
			typeof body.name !== "string" ||
			typeof body.maxAccounts !== "number" ||
			typeof body.storageLimitBytes !== "number" ||
			typeof body.monthlySendLimit !== "number"
		) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const domain = await services.domains.create(authorization.administrator.id, body.name, {
				maxAccounts: body.maxAccounts,
				storageLimitBytes: body.storageLimitBytes,
				monthlySendLimit: body.monthlySendLimit,
			});
			return context.json({ domain: await domainView(domain, config, services) }, 201, {
				"Cache-Control": "no-store",
			});
		} catch (error) {
			if (error instanceof DomainAlreadyExistsError) {
				return context.json({ error: error.message }, 409);
			}

			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.put("/api/v1/admin/domains/:id/catch-all", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["accountId"]);
		const domain = await services.domains.findById(context.params.id ?? "");

		if (!domain) {
			return context.json({ error: "Domain not found" }, 404);
		}

		if (!services.catchAll || !body || (body.accountId !== null && typeof body.accountId !== "string")) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			await services.catchAll.set(domain.id, body.accountId);
		} catch (error) {
			if (error instanceof MailRoutingError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}

		return context.json({ domain: await domainView(domain, config, services) }, 200, { "Cache-Control": "no-store" });
	});

	const alternativeChange = async (context: Context, change: (domain: HostedDomain, alternatives: AlternativeDomainRepository) => Promise<Response | null>) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const domain = await services.domains.findById(context.params.id ?? "");

		if (!domain || !services.alternativeDomains) {
			return context.json({ error: "Domain not found" }, 404);
		}

		const failure = await change(domain, services.alternativeDomains);
		return failure ?? context.json({ domain: await domainView(domain, config, services) }, 200, { "Cache-Control": "no-store" });
	};

	app.post("/api/v1/admin/domains/:id/alternatives", (context) =>
		alternativeChange(context, async (domain, alternatives) => {
			if (!jsonRequest(context)) {
				return context.json({ error: "Content-Type must be application/json" }, 415);
			}

			const body = exactRecord(await requestBody(context), ["name"]);

			if (!body || typeof body.name !== "string") {
				return context.json({ error: "Request body is invalid" }, 400);
			}

			try {
				await alternatives.add(domain.id, body.name);
				return null;
			} catch (error) {
				if (error instanceof DomainAlreadyExistsError) {
					return context.json({ error: "This domain is already on the server" }, 409);
				}

				if (error instanceof TypeError || error instanceof AlternativeDomainLimitError) {
					return context.json({ error: error.message }, 400);
				}

				throw error;
			}
		}),
	);

	app.post("/api/v1/admin/domains/:id/alternatives/:name/verify", (context) =>
		alternativeChange(context, async (domain, alternatives) => {
			const alternative = await alternatives.find(domain.id, decodeURIComponent(context.params.name ?? ""));

			if (!alternative) {
				return context.json({ error: "Alternative domain not found" }, 404);
			}

			if (!(await services.domainDns.verifyOwnership(alternative))) {
				return context.json({ error: "The ownership TXT record was not found" }, 422, { "Cache-Control": "no-store" });
			}

			await alternatives.markVerified(domain.id, alternative.name);
			return null;
		}),
	);

	app.delete("/api/v1/admin/domains/:id/alternatives/:name", (context) =>
		alternativeChange(context, async (domain, alternatives) =>
			(await alternatives.remove(domain.id, decodeURIComponent(context.params.name ?? "")))
				? null
				: context.json({ error: "Alternative domain not found" }, 404),
		),
	);

	app.put("/api/v1/admin/domains/:id/mta-sts", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["mode"]);
		const domain = await services.domains.findById(context.params.id ?? "");

		if (!domain) {
			return context.json({ error: "Domain not found" }, 404);
		}

		if (!services.mtaStsSettings || !body || (body.mode !== "automatic" && body.mode !== "testing" && body.mode !== "enforce" && body.mode !== "none")) {
			return context.json({ error: "Mode must be automatic, testing, enforce or none" }, 400);
		}

		await services.mtaStsSettings.setMode(domain.id, body.mode);
		return context.json({ domain: await domainView(domain, config, services) }, 200, { "Cache-Control": "no-store" });
	});

	app.put("/api/v1/admin/domains/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["maxAccounts", "storageLimitBytes", "monthlySendLimit"]);

		if (!body || typeof body.maxAccounts !== "number" || typeof body.storageLimitBytes !== "number" || typeof body.monthlySendLimit !== "number") {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const domain = await services.domains.updatePolicy(context.params.id ?? "", {
				maxAccounts: body.maxAccounts,
				storageLimitBytes: body.storageLimitBytes,
				monthlySendLimit: body.monthlySendLimit,
			});

			if (!domain) {
				return context.json({ error: "Domain not found" }, 404);
			}

			return context.json({ domain: await domainView(domain, config, services) }, 200, {
				"Cache-Control": "no-store",
			});
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.get("/api/v1/admin/domain-manager-invitations", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json(
			{
				licenses: await services.domainAccess.listLicenses(),
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	app.get("/api/v1/admin/licenses", async (context) => {
		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		return context.json({ licenses: await services.licenses.list() }, 200, {
			"Cache-Control": "no-store",
		});
	});

	app.post("/api/v1/admin/licenses", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["kind", "storageMegabytes", "durationDays", "sendCredits", "quantity", "label"]);

		if (
			!body ||
			(body.kind !== "storage" && body.kind !== "send") ||
			!(body.storageMegabytes === null || typeof body.storageMegabytes === "number") ||
			!(body.durationDays === null || typeof body.durationDays === "number") ||
			!(body.sendCredits === null || typeof body.sendCredits === "number") ||
			typeof body.quantity !== "number" ||
			typeof body.label !== "string"
		) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const licenses = await services.licenses.createBatch(authorization.administrator.id, {
				kind: body.kind,
				storageMegabytes: body.storageMegabytes,
				durationDays: body.durationDays,
				sendCredits: body.sendCredits,
				quantity: body.quantity,
				label: body.label,
			});
			return context.json({ licenses }, 201, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.delete("/api/v1/admin/licenses/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const revoked = await services.licenses.revoke(context.params.id ?? "");

		if (!revoked) {
			return context.json({ error: "Unused license key not found" }, 404);
		}

		return context.json({ success: true }, 200, { "Cache-Control": "no-store" });
	});

	app.post("/api/v1/admin/domains/:id/manager-invitations", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		if (!jsonRequest(context)) {
			return context.json({ error: "Content-Type must be application/json" }, 415);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const body = exactRecord(await requestBody(context), ["label", "validDays"]);

		if (!body || typeof body.label !== "string" || !(body.validDays === null || typeof body.validDays === "number")) {
			return context.json({ error: "Request body is invalid" }, 400);
		}

		try {
			const license = await services.domainAccess.createLicense(authorization.administrator.id, context.params.id ?? "", body.label, body.validDays);
			return context.json({ license }, 201, { "Cache-Control": "no-store" });
		} catch (error) {
			if (error instanceof TypeError) {
				return context.json({ error: error.message }, 400);
			}

			throw error;
		}
	});

	app.delete("/api/v1/admin/domain-manager-invitations/:id", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const revoked = await services.domainAccess.revokeLicense(context.params.id ?? "");

		if (!revoked) {
			return context.json({ error: "Unused license key not found" }, 404);
		}

		return context.json({ success: true }, 200, { "Cache-Control": "no-store" });
	});

	app.delete("/api/v1/admin/domains/:id", async (context) => {
		const authorization = await authorizedMutation(context, false);

		if (authorization.response) {
			return authorization.response;
		}

		try {
			if (!(await services.domains.remove(context.params.id ?? ""))) {
				return context.json({ error: "Domain not found" }, 404);
			}

			return new Response(null, { status: 204 });
		} catch (error) {
			if (error instanceof DomainNotEmptyError) {
				return context.json({ error: error.message }, 409);
			}

			throw error;
		}
	});

	app.post("/api/v1/admin/domains/:id/verify", async (context) => {
		if (!originAllowed(context, config)) {
			return context.json({ error: "Origin is not allowed" }, 403);
		}

		const authorization = await authorizeAdmin(context, config, services);

		if (authorization.response) {
			return authorization.response;
		}

		const domain = await services.domains.findById(context.params.id ?? "");

		if (!domain) {
			return context.json({ error: "Domain not found" }, 404);
		}

		if (!(await services.domainDns.verifyOwnership(domain))) {
			return context.json(
				{
					error: "The ownership TXT record was not found",
				},
				422,
				{ "Cache-Control": "no-store" },
			);
		}

		const verified = await services.domains.markVerified(domain.id);

		if (!verified) {
			return context.json({ error: "Domain not found" }, 404);
		}

		return context.json(
			{
				domain: await domainView(verified, config, services),
			},
			200,
			{ "Cache-Control": "no-store" },
		);
	});

	if (services.edges && services.edgeManager) {
		registerEdgeRoutes(app, {
			authorize: (context) => authorizeAdmin(context, config, services),
			authorizeMutation: authorizedMutation,
			edges: services.edges,
			manager: services.edgeManager,
			outboundMailAvailable: config.outboundMailAvailable ?? false,
		});
	}

	registerClusterRoutes(app, {
		authorize: (context) => authorizeAdmin(context, config, services),
		authorizeMutation: authorizedMutation,
		confirm: async (context, administratorId, password, code) => {
			const withCode = await services.administratorTwoFactor.enabled(administratorId);

			if (typeof password !== "string" || (withCode && typeof code !== "string")) {
				return context.json({ error: "Request body is invalid" }, 400);
			}

			if (!(await services.administrators.checkPassword(administratorId, password))) {
				return context.json({ error: "Password is incorrect" }, 401);
			}

			if (withCode) {
				const check = await services.administratorTwoFactor.verify(administratorId, code as string);

				if (check !== "accepted") {
					return twoFactorFailure(context, check);
				}
			}

			return null;
		},
		audit: async (context, actor, action) => {
			await services.securityLog?.audit({ actorKind: "administrator", actor, action, address: getClientIp(context) ?? "" });
		},
		restart: services.restart,
		cluster: services.cluster,
		setup: services.clusterSetup,
	});

	if (services.outboundRelay) {
		registerRelayRoutes(app, {
			authorize: (context) => authorizeAdmin(context, config, services),
			authorizeMutation: authorizedMutation,
			relay: services.outboundRelay,
			outboundMailAvailable: config.outboundMailAvailable ?? false,
		});
	}

	if (services.mailApps) {
		registerMailAppsRoutes(app, {
			authorize: (context) => authorizeAdmin(context, config, services),
			authorizeMutation: authorizedMutation,
			mailApps: services.mailApps,
			ownCertificateExpiresAt: services.ownCertificateExpiresAt ?? (() => null),
		});
	}

	registerWebCertificateRoutes(app, {
		authorize: (context) => authorizeAdmin(context, config, services),
		authorizeMutation: authorizedMutation,
		webCertificates: services.webCertificates,
	});

	if (services.spamSettings) {
		registerSpamRoutes(app, {
			authorize: (context) => authorizeAdmin(context, config, services),
			authorizeMutation: authorizedMutation,
			settings: services.spamSettings,
			filterConnected: services.spamFilterConnected ?? false,
		});
	}

	if (services.passkeys) {
		const gate = (authorization: AdminAuthorization) =>
			authorization.response ? { response: authorization.response } : { owner: authorization.administrator };

		registerPasskeyRoutes<Administrator>(app, {
			prefix: "/api/v1/admin/passkeys",
			kind: "administrator",
			passkeys: services.passkeys,
			signedIn: async (context) => gate(await authorizeAdmin(context, config, services)),
			signedInMutation: async (context, json) => gate(await authorizedMutation(context, json)),
			ownerOf: (administrator) => ({ kind: "administrator", id: administrator.id }),
			names: (administrator) => ({ name: administrator.email, displayName: `${administrator.email} (console)` }),
			confirmIdentity: async (context, administrator) =>
				confirmIdentity(context, administrator.id, (await services.administratorTwoFactor.enabled(administrator.id)) ? ["password", "code"] : ["password"]),
			preflight: (context) => {
				if (!originAllowed(context, config)) {
					return context.json({ error: "Origin is not allowed" }, 403);
				}

				return jsonRequest(context) ? null : context.json({ error: "Content-Type must be application/json" }, 415);
			},
			resolve: async (passkey) => (passkey.owner.kind === "administrator" ? await services.administrators.findById(passkey.owner.id) : null),
			completeSignIn: async (context, administrator) => {
				const session = await services.administratorSessions.create(administrator.id);
				await services.securityLog?.audit({
					actorKind: "administrator",
					actor: administrator.email,
					action: "Signed in with a passkey",
					address: getClientIp(context) ?? "",
				});
				return context.json({ administrator, sessionExpiresAt: session.expiresAt }, 200, {
					"Cache-Control": "no-store",
					"Set-Cookie": sessionCookie(session.token, config),
				});
			},
			failedSignIn: async (context, administrator) => {
				services.securityLog?.adminFailure(getClientIp(context));
				await services.securityLog?.audit({
					actorKind: "administrator",
					actor: administrator.email,
					action: "Used a passkey that could not be verified",
					address: getClientIp(context) ?? "",
				});
			},
		});
	}

	if (services.sso) {
		const sso = services.sso;
		const sessionOnly = async (authorization: AdminAuthorization, context: Context) => {
			if (authorization.response) {
				return { response: authorization.response };
			}

			return authorization.token
				? { response: context.json({ error: "Single sign-on can only be managed in the console" }, 403) }
				: { owner: authorization.administrator };
		};
		const audit = async (administrator: { email: string }, action: string, context: Context) =>
			services.securityLog?.audit({ actorKind: "administrator", actor: administrator.email, action, address: getClientIp(context) ?? "" });

		registerSsoAdminRoutes(app, {
			authorize: async (context) => {
				const authorization = await authorizeAdmin(context, config, services);
				const gated = await sessionOnly(authorization, context);
				return gated.response ? { response: gated.response } : authorization;
			},
			authorizeMutation: async (context, json) => {
				const authorization = await authorizedMutation(context, json);
				const gated = await sessionOnly(authorization, context);
				return gated.response ? { response: gated.response } : authorization;
			},
			sso,
		});

		registerSsoOwnerRoutes<Administrator>(app, {
			prefix: "/api/v1/admin/sso",
			kind: "administrator",
			sso,
			cookie: config,
			signedIn: async (context) => sessionOnly(await authorizeAdmin(context, config, services), context),
			signedInMutation: async (context, json) => sessionOnly(await authorizedMutation(context, json), context),
			preflight: (context) => {
				if (!originAllowed(context, config)) {
					return context.json({ error: "Origin is not allowed" }, 403);
				}

				return jsonRequest(context) ? null : context.json({ error: "Content-Type must be application/json" }, 415);
			},
			ownerId: (administrator) => administrator.id,
			email: (administrator) => administrator.email,
			resolve: (administratorId) => services.administrators.findById(administratorId),
			verifyIdentity: async (context, administrator, password, code) => {
				if (typeof password !== "string" || !(await services.administrators.checkPassword(administrator.id, password))) {
					return context.json({ error: "Password is incorrect" }, 401);
				}

				if (await services.administratorTwoFactor.enabled(administrator.id)) {
					if (typeof code !== "string" || !code.trim()) {
						return context.json({ error: "Enter the code from your authenticator app", twoFactorRequired: true }, 401);
					}

					const check = await services.administratorTwoFactor.verify(administrator.id, code);
					return check === "accepted" ? null : twoFactorFailure(context, check);
				}

				return null;
			},
			twoFactor: async (context, administrator, code) => {
				if (!(await services.administratorTwoFactor.enabled(administrator.id))) {
					return null;
				}

				if (typeof code !== "string" || !code.trim()) {
					return context.json({ error: "Enter the code from your authenticator app", twoFactorRequired: true }, 401);
				}

				const check = await services.administratorTwoFactor.verify(administrator.id, code);

				if (check !== "accepted") {
					await audit(administrator, "Entered a wrong two-factor code", context);
					return twoFactorFailure(context, check);
				}

				return null;
			},
			completeSignIn: async (context, administrator, provider, after) => {
				const session = await services.administratorSessions.create(administrator.id);
				await after(session);
				await audit(administrator, `Signed in with ${provider}`, context);
				return context.json({ administrator, sessionExpiresAt: session.expiresAt }, 200, {
					"Cache-Control": "no-store",
					"Set-Cookie": sessionCookie(session.token, config),
				});
			},
			sessionHash: sessionTokenHash,
			linked: (context, administrator, provider) => audit(administrator, `Linked a ${provider} sign-in`, context),
		});
	}

	if (services.serverAlerts) {
		const outboundQueue = services.outboundQueue;
		const blocklists = services.blocklists;
		const edgeServers = services.edges;
		const edgeManager = services.edgeManager;
		const tracking = services.deliveryTracking;
		registerAdminWebhookRoutes(app, {
			authorize: (context) => authorizeAdmin(context, config, services),
			authorizeMutation: authorizedMutation,
			webhooks: services.serverAlerts.webhooks,
		});
		services.serverAlerts.add(
			serverAlertSources({
				mailboxes: async () => services.admin.listMailboxes(await limitDefaults()),
				...(outboundQueue && { queue: async () => (await outboundQueue.queue("", 1)).summary }),
				...(blocklists && { blocklists: () => blocklists.report() }),
				...(tracking && {
					reputation: async () => {
						const senders = await tracking.senders();

						if (senders.length === 0) {
							return [];
						}

						const emails = new Map((await services.admin.listMailboxes(await limitDefaults())).map((mailbox) => [mailbox.id, mailbox.email]));
						const result: MailboxReputation[] = [];

						for (const mailboxId of senders) {
							const email = emails.get(mailboxId);

							if (email) {
								result.push({ mailboxId, email, reputation: await tracking.reputation(mailboxId) });
							}
						}

						return result;
					},
				}),
				certificates: () => {
					const automatic = services.mailApps?.certificateStatus();
					const own = services.ownCertificateExpiresAt?.() ?? null;
					return [
						...(automatic
							? [
									{
										hostname: automatic.hostname,
										kind: "automatic" as const,
										notAfter: automatic.notAfter,
										failed: automatic.state === "failed",
										error: automatic.error,
									},
								]
							: []),
						...(own ? [{ hostname: config.mailHostname ?? "", kind: "own" as const, notAfter: own, failed: false, error: null }] : []),
					];
				},
				...(edgeServers &&
					edgeManager && {
						edges: async () =>
							(await edgeServers.list()).map((edge) => {
								const status = edgeManager.status(edge.id);
								return {
									id: edge.id,
									name: edge.name,
									hostname: edge.hostname,
									online: status.state === "online",
									connectedBefore: Boolean(status.lastSeenAt ?? edgeManager.lastConnectionAt(edge.id)),
									error: status.error,
								};
							}),
					}),
				dns: async () => {
					const problems: DomainDnsProblem[] = [];

					for (const domain of await services.domains.list()) {
						if (!domain.verifiedAt) {
							continue;
						}

						const { dns } = await dnsDetails(domain, config, services);
						const records = dns.records.filter((record) => record.phase !== "extras");
						const checks = await Promise.all(records.map(async (record) => ({ record, check: await checkDnsRecord(record) })));
						problems.push({
							domainId: domain.id,
							domain: domain.name,
							records: checks
								.filter(({ check }) => check.status === "missing" || check.status === "mismatch")
								.map(({ record, check }) => ({ type: record.type, host: record.host, purpose: record.purpose, status: check.status, detail: check.detail })),
						});
					}

					return problems;
				},
			}),
		);
	}

	if (services.adminTokens) {
		registerAdminTokenRoutes(app, {
			authorize: (context) => authorizeAdmin(context, config, services),
			authorizeMutation: authorizedMutation,
			tokens: services.adminTokens,
			confirmIdentity: async (administratorId, password, code) => {
				if (!(await services.administrators.checkPassword(administratorId, password))) {
					return { status: 401, error: "Password is incorrect" };
				}

				if (!(await services.administratorTwoFactor.enabled(administratorId))) {
					return null;
				}

				if (typeof code !== "string" || code.trim() === "") {
					return { status: 401, error: "Enter the code from your authenticator app", twoFactorRequired: true };
				}

				const check = await services.administratorTwoFactor.verify(administratorId, code);
				return check === "accepted"
					? null
					: check === "locked"
						? { status: 429, error: "Too many incorrect codes, try again in 15 minutes", twoFactorRequired: true }
						: { status: 401, error: "The code is incorrect", twoFactorRequired: true };
			},
		});
	}

	if (services.metrics) {
		registerMetricsAdminRoutes(app, {
			authorize: (context) => authorizeAdmin(context, config, services),
			authorizeMutation: authorizedMutation,
			metrics: services.metrics,
		});
	}
}
