import { S3BlobStore } from "@rabbitmail/storage";
import { AlternativeDomainRepository } from "./database/alternative-domain-repository.ts";
import { OpenPgpKeyRepository } from "./database/openpgp-key-repository.ts";
import { AliasRepository, AutoReplyRepository, CatchAllRepository, ForwardingRepository } from "./database/mail-routing-repository.ts";
import { MailRules } from "./services/mail-rules.ts";
import { DatabaseMtaStsPolicyStore, MtaStsSettingsRepository, TlsReportRepository } from "./database/transport-security-repository.ts";
import { EdgeRepository } from "./database/edge-repository.ts";
import { EdgeManager } from "./services/edge-manager.ts";
import { EdgeRoutedTransport } from "./mail/edge-routed-transport.ts";
import { RelayRepository } from "./database/relay-repository.ts";
import { OutboundRelay } from "./services/outbound-relay.ts";
import { LocalInbound } from "./mail/local-inbound.ts";
import { MailAnalyzer } from "./mail/mail-analyzer.ts";
import { SpamSettingsRepository } from "./database/spam-settings-repository.ts";
import { createServerApp } from "./app.ts";
import { clusterEnabled, loadServerConfig } from "./config.ts";
import { ClusterRuntime } from "./cluster/runtime.ts";
import { ClusterSetup, leaveCluster } from "./cluster/setup.ts";
import { RESTART_EXIT_CODE, SUPERVISED_VARIABLE, supervise } from "./cluster/supervisor.ts";
import { createDatabase, initializeDatabase } from "./database/database.ts";
import { AccountRepository } from "./database/account-repository.ts";
import { SessionRepository } from "./database/session-repository.ts";
import { VaultObjectRepository } from "./database/vault-object-repository.ts";
import { EncryptedMessageStore } from "./services/encrypted-message-store.ts";
import { createBlobStore } from "./storage/create-store.ts";
import { CredentialCipher, loadOrCreateCredentialKey } from "./auth/credential-cipher.ts";
import { MailAccountRepository } from "./database/mail-account-repository.ts";
import { MailConnectionTester } from "./mail/connection-tester.ts";
import { OneClickUnsubscriber } from "./mail/unsubscribe.ts";
import { ContactRepository } from "./database/contact-repository.ts";
import { LabelRepository } from "./database/label-repository.ts";
import { MailAccountMessageRepository } from "./database/mail-account-message-repository.ts";
import { RemoteChangeScheduler } from "./services/remote-change-scheduler.ts";
import { MailSyncStateRepository } from "./database/mail-sync-state-repository.ts";
import { ImapMailSource } from "./mail/imap-source.ts";
import { MailSynchronizer } from "./services/mail-synchronizer.ts";
import { MailAccountAutoSync } from "./services/mail-account-auto-sync.ts";
import { PushKeyRepository, PushSubscriptionRepository } from "./database/push-repository.ts";
import { PushNotifier } from "./services/push-notifier.ts";
import { WebPushSender } from "./services/web-push.ts";
import { LiveEvents, NotifierGroup } from "./services/live-events.ts";
import { isStream } from "./routes/streams.ts";
import { SmtpMailSender } from "./mail/smtp-sender.ts";
import { MAX_OUTGOING_RECIPIENTS } from "./mail/types.ts";
import { DEFAULT_SCHEDULED_MESSAGE_LIMIT, ScheduledMailService } from "./services/scheduled-mail.ts";
import { ProtectedMessages } from "./services/protected-messages.ts";
import { sendNativeMessage } from "./services/native-send.ts";
import { ScheduledMessageRepository } from "./database/scheduled-message-repository.ts";
import { CloudflareTurnstile } from "./services/turnstile.ts";
import { EncryptedSentMessageArchive } from "./services/sent-message-archive.ts";
import { MailUsageRepository } from "./database/mail-usage-repository.ts";
import { AdminRepository } from "./database/admin-repository.ts";
import { MailboxRepository } from "./database/mailbox-repository.ts";
import { DomainRepository } from "./database/domain-repository.ts";
import { SystemDomainDnsVerifier } from "./services/domain-dns.ts";
import { InvitationRepository } from "./database/invitation-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "./database/administrator-repository.ts";
import { ServerSettingsRepository } from "./database/server-settings-repository.ts";
import { DaneHostRepository } from "./database/dane-host-repository.ts";
import { DaneSetup } from "./services/dane-setup.ts";
import { DomainAccessRepository } from "./database/domain-access-repository.ts";
import { LicenseRepository } from "./database/license-repository.ts";
import { DomainSetupRepository } from "./database/domain-setup-repository.ts";
import { QuotaService } from "./services/quota-service.ts";
import { HostedMailboxRepository } from "./database/hosted-mailbox-repository.ts";
import { EncryptedInboundMailDelivery } from "./services/inbound-mail-delivery.ts";
import { probeMxCertificate, startSmtpListener, type SmtpTlsMaterial } from "@rabbitmail/smtp";
import { MxCertificateStatus } from "./services/mx-certificates.ts";
import { PublicEndpointMonitor, systemEndpointProbe } from "./services/public-endpoints.ts";
import { PublicEndpointRepository } from "./database/public-endpoint-repository.ts";
import { domainMailHost } from "./services/domain-dns.ts";
import { mailExchangeHosts } from "./services/transport-security.ts";
import { SecretCipher } from "./auth/secret-cipher.ts";
import { AccountTwoFactorRepository, AdministratorTwoFactorRepository } from "./database/two-factor-repository.ts";
import { RspamdMailFilter } from "./mail/mail-filter.ts";
import { addressMatcher } from "@rabbitmail/smtp";
import { VaultKeyRepository } from "./database/vault-key-repository.ts";
import { AppPasswordRepository } from "./database/app-password-repository.ts";
import { ApiKeyRepository } from "./database/api-key-repository.ts";
import { DeliveryTrackingRepository } from "./database/delivery-tracking-repository.ts";
import { SendClaimRepository } from "./database/send-claim-repository.ts";
import { SuppressionRepository } from "./database/suppression-repository.ts";
import { WebhookRepository } from "./database/webhook-repository.ts";
import { DeliveryTracking } from "./services/delivery-tracking.ts";
import { MailReportReader } from "./services/mail-reports.ts";
import { ReceivedMailWebhooks } from "./services/received-mail-webhooks.ts";
import { WebhookService } from "./services/webhooks.ts";
import { DmarcReportRepository } from "./database/dmarc-report-repository.ts";
import { DmarcReportCollector } from "./services/dmarc-reports.ts";
import { MailSubmissionService } from "./services/mail-submission.ts";
import { StandardMailboxAccess, startImapListener } from "./imap/listener.ts";
import { ImapMailboxStore } from "./imap/mailbox-store.ts";
import { JmapUploads } from "./jmap/blobs.ts";
import { JmapEngine } from "./jmap/core.ts";
import { JmapNotifier } from "./jmap/push.ts";
import { JmapSubmissionRepository } from "./jmap/submission-repository.ts";
import { AccountRemoval } from "./services/account-removal.ts";
import { DkimKeyRepository } from "./database/dkim-key-repository.ts";
import { OutboundQueueRepository } from "./database/outbound-queue-repository.ts";
import {
	DaneResolver,
	DnsClient,
	InboundRateLimiter,
	MemoryBudget,
	MtaStsResolver,
	SmtpOutboundTransport,
	createDaneRotation,
	smtpTlsaDigest,
} from "@rabbitmail/smtp";
import { OutboundMailService } from "./services/outbound-mail.ts";
import { AutocryptHeaders } from "./services/autocrypt.ts";
import { ReminderService } from "./services/reminders.ts";
import { CalendarAlertService } from "./services/calendar-alerts.ts";
import { SharedMailboxRepository } from "./database/shared-mailbox-repository.ts";
import { sharedMailboxNotifier, SharedMailboxService } from "./services/shared-mailboxes.ts";
import { SecurityLog } from "./services/security-log.ts";
import { MailTrace } from "./services/mail-trace.ts";
import { ADMIN_WEBHOOK_TABLES, adminWebhookGroup, ServerAlertMonitor } from "./services/server-alerts.ts";
import { ServerAlertRepository } from "./database/server-alert-repository.ts";
import { BlocklistMonitor } from "./services/blocklists.ts";
import { MailTraceRepository } from "./database/mail-trace-repository.ts";
import { SecurityLogRepository } from "./database/security-log-repository.ts";
import { ReminderRepository } from "./database/reminder-repository.ts";
import { SignatureRepository } from "./database/signature-repository.ts";
import { SenderIconService } from "./mail/sender-icons.ts";
import { ImapImportRepository } from "./database/imap-import-repository.ts";
import { connectImap, ImapImporter } from "./services/imap-importer.ts";
import { SenderRewriter } from "./mail/srs.ts";
import { SrsBounceRelay } from "./services/srs-bounce-relay.ts";
import { MailSearch } from "./services/mail-search.ts";
import { FilterRuleRepository } from "./database/filter-rule-repository.ts";
import { FilterRuleFiler } from "./services/filter-rules.ts";
import { CalendarRepository } from "./database/calendar-repository.ts";
import { certificateInfo } from "@rabbitmail/acme";
import type { MailAppService } from "@rabbitmail/edge-link";
import { CertificateRepository } from "./database/certificate-repository.ts";
import { MailApps, publicHostname } from "./services/mail-apps.ts";
import { WebCertificates } from "./services/web-certificates.ts";
import { WebListener } from "./services/web-listener.ts";
import { MetricsService } from "./services/metrics.ts";
import { ServerStats } from "./services/server-stats.ts";
import { ServerStatsRepository } from "./database/server-stats-repository.ts";
import { MetricsSettingsRepository } from "./database/metrics-settings-repository.ts";
import { PasskeyRepository } from "./database/passkey-repository.ts";
import { AdminTokenService } from "./services/admin-tokens.ts";
import { AdminTokenRepository } from "./database/admin-token-repository.ts";
import { PasskeyService } from "./services/passkeys.ts";
import { SsoRepository } from "./database/sso-repository.ts";
import { SingleSignOn } from "./services/single-sign-on.ts";
import packageJson from "../package.json";
import { syncExternalCalendar } from "./routes/calendars.ts";

const supervised = Boolean(Bun.env[SUPERVISED_VARIABLE]);

if (clusterEnabled() && !supervised) {
	await supervise([process.execPath, ...process.execArgv, ...process.argv.slice(1)]);
}

const config = loadServerConfig();
const cluster = config.cluster ? await ClusterRuntime.start(config, packageJson.version) : undefined;
const database = cluster ? cluster.database : await createDatabase(config.databaseUrl);
let stopServer = async (_signal: string, code = 0): Promise<void> => {
	await cluster?.stop();
	await database.close({ timeout: 5 }).catch(() => undefined);
	process.exit(code);
};
process.on("SIGTERM", () => void stopServer("SIGTERM"));
process.on("SIGINT", () => void stopServer("SIGINT"));

if (supervised) {
	const supervisor = process.ppid;
	setInterval(() => {
		if (process.ppid !== supervisor) {
			void stopServer("the loss of its supervisor");
		}
	}, 2000).unref();
}

if (cluster) {
	if (!cluster.leading) {
		console.log("RabbitMail keeps a copy of the cluster and passes connections on to the leading server");
	}

	await cluster.untilLeading();
	console.log("RabbitMail leads the cluster and starts its services");
} else {
	await leaveCluster(config);
	await initializeDatabase(database);
}

const restart = supervised ? (reason: string): void => void setTimeout(() => void stopServer(reason, RESTART_EXIT_CODE), 300) : undefined;

const guarded = <T extends object>(value: T): T => (cluster ? cluster.guard(value) : value);
const blobs = cluster?.blobStore ?? createBlobStore(config.storage);

if (blobs instanceof S3BlobStore && config.storage.driver === "s3") {
	try {
		await blobs.check();
		console.log(`RabbitMail stores mail in the S3 bucket ${config.storage.bucket}`);
	} catch (error) {
		console.error(
			`RabbitMail cannot write to the S3 bucket ${config.storage.bucket}: ${error instanceof Error ? error.message : String(error)}. Check S3_ENDPOINT, S3_BUCKET and that the access key can read and write.`,
		);
		process.exit(1);
	}
}
const vaultObjects = new VaultObjectRepository(database);
const openPgpKeys = new OpenPgpKeyRepository(database);
const serverStats = new ServerStats(
	new ServerStatsRepository(database),
	{
		queue: () => new OutboundQueueRepository(database).stats(),
		storage: () => new AdminRepository(database).overview(),
		inboundRejections: () => inboundRateLimit.rejections,
	},
	{ log: (message) => console.warn(message) },
);
const timedBlobs = serverStats.timedBlobs(blobs);
const encryptedMessages = new EncryptedMessageStore(timedBlobs);
const invitations = new InvitationRepository(database);
const administrators = new AdministratorRepository(database);
const serverSettings = new ServerSettingsRepository(database, {
	hourlySendLimit: config.hourlySendLimit,
	maxMessageBytes: config.smtpMaxMessageBytes,
	imapSearchDays: config.imapSearchDays,
	senderIcons: config.senderIconsEnabled,
});
const settingDefaults = {
	defaultStorageLimitBytes: config.defaultStorageLimitBytes,
	freeMonthlySendLimit: config.freeMonthlySendLimit,
	registrationRequiresInvite: config.registrationRequiresInvite,
};
const live = {
	maxMessageBytes: config.smtpMaxMessageBytes,
	imapSearchDays: config.imapSearchDays,
	senderIcons: config.senderIconsEnabled,
	requireOutboundTls: false,
	certificateEmail: undefined as string | undefined,
};
let mailApps: MailApps | undefined;

async function refreshLiveSettings(): Promise<void> {
	const settings = await serverSettings.get(settingDefaults);
	live.maxMessageBytes = settings.maxMessageBytes ?? config.smtpMaxMessageBytes;
	live.imapSearchDays = settings.imapSearchDays ?? config.imapSearchDays;
	live.senderIcons = settings.senderIcons ?? config.senderIconsEnabled;
	live.requireOutboundTls = settings.requireOutboundTls ?? false;
	live.certificateEmail = settings.certificateEmail || undefined;
	await mailApps?.apply(settings);
}

await refreshLiveSettings();
setInterval(() => {
	void refreshLiveSettings().catch(() => undefined);
}, 5000).unref();
const domainAccess = new DomainAccessRepository(database);
const licenses = new LicenseRepository(database);
const domainSetups = new DomainSetupRepository(database);
const quota = new QuotaService(
	database,
	serverSettings,
	{
		defaultStorageLimitBytes: config.defaultStorageLimitBytes,
		freeMonthlySendLimit: config.freeMonthlySendLimit,
		registrationRequiresInvite: config.registrationRequiresInvite,
	},
	{ hourlySendLimit: config.hourlySendLimit },
);
const bootstrappedAdministrator = await administrators.bootstrap();

if (bootstrappedAdministrator) {
	console.log("RabbitMail administrator created");
	console.log(`Email: ${bootstrappedAdministrator.administrator.email}`);
	console.log(`Password: ${bootstrappedAdministrator.password}`);
	console.log("Sign in and change these credentials immediately");
}
const credentialKey = cluster ? cluster.credentialKey : await loadOrCreateCredentialKey(config.credentialKey, config.credentialKeyPath);
const calendars = new CalendarRepository(database, new SecretCipher(credentialKey));
let calendarSyncBusy = false;
setInterval(() => {
	if (calendarSyncBusy) return;
	calendarSyncBusy = true;
	void (async () => {
		try {
			for (const item of await calendars.due(new Date(Date.now() - 10 * 60 * 1000))) {
				await syncExternalCalendar(calendars, item.accountId, item.calendarId).catch((error: unknown) => console.error("Calendar sync failed", error));
			}
		} finally {
			calendarSyncBusy = false;
		}
	})();
}, 60 * 1000).unref();
const senderRewriter = new SenderRewriter(credentialKey);
const appPasswords = new AppPasswordRepository(database);
const apiKeys = new ApiKeyRepository(database);
const webhooks = new WebhookService(new WebhookRepository(database), new SecretCipher(credentialKey), {
	allowPrivateHosts: config.allowPrivateMailServers,
	log: (message) => console.warn(message),
});
const serverAlerts = new ServerAlertMonitor(
	new WebhookService(new WebhookRepository(database, ADMIN_WEBHOOK_TABLES), new SecretCipher(credentialKey), {
		group: adminWebhookGroup,
		allowPrivateHosts: config.allowPrivateMailServers,
		log: (message) => console.warn(message),
	}),
	new ServerAlertRepository(database),
);
const suppressions = new SuppressionRepository(database);
const deliveryTracking = new DeliveryTracking(new DeliveryTrackingRepository(database), webhooks, suppressions);
const dmarcReports = new DmarcReportRepository(database);
const dmarcCollector = new DmarcReportCollector(database, dmarcReports, (message) => console.warn(message));
const mailUsage = new MailUsageRepository(database);
const dkimKeys = new DkimKeyRepository(database, new SecretCipher(credentialKey));
const inboundDelivery = new EncryptedInboundMailDelivery(
	new HostedMailboxRepository(database),
	vaultObjects,
	encryptedMessages,
	quota,
	config.smtpHostname,
	() => live.maxMessageBytes,
	mailUsage,
);
setInterval(
	() => {
		void mailUsage.prune().catch((error: unknown) => {
			console.error("Old mail statistics could not be removed", error);
		});
		void apiKeys.pruneIdempotency().catch((error: unknown) => {
			console.error("Expired idempotency keys could not be removed", error);
		});
		void deliveryTracking.prune().catch((error: unknown) => {
			console.error("Old delivery statuses could not be removed", error);
		});
		void dmarcReports.prune().catch((error: unknown) => {
			console.error("Old DMARC reports could not be removed", error);
		});
	},
	60 * 60 * 1000,
).unref();
const vaultKeys = new VaultKeyRepository(database, new SecretCipher(credentialKey));
const spamSettings = new SpamSettingsRepository(database, new SecretCipher(credentialKey));
const deliverableMailboxes = new HostedMailboxRepository(database);
const mailAnalyzer = new MailAnalyzer({
	settings: () => spamSettings.load(),
	recipientMode: async (email) => {
		const mailbox = await deliverableMailboxes.findDeliverable(email);
		return mailbox ? await vaultKeys.mode(mailbox.id) : null;
	},
});
const inbound = guarded(
	new LocalInbound(
		inboundDelivery,
		config.rspamd
			? new RspamdMailFilter({
					url: config.rspamd.url,
					...(config.rspamd.password && { password: config.rspamd.password }),
					timeoutMs: config.rspamd.timeoutMs,
					onError: config.rspamd.onError,
					serverName: config.smtpHostname,
				})
			: undefined,
		mailAnalyzer,
	),
);
inbound.useReportCollector(dmarcCollector);
inbound.useMailReports(new MailReportReader(deliveryTracking));

const hostedMailboxes = new HostedMailboxRepository(database);
const edges = new EdgeRepository(database, new SecretCipher(credentialKey));
const edgeManager = new EdgeManager(edges, inbound, {
	serverName: config.smtpHostname,
	maxMessageBytes: () => live.maxMessageBytes,
	maxRecipients: config.smtpMaxRecipients,
	addresses: async () => [...(await hostedMailboxes.deliverableAddresses()), ...(await dmarcCollector.addresses())],
});
await edgeManager.start();
const { promise: startup, resolve: listenersReady } = Promise.withResolvers<void>();
const mxCertificates = new MxCertificateStatus(
	(host) =>
		probeMxCertificate(host, {
			heloName: config.smtpHostname,
			port: config.smtpOutboundPort,
			allowPrivateHosts: config.allowPrivateMailServers,
		}),
	{ ready: Promise.race([startup, Bun.sleep(60_000)]) },
);
const mtaStsSettings = new MtaStsSettingsRepository(database, mxCertificates);
const hostedDomains = new DomainRepository(database);
const publicEndpoints = new PublicEndpointRepository(database);
const endpointMonitor = new PublicEndpointMonitor(
	hostedDomains,
	publicEndpoints,
	async (domain) => {
		const hosts = mailExchangeHosts(domainMailHost(domain, config.smtpHostname), edgeManager.hostnames());
		const mode = await mtaStsSettings.mode(domain, hosts);
		return {
			domain: domain.name,
			mailHost: mailApps?.host ?? config.smtpHostname,
			mtaSts: { mode, mx: mode === "none" ? [] : hosts },
			autoconfig: config.imapEnabled || config.smtpSubmissionEnabled,
			openpgpkey: true,
		};
	},
	systemEndpointProbe(config.allowPrivateMailServers),
	{ ready: Promise.race([startup, Bun.sleep(60_000)]).then(() => Bun.sleep(30_000)), log: (message) => console.warn(message) },
);
if (config.daneDns && !config.dnssecResolver) throw new Error("RABBITMAIL_DNSSEC_RESOLVER is required for automatic DANE DNS updates");
const directDaneRotation = config.daneDns && config.dnssecResolver ? createDaneRotation(config.smtpHostname, config.dnssecResolver, config.daneDns) : null;
const certificates = new CertificateRepository(database, new SecretCipher(credentialKey));
const acmeCa = config.acmeCaPath ? await Bun.file(config.acmeCaPath).text() : undefined;
mailApps = new MailApps({
	defaultHost: config.smtpHostname,
	directoryUrl: config.acmeDirectory,
	store: certificates,
	...(directDaneRotation && { daneRotation: directDaneRotation }),
	edges: edgeManager,
	...(acmeCa && { ca: acmeCa }),
	log: (message) => console.log(message),
});
let webListener: WebListener | undefined;
const webCertificates = config.https
	? new WebCertificates({
			hostnames: [config.smtpHostname, new URL(config.publicUrl).hostname].filter(publicHostname),
			domains: async () => (await hostedDomains.list()).filter((domain) => domain.verifiedAt).map((domain) => domain.name),
			store: certificates,
			directoryUrl: config.acmeDirectory,
			email: () => live.certificateEmail,
			...(acmeCa && { ca: acmeCa }),
			changed: () => (cluster ? cluster.refreshWeb() : void webListener?.refresh()),
			log: (message) => console.log(message),
		})
	: undefined;
await refreshLiveSettings();
const outboundRelay = new OutboundRelay(
	new RelayRepository(database, new SecretCipher(credentialKey)),
	new EdgeRoutedTransport(
		new SmtpOutboundTransport({
			heloName: config.smtpHostname,
			port: config.smtpOutboundPort,
			allowPrivateHosts: config.allowPrivateMailServers,
			mtaSts: new MtaStsResolver({ store: new DatabaseMtaStsPolicyStore(database), allowPrivateHosts: config.allowPrivateMailServers }),
			...(config.dnssecResolver && { dane: new DaneResolver(new DnsClient(config.dnssecResolver)) }),
		}),
		edgeManager,
	),
	{ heloName: config.smtpHostname, allowPrivateHosts: config.allowPrivateMailServers },
);
await outboundRelay.start();
const outboundMail = config.smtpOutboundEnabled
	? new OutboundMailService(
			guarded(new OutboundQueueRepository(database)),
			timedBlobs,
			new SecretCipher(credentialKey),
			new HostedMailboxRepository(database),
			dkimKeys,
			outboundRelay,
			inboundDelivery,
			{
				serverName: config.smtpHostname,
				srs: senderRewriter,
				tracking: deliveryTracking,
				autocrypt: new AutocryptHeaders(openPgpKeys),
				requireTls: () => live.requireOutboundTls,
			},
		)
	: undefined;
const accounts = new AccountRepository(database);
accounts.onChange((change) => serverAlerts.mailboxChanged(change));
const aliases = new AliasRepository(database);
const catchAll = new CatchAllRepository(database);
const alternativeDomains = new AlternativeDomainRepository(database);
const forwarding = new ForwardingRepository(database);
const autoReplies = new AutoReplyRepository(database);

if (outboundMail) {
	inboundDelivery.useRules(new MailRules({ forwarding, autoReplies, sender: outboundMail, quota, serverName: config.smtpHostname, srs: senderRewriter }));
	inbound.useBounceRelay(new SrsBounceRelay(senderRewriter, forwarding, outboundMail));
}

const mailboxStore = new ImapMailboxStore(database, vaultObjects, encryptedMessages, quota);
const filterRules = new FilterRuleRepository(database);
inboundDelivery.useFiler(new FilterRuleFiler(filterRules, mailboxStore));
const pushKeys = new PushKeyRepository(database, new SecretCipher(credentialKey));
const pushSubscriptions = new PushSubscriptionRepository(database);
const pushNotifier = new PushNotifier({
	subscriptions: pushSubscriptions,
	sender: new WebPushSender({
		keys: () => pushKeys.keys(),
		subject: `mailto:postmaster@${config.smtpHostname}`,
		allowPrivateHosts: config.allowPrivateMailServers,
	}),
	previewAllowed: async (accountId) => (await vaultKeys.mode(accountId)) === "standard",
});
const liveEvents = new LiveEvents();
const sharedMailboxRepository = new SharedMailboxRepository(database);
const newMailNotifier = new NotifierGroup([sharedMailboxNotifier(sharedMailboxRepository, pushNotifier), liveEvents]);
inboundDelivery.useNotifier(newMailNotifier);
const reminders = new ReminderService({
	repository: new ReminderRepository(database),
	mailbox: mailboxStore,
	accounts,
	notifier: newMailNotifier,
	log: (message) => console.log(message),
});
inboundDelivery.useReplyWatcher(reminders);
inboundDelivery.useReceivedListener(new ReceivedMailWebhooks(webhooks, (accountId) => vaultKeys.mode(accountId)));

const mailTrace = new MailTrace({
	repository: new MailTraceRepository(database),
	settings: () => serverSettings.get(settingDefaults),
	log: (message) => console.log(message),
});
mailTrace.start();

const blocklists = new BlocklistMonitor({
	enabled: config.blocklistChecks,
	spamhausKey: config.spamhausDqsKey,
	sources: async () => {
		const relay = await outboundRelay.view();
		const relayAll = outboundRelay.active && relay.relayForwarded;
		const route = !outboundMail ? "off" : relayAll ? "relay" : edgeManager.sendThroughEdges ? "edges" : "direct";
		const hosts =
			route === "edges"
				? edgeManager.hostnames().map((host) => ({ host, source: `Edge server ${host}` }))
				: [config.mailPublicIpv4, config.mailPublicIpv6, config.smtpHostname === "localhost" ? undefined : config.smtpHostname]
						.filter((host): host is string => Boolean(host))
						.map((host) => ({ host, source: "This server" }));
		return {
			route,
			relayForMailboxes: outboundRelay.active && !relay.relayForwarded,
			hosts,
			domains: (await hostedDomains.list()).filter((domain) => domain.verifiedAt).map((domain) => domain.name),
		};
	},
});
blocklists.start();

const metricsQueue = new OutboundQueueRepository(database);
const metricsAdmin = new AdminRepository(database);
const metrics = new MetricsService(new MetricsSettingsRepository(database), {
	version: packageJson.version,
	queue: () => metricsQueue.stats(),
	edges: {
		list: () => edges.list(),
		status: (id) => edgeManager.status(id),
		lastConnectionAt: (id) => edgeManager.lastConnectionAt(id),
		sendingEdges: () => edgeManager.sendingEdges(),
	},
	blocklists: () => blocklists.report(),
	certificateExpiresAt: () => mailApps?.certificateStatus()?.notAfter ?? (smtpTls ? certificateInfo(smtpTls.cert).notAfter.toISOString() : null),
	storage: () => metricsAdmin.overview(),
	inboundRejections: () => inboundRateLimit.rejections,
});
await metrics.start();

const securityLog = new SecurityLog({
	repository: new SecurityLogRepository(database),
	settings: () => serverSettings.get(settingDefaults),
	accounts,
	serverName: config.smtpHostname,
	onFailure: (protocol) => serverStats.signInFailure(protocol),
	deliver: async (recipient, raw) => {
		const result = await inboundDelivery.deliver({ sender: "", recipients: [recipient], remoteAddress: "127.0.0.1", helo: "security-alert" }, raw);

		if (!result.recipients.some((item) => item.delivered)) {
			throw new Error("The mailbox did not accept the alert");
		}
	},
	log: (message) => console.log(message),
});

const sessions = new SessionRepository(database);
const importCipher = new CredentialCipher(credentialKey);
const imapImports = new ImapImportRepository(database);
const imapImporter = new ImapImporter({
	repository: imapImports,
	store: mailboxStore,
	connect: connectImap(config.allowPrivateMailServers),
	findAccount: (accountId) => accounts.findById(accountId),
	password: async (accountId, importId, secret) => (await importCipher.decrypt(accountId, `import:${importId}`, secret)).imapPassword,
	maxMessageBytes: () => live.maxMessageBytes,
});
await imapImports.resetRunning();
let importsBusy = false;
setInterval(
	() => {
		if (importsBusy) {
			return;
		}

		importsBusy = true;
		void (async () => {
			try {
				for (const accountId of await imapImports.due(new Date(Date.now() - 10 * 60 * 1000))) {
					if (!imapImporter.running(accountId)) {
						await imapImporter.start(accountId).catch((error: unknown) => console.error("Scheduled IMAP import failed", error));
					}
				}
			} finally {
				importsBusy = false;
			}
		})();
	},
	5 * 60 * 1000,
).unref();
const sentMessages = new EncryptedSentMessageArchive(vaultObjects, encryptedMessages, quota);
const mailAccounts = new MailAccountRepository(database, new CredentialCipher(credentialKey));
const mailAccountMessages = new MailAccountMessageRepository(database);
const mailSynchronizer = new MailSynchronizer(
	new ImapMailSource(config.allowPrivateMailServers),
	new MailSyncStateRepository(database),
	vaultObjects,
	encryptedMessages,
	{
		maxMessages: config.mailSyncInitialLimit,
		get maxMessageBytes() {
			return live.maxMessageBytes;
		},
	},
	quota,
	mailAccountMessages,
);
const remoteChanges = new RemoteChangeScheduler({
	accounts: mailAccounts,
	pusher: mailSynchronizer,
	log: (message) => console.log(message),
});
const scheduledMail = new ScheduledMailService({
	repository: new ScheduledMessageRepository(database),
	blobs: timedBlobs,
	cipher: new SecretCipher(credentialKey),
	accounts,
	sending: () => (outboundMail ? { outboundMail, sentMessages, mailUsage, mailQuota: quota, suppressions } : undefined),
	limit: scheduledLimit,
	log: (message) => console.log(message),
});

const protectedMessages =
	outboundMail && config.clientDirectory
		? new ProtectedMessages({
				database,
				blobs,
				publicUrl: config.publicUrl,
				send: (owner, message) => sendNativeMessage(owner, message, { outboundMail, sentMessages, mailUsage, mailQuota: quota }),
				deliver: (envelope, raw) => inboundDelivery.deliver(envelope, raw),
			})
		: undefined;

if (protectedMessages) {
	setInterval(
		() => {
			void protectedMessages.sweep().catch((error: unknown) => console.error("Expired protected message cleanup failed", error));
		},
		15 * 60 * 1000,
	).unref();
}

async function scheduledLimit(): Promise<number> {
	return (await serverSettings.get(settingDefaults)).scheduledMessageLimit ?? DEFAULT_SCHEDULED_MESSAGE_LIMIT;
}

let smtpTls: SmtpTlsMaterial | undefined;
const currentTls = () => mailApps.tls() ?? smtpTls;
const daneSetup = new DaneSetup(
	new DaneHostRepository(database),
	(hostname, edge) => {
		if (edge) return edgeManager.smtpTlsa(hostname);
		const tls = config.smtpEnabled ? currentTls() : null;
		return tls ? smtpTlsaDigest(tls.cert) : null;
	},
	config.dnssecResolver ? new DaneResolver(new DnsClient(config.dnssecResolver)) : null,
	(hostname, edge) => (edge ? edgeManager.daneManaged(hostname) : Boolean(directDaneRotation && mailApps.automatic)),
	(hostname, edge) => (edge ? edgeManager.danePhase(hostname) : (directDaneRotation?.phase ?? "idle")),
	(hostname, edge) => (edge ? edgeManager.daneManaged(hostname) : directDaneRotation !== null),
);
const inboundRateLimit = new InboundRateLimiter({
	messagesPerIpPerMinute: config.smtpMessagesPerIpPerMinute,
	messagesPerRecipientPerMinute: config.smtpMessagesPerRecipientPerMinute,
});
const accountRemoval = new AccountRemoval(accounts, sessions, vaultObjects, encryptedMessages, new OutboundQueueRepository(database), blobs, {
	removeAccount: async (accountId) => {
		await scheduledMail.removeAccount(accountId);
		await protectedMessages?.removeAccount(accountId);
	},
});
const mailboxes = new MailboxRepository(database);
const sharedMailboxes = new SharedMailboxService({
	repository: sharedMailboxRepository,
	accounts,
	mailboxes,
	vaultKeys,
	sessions,
	accountRemoval,
	retentionDays: async () => (await securityLog.settings()).signInHistoryDays,
	log: (message) => console.log(message),
});
scheduledMail.onSent((accountId, scheduledId, messageId) => sharedMailboxes.scheduledSent(accountId, scheduledId, messageId));
const JMAP_HISTORY_DAYS = 14;
const contacts = new ContactRepository(database, (accountId, id, action) => mailboxStore.noteChanges(accountId, [{ kind: "c", id, action }]));
const jmapNotifier = new JmapNotifier();
const calendarAlerts = new CalendarAlertService({
	calendars,
	accounts,
	deliver: async (recipient, raw) =>
		(await inboundDelivery.deliver({ sender: "", recipients: [recipient], remoteAddress: "127.0.0.1", helo: config.smtpHostname, secure: true }, raw))
			.recipients[0]?.delivered === true,
	push: (accountId, notice) => jmapNotifier.alerted(accountId, { ...notice }),
	log: (message) => console.error(message),
});
calendars.onChange(async (accountId, notes) => {
	await mailboxStore.noteChanges(accountId, notes);
	await calendarAlerts.changed(accountId, notes);
});
const jmap = config.jmapEnabled
	? {
			engine: new JmapEngine({
				accounts,
				vaultKeys,
				vaultObjects,
				mailboxStore,
				uploads: new JmapUploads(),
				submissions: new JmapSubmissionRepository(database),
				mailSubmission: outboundMail ? new MailSubmissionService(appPasswords, outboundMail, config.smtpHostname, quota, mailUsage) : undefined,
				aliases,
				autoReplies,
				contacts,
				calendars,
				liveEvents,
				maxMessageBytes: () => live.maxMessageBytes,
				searchWindowDays: () => live.imapSearchDays,
			}),
			notifier: jmapNotifier,
			publicUrl: config.publicUrl,
		}
	: undefined;

if (jmap) {
	mailboxStore.trackChanges((accountId) => jmapNotifier.changed(accountId));
	setInterval(
		() => {
			void mailboxStore
				.pruneChanges(new Date(Date.now() - JMAP_HISTORY_DAYS * 24 * 60 * 60 * 1000))
				.catch((error: unknown) => console.error("JMAP change history could not be trimmed", error));
		},
		6 * 60 * 60 * 1000,
	).unref();
	console.log("RabbitMail JMAP is served at /jmap for standard mailboxes");
} else {
	await mailboxStore.forgetChanges().catch((error: unknown) => console.error("JMAP change history could not be cleared", error));
}

const app = createServerApp(config, {
	...(jmap && { jmap }),
	inboundRateLimited: () => inboundRateLimit.rejections,
	calendars,
	maxMessageBytes: () => live.maxMessageBytes,
	signatures: new SignatureRepository(database),
	edges,
	edgeManager,
	...(cluster ? { cluster } : { clusterSetup: new ClusterSetup(config, database, restart) }),
	...(restart && { restart }),
	outboundRelay,
	daneSetup,
	spamSettings,
	spamFilterConnected: Boolean(config.rspamd),
	accounts,
	accountRemoval,
	sharedMailboxes,
	mailboxStore,
	reminders,
	securityLog,
	mailTrace,
	blocklists,
	serverAlerts,
	mailSearch: new MailSearch(vaultObjects, mailboxStore),
	filterRules,
	sessions,
	invitations,
	administrators,
	administratorSessions: new AdministratorSessionRepository(database),
	administratorTwoFactor: new AdministratorTwoFactorRepository(database, new SecretCipher(credentialKey)),
	accountTwoFactor: new AccountTwoFactorRepository(database, new SecretCipher(credentialKey)),
	mtaStsSettings,
	publicEndpoints,
	endpointMonitor,
	aliases,
	catchAll,
	alternativeDomains,
	forwarding,
	autoReplies,
	tlsReports: new TlsReportRepository(database),
	dmarcReports,
	serverSettings,
	domainAccess,
	licenses,
	domainSetups,
	vaultObjects,
	encryptedMessages,
	storageQuota: quota,
	mailboxStorageUsage: (accountId: string) => quota.storageUsage(accountId),
	mailAccounts,
	mailConnections: new MailConnectionTester(config.allowPrivateMailServers),
	mailSender: new SmtpMailSender(config.allowPrivateMailServers),
	imapImports,
	imapImporter,
	sealImportPassword: (accountId, importId, password) =>
		importCipher.encrypt(accountId, `import:${importId}`, { imapPassword: password, smtpPassword: password }),
	senderIcons: new SenderIconService(),
	openPgpKeys,
	...(config.turnstile && { turnstile: new CloudflareTurnstile(config.turnstile.siteKey, config.turnstile.secretKey) }),
	allowPrivateKeyServers: config.allowPrivateMailServers,
	senderIconsEnabled: () => live.senderIcons,
	mailApps,
	...(webCertificates && { webCertificates }),
	ownCertificateExpiresAt: () => (smtpTls ? certificateInfo(smtpTls.cert).notAfter.toISOString() : null),
	settingsChanged: refreshLiveSettings,
	mailQuota: quota,
	sentMessages,
	sendClaims: new SendClaimRepository(database),
	scheduledMail,
	scheduledLimit,
	...(protectedMessages && { protectedMessages }),
	mailUsage,
	appPasswords,
	apiKeys,
	webhooks,
	deliveryTracking,
	suppressions,
	admin: metricsAdmin,
	metrics,
	serverStats,
	passkeys: new PasskeyService(new PasskeyRepository(database)),
	sso: new SingleSignOn(new SsoRepository(database, new SecretCipher(credentialKey)), { publicUrl: config.publicUrl }),
	adminTokens: new AdminTokenService(new AdminTokenRepository(database), { onFailure: (address) => securityLog.adminFailure(address) }),
	mailboxes,
	domains: hostedDomains,
	domainDns: new SystemDomainDnsVerifier(),
	dkimKeys,
	vaultKeys,
	...(outboundMail && { outboundMail, outboundQueue: outboundMail }),
	mailSynchronizer,
	mailAccountMessages,
	remoteChanges,
	unsubscriber: new OneClickUnsubscriber({ allowPrivateHosts: config.allowPrivateMailServers }),
	contacts,
	labels: new LabelRepository(database),
	pushKeys,
	pushSubscriptions,
	pushNotifier,
	liveEvents,
});

const mailAccountAutoSync = new MailAccountAutoSync({
	accounts: mailAccounts,
	synchronizer: mailSynchronizer,
	owner: async (ownerId) => {
		const owner = await accounts.findById(ownerId);
		return owner ? { enabled: await accounts.isEnabled(ownerId), email: owner.email, vaultRegistration: owner.vaultRegistration } : null;
	},
	notifier: newMailNotifier,
	log: (message) => console.log(message),
});
setInterval(() => {
	void mailAccountAutoSync.runDue().catch((error: unknown) => console.error("Automatic mail account sync failed", error));
}, 60 * 1000).unref();

if (!cluster) {
	const serve = (request: Request, bunServer: ReturnType<typeof Bun.serve>): Response | Promise<Response> => {
		if (isStream(request)) {
			bunServer.timeout(request, 0);
		}

		return app.handleBun(request, bunServer);
	};
	const server = Bun.serve({ hostname: config.host, port: config.port, fetch: serve });
	console.log(`RabbitMail Server listening on http://${server.hostname}:${server.port}`);

	if (config.https) {
		webListener = new WebListener({
			...config.https,
			primary: config.smtpHostname,
			fetch: serve,
			certificates,
			log: (message) => console.log(message),
		});
		await webListener.start();
	}
}

reminders.start();
calendarAlerts.start();
securityLog.start();
await serverStats.start();
sharedMailboxes.start();
webhooks.start();
serverAlerts.webhooks.start();
serverAlerts.start();

if (outboundMail) {
	outboundMail.start();
	scheduledMail.start();
	console.log(`RabbitMail outbound SMTP delivering as ${config.smtpHostname}`);
	console.log(
		config.dnssecResolver
			? `RabbitMail checks DANE through the validating resolver at ${config.dnssecResolver.host}:${config.dnssecResolver.port}`
			: "RabbitMail does not check DANE because RABBITMAIL_DNSSEC_RESOLVER is not set",
	);
}

const listeners: Array<{ stop(closeActiveConnections?: boolean): void }> = [];
const trustedProxy = config.proxyProtocolTrusted.length > 0 ? addressMatcher(config.proxyProtocolTrusted) : undefined;

if (trustedProxy) {
	console.log(`RabbitMail expects the PROXY protocol on mail ports from ${config.proxyProtocolTrusted.join(", ")}`);
}

if (config.smtpTls) {
	const { certPath, keyPath } = config.smtpTls;
	const loadSmtpTls = async () => ({
		cert: await Bun.file(certPath).text(),
		key: await Bun.file(keyPath).text(),
	});
	const refreshSmtpTls = async () => {
		try {
			smtpTls = await loadSmtpTls();
		} catch (error) {
			if (!smtpTls && !mailApps.automatic) {
				console.error(
					"No TLS certificate yet, so mail apps cannot connect. Turn on the automatic certificate under Settings in the administration console, or set TLS_DIRECTORY.",
					error instanceof Error ? error.message : error,
				);
			}
		}
	};
	await refreshSmtpTls();
	setInterval(() => {
		void refreshSmtpTls();
	}, 60 * 1000).unref();
}

const receiveMemory = new MemoryBudget(() => Math.max(config.receiveMemoryBytes, live.maxMessageBytes));

const fromEdgeLink = () => true;
const clusterServices: Record<string, number> = {};

if (config.smtpEnabled) {
	const listener = startSmtpListener(inbound, {
		hostname: cluster ? "127.0.0.1" : config.smtpHost,
		port: cluster ? 0 : config.smtpPort,
		serverName: config.smtpHostname,
		get maxMessageBytes() {
			return live.maxMessageBytes;
		},
		maxRecipients: config.smtpMaxRecipients,
		maxConnections: config.smtpMaxConnections,
		maxConnectionsPerIp: config.smtpMaxConnectionsPerIp,
		rateLimit: inboundRateLimit,
		memory: receiveMemory,
		tls: currentTls,
		...(cluster ? { trustedProxy: fromEdgeLink } : trustedProxy && { trustedProxy }),
	});
	listeners.push(listener);
	clusterServices.smtp = listener.port;
	console.log(
		`RabbitMail inbound SMTP listening on ${config.smtpHost}:${config.smtpPort}` +
			(currentTls() ? " with STARTTLS" : " without TLS") +
			(config.rspamd ? " and rspamd filtering" : " and no spam filtering"),
	);
}

const mailAppPorts: Partial<Record<MailAppService, number>> = {};

if (config.smtpSubmissionEnabled && outboundMail) {
	const submission = new MailSubmissionService(appPasswords, outboundMail, config.smtpHostname, quota, mailUsage);
	submission.useSecurityLog(securityLog);
	const listenForSubmission = (hostname: string, port: number, implicitTls: boolean, proxy?: (address: string) => boolean): number => {
		const listener = startSmtpListener(inbound, {
			hostname,
			port,
			serverName: config.smtpHostname,
			get maxMessageBytes() {
				return live.maxMessageBytes;
			},
			maxRecipients: MAX_OUTGOING_RECIPIENTS,
			maxConnections: config.smtpMaxConnections,
			maxConnectionsPerIp: config.smtpMaxConnectionsPerIp,
			memory: receiveMemory,
			tls: currentTls,
			implicitTls,
			...(proxy && { trustedProxy: proxy }),
			submission: guarded(submission),
		});
		listeners.push(listener);
		return listener.port;
	};

	if (!cluster) {
		listenForSubmission(config.smtpSubmissionHost, config.smtpSubmissionPort, false, trustedProxy);
	}

	console.log(`RabbitMail mail app submission listening on ${config.smtpSubmissionHost}:${config.smtpSubmissionPort}`);

	if (config.smtpSubmissionTlsPort !== null) {
		if (!cluster) {
			listenForSubmission(config.smtpSubmissionHost, config.smtpSubmissionTlsPort, true, trustedProxy);
		}

		console.log(`RabbitMail mail app submission with TLS listening on ${config.smtpSubmissionHost}:${config.smtpSubmissionTlsPort}`);
	}

	mailAppPorts.submission = listenForSubmission("127.0.0.1", 0, false, fromEdgeLink);
	mailAppPorts.submissions = listenForSubmission("127.0.0.1", 0, true, fromEdgeLink);
	clusterServices.submission = mailAppPorts.submission;
	clusterServices.submissions = mailAppPorts.submissions;
}

if (config.imapEnabled) {
	const access = new StandardMailboxAccess(appPasswords, vaultKeys, accounts, securityLog);
	const listenForImap = async (hostname: string, port: number, proxy?: (address: string) => boolean): Promise<number> => {
		const listener = await startImapListener(access, guarded(mailboxStore), {
			hostname,
			port,
			get maxMessageBytes() {
				return live.maxMessageBytes;
			},
			get searchWindowDays() {
				return live.imapSearchDays;
			},
			memory: receiveMemory,
			tls: currentTls,
			...(proxy && { trustedProxy: proxy }),
		});
		listeners.push(listener);
		return listener.port;
	};

	if (!cluster) {
		await listenForImap(config.imapHost, config.imapPort, trustedProxy);
	}

	console.log(`RabbitMail IMAP listening on ${config.imapHost}:${config.imapPort} with TLS`);
	mailAppPorts.imap = await listenForImap("127.0.0.1", 0, fromEdgeLink);
	clusterServices.imap = mailAppPorts.imap;
}

mailApps.usePorts(mailAppPorts);
cluster?.activate({ fetch: (request, bunServer) => app.handleBun(request, bunServer), services: clusterServices });
listenersReady();
endpointMonitor.start();
void webCertificates?.start();

if (config.smtpHostname !== "localhost" || edgeManager.hostnames().length > 0) {
	for (const host of mailExchangeHosts(config.smtpHostname, edgeManager.hostnames())) {
		void mxCertificates.probe(host);
	}
}

let stopping = false;

async function shutdown(signal: string, code = 0): Promise<void> {
	if (stopping) {
		return;
	}

	stopping = true;
	console.log(code === RESTART_EXIT_CODE ? `RabbitMail restarts ${signal}` : `RabbitMail Server received ${signal} and is shutting down`);

	if (code === RESTART_EXIT_CODE) {
		cluster?.deactivate();
	}

	for (const listener of listeners) {
		listener.stop(false);
	}

	await Promise.race([
		Promise.all([
			outboundMail?.drain(),
			scheduledMail.drain(),
			reminders.drain(),
			calendarAlerts.drain(),
			securityLog.stop(),
			mailTrace.stop(),
			Promise.resolve(metrics.stop()),
			serverStats.stop(),
			Promise.resolve(blocklists.stop()),
			sharedMailboxes.stop(),
			Bun.sleep(3000),
		]),
		Bun.sleep(25_000),
	]);

	for (const listener of listeners) {
		listener.stop(true);
	}

	mailApps?.stop();
	webCertificates?.stop();
	await webListener?.stop();
	webhooks.stop();
	serverAlerts.stop();
	serverAlerts.webhooks.stop();
	endpointMonitor.stop();
	remoteChanges.stop();
	await edgeManager.stop().catch(() => undefined);

	if (code !== RESTART_EXIT_CODE) {
		await cluster?.handOver();
	}

	await cluster?.stop();
	await database.close({ timeout: 5 }).catch(() => undefined);
	process.exit(code);
}

stopServer = shutdown;

if (cluster) {
	void cluster.untilLost().then(() => shutdown("to follow the new leader of the cluster", RESTART_EXIT_CODE));
}
