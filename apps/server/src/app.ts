import { Web } from "@rabbit-company/web";
import { cors } from "@rabbit-company/web-middleware/cors";
import { logger } from "@rabbit-company/web-middleware/logger";
import { rateLimit } from "@rabbit-company/web-middleware/rate-limit";
import { bodyLimit } from "@rabbit-company/web-middleware/body-limit";
import { getClientIp } from "@rabbit-company/web-middleware/ip-extract";
import { JMAP_PATHS, registerJmapRoutes, type JmapRouteOptions } from "./routes/jmap.ts";
import type { ServerConfig } from "./config.ts";
import { DEVICE_HEADER, NATIVE_APP_ORIGINS, registerAuthRoutes, SESSION_MODE_HEADER, SESSION_SLOT_HEADER, type AuthServices } from "./routes/auth.ts";
import { registerAuditTrail } from "./routes/audit.ts";
import { registerVaultObjectRoutes, type VaultSyncServices } from "./routes/vault-objects.ts";
import { registerMailAccountRoutes, type MailAccountServices } from "./routes/mail-accounts.ts";
import { registerUnsubscribeRoutes, type UnsubscribeServices } from "./routes/unsubscribe.ts";
import { registerAdminRoutes, type AdminServices } from "./routes/admin.ts";
import { registerMetricsEndpoint } from "./routes/metrics.ts";
import { registerDomainPortalRoutes, type DomainPortalServices } from "./routes/domains.ts";
import { registerNativeMailRoutes, type NativeMailServices } from "./routes/native-mail.ts";
import { registerAppPasswordRoutes, type AppPasswordServices } from "./routes/app-passwords.ts";
import { registerApiKeyRoutes, type ApiKeyServices } from "./routes/api-keys.ts";
import { registerSendApiRoutes } from "./routes/send-api.ts";
import { registerMailApiRoutes } from "./routes/mail-api.ts";
import { registerClientOpenApiRoute } from "./routes/client-openapi.ts";
import { registerResendApiRoutes, RESEND_PREFIX, resendNotFound } from "./routes/resend-api.ts";
import { registerWebhookRoutes, type WebhookServices } from "./routes/webhooks.ts";
import { registerSuppressionRoutes } from "./routes/suppressions.ts";
import type { SuppressionRepository } from "./database/suppression-repository.ts";
import type { DeliveryTracking } from "./services/delivery-tracking.ts";
import { registerCertificateChallengeRoute } from "./routes/mail-apps.ts";
import { clientAddress } from "./services/client-address.ts";
import { registerVaultKeyRoutes } from "./routes/vault-key.ts";
import { registerMailboxRoutes, type MailboxServices } from "./routes/mailbox.ts";
import { registerReminderRoutes, type ReminderServices } from "./routes/reminders.ts";
import { registerSharedMailboxRoutes } from "./routes/shared-mailboxes.ts";
import { registerMailRoutingRoutes, type MailRoutingServices } from "./routes/mail-routing.ts";
import { registerTransportSecurityRoutes, type TransportSecurityServices } from "./routes/transport-security.ts";
import { registerOpenPgpRoutes, type OpenPgpServices } from "./routes/openpgp.ts";
import { registerSenderIconRoutes, type SenderIconServices } from "./routes/sender-icons.ts";
import { registerImapImportRoutes, type ImapImportServices } from "./routes/imap-import.ts";
import { registerFilterRuleRoutes, type FilterRuleServices } from "./routes/filter-rules.ts";
import { registerCalendarRoutes, type CalendarServices } from "./routes/calendars.ts";
import { registerPushRoutes, type PushServices } from "./routes/push.ts";
import packageJson from "../package.json";
import { registerAliasRoutes } from "./routes/aliases.ts";
import { PROTECTED_CREATE_PATH, registerProtectedMessageRoutes, type ProtectedMessageServices } from "./routes/protected-messages.ts";
import { registerLiveEventRoutes, type LiveEventServices } from "./routes/events.ts";
import { handleCalDav } from "./routes/caldav.ts";
import { handleCardDav } from "./routes/carddav.ts";
import { registerContactRoutes, type ContactServices } from "./routes/contacts.ts";
import { staticSiteResponse } from "./static-site.ts";
import { isTurnstileAction, turnstilePage } from "./services/turnstile.ts";
import { bearerToken } from "./services/admin-tokens.ts";
import { registerOpenApiRoute } from "./routes/openapi.ts";
import { registerSsoPublicRoutes } from "./routes/sso.ts";

type AppConfig = Pick<ServerConfig, "allowedOrigins"> &
	Partial<
		Pick<
			ServerConfig,
			| "sessionCookieSecure"
			| "sessionCookieSameSite"
			| "defaultStorageLimitBytes"
			| "freeMonthlySendLimit"
			| "registrationRequiresInvite"
			| "mailPublicIpv4"
			| "mailPublicIpv6"
			| "smtpEnabled"
			| "smtpOutboundEnabled"
			| "smtpSubmissionEnabled"
			| "smtpSubmissionPort"
			| "smtpSubmissionPublicPort"
			| "smtpSubmissionTlsPort"
			| "smtpSubmissionTlsPublicPort"
			| "smtpHostname"
			| "imapEnabled"
			| "imapPort"
			| "imapPublicPort"
			| "clientDirectory"
			| "adminDirectory"
			| "trustedProxies"
			| "proxyPreset"
			| "https"
			| "credentialRateLimit"
			| "credentialRateWindowSeconds"
		>
	>;

export function createServerApp(
	config: AppConfig,
	services?: AuthServices &
		Partial<
			VaultSyncServices &
				MailAccountServices &
				UnsubscribeServices &
				ContactServices &
				AdminServices &
				DomainPortalServices &
				NativeMailServices &
				AppPasswordServices &
				ApiKeyServices &
				WebhookServices & { deliveryTracking: DeliveryTracking; suppressions: SuppressionRepository } & MailboxServices &
				ReminderServices &
				TransportSecurityServices &
				MailRoutingServices &
				SenderIconServices &
				ImapImportServices &
				FilterRuleServices &
				CalendarServices &
				PushServices &
				LiveEventServices &
				Omit<OpenPgpServices, "domains" | "aliases"> &
				Pick<ProtectedMessageServices, "protectedMessages">
		> & { inboundRateLimited?: () => Readonly<{ ip: number; recipient: number }>; jmap?: Omit<JmapRouteOptions, "authenticator" | "verifier"> },
): Web {
	const app = new Web();
	const submissionTlsPublicPort =
		config.smtpSubmissionEnabled && config.smtpSubmissionTlsPort ? (config.smtpSubmissionTlsPublicPort ?? config.smtpSubmissionTlsPort) : null;
	const mailAppHost = () => services?.mailApps?.host ?? config.smtpHostname ?? "";
	const clientOrigins = [...new Set([...config.allowedOrigins, ...NATIVE_APP_ORIGINS])];

	app.use(
		logger({
			preset: "standard",
			excludePaths: ["/health", "/metrics"],
			logRequestBody: false,
			logResponseBody: false,
			metadata: {
				service: "rabbitmail-server",
			},
		}),
	);
	app.use(
		cors({
			origin: clientOrigins,
			credentials: true,
			allowHeaders: ["Authorization", "Content-Type", "Idempotency-Key", SESSION_MODE_HEADER, SESSION_SLOT_HEADER, DEVICE_HEADER],
			allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
		}),
	);
	app.use(clientAddress(config));

	app.use(
		"/api/*",
		rateLimit({
			windowMs: 60_000,
			max: 3000,
			headers: true,
		}),
	);

	const credentialLimit = rateLimit({
		windowMs: (config.credentialRateWindowSeconds ?? 900) * 1000,
		max: config.credentialRateLimit ?? 10,
		message: "Too many attempts. Please try again later.",
		headers: true,
		endpointGenerator: () => "credentials",
		skip: (context) => ["GET", "HEAD", "OPTIONS"].includes(context.req.method.toUpperCase()),
	});

	for (const path of [
		"/api/v1/auth/login",
		"/api/v1/auth/register",
		"/api/v1/auth/password",
		"/api/v1/auth/account",
		"/api/v1/admin/login",
		"/api/v1/admin/two-factor/*",
		"/api/v1/auth/two-factor/*",
		"/api/v1/admin/credentials",
		"/api/v1/admin/cluster/enable",
		"/api/v1/admin/cluster/disable",
		"/api/v1/admin/cluster/join",
		"/api/v1/auth/passkeys/options",
		"/api/v1/auth/passkeys/sign-in",
		"/api/v1/admin/passkeys/options",
		"/api/v1/admin/passkeys/sign-in",
		"/api/v1/admin/api-tokens",
		"/api/v1/auth/sso/complete",
		"/api/v1/auth/sso/link",
		"/api/v1/admin/sso/complete",
		"/api/v1/admin/sso/link",
	]) {
		app.use(path, credentialLimit);
	}

	app.use(
		"/api/v1/admin/*",
		rateLimit({
			windowMs: 60_000,
			max: 300,
			message: "Too many requests with this API token. Please slow down.",
			headers: true,
			keyGenerator: (context) => new Bun.CryptoHasher("sha256").update(bearerToken(context.req) ?? "").digest("hex"),
			endpointGenerator: () => "admin-token",
			skip: (context) => bearerToken(context.req) === null,
		}),
	);

	for (const path of [
		"/api/v1/auth/passkeys/sign-in/options",
		"/api/v1/admin/passkeys/sign-in/options",
		"/api/v1/auth/sso/start",
		"/api/v1/admin/sso/start",
		"/api/v1/sso/callback",
		"/api/v1/sso/logout/*",
	]) {
		app.use(
			path,
			rateLimit({
				windowMs: 60_000,
				max: 30,
				headers: true,
			}),
		);
	}

	for (const path of ["/api/v1/tls-reports", "/api/v1/mail-rules/forwarding", "/api/v1/mail-rules/forwarding/confirm", "/autodiscover/*", "/Autodiscover/*"]) {
		app.use(
			path,
			rateLimit({
				windowMs: 60_000,
				max: 20,
				headers: true,
			}),
		);
	}
	app.use(
		"/api/v1/protected/*",
		rateLimit({
			windowMs: 60_000,
			max: 30,
			headers: true,
		}),
	);
	for (const path of ["/api/v1/emails", "/api/v1/emails/*", `${RESEND_PREFIX}/*`]) {
		app.use(
			path,
			rateLimit({
				windowMs: 60_000,
				max: 300,
				headers: true,
			}),
		);
	}
	for (const path of ["/api/v1/mail/folders", "/api/v1/mail/messages", "/api/v1/mail/messages/*", "/api/v1/mail/search"]) {
		app.use(
			path,
			rateLimit({
				windowMs: 60_000,
				max: 120,
				headers: true,
			}),
		);
	}
	app.use(
		"/metrics",
		rateLimit({
			windowMs: 60_000,
			max: 60,
			headers: true,
		}),
	);
	app.use(
		"/api/v1/sender-icons",
		rateLimit({
			windowMs: 60_000,
			max: 120,
			headers: true,
		}),
	);
	app.use(
		"/api/*",
		bodyLimit({
			maxSize: "16mb",
			skip: (context) => {
				const path = new URL(context.req.url).pathname;
				return (
					context.req.method === "POST" &&
					(path === "/api/v1/mail/send" ||
						path === "/api/v1/emails" ||
						path === `${RESEND_PREFIX}/emails` ||
						path === `${RESEND_PREFIX}/emails/batch` ||
						path === "/api/v1/mail/drafts" ||
						path === PROTECTED_CREATE_PATH ||
						/^\/api\/v1\/mail-accounts\/[^/]+\/send$/u.test(path))
				);
			},
		}),
	);

	app.options("/api/*", () => new Response(null, { status: 204 }));
	app.options("/api/v1/*", () => new Response(null, { status: 204 }));

	app.get("/health", (context) =>
		context.json({
			status: "ok",
			service: "rabbitmail-server",
			...(services?.inboundRateLimited && { inboundRateLimited: services.inboundRateLimited() }),
		}),
	);

	if (services?.metrics) {
		registerMetricsEndpoint(app, services.metrics);
	}

	app.get("/turnstile", (context) => {
		const turnstile = services?.turnstile;
		const query = new URL(context.req.url).searchParams;
		const action = query.get("action");
		const origin = query.get("origin") ?? "";
		const theme = query.get("theme");
		let allowed = clientOrigins.includes(origin);

		try {
			allowed ||= new URL(origin).host === context.req.headers.get("host") && new URL(origin).origin === origin;
		} catch {
			allowed = false;
		}

		if (!turnstile || !isTurnstileAction(action) || !allowed) {
			return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
		}

		const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("base64");
		const cloudflare = "https://challenges.cloudflare.com";
		return new Response(turnstilePage(turnstile.siteKey, action, origin, theme === "dark" || theme === "light" ? theme : "auto", nonce), {
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
				"Content-Security-Policy": [
					"default-src 'none'",
					`script-src 'nonce-${nonce}' ${cloudflare}`,
					"style-src 'unsafe-inline'",
					`frame-src ${cloudflare}`,
					`connect-src ${cloudflare}`,
					`img-src ${cloudflare}`,
					"base-uri 'none'",
					"form-action 'none'",
					`frame-ancestors ${origin}`,
				].join("; "),
				"X-Content-Type-Options": "nosniff",
				"Referrer-Policy": "strict-origin-when-cross-origin",
			},
		});
	});

	app.get("/api/v1/capabilities", (context) =>
		context.json({
			serverVersion: packageJson.version,
			protocolVersion: 1,
			turnstile: Boolean(services?.turnstile),
			vaultFormatVersion: 1,
			storageEncryption: "X448-MLKEM1024",
			passwordAuthentication: "Argon2id",
			mailProtocols: ["IMAP", "SMTP"],
			calendarProtocols: ["CalDAV"],
			contactProtocols: ["CardDAV"],
			mailSynchronization: "manual-inbox-v1",
			mailSending: "smtp-text-v1",
			nativeInboundSmtp: config.smtpEnabled ?? false,
			nativeOutboundSmtp: config.smtpOutboundEnabled ?? false,
			mailAppSubmission: config.smtpSubmissionEnabled
				? {
						host: mailAppHost(),
						port: config.smtpSubmissionPublicPort ?? config.smtpSubmissionPort ?? 587,
						security: "starttls",
						tlsPort: submissionTlsPublicPort,
					}
				: null,
			mailAppImap: config.imapEnabled
				? {
						host: mailAppHost(),
						port: config.imapPublicPort ?? config.imapPort ?? 993,
						security: "tls",
					}
				: null,
			mailAppJmap: services?.jmap && services.appPasswords ? { url: new URL(services.jmap.publicUrl).origin } : null,
			protectedMessages: Boolean(services?.protectedMessages && services.outboundMail),
		}),
	);

	if (services) {
		if (services.securityLog) {
			registerAuditTrail(app, { ...services, securityLog: services.securityLog });
		}

		if (services.sso) {
			registerSsoPublicRoutes(app, services.sso, {
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			});
		}

		registerAuthRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				registrationRequiresInvite: config.registrationRequiresInvite ?? false,
				defaultStorageLimitBytes: config.defaultStorageLimitBytes ?? 1024 * 1024 * 1024,
				freeMonthlySendLimit: config.freeMonthlySendLimit ?? 100,
			},
			services,
		);

		if (services.vaultObjects && services.encryptedMessages) {
			registerVaultObjectRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{
					...services,
					vaultObjects: services.vaultObjects,
					encryptedMessages: services.encryptedMessages,
				},
			);
		}

		if (services.mailAccounts && services.mailConnections) {
			registerMailAccountRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{
					...services,
					mailAccounts: services.mailAccounts,
					mailConnections: services.mailConnections,
				},
			);
		}

		if (services.contacts) {
			registerContactRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{ ...services, contacts: services.contacts },
			);
		}

		if (services.unsubscriber) {
			registerUnsubscribeRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{ ...services, unsubscriber: services.unsubscriber },
			);
		}

		registerNativeMailRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			},
			services,
		);

		if (services.mailboxStore) {
			registerMailboxRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{ ...services, mailboxStore: services.mailboxStore },
			);
			registerReminderRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				services,
			);
		}

		registerSharedMailboxRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			},
			services,
		);

		if (services.liveEvents) {
			registerLiveEventRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{ ...services, liveEvents: services.liveEvents },
			);
		}

		if (services.pushKeys && services.pushSubscriptions && services.pushNotifier) {
			registerPushRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{ ...services, pushKeys: services.pushKeys, pushSubscriptions: services.pushSubscriptions, pushNotifier: services.pushNotifier },
			);
		}

		if (services.vaultKeys && services.vaultObjects) {
			registerVaultKeyRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{ ...services, vaultKeys: services.vaultKeys, vaultObjects: services.vaultObjects },
			);
		}

		if (services.appPasswords && services.vaultKeys) {
			registerAppPasswordRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{
					...services,
					appPasswords: services.appPasswords,
					vaultKeys: services.vaultKeys,
				},
			);
		}

		if (services.apiKeys) {
			registerApiKeyRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{ ...services, apiKeys: services.apiKeys },
			);
			registerSendApiRoutes(app, { ...services, apiKeys: services.apiKeys });
			registerResendApiRoutes(app, { ...services, apiKeys: services.apiKeys });
			registerClientOpenApiRoute(app, packageJson.version);

			if (services.vaultKeys && services.vaultObjects && services.mailboxStore) {
				registerMailApiRoutes(app, {
					...services,
					apiKeys: services.apiKeys,
					vaultKeys: services.vaultKeys,
					vaultObjects: services.vaultObjects,
					mailboxStore: services.mailboxStore,
				});
			}
		}

		if (services.webhooks) {
			registerWebhookRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{ ...services, webhooks: services.webhooks, ...(services.apiKeys && { apiKeys: services.apiKeys }) },
			);
		}

		if (services.suppressions) {
			registerSuppressionRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
				},
				{
					...services,
					suppressions: services.suppressions,
					...(services.deliveryTracking && { deliveryTracking: services.deliveryTracking }),
					...(services.apiKeys && { apiKeys: services.apiKeys }),
				},
			);
		}

		if (services.domainAccess && services.licenses && services.domains && services.domainDns) {
			registerDomainPortalRoutes(
				app,
				{
					allowedOrigins: clientOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
					...(config.mailPublicIpv4 && { mailPublicIpv4: config.mailPublicIpv4 }),
					...(config.mailPublicIpv6 && { mailPublicIpv6: config.mailPublicIpv6 }),
					...(config.smtpHostname && { mailHostname: config.smtpHostname }),
					...(services.mailApps && { mailAppHost }),
					nativeMailAvailable: Boolean(config.smtpEnabled && config.smtpOutboundEnabled),
					outboundMailAvailable: Boolean(config.smtpOutboundEnabled),
					imapPublicPort: config.imapEnabled ? (config.imapPublicPort ?? config.imapPort ?? 993) : null,
					submissionPublicPort: config.smtpSubmissionEnabled ? (config.smtpSubmissionPublicPort ?? config.smtpSubmissionPort ?? 587) : null,
					submissionTlsPublicPort,
				},
				{
					...services,
					domainAccess: services.domainAccess,
					licenses: services.licenses,
					domains: services.domains,
					domainDns: services.domainDns,
				} as DomainPortalServices,
			);
		}

		if (
			services.admin &&
			services.domains &&
			services.domainDns &&
			services.invitations &&
			services.administrators &&
			services.administratorSessions &&
			services.administratorTwoFactor &&
			services.serverSettings &&
			services.domainAccess &&
			services.licenses &&
			services.domainSetups
		) {
			if (services.adminTokens) {
				registerOpenApiRoute(app, packageJson.version);
			}

			registerAdminRoutes(
				app,
				{
					allowedOrigins: config.allowedOrigins,
					sessionCookieSecure: config.sessionCookieSecure ?? false,
					sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
					defaultStorageLimitBytes: config.defaultStorageLimitBytes ?? 1024 * 1024 * 1024,
					freeMonthlySendLimit: config.freeMonthlySendLimit ?? 100,
					...(config.mailPublicIpv4 && { mailPublicIpv4: config.mailPublicIpv4 }),
					...(config.mailPublicIpv6 && { mailPublicIpv6: config.mailPublicIpv6 }),
					...(config.smtpHostname && { mailHostname: config.smtpHostname }),
					...(services.mailApps && { mailAppHost }),
					nativeMailAvailable: Boolean(config.smtpEnabled && config.smtpOutboundEnabled),
					outboundMailAvailable: Boolean(config.smtpOutboundEnabled),
					imapPublicPort: config.imapEnabled ? (config.imapPublicPort ?? config.imapPort ?? 993) : null,
					submissionPublicPort: config.smtpSubmissionEnabled ? (config.smtpSubmissionPublicPort ?? config.smtpSubmissionPort ?? 587) : null,
					submissionTlsPublicPort,
				},
				{
					...services,
					admin: services.admin,
					domains: services.domains,
					domainDns: services.domainDns,
					invitations: services.invitations,
					administrators: services.administrators,
					administratorSessions: services.administratorSessions,
					administratorTwoFactor: services.administratorTwoFactor,
					serverSettings: services.serverSettings,
					domainAccess: services.domainAccess,
					licenses: services.licenses,
					domainSetups: services.domainSetups,
				},
			);
		}
	}

	if (services?.filterRules) {
		registerFilterRuleRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			},
			{ ...services, filterRules: services.filterRules },
		);
	}

	if (services?.aliases) {
		registerAliasRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			},
			{ ...services, aliases: services.aliases, ...(services.apiKeys && { apiKeys: services.apiKeys }) },
		);
	}

	if (services?.protectedMessages && services.outboundMail) {
		registerProtectedMessageRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			},
			{ ...services, protectedMessages: services.protectedMessages, outboundMail: services.outboundMail },
		);
	}

	if (services?.aliases && services.forwarding && services.autoReplies) {
		registerMailRoutingRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			},
			{ ...services, aliases: services.aliases, forwarding: services.forwarding, autoReplies: services.autoReplies },
		);
	}

	if (services?.imapImports && services.imapImporter && services.sealImportPassword) {
		registerImapImportRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			},
			{ ...services, imapImports: services.imapImports, imapImporter: services.imapImporter, sealImportPassword: services.sealImportPassword },
		);
	}

	if (services?.senderIcons) {
		registerSenderIconRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			},
			{ ...services, senderIcons: services.senderIcons },
		);
	}

	if (services?.calendars) {
		registerCalendarRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			},
			{ ...services, calendars: services.calendars },
		);
	}

	if (services?.mailApps || services?.webCertificates) {
		registerCertificateChallengeRoute(app, services.mailApps, services.webCertificates);
	}

	if (services?.domains && services.mtaStsSettings && services.tlsReports) {
		registerTransportSecurityRoutes(
			app,
			{
				...(config.smtpHostname && { mailHostname: config.smtpHostname }),
				...(services.mailApps && { mailAppHost }),
				imapPublicPort: config.imapEnabled ? (config.imapPublicPort ?? config.imapPort ?? 993) : null,
				submissionPublicPort: config.smtpSubmissionEnabled ? (config.smtpSubmissionPublicPort ?? config.smtpSubmissionPort ?? 587) : null,
				submissionTlsPublicPort,
			},
			{
				domains: services.domains,
				mtaStsSettings: services.mtaStsSettings,
				tlsReports: services.tlsReports,
				...(services.edgeManager && { edgeManager: services.edgeManager }),
			},
		);
	}

	if (services?.openPgpKeys && services.domains) {
		registerOpenPgpRoutes(
			app,
			{
				allowedOrigins: clientOrigins,
				sessionCookieSecure: config.sessionCookieSecure ?? false,
				sessionCookieSameSite: config.sessionCookieSameSite ?? "Lax",
			},
			{ ...services, openPgpKeys: services.openPgpKeys, domains: services.domains },
		);
	}

	if (services?.jmap && services.appPasswords) {
		const appPasswords = services.appPasswords;
		const securityLog = services.securityLog;

		for (const path of JMAP_PATHS) {
			app.use(path, rateLimit({ windowMs: 60_000, max: 1200, headers: true }));
		}

		registerJmapRoutes(app, {
			...services.jmap,
			authenticator: (context) => (securityLog ? securityLog.appPasswords(appPasswords, "jmap", getClientIp(context)) : appPasswords),
			verifier: appPasswords,
		});
	}

	app.onNotFound(async (context) => {
		if (new URL(context.req.url).pathname.startsWith(`${RESEND_PREFIX}/`)) {
			return resendNotFound();
		}

		if (services?.calendars && services.appPasswords) {
			const caldav = await handleCalDav(
				context.req,
				services.calendars,
				services.securityLog ? services.securityLog.appPasswords(services.appPasswords, "caldav", getClientIp(context)) : services.appPasswords,
				config.sessionCookieSecure ?? false,
			);
			if (caldav) return caldav;
		}
		if (services?.contacts && services.appPasswords) {
			const carddav = await handleCardDav(
				context.req,
				services.contacts,
				services.securityLog ? services.securityLog.appPasswords(services.appPasswords, "carddav", getClientIp(context)) : services.appPasswords,
				config.sessionCookieSecure ?? false,
			);
			if (carddav) return carddav;
		}
		const page = await staticSiteResponse(
			{
				...(config.clientDirectory && { clientDirectory: config.clientDirectory }),
				...(config.adminDirectory && { adminDirectory: config.adminDirectory }),
			},
			context.req,
		);
		return page ?? context.json({ error: "Not found" }, 404);
	});
	app.onError((error, context) => {
		console.error(error);
		return context.json({ error: "Internal server error" }, 500);
	});

	return app;
}
