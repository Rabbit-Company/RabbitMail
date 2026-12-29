import type { AccountChange } from "../database/account-repository.ts";
import type { AdminMailbox } from "../database/admin-repository.ts";
import type { QueueSummary } from "../database/outbound-queue-repository.ts";
import type { ServerAlertRepository } from "../database/server-alert-repository.ts";
import type { WebhookTables } from "../database/webhook-repository.ts";
import type { BlocklistReport } from "./blocklists.ts";
import { COMPLAINT_RATE_LIMIT, HARD_BOUNCE_RATE_LIMIT, type SendingReputation } from "./delivery-tracking.ts";
import type { WebhookService } from "./webhooks.ts";

export const ADMIN_WEBHOOK_EVENTS = ["mailboxes", "limits", "delivery", "blocklists", "dns", "certificates", "edges"] as const;

export type AdminWebhookEvent = (typeof ADMIN_WEBHOOK_EVENTS)[number];

export type AdminWebhookEventType =
	| "mailbox.created"
	| "mailbox.deleted"
	| "mailbox.storage_near_limit"
	| "mailbox.sending_near_limit"
	| "mailbox.bounce_rate_high"
	| "mailbox.complaint_rate_high"
	| "delivery.failing"
	| "blocklist.listed"
	| "domain.dns_failing"
	| "certificate.expiring"
	| "edge.offline"
	| "webhook.test";

export const ADMIN_WEBHOOK_OWNER = "server";

export const ADMIN_WEBHOOK_TABLES: WebhookTables<AdminWebhookEvent> = {
	webhooks: "rabbitmail_admin_webhooks",
	events: "rabbitmail_admin_webhook_events",
	owner: "owner_id",
	known: ADMIN_WEBHOOK_EVENTS,
};

const GROUPS: Record<AdminWebhookEventType, AdminWebhookEvent> = {
	"mailbox.created": "mailboxes",
	"mailbox.deleted": "mailboxes",
	"mailbox.storage_near_limit": "limits",
	"mailbox.sending_near_limit": "limits",
	"mailbox.bounce_rate_high": "delivery",
	"mailbox.complaint_rate_high": "delivery",
	"delivery.failing": "delivery",
	"blocklist.listed": "blocklists",
	"domain.dns_failing": "dns",
	"certificate.expiring": "certificates",
	"edge.offline": "edges",
	"webhook.test": "mailboxes",
};

export function adminWebhookGroup(type: AdminWebhookEventType): AdminWebhookEvent {
	return GROUPS[type];
}

export type AdminWebhooks = WebhookService<AdminWebhookEvent, AdminWebhookEventType>;

export interface AlertCondition {
	key: string;
	data: Record<string, unknown>;
}

export interface ServerAlertSource {
	event: Exclude<AdminWebhookEventType, "mailbox.created" | "mailbox.deleted" | "webhook.test">;
	everyMs: number;
	collect(now: Date): Promise<AlertCondition[] | null>;
}

export const NEAR_LIMIT_RATIO = 0.9;
export const DELIVERY_FAILING_AFTER_MS = 60 * 60_000;
export const CERTIFICATE_WARNING_MS = 14 * 24 * 60 * 60_000;
export const EDGE_OFFLINE_AFTER_MS = 10 * 60_000;
export const REPUTATION_MIN_SENT = 100;
const FIVE_MINUTES = 5 * 60_000;
const FIFTEEN_MINUTES = 15 * 60_000;
const SIX_HOURS = 6 * 60 * 60_000;

function percent(used: number, limit: number): number {
	return Math.floor((used / limit) * 100);
}

export function storageAlerts(mailboxes: AdminMailbox[]): AlertCondition[] {
	return mailboxes
		.filter(
			(mailbox) => mailbox.effectiveLimits.storageLimitBytes > 0 && mailbox.storageUsedBytes >= mailbox.effectiveLimits.storageLimitBytes * NEAR_LIMIT_RATIO,
		)
		.map((mailbox) => ({
			key: `storage:${mailbox.id}`,
			data: {
				mailboxId: mailbox.id,
				email: mailbox.email,
				usedBytes: mailbox.storageUsedBytes,
				limitBytes: mailbox.effectiveLimits.storageLimitBytes,
				percent: percent(mailbox.storageUsedBytes, mailbox.effectiveLimits.storageLimitBytes),
			},
		}));
}

export function sendingAlerts(mailboxes: AdminMailbox[], now: Date): AlertCondition[] {
	const month = now.toISOString().slice(0, 7);
	return mailboxes
		.filter((mailbox) => mailbox.effectiveLimits.monthlySendLimit > 0 && mailbox.sentThisMonth >= mailbox.effectiveLimits.monthlySendLimit * NEAR_LIMIT_RATIO)
		.map((mailbox) => ({
			key: `sending:${mailbox.id}:${month}`,
			data: {
				mailboxId: mailbox.id,
				email: mailbox.email,
				month,
				sent: mailbox.sentThisMonth,
				limit: mailbox.effectiveLimits.monthlySendLimit,
				percent: percent(mailbox.sentThisMonth, mailbox.effectiveLimits.monthlySendLimit),
			},
		}));
}

export interface MailboxReputation {
	mailboxId: string;
	email: string;
	reputation: SendingReputation;
}

function ratePercent(value: number): number {
	return Math.round(value * 10_000) / 100;
}

export function bounceRateAlerts(mailboxes: MailboxReputation[]): AlertCondition[] {
	return mailboxes
		.filter(({ reputation }) => reputation.sent >= REPUTATION_MIN_SENT && reputation.hardBounceRate > HARD_BOUNCE_RATE_LIMIT)
		.map(({ mailboxId, email, reputation }) => ({
			key: `bounce-rate:${mailboxId}`,
			data: {
				mailboxId,
				email,
				days: reputation.days,
				sent: reputation.sent,
				hardBounced: reputation.hardBounced,
				percent: ratePercent(reputation.hardBounceRate),
				limitPercent: ratePercent(HARD_BOUNCE_RATE_LIMIT),
			},
		}));
}

export function complaintRateAlerts(mailboxes: MailboxReputation[]): AlertCondition[] {
	return mailboxes
		.filter(({ reputation }) => reputation.sent >= REPUTATION_MIN_SENT && reputation.complaintRate > COMPLAINT_RATE_LIMIT)
		.map(({ mailboxId, email, reputation }) => ({
			key: `complaint-rate:${mailboxId}`,
			data: {
				mailboxId,
				email,
				days: reputation.days,
				delivered: reputation.delivered,
				complained: reputation.complained,
				percent: ratePercent(reputation.complaintRate),
				limitPercent: ratePercent(COMPLAINT_RATE_LIMIT),
			},
		}));
}

export function deliveryAlerts(summary: QueueSummary, now: Date): AlertCondition[] {
	return summary.destinations
		.filter((destination) => now.valueOf() - Date.parse(destination.oldestAt) >= DELIVERY_FAILING_AFTER_MS)
		.map((destination) => ({
			key: `delivery:${destination.domain}`,
			data: { domain: destination.domain, recipients: destination.recipients, oldestAt: destination.oldestAt, lastError: destination.lastError },
		}));
}

export function blocklistAlerts(report: BlocklistReport): AlertCondition[] | null {
	if (!report.enabled || !report.checkedAt) {
		return null;
	}

	return report.targets.flatMap((target) =>
		target.results
			.filter((result) => result.state === "listed")
			.map((result) => ({
				key: `blocklist:${target.value}:${result.list}`,
				data: { kind: target.kind, value: target.value, list: result.list, listName: result.name, detail: result.detail, lookupUrl: result.lookupUrl },
			})),
	);
}

export interface DomainDnsProblem {
	domainId: string;
	domain: string;
	records: Array<{ type: string; host: string; purpose: string; status: string; detail: string }>;
}

export function dnsAlerts(problems: DomainDnsProblem[]): AlertCondition[] {
	return problems
		.filter((problem) => problem.records.length > 0)
		.map((problem) => ({ key: `dns:${problem.domainId}`, data: { domainId: problem.domainId, domain: problem.domain, records: problem.records } }));
}

export interface CertificateCheck {
	hostname: string;
	kind: "automatic" | "own";
	notAfter: string | null;
	failed: boolean;
	error: string | null;
}

export function certificateAlerts(checks: CertificateCheck[], now: Date): AlertCondition[] {
	return checks.flatMap((check) => {
		const expiresAt = check.notAfter ? Date.parse(check.notAfter) : Number.NaN;
		const expiring = Number.isFinite(expiresAt) && expiresAt - now.valueOf() <= CERTIFICATE_WARNING_MS;

		if (!expiring && !check.failed) {
			return [];
		}

		return [
			{
				key: `certificate:${check.kind}:${check.hostname}`,
				data: {
					hostname: check.hostname,
					kind: check.kind,
					notAfter: check.notAfter,
					daysLeft: Number.isFinite(expiresAt) ? Math.floor((expiresAt - now.valueOf()) / (24 * 60 * 60_000)) : null,
					error: check.error,
				},
			},
		];
	});
}

export interface EdgeCheck {
	id: string;
	name: string;
	hostname: string;
	online: boolean;
	connectedBefore: boolean;
	error: string | null;
}

export function edgeAlerts(edges: EdgeCheck[], offlineSince: Map<string, number>, now: Date): AlertCondition[] {
	const present = new Set(edges.map((edge) => edge.id));

	for (const id of offlineSince.keys()) {
		if (!present.has(id)) {
			offlineSince.delete(id);
		}
	}

	return edges.flatMap((edge) => {
		if (edge.online || !edge.connectedBefore) {
			offlineSince.delete(edge.id);
			return [];
		}

		const since = offlineSince.get(edge.id) ?? now.valueOf();
		offlineSince.set(edge.id, since);
		return now.valueOf() - since >= EDGE_OFFLINE_AFTER_MS
			? [
					{
						key: `edge:${edge.id}`,
						data: { edgeId: edge.id, name: edge.name, hostname: edge.hostname, offlineSince: new Date(since).toISOString(), error: edge.error },
					},
				]
			: [];
	});
}

export interface ServerAlertSources {
	mailboxes?: () => Promise<AdminMailbox[]>;
	queue?: () => Promise<QueueSummary>;
	blocklists?: () => BlocklistReport;
	dns?: () => Promise<DomainDnsProblem[]>;
	certificates?: () => CertificateCheck[];
	edges?: () => Promise<EdgeCheck[]>;
	reputation?: () => Promise<MailboxReputation[]>;
}

export function serverAlertSources(sources: ServerAlertSources): ServerAlertSource[] {
	const result: ServerAlertSource[] = [];
	const { queue, blocklists, dns } = sources;

	if (sources.mailboxes) {
		const load = sources.mailboxes;
		let cached: { at: number; value: Promise<AdminMailbox[]> } | null = null;
		const mailboxes = (now: Date) => {
			if (cached?.at !== now.valueOf()) {
				cached = { at: now.valueOf(), value: load() };
			}

			return cached.value;
		};
		result.push(
			{ event: "mailbox.storage_near_limit", everyMs: FIFTEEN_MINUTES, collect: async (now) => storageAlerts(await mailboxes(now)) },
			{ event: "mailbox.sending_near_limit", everyMs: FIFTEEN_MINUTES, collect: async (now) => sendingAlerts(await mailboxes(now), now) },
		);
	}

	if (sources.reputation) {
		const load = sources.reputation;
		let cached: { at: number; value: Promise<MailboxReputation[]> } | null = null;
		const reputation = (now: Date) => {
			if (cached?.at !== now.valueOf()) {
				cached = { at: now.valueOf(), value: load() };
			}

			return cached.value;
		};
		result.push(
			{ event: "mailbox.bounce_rate_high", everyMs: FIFTEEN_MINUTES, collect: async (now) => bounceRateAlerts(await reputation(now)) },
			{ event: "mailbox.complaint_rate_high", everyMs: FIFTEEN_MINUTES, collect: async (now) => complaintRateAlerts(await reputation(now)) },
		);
	}

	if (queue) {
		result.push({ event: "delivery.failing", everyMs: FIFTEEN_MINUTES, collect: async (now) => deliveryAlerts(await queue(), now) });
	}

	if (blocklists) {
		result.push({ event: "blocklist.listed", everyMs: FIFTEEN_MINUTES, collect: async () => blocklistAlerts(blocklists()) });
	}

	if (dns) {
		result.push({ event: "domain.dns_failing", everyMs: SIX_HOURS, collect: async () => dnsAlerts(await dns()) });
	}

	if (sources.certificates) {
		const certificates = sources.certificates;
		result.push({ event: "certificate.expiring", everyMs: FIFTEEN_MINUTES, collect: async (now) => certificateAlerts(certificates(), now) });
	}

	if (sources.edges) {
		const edges = sources.edges;
		const offlineSince = new Map<string, number>();
		result.push({ event: "edge.offline", everyMs: FIVE_MINUTES, collect: async (now) => edgeAlerts(await edges(), offlineSince, now) });
	}

	return result;
}

export interface ServerAlertMonitorOptions {
	intervalMs?: number;
	startDelayMs?: number;
	log?: (message: string, error?: unknown) => void;
}

export class ServerAlertMonitor {
	readonly #webhooks: AdminWebhooks;
	readonly #repository: ServerAlertRepository;
	readonly #sources: ServerAlertSource[] = [];
	readonly #options: ServerAlertMonitorOptions;
	readonly #lastRun = new Map<string, number>();
	#running: Promise<void> | null = null;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#interval: ReturnType<typeof setInterval> | null = null;

	constructor(webhooks: AdminWebhooks, repository: ServerAlertRepository, options: ServerAlertMonitorOptions = {}) {
		this.#webhooks = webhooks;
		this.#repository = repository;
		this.#options = options;
	}

	get webhooks(): AdminWebhooks {
		return this.#webhooks;
	}

	add(sources: ServerAlertSource[]): void {
		for (const source of sources) {
			const index = this.#sources.findIndex((existing) => existing.event === source.event);
			this.#sources.splice(index === -1 ? this.#sources.length : index, index === -1 ? 0 : 1, source);
		}
	}

	mailboxChanged(change: AccountChange, now = new Date()): void {
		const data =
			change.type === "created"
				? { mailboxId: change.id, email: change.email, createdAt: change.createdAt }
				: { mailboxId: change.id, email: change.email, deletedAt: now.toISOString() };
		void this.#webhooks
			.emit(ADMIN_WEBHOOK_OWNER, change.type === "created" ? "mailbox.created" : "mailbox.deleted", data, now)
			.catch((error) => this.#log("Server webhook could not be queued", error));
	}

	check(now = new Date()): Promise<void> {
		if (this.#running) {
			return this.#running;
		}

		this.#running = this.#check(now).finally(() => {
			this.#running = null;
		});
		return this.#running;
	}

	async #check(now: Date): Promise<void> {
		const active = await this.#repository.list();

		for (const source of this.#sources) {
			const stored = active.filter((alert) => alert.event === source.event);

			if (!(await this.#webhooks.wants(ADMIN_WEBHOOK_OWNER, source.event))) {
				if (stored.length > 0) {
					await this.#repository.clear([source.event]);
				}

				this.#lastRun.delete(source.event);
				continue;
			}

			if (now.valueOf() - (this.#lastRun.get(source.event) ?? Number.NEGATIVE_INFINITY) < source.everyMs) {
				continue;
			}

			this.#lastRun.set(source.event, now.valueOf());
			let conditions: AlertCondition[] | null;

			try {
				conditions = await source.collect(now);
			} catch (error) {
				this.#log(`Server alert check for ${source.event} failed`, error);
				continue;
			}

			if (!conditions) {
				continue;
			}

			const current = new Set(conditions.map((condition) => condition.key));
			const startedAt = now.toISOString();

			for (const condition of conditions) {
				if (await this.#repository.start({ key: condition.key, event: source.event, data: condition.data, startedAt })) {
					await this.#webhooks.emit(ADMIN_WEBHOOK_OWNER, source.event, { ...condition.data, resolved: false, startedAt }, now);
				}
			}

			for (const alert of stored.filter((entry) => !current.has(entry.key))) {
				await this.#repository.end(alert.key);
				await this.#webhooks.emit(ADMIN_WEBHOOK_OWNER, source.event, { ...alert.data, resolved: true, startedAt: alert.startedAt, resolvedAt: startedAt }, now);
			}
		}
	}

	start(): void {
		if (this.#timer || this.#interval) {
			return;
		}

		const run = () => {
			void this.check().catch((error) => this.#log("Server alert check failed", error));
		};
		this.#timer = setTimeout(
			() => {
				this.#timer = null;
				run();
				this.#interval = setInterval(run, this.#options.intervalMs ?? 5 * 60_000);
				this.#interval.unref?.();
			},
			this.#options.startDelayMs ?? 5 * 60_000,
		);
		this.#timer.unref?.();
	}

	stop(): void {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}

		if (this.#interval) {
			clearInterval(this.#interval);
			this.#interval = null;
		}
	}

	#log(message: string, error?: unknown): void {
		(this.#options.log ?? console.error)(message, error);
	}
}
