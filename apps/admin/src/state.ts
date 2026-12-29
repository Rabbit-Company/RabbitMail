import { toast } from "./toast.ts";
import {
	ApiError,
	blocklists,
	domains,
	edges,
	clusterState,
	invitations,
	mailApps,
	mailboxes,
	overview,
	relaySettings,
	metricsSettings,
	serverSettings,
	spamSettings,
	serverVersion,
	twoFactorStatus,
	adminPasskeys,
	adminTokens,
	serverWebhooks,
	ssoProviders,
	adminSso,
	type AdminSsoView,
	type SsoProvidersView,
	type AdminPasskey,
	type AdminTokensView,
	type ServerWebhooksView,
	type AccountInvitation,
	type AdminDomain,
	type AdminMailbox,
	type AdminOverview,
	type AdminSession,
	type BlocklistReport,
	type EdgeSettings,
	type ClusterState,
	type EdgeServer,
	type MailAppsView,
	type RelayView,
	type MetricsView,
	type RuntimeServerSettings,
	type SpamTestResult,
	type SpamView,
	type TwoFactorEnrollment,
	type TwoFactorStatus,
} from "./api.ts";
import { confirmDialog, type DialogOptions } from "./dialog.ts";

const SERVER_URL_KEY = "rabbitmail.admin.serverUrl";
const PERIOD_KEY = "rabbitmail.admin.period";

export const PERIODS = [7, 30, 90, 365] as const;

export interface Secret {
	title: string;
	detail: string;
	value: string;
}

export const state = {
	serverUrl: normalizeServerUrl(localStorage.getItem(SERVER_URL_KEY) ?? (location.port === "3002" ? "http://localhost:3000" : location.origin)),
	session: null as AdminSession | null,
	overview: null as AdminOverview | null,
	domains: [] as AdminDomain[],
	mailboxes: [] as AdminMailbox[],
	edges: [] as EdgeServer[],
	edgeSettings: { outboundAvailable: false, sendThroughEdges: false, holdMail: false } as EdgeSettings,
	cluster: null as ClusterState | null,
	relay: null as RelayView | null,
	metrics: null as MetricsView | null,
	invitations: [] as AccountInvitation[],
	settings: null as RuntimeServerSettings | null,
	period: PERIODS.find((value) => String(value) === localStorage.getItem(PERIOD_KEY)) ?? 30,
	secret: null as Secret | null,
	twoFactor: null as TwoFactorStatus | null,
	passkeys: [] as AdminPasskey[],
	apiTokens: null as AdminTokensView | null,
	serverWebhooks: null as ServerWebhooksView | null,
	ssoProviders: null as SsoProvidersView | null,
	adminSso: null as AdminSsoView | null,
	enrollment: null as TwoFactorEnrollment | null,
	recoveryCodes: null as string[] | null,
	mailApps: null as MailAppsView | null,
	spam: null as SpamView | null,
	spamTest: null as SpamTestResult | { error: string } | null,
	serverVersion: null as string | null,
	blocklists: null as BlocklistReport | null,
};

let renderer: () => void = () => undefined;

export function setRenderer(render: () => void): void {
	renderer = render;
}

export function rerender(): void {
	renderer();
}

export function normalizeServerUrl(value: string): string {
	const url = new URL(value.trim());

	if (location.hostname === "localhost" && url.hostname === "127.0.0.1") {
		url.hostname = "localhost";
	}

	if (location.hostname === "127.0.0.1" && url.hostname === "localhost") {
		url.hostname = "127.0.0.1";
	}

	return url.toString().replace(/\/$/u, "");
}

export function rememberServerUrl(value: string): void {
	state.serverUrl = normalizeServerUrl(value);
	localStorage.setItem(SERVER_URL_KEY, state.serverUrl);
}

export function setPeriod(value: number): void {
	state.period = PERIODS.find((period) => period === value) ?? 30;
	localStorage.setItem(PERIOD_KEY, String(state.period));
}

export function errorMessage(error: unknown): string {
	if (error instanceof ApiError || error instanceof Error) {
		return error.message;
	}

	return "The request could not be completed";
}

export function notify(kind: "error" | "success", message: string): void {
	toast(message, kind);
}

export async function reload(): Promise<void> {
	const url = state.serverUrl;
	const [
		nextOverview,
		nextDomains,
		nextMailboxes,
		nextInvitations,
		nextSettings,
		nextTwoFactor,
		nextEdges,
		nextSpam,
		nextMailApps,
		nextVersion,
		nextRelay,
		nextBlocklists,
		nextMetrics,
		nextPasskeys,
		nextApiTokens,
		nextServerWebhooks,
		nextSsoProviders,
		nextAdminSso,
		nextCluster,
	] = await Promise.all([
		overview(url),
		domains(url),
		mailboxes(url),
		invitations(url),
		serverSettings(url),
		twoFactorStatus(url),
		edges(url),
		spamSettings(url),
		mailApps(url),
		serverVersion(url),
		relaySettings(url),
		blocklists(url).catch(() => null),
		metricsSettings(url).catch(() => null),
		adminPasskeys(url).catch(() => []),
		adminTokens(url).catch(() => null),
		serverWebhooks(url).catch(() => null),
		ssoProviders(url).catch(() => null),
		adminSso(url).catch(() => null),
		clusterState(url).catch(() => null),
	]);
	state.serverVersion = nextVersion;
	state.blocklists = nextBlocklists;
	state.overview = nextOverview;
	state.domains = nextDomains;
	state.mailboxes = nextMailboxes;
	state.invitations = nextInvitations;
	state.settings = nextSettings;
	state.twoFactor = nextTwoFactor;
	state.edges = nextEdges.edges;
	state.edgeSettings = nextEdges.settings;
	state.spam = nextSpam;
	state.mailApps = nextMailApps;
	state.relay = nextRelay;
	state.metrics = nextMetrics;
	state.passkeys = nextPasskeys;
	state.apiTokens = nextApiTokens;
	state.serverWebhooks = nextServerWebhooks;
	state.ssoProviders = nextSsoProviders;
	state.adminSso = nextAdminSso;
	state.cluster = nextCluster;
}

export async function run(action: () => Promise<string | void>, options: { confirm?: DialogOptions; navigate?: string | (() => string) } = {}): Promise<void> {
	if (options.confirm && !(await confirmDialog(options.confirm))) {
		return;
	}

	try {
		const message = await action();
		await reload();

		if (message) {
			notify("success", message);
		}

		const target = typeof options.navigate === "function" ? options.navigate() : options.navigate;

		if (target !== undefined && location.hash !== target) {
			location.hash = target;
			return;
		}
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) {
			state.session = null;
		}

		notify("error", errorMessage(error));
	}

	rerender();
}
