import { onMailLog, type MailLogValue } from "@rabbitmail/smtp";
import type { MailTraceDirection, MailTraceEntry, MailTraceRepository, NewMailTraceEntry } from "../database/mail-trace-repository.ts";
import { MAIL_TRACE_DEFAULTS, MAIL_TRACE_LIMITS, type RuntimeServerSettings } from "../database/server-settings-repository.ts";

export interface MailTraceSettings {
	mailTraceDays: number;
	mailTraceRows: number;
}

export interface MailTraceOptions {
	repository: MailTraceRepository;
	settings: () => Promise<RuntimeServerSettings>;
	log?: (message: string) => void;
	now?: () => Date;
	flushIntervalMs?: number;
}

export interface MailTraceSearch {
	search?: string;
	direction?: MailTraceDirection;
	problems?: boolean;
	before?: string;
	limit?: number;
}

const MAX_BUFFERED = 5000;
const MAX_PAGE = 200;
const FLUSH_INTERVAL_MS = 2000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

type Fields = Readonly<Record<string, MailLogValue>>;

function text(value: MailLogValue): string {
	return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function list(value: MailLogValue): string[] {
	return Array.isArray(value) ? value : typeof value === "string" && value ? [value] : [];
}

function number(value: MailLogValue): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function within(value: number | undefined, [minimum, maximum]: readonly [number, number], fallback: number): number {
	return Number.isSafeInteger(value) && value! >= minimum && value! <= maximum ? value! : fallback;
}

function via(value: MailLogValue): string {
	const source = text(value);
	return source.startsWith("edge:") ? source.slice(5) : source;
}

function base(direction: MailTraceDirection, time: Date, fields: Fields): NewMailTraceEntry {
	return {
		createdAt: time.toISOString(),
		direction,
		result: text(fields.result),
		sender: text(fields.from),
		recipients: list(fields.to),
		remote: text(fields.remote),
		helo: text(fields.helo),
		tls: typeof fields.tls === "boolean" ? fields.tls : null,
		via: via(fields.via),
		messageId: text(fields.id),
		bytes: number(fields.bytes),
		rating: text(fields.rating),
		attempt: number(fields.attempt),
		detail: text(fields.detail),
	};
}

export function traceEntry(event: string, fields: Fields, time: Date): NewMailTraceEntry | null {
	switch (event) {
		case "smtp.inbound":
			return base("in", time, fields);
		case "smtp.recipient":
			return {
				...base("in", time, fields),
				detail:
					fields.result === "refused"
						? "No mailbox, alias or domain on this server has this address"
						: "The address could not be checked, so the sender will retry",
			};
		case "smtp.rate_limit":
			return {
				...base("in", time, fields),
				result: "deferred",
				detail: `Receiving limit of ${text(fields.limitPerMinute)} a minute ${fields.reason === "recipient" ? "for this recipient" : "for this sending address"} reached, so the sender will retry`,
			};
		case "smtp.data":
			return { ...base("in", time, fields), result: "deferred" };
		case "smtp.submission":
			return fields.result === "queued" ? null : { ...base("out", time, fields), sender: text(fields.from) || text(fields.account) };
		case "outbound.queued":
			return { ...base("out", time, fields), result: "queued" };
		case "outbound.delivered":
			return { ...base("out", time, fields), result: "delivered" };
		case "outbound.deferred":
			return { ...base("out", time, fields), result: "deferred" };
		case "outbound.bounced":
			return { ...base("out", time, fields), result: "bounced" };
		case "outbound.bounce-dropped":
			return { ...base("out", time, fields), result: "dropped" };
		case "outbound.removed":
			return { ...base("out", time, fields), result: "removed" };
		case "mail.forward":
			return fields.result === "over-limit"
				? { ...base("out", time, fields), sender: text(fields.mailbox), detail: "Not forwarded because the mailbox reached its send limit" }
				: null;
		case "mail.auto-reply":
			return fields.result === "over-limit"
				? { ...base("out", time, fields), sender: text(fields.mailbox), detail: "Automatic reply not sent because the mailbox reached its send limit" }
				: null;
		default:
			return null;
	}
}

export class MailTrace {
	readonly #repository: MailTraceRepository;
	readonly #settings: () => Promise<RuntimeServerSettings>;
	readonly #log: (message: string) => void;
	readonly #now: () => Date;
	readonly #flushIntervalMs: number;
	#buffer: NewMailTraceEntry[] = [];
	#dropped = 0;
	#running: Promise<void> = Promise.resolve();
	#unsubscribe: (() => void) | undefined;
	#flushTimer: ReturnType<typeof setInterval> | undefined;
	#pruneTimer: ReturnType<typeof setInterval> | undefined;

	constructor(options: MailTraceOptions) {
		this.#repository = options.repository;
		this.#settings = options.settings;
		this.#log = options.log ?? (() => undefined);
		this.#now = options.now ?? (() => new Date());
		this.#flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS;
	}

	async settings(): Promise<MailTraceSettings> {
		const settings = await this.#settings();
		return {
			mailTraceDays: within(settings.mailTraceDays, MAIL_TRACE_LIMITS.mailTraceDays, MAIL_TRACE_DEFAULTS.mailTraceDays),
			mailTraceRows: within(settings.mailTraceRows, MAIL_TRACE_LIMITS.mailTraceRows, MAIL_TRACE_DEFAULTS.mailTraceRows),
		};
	}

	record(event: string, fields: Fields, time = this.#now()): void {
		const entry = traceEntry(event, fields, time);

		if (!entry) {
			return;
		}

		if (this.#buffer.length >= MAX_BUFFERED) {
			this.#dropped += 1;
			return;
		}

		this.#buffer.push(entry);
	}

	async list(search: MailTraceSearch = {}): Promise<MailTraceEntry[]> {
		await this.flush();
		const limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number.isFinite(search.limit) ? search.limit! : 100)));
		const before = search.before && Number.isFinite(Date.parse(search.before)) ? new Date(search.before).toISOString() : undefined;
		return this.#repository.list({
			limit,
			...(before && { before }),
			...(search.direction && { direction: search.direction }),
			...(search.problems && { problems: true }),
			...(search.search && { search: search.search.slice(0, 320) }),
		});
	}

	flush(): Promise<void> {
		return this.#queue(async () => {
			const entries = this.#buffer;
			this.#buffer = [];

			if (this.#dropped > 0) {
				this.#log(`Mail trace skipped ${this.#dropped} events because the database could not keep up`);
				this.#dropped = 0;
			}

			if (entries.length === 0 || (await this.settings()).mailTraceDays === 0) {
				return;
			}

			await this.#repository.add(entries);
		}, "Mail trace could not be saved");
	}

	prune(): Promise<void> {
		return this.#queue(async () => {
			const settings = await this.settings();
			await this.#repository.removeBefore(new Date(this.#now().valueOf() - settings.mailTraceDays * DAY_MS));
			await this.#repository.trim(settings.mailTraceRows);
		}, "Mail trace cleanup failed");
	}

	#queue(task: () => Promise<void>, label: string): Promise<void> {
		this.#running = this.#running.then(task).catch((error: unknown) => this.#log(`${label}: ${String(error)}`));
		return this.#running;
	}

	start(): void {
		if (this.#unsubscribe) {
			return;
		}

		this.#unsubscribe = onMailLog((event, fields, time) => this.record(event, fields, time));
		void this.prune();
		this.#flushTimer = setInterval(() => void this.flush(), this.#flushIntervalMs);
		this.#pruneTimer = setInterval(() => void this.prune(), PRUNE_INTERVAL_MS);
		this.#flushTimer.unref?.();
		this.#pruneTimer.unref?.();
	}

	async stop(): Promise<void> {
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		clearInterval(this.#flushTimer);
		clearInterval(this.#pruneTimer);
		this.#flushTimer = undefined;
		this.#pruneTimer = undefined;
		await this.flush();
	}
}
