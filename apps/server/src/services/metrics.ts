import { Counter, Gauge, Info, Registry } from "@rabbit-company/openmetrics-client";
import { onMailLog, type MailLogListener, type MailLogValue } from "@rabbitmail/smtp";
import { timingSafeEqual } from "node:crypto";
import { sha256Hex } from "../database/api-key-repository.ts";
import type { MetricGroup, MetricsSettings, MetricsSettingsInput, MetricsSettingsRepository } from "../database/metrics-settings-repository.ts";
import { DEFAULT_METRICS_SETTINGS } from "../database/metrics-settings-repository.ts";
import type { QueueStats } from "../database/outbound-queue-repository.ts";
import type { BlocklistReport } from "./blocklists.ts";

export const METRICS_TOKEN_PREFIX = "rmo_";

const RECEIVED_RESULTS = new Set(["stored", "junk", "partial", "failed", "rejected", "deferred", "relayed", "dropped", "report"]);
const RATINGS = new Set(["trusted", "neutral", "suspicious", "dangerous"]);
const SUBMISSION_RESULTS = new Set(["queued", "refused", "deferred"]);
const COUNTED_GROUPS: readonly MetricGroup[] = ["received", "sent", "signins"];

export interface MetricsEdge {
	id: string;
	name: string;
}

export interface MetricsEdgeStatus {
	state: string;
	latencyMs: number | null;
	mailAppConnections: number;
}

export interface StorageTotals {
	mailboxes: number;
	domains: number;
	verifiedDomains: number;
	storageUsedBytes: number;
}

export interface MetricsSources {
	version: string;
	queue?: () => Promise<QueueStats>;
	edges?: {
		list(): Promise<MetricsEdge[]>;
		status(id: string): MetricsEdgeStatus;
		lastConnectionAt(id: string): string | null;
		sendingEdges(): number;
	};
	blocklists?: () => BlocklistReport;
	certificateExpiresAt?: () => string | null;
	storage?: () => Promise<StorageTotals>;
	inboundRejections?: () => Readonly<{ ip: number; recipient: number }>;
}

export interface MetricsOptions {
	subscribe?: (listener: MailLogListener) => () => void;
	now?: () => Date;
	startedAt?: Date;
	cacheMs?: number;
	storageCacheMs?: number;
	edgeCacheMs?: number;
}

export interface MetricsView {
	enabled: boolean;
	requireToken: boolean;
	groups: MetricGroup[];
	hasToken: boolean;
	tokenCreatedAt: string | null;
}

export type MetricsAccess = "allowed" | "disabled" | "unauthorized";

function text(value: MailLogValue): string {
	return typeof value === "string" ? value : "";
}

function known(value: MailLogValue, allowed: Set<string>): string {
	const candidate = text(value);
	return allowed.has(candidate) ? candidate : "other";
}

function via(value: MailLogValue): string {
	const name = text(value).trim().slice(0, 64);
	return name || "direct";
}

function seconds(iso: string | null | undefined): number | null {
	const value = iso ? Date.parse(iso) : Number.NaN;
	return Number.isFinite(value) ? value / 1000 : null;
}

function sampleEnd(line: string): number {
	const open = line.indexOf("{");
	const space = line.indexOf(" ");

	if (open === -1 || (space !== -1 && space < open)) {
		return space;
	}

	let quoted = false;

	for (let index = open + 1; index < line.length; index++) {
		const character = line[index];

		if (quoted && character === "\\") {
			index++;
		} else if (character === '"') {
			quoted = !quoted;
		} else if (!quoted && character === "}") {
			return index + 1;
		}
	}

	return -1;
}

export function tidyExposition(output: string, labeledFamilies: ReadonlySet<string>): string {
	let family = "";
	const lines: string[] = [];

	for (const line of output.split("\n")) {
		if (line.startsWith("#") || line === "") {
			if (line.startsWith("# TYPE ")) {
				family = line.split(" ")[2] ?? "";
			}

			lines.push(line);
			continue;
		}

		const end = sampleEnd(line);

		if (end === -1) {
			lines.push(line);
			continue;
		}

		if (labeledFamilies.has(family) && !line.slice(0, end).includes("{")) {
			continue;
		}

		const value = line.slice(end).trim().split(" ")[0];
		lines.push(`${line.slice(0, end)} ${value}`);
	}

	return lines.join("\n");
}

function newToken(): string {
	return `${METRICS_TOKEN_PREFIX}${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
}

function counter(name: string, help: string, labelNames: string[] = [], unit?: string): Counter {
	return new Counter({ name, help, labelNames, ...(unit && { unit }) });
}

export class MetricsService {
	readonly #repository: MetricsSettingsRepository;
	readonly #sources: MetricsSources;
	readonly #subscribe: (listener: MailLogListener) => () => void;
	readonly #now: () => Date;
	readonly #startedAt: Date;
	readonly #cacheMs: number;
	readonly #storageCacheMs: number;
	readonly #edgeCacheMs: number;
	#settings: MetricsSettings = { ...DEFAULT_METRICS_SETTINGS, groups: [...DEFAULT_METRICS_SETTINGS.groups] };
	#groups = new Set<MetricGroup>(DEFAULT_METRICS_SETTINGS.groups);
	#unsubscribe: (() => void) | undefined;
	#cache: { text: string; at: number } | undefined;
	#rendering: Promise<string> | undefined;
	#storage: { totals: StorageTotals; at: number } | undefined;
	#edges: { list: MetricsEdge[]; at: number } | undefined;
	#seen = { cpuUser: 0, cpuSystem: 0, throttledIp: 0, throttledRecipient: 0 };

	readonly #received = counter("received_messages", "Messages received over SMTP by result", ["result", "via", "tls"]);
	readonly #receivedBytes = counter("received_stored", "Size of received messages that were stored", [], "bytes");
	readonly #ratings = counter("received_ratings", "Received messages by the rating RabbitMail gave them", ["rating"]);
	readonly #aiReviews = counter("ai_reviews", "Received messages that the AI review checked");
	readonly #refusedRecipients = counter("refused_recipients", "Recipient addresses refused or deferred while receiving", ["result", "via"]);
	readonly #throttled = counter("receive_throttled", "Messages deferred by the receiving limits or the memory budget", ["reason"]);
	readonly #sentMessages = counter("sent_messages", "Messages queued for delivery");
	readonly #sentRecipients = counter("sent_recipients", "Recipients of messages queued for delivery");
	readonly #sentBytes = counter("sent", "Size of messages queued for delivery", [], "bytes");
	readonly #deliveries = counter("deliveries", "Delivery attempts by result", ["result"]);
	readonly #submissions = counter("submissions", "Messages that mail apps sent through SMTP submission", ["result"]);
	readonly #automatic = counter("automatic_messages", "Forwarded messages and automatic replies", ["kind", "result"]);
	readonly #signInFailures = counter("mail_app_sign_in_failures", "Failed sign-ins of mail apps", ["protocol"]);
	readonly #cpu = counter("process_cpu", "Processor time used by the server process", ["mode"], "seconds");

	constructor(repository: MetricsSettingsRepository, sources: MetricsSources, options: MetricsOptions = {}) {
		this.#repository = repository;
		this.#sources = sources;
		this.#subscribe = options.subscribe ?? onMailLog;
		this.#now = options.now ?? (() => new Date());
		this.#startedAt = options.startedAt ?? new Date();
		this.#cacheMs = options.cacheMs ?? 5000;
		this.#storageCacheMs = options.storageCacheMs ?? 300_000;
		this.#edgeCacheMs = options.edgeCacheMs ?? 60_000;

		for (const result of ["delivered", "deferred", "bounced", "removed"]) this.#deliveries.inc(0, { result });
		for (const result of SUBMISSION_RESULTS) this.#submissions.inc(0, { result });
		for (const reason of ["ip", "recipient", "memory"]) this.#throttled.inc(0, { reason });
		for (const protocol of ["imap", "smtp"]) this.#signInFailures.inc(0, { protocol });
		for (const mode of ["user", "system"]) this.#cpu.inc(0, { mode });
	}

	async start(): Promise<void> {
		this.#apply(await this.#repository.get());
	}

	stop(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
	}

	view(): MetricsView {
		return {
			enabled: this.#settings.enabled,
			requireToken: this.#settings.requireToken,
			groups: [...this.#settings.groups],
			hasToken: this.#settings.tokenHash !== null,
			tokenCreatedAt: this.#settings.tokenCreatedAt,
		};
	}

	async update(input: MetricsSettingsInput): Promise<{ view: MetricsView; token: string | null }> {
		const now = this.#now();
		let settings = await this.#repository.update(input, now);
		let token: string | null = null;

		if (settings.enabled && settings.requireToken && !settings.tokenHash) {
			token = newToken();
			settings = await this.#repository.setToken(await sha256Hex(token), now);
		}

		this.#apply(settings);
		return { view: this.view(), token };
	}

	async createToken(): Promise<{ view: MetricsView; token: string }> {
		const token = newToken();
		this.#apply(await this.#repository.setToken(await sha256Hex(token), this.#now()));
		return { view: this.view(), token };
	}

	async access(authorization: string | null): Promise<MetricsAccess> {
		const settings = this.#settings;

		if (!settings.enabled) {
			return "disabled";
		}

		if (!settings.requireToken) {
			return "allowed";
		}

		const token = /^Bearer[ \t]+(\S{1,200})$/iu.exec((authorization ?? "").trim())?.[1];

		if (!settings.tokenHash || !token) {
			return "unauthorized";
		}

		const presented = Buffer.from(await sha256Hex(token), "hex");
		const stored = Buffer.from(settings.tokenHash, "hex");
		return presented.length === stored.length && timingSafeEqual(presented, stored) ? "allowed" : "unauthorized";
	}

	async render(): Promise<string> {
		const now = this.#now().valueOf();

		if (this.#cache && now - this.#cache.at < this.#cacheMs) {
			return this.#cache.text;
		}

		this.#rendering ??= this.#render()
			.then((output) => {
				this.#cache = { text: output, at: this.#now().valueOf() };
				return output;
			})
			.finally(() => {
				this.#rendering = undefined;
			});
		return await this.#rendering;
	}

	#apply(settings: MetricsSettings): void {
		this.#settings = settings;
		this.#groups = new Set(settings.groups);
		this.#cache = undefined;
		const counting = settings.enabled && COUNTED_GROUPS.some((group) => this.#groups.has(group));

		if (counting && !this.#unsubscribe) {
			this.#unsubscribe = this.#subscribe((event, fields) => this.#count(event, fields));
		} else if (!counting) {
			this.stop();
		}
	}

	#count(event: string, fields: Readonly<Record<string, MailLogValue>>): void {
		const groups = this.#groups;

		if (groups.has("received")) {
			switch (event) {
				case "smtp.inbound": {
					const result = known(fields.result, RECEIVED_RESULTS);
					this.#received.inc(1, { result, via: via(fields.via), tls: fields.tls === true ? "yes" : "no" });

					if ((result === "stored" || result === "junk" || result === "partial") && typeof fields.bytes === "number") {
						this.#receivedBytes.inc(Math.max(0, fields.bytes));
					}

					if (typeof fields.rating === "string") {
						this.#ratings.inc(1, { rating: known(fields.rating, RATINGS) });
					}

					if (fields.ai === "reviewed") {
						this.#aiReviews.inc();
					}

					return;
				}
				case "smtp.recipient":
					this.#refusedRecipients.inc(1, { result: fields.result === "refused" ? "refused" : "deferred", via: via(fields.via) });
					return;
				case "smtp.data":
					this.#throttled.inc(1, { reason: "memory" });
					return;
			}
		}

		if (groups.has("sent")) {
			switch (event) {
				case "outbound.queued":
					this.#sentMessages.inc();
					this.#sentRecipients.inc(Array.isArray(fields.to) ? fields.to.length : 0);

					if (typeof fields.bytes === "number") {
						this.#sentBytes.inc(Math.max(0, fields.bytes));
					}

					return;
				case "outbound.delivered":
				case "outbound.deferred":
				case "outbound.bounced":
				case "outbound.removed":
					this.#deliveries.inc(1, { result: event.slice("outbound.".length) });
					return;
				case "smtp.submission":
					this.#submissions.inc(1, { result: known(fields.result, SUBMISSION_RESULTS) });
					return;
				case "mail.forward":
				case "mail.auto-reply":
					this.#automatic.inc(1, {
						kind: event === "mail.forward" ? "forward" : "auto_reply",
						result: fields.result === "queued" ? "queued" : "over_limit",
					});
					return;
			}
		}

		if (groups.has("signins") && fields.result === "failed" && (event === "imap.login" || event === "smtp.auth")) {
			this.#signInFailures.inc(1, { protocol: event === "imap.login" ? "imap" : "smtp" });
		}
	}

	async #render(): Promise<string> {
		const groups = this.#groups;
		const registry = new Registry({ prefix: "rabbitmail" });
		const gauge = (name: string, help: string, labelNames: string[] = [], unit?: string) =>
			new Gauge({ name, help, labelNames, registry, ...(unit && { unit }) });

		new Info({ name: "build", help: "Version of this RabbitMail server", labelNames: ["version"], registry }).labels({ version: this.#sources.version }).set();
		const up = gauge("metrics_group_up", "Whether each chosen group of metrics could be read, 1 for yes", ["group"]);
		const read = async (group: MetricGroup, available: boolean, reader: () => Promise<void> | void) => {
			if (!groups.has(group) || !available) {
				return;
			}

			try {
				await reader();
				up.set(1, { group });
			} catch (error) {
				console.error(`Metrics group ${group} could not be read`, error instanceof Error ? error.message : error);
				up.set(0, { group });
			}
		};

		await read("received", true, () => {
			const rejections = this.#sources.inboundRejections?.();

			if (rejections) {
				this.#throttled.inc(Math.max(0, rejections.ip - this.#seen.throttledIp), { reason: "ip" });
				this.#throttled.inc(Math.max(0, rejections.recipient - this.#seen.throttledRecipient), { reason: "recipient" });
				this.#seen.throttledIp = Math.max(this.#seen.throttledIp, rejections.ip);
				this.#seen.throttledRecipient = Math.max(this.#seen.throttledRecipient, rejections.recipient);
			}

			for (const metric of [this.#received, this.#receivedBytes, this.#ratings, this.#aiReviews, this.#refusedRecipients, this.#throttled]) {
				registry.register(metric);
			}
		});

		await read("sent", true, () => {
			for (const metric of [this.#sentMessages, this.#sentRecipients, this.#sentBytes, this.#deliveries, this.#submissions, this.#automatic]) {
				registry.register(metric);
			}
		});

		await read("signins", true, () => {
			registry.register(this.#signInFailures);
		});

		await read("queue", Boolean(this.#sources.queue), async () => {
			const stats = await this.#sources.queue!();
			const oldest = seconds(stats.oldestAt);
			gauge("queue_recipients", "Deliveries waiting in the outgoing queue").set(stats.recipients);
			gauge("queue_messages", "Messages with deliveries waiting in the outgoing queue").set(stats.messages);
			gauge("queue_retrying_recipients", "Waiting deliveries that failed at least once").set(stats.retrying);
			gauge("queue_sending_recipients", "Deliveries being sent right now").set(stats.sending);
			gauge("queue_oldest_age", "Age of the oldest waiting delivery", [], "seconds").set(
				oldest === null ? 0 : Math.max(0, this.#now().valueOf() / 1000 - oldest),
			);
		});

		await read("edges", Boolean(this.#sources.edges), async () => {
			const edges = this.#sources.edges!;
			const list = await this.#edgeList();
			const upGauge = gauge("edge_up", "Whether each edge server is connected, 1 for yes", ["edge"]);
			const latency = gauge("edge_latency", "Round trip time to each edge server", ["edge"], "seconds");
			const apps = gauge("edge_mail_app_connections", "Mail app connections relayed by each edge server", ["edge"]);
			const lastSmtp = gauge("edge_last_smtp_connection_timestamp", "When an SMTP connection last reached each edge server", ["edge"], "seconds");

			for (const edge of list) {
				const status = edges.status(edge.id);
				const labels = { edge: edge.name };
				upGauge.set(status.state === "online" ? 1 : 0, labels);
				apps.set(status.mailAppConnections, labels);

				if (status.latencyMs !== null) {
					latency.set(status.latencyMs / 1000, labels);
				}

				const last = seconds(edges.lastConnectionAt(edge.id));

				if (last !== null) {
					lastSmtp.set(last, labels);
				}
			}

			gauge("edges_sending", "Connected edge servers that send mail").set(edges.sendingEdges());
		});

		await read("health", Boolean(this.#sources.blocklists || this.#sources.certificateExpiresAt), () => {
			const report = this.#sources.blocklists?.();

			if (report?.enabled) {
				const working = gauge("blocklist_working", "Whether each blocklist answered its test lookups, 1 for yes", ["list"]);
				const listings = gauge("blocklist_listings", "Sending addresses and domains listed on each blocklist", ["list"]);

				for (const list of report.lists) {
					working.set(list.working ? 1 : 0, { list: list.id });
					listings.set(
						report.targets.reduce((sum, target) => sum + target.results.filter((result) => result.list === list.id && result.state === "listed").length, 0),
						{
							list: list.id,
						},
					);
				}

				const checked = seconds(report.checkedAt);

				if (checked !== null) {
					gauge("blocklist_last_check_timestamp", "When the blocklists were last checked", [], "seconds").set(checked);
				}
			}

			const expires = seconds(this.#sources.certificateExpiresAt?.());

			if (expires !== null) {
				gauge("mail_certificate_expiry_timestamp", "When the certificate for SMTP and IMAP expires", [], "seconds").set(expires);
			}
		});

		await read("process", true, () => {
			const memory = process.memoryUsage();
			const cpu = process.cpuUsage();
			gauge("process_resident_memory", "Memory held by the server process", [], "bytes").set(memory.rss);
			gauge("process_heap_used", "JavaScript heap in use", [], "bytes").set(memory.heapUsed);
			gauge("process_start_time", "When the server process started", [], "seconds").set(this.#startedAt.valueOf() / 1000);
			this.#cpu.inc(Math.max(0, cpu.user - this.#seen.cpuUser) / 1e6, { mode: "user" });
			this.#cpu.inc(Math.max(0, cpu.system - this.#seen.cpuSystem) / 1e6, { mode: "system" });
			this.#seen.cpuUser = Math.max(this.#seen.cpuUser, cpu.user);
			this.#seen.cpuSystem = Math.max(this.#seen.cpuSystem, cpu.system);
			registry.register(this.#cpu);
		});

		await read("storage", Boolean(this.#sources.storage), async () => {
			const totals = await this.#storageTotals();
			gauge("mailboxes", "Mailboxes on this server").set(totals.mailboxes);
			gauge("domains", "Domains on this server").set(totals.domains);
			gauge("verified_domains", "Domains with verified ownership").set(totals.verifiedDomains);
			gauge("stored", "Size of all stored mail before encryption", [], "bytes").set(totals.storageUsedBytes);
		});

		const labeled = new Set(
			[
				this.#received,
				this.#ratings,
				this.#refusedRecipients,
				this.#throttled,
				this.#deliveries,
				this.#submissions,
				this.#automatic,
				this.#signInFailures,
				this.#cpu,
			].map((metric) => `rabbitmail_${metric.name}`),
		);
		return tidyExposition(registry.metricsText(), labeled) + "\n";
	}

	async #edgeList(): Promise<MetricsEdge[]> {
		const now = this.#now().valueOf();

		if (!this.#edges || now - this.#edges.at >= this.#edgeCacheMs) {
			this.#edges = { list: await this.#sources.edges!.list(), at: now };
		}

		return this.#edges.list;
	}

	async #storageTotals(): Promise<StorageTotals> {
		const now = this.#now().valueOf();

		if (!this.#storage || now - this.#storage.at >= this.#storageCacheMs) {
			this.#storage = { totals: await this.#sources.storage!(), at: now };
		}

		return this.#storage.totals;
	}
}
