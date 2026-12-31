import { onMailLog, type MailLogListener, type MailLogValue } from "@rabbitmail/smtp";
import type { BlobStore } from "@rabbitmail/storage";
import type { ServerStatsRepository, StatsEntry } from "../database/server-stats-repository.ts";

export const STATS_BUCKET_SECONDS = 600;
export const STATS_RETENTION_DAYS = 62;

export const STATS_RANGES = {
	"24h": { span: 24 * 60 * 60, step: 30 * 60 },
	"7d": { span: 7 * 24 * 60 * 60, step: 2 * 60 * 60 },
	"30d": { span: 30 * 24 * 60 * 60, step: 8 * 60 * 60 },
} as const;

export type StatsRange = keyof typeof STATS_RANGES;

const MAIL = ["received", "junk", "sent"] as const;

const COUNTERS = [
	"rejected",
	"deferred",
	"failed",
	"tls",
	"plain",
	"receivedBytes",
	"sentBytes",
	"trusted",
	"neutral",
	"suspicious",
	"dangerous",
	"refusedRecipients",
	"deferredRecipients",
	"limitedAddress",
	"limitedRecipient",
	"limitedMemory",
	"delivered",
	"deliveryDeferred",
	"bounced",
	"signInWeb",
	"signInImap",
	"signInSmtp",
	"signInDav",
	"signInJmap",
	"signInAdmin",
] as const;

const GAUGES = ["memory", "heap", "queue", "queueRetrying", "storage", "mailboxes"] as const;

const RATIOS = {
	blobReadMs: { amount: "blobReadTime", per: "blobReadCount", scale: 0.001 },
	blobWriteMs: { amount: "blobWriteTime", per: "blobWriteCount", scale: 0.001 },
	databaseMs: { amount: "databaseTime", per: "databaseCount", scale: 0.001 },
	cpuPercent: { amount: "cpuTime", per: "cpuWall", scale: 100 },
} as const;

export const STATS_SERIES: readonly string[] = [...MAIL, ...COUNTERS, ...GAUGES, ...Object.keys(RATIOS)];

const RATINGS = new Set(["trusted", "neutral", "suspicious", "dangerous"]);
const SIGN_INS: Record<string, string> = {
	web: "signInWeb",
	imap: "signInImap",
	smtp: "signInSmtp",
	caldav: "signInDav",
	carddav: "signInDav",
	jmap: "signInJmap",
	admin: "signInAdmin",
};
const BACKLOG_LIMIT = 12;

export interface StatsSources {
	queue?: () => Promise<{ recipients: number; retrying: number }>;
	storage?: () => Promise<{ storageUsedBytes: number; mailboxes: number }>;
	inboundRejections?: () => Readonly<{ ip: number; recipient: number }>;
}

export interface StatsOptions {
	subscribe?: (listener: MailLogListener) => () => void;
	now?: () => Date;
	clock?: () => number;
	sampleMs?: number;
	storageMs?: number;
	startedAt?: Date;
	log?: (message: string) => void;
}

export interface StatsView {
	range: StatsRange;
	step: number;
	start: number;
	series: Record<string, Array<number | null>>;
	totals: Record<string, number | null>;
	previous: Record<string, number | null>;
	now: { memoryBytes: number; heapBytes: number; uptimeSeconds: number };
}

export function isStatsRange(value: unknown): value is StatsRange {
	return typeof value === "string" && Object.hasOwn(STATS_RANGES, value);
}

function sum(values: ReadonlyArray<number | null>): number {
	let total = 0;

	for (const value of values) {
		total += value ?? 0;
	}

	return total;
}

function latest(values: ReadonlyArray<number | null>): number | null {
	for (let index = values.length - 1; index >= 0; index -= 1) {
		const value = values[index];

		if (value !== null && value !== undefined) {
			return value;
		}
	}

	return null;
}

function rounded(value: number): number {
	return Math.round(value * 100) / 100;
}

export class ServerStats {
	readonly #repository: ServerStatsRepository;
	readonly #sources: StatsSources;
	readonly #subscribe: (listener: MailLogListener) => () => void;
	readonly #now: () => Date;
	readonly #clock: () => number;
	readonly #sampleMs: number;
	readonly #storageMs: number;
	readonly #startedAt: Date;
	readonly #log: (message: string) => void;
	#bucket = 0;
	#values = new Map<string, number>();
	#stored = new Set<string>();
	#dirty = new Set<string>();
	#writing = new Set<string>();
	#backlog: Array<{ bucket: number; entries: StatsEntry[] }> = [];
	#running: Promise<void> = Promise.resolve();
	#unsubscribe: (() => void) | undefined;
	#sampleTimer: ReturnType<typeof setInterval> | undefined;
	#pruneTimer: ReturnType<typeof setInterval> | undefined;
	#seen: { cpu: number; wall: number; address: number; recipient: number } | undefined;
	#storageAt = Number.NEGATIVE_INFINITY;
	#failed = false;

	constructor(repository: ServerStatsRepository, sources: StatsSources = {}, options: StatsOptions = {}) {
		this.#repository = repository;
		this.#sources = sources;
		this.#subscribe = options.subscribe ?? onMailLog;
		this.#now = options.now ?? (() => new Date());
		this.#clock = options.clock ?? (() => performance.now());
		this.#sampleMs = options.sampleMs ?? 60_000;
		this.#storageMs = options.storageMs ?? 30 * 60_000;
		this.#startedAt = options.startedAt ?? new Date();
		this.#log = options.log ?? (() => undefined);
	}

	async start(): Promise<void> {
		const bucket = this.#currentBucket();

		try {
			const stored = await this.#repository.bucket(bucket);

			if (bucket === this.#currentBucket()) {
				for (const [name, value] of stored) {
					this.#values.set(name, (this.#values.get(name) ?? 0) + value);
					this.#stored.add(name);
				}
			}
		} catch (error) {
			this.#report(error);
		}

		this.#unsubscribe = this.#subscribe((event, fields) => this.#record(event, fields));
		this.#sampleTimer = setInterval(() => void this.sample().then(() => this.flush()), this.#sampleMs);
		this.#pruneTimer = setInterval(() => void this.prune(), 6 * 60 * 60 * 1000);
		this.#sampleTimer.unref?.();
		this.#pruneTimer.unref?.();
		void this.sample()
			.then(() => this.flush())
			.then(() => this.prune());
	}

	async stop(): Promise<void> {
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		clearInterval(this.#sampleTimer);
		clearInterval(this.#pruneTimer);
		await this.flush();
	}

	count(name: string, amount = 1): void {
		if (!(amount > 0)) {
			return;
		}

		this.#currentBucket();
		this.#values.set(name, (this.#values.get(name) ?? 0) + amount);
		this.#dirty.add(name);
	}

	peak(name: string, value: number): void {
		if (!Number.isFinite(value)) {
			return;
		}

		this.#currentBucket();
		this.#values.set(name, Math.max(this.#values.get(name) ?? 0, value));
		this.#dirty.add(name);
	}

	signInFailure(protocol: string): void {
		const name = SIGN_INS[protocol];

		if (name) {
			this.count(name);
		}
	}

	timedBlobs(store: BlobStore): BlobStore {
		const timed = async <T>(kind: "blobRead" | "blobWrite", run: () => Promise<T>): Promise<T> => {
			const started = this.#clock();
			const result = await run();
			this.count(`${kind}Time`, Math.max(1, (this.#clock() - started) * 1000));
			this.count(`${kind}Count`);
			return result;
		};

		return {
			put: (key, value) => timed("blobWrite", () => store.put(key, value)),
			writer: (key) => store.writer(key),
			get: (key) => timed("blobRead", () => store.get(key)),
			exists: (key) => store.exists(key),
			delete: (key) => store.delete(key),
		};
	}

	async sample(): Promise<void> {
		const memory = process.memoryUsage();
		const usage = process.cpuUsage();
		const cpu = (usage.user + usage.system) / 1000;
		const wall = this.#clock();
		this.peak("memory", memory.rss);
		this.peak("heap", memory.heapUsed);

		try {
			const rejections = this.#sources.inboundRejections?.() ?? { ip: 0, recipient: 0 };

			if (this.#seen) {
				this.count("cpuTime", cpu - this.#seen.cpu);
				this.count("cpuWall", wall - this.#seen.wall);
				this.count("limitedAddress", rejections.ip - this.#seen.address);
				this.count("limitedRecipient", rejections.recipient - this.#seen.recipient);
			}

			this.#seen = { cpu, wall, address: rejections.ip, recipient: rejections.recipient };
			const started = this.#clock();
			await this.#repository.probe();
			this.count("databaseTime", Math.max(1, (this.#clock() - started) * 1000));
			this.count("databaseCount");

			if (this.#sources.queue) {
				const queue = await this.#sources.queue();
				this.peak("queue", queue.recipients);
				this.peak("queueRetrying", queue.retrying);
			}

			if (this.#sources.storage && wall - this.#storageAt >= this.#storageMs) {
				this.#storageAt = wall;
				const storage = await this.#sources.storage();
				this.peak("storage", storage.storageUsedBytes);
				this.peak("mailboxes", storage.mailboxes);
			}
		} catch (error) {
			this.#report(error);
		}
	}

	async flush(): Promise<void> {
		this.#running = this.#running
			.then(() => this.#flush())
			.then(
				() => {
					this.#failed = false;
				},
				(error: unknown) => this.#report(error),
			);
		await this.#running;
	}

	async prune(): Promise<void> {
		try {
			await this.#repository.prune(Math.floor(this.#now().valueOf() / 1000) - STATS_RETENTION_DAYS * 24 * 60 * 60);
		} catch (error) {
			this.#report(error);
		}
	}

	async view(range: StatsRange): Promise<StatsView> {
		await this.flush();
		const { span, step } = STATS_RANGES[range];
		const seconds = Math.floor(this.#now().valueOf() / 1000);
		const end = (Math.floor(seconds / STATS_BUCKET_SECONDS) + 1) * STATS_BUCKET_SECONDS;
		const start = end - span;
		const length = span / step;
		const names = new Set<string>([...MAIL, ...COUNTERS, ...GAUGES, ...Object.values(RATIOS).flatMap((ratio) => [ratio.amount, ratio.per])]);
		const current = new Map<string, Array<number | null>>();
		const earlier = new Map<string, Array<number | null>>();

		for (const name of names) {
			current.set(name, new Array<number | null>(length).fill(null));
			earlier.set(name, new Array<number | null>(length).fill(null));
		}

		const place = (name: string, at: number, value: number): void => {
			const index = Math.floor((at - start) / step);
			const target = index >= 0 ? current.get(name) : earlier.get(name);
			const position = index >= 0 ? index : index + length;

			if (target && position >= 0 && position < length) {
				target[position] = (target[position] ?? 0) + value;
			}
		};

		const gauges = new Set<string>(GAUGES);
		const [slots, mail] = await Promise.all([
			this.#repository.slots(start - span, end, step),
			this.#repository.mail(new Date((start - span) * 1000).toISOString(), new Date(end * 1000).toISOString()),
		]);

		for (const slot of slots) {
			place(slot.name, slot.slot, gauges.has(slot.name) ? slot.peak : slot.total);
		}

		for (const slot of mail) {
			const at = Date.parse(`${slot.slot}0:00.000Z`) / 1000;

			if (Number.isFinite(at)) {
				place("received", at, slot.received);
				place("junk", at, slot.junk);
				place("sent", at, slot.sent);
			}
		}

		const series: Record<string, Array<number | null>> = {};
		const totals: Record<string, number | null> = {};
		const previous: Record<string, number | null> = {};

		for (const name of [...MAIL, ...COUNTERS]) {
			series[name] = current.get(name)!.map((value) => value ?? 0);
			totals[name] = sum(current.get(name)!);
			previous[name] = sum(earlier.get(name)!);
		}

		for (const name of GAUGES) {
			series[name] = current.get(name)!;
			totals[name] = latest(current.get(name)!);
			previous[name] = latest(earlier.get(name)!);
		}

		for (const [name, ratio] of Object.entries(RATIOS)) {
			const share = (amounts: ReadonlyArray<number | null>, per: ReadonlyArray<number | null>): Array<number | null> =>
				amounts.map((amount, index) => (per[index] ? rounded(((amount ?? 0) / per[index]!) * ratio.scale) : null));
			const whole = (amounts: ReadonlyArray<number | null>, per: ReadonlyArray<number | null>): number | null =>
				sum(per) > 0 ? rounded((sum(amounts) / sum(per)) * ratio.scale) : null;
			series[name] = share(current.get(ratio.amount)!, current.get(ratio.per)!);
			totals[name] = whole(current.get(ratio.amount)!, current.get(ratio.per)!);
			previous[name] = whole(earlier.get(ratio.amount)!, earlier.get(ratio.per)!);
		}

		const memory = process.memoryUsage();
		return {
			range,
			step,
			start,
			series,
			totals,
			previous,
			now: {
				memoryBytes: memory.rss,
				heapBytes: memory.heapUsed,
				uptimeSeconds: Math.max(0, Math.floor((this.#now().valueOf() - this.#startedAt.valueOf()) / 1000)),
			},
		};
	}

	#currentBucket(): number {
		const seconds = Math.floor(this.#now().valueOf() / 1000);
		const bucket = seconds - (seconds % STATS_BUCKET_SECONDS);

		if (bucket !== this.#bucket) {
			if (this.#dirty.size > 0) {
				this.#backlog.push({ bucket: this.#bucket, entries: this.#entries([...this.#dirty]) });

				if (this.#backlog.length > BACKLOG_LIMIT) {
					this.#backlog.shift();
				}
			}

			this.#bucket = bucket;
			this.#values = new Map();
			this.#stored = new Set();
			this.#dirty = new Set();
			this.#writing = new Set();
		}

		return bucket;
	}

	#entries(names: readonly string[]): StatsEntry[] {
		return names.map((name) => ({ name, value: this.#values.get(name) ?? 0, stored: this.#stored.has(name) || this.#writing.has(name) }));
	}

	async #flush(): Promise<void> {
		this.#currentBucket();

		while (this.#backlog.length > 0) {
			const batch = this.#backlog[0]!;
			await this.#repository.write(batch.bucket, batch.entries);
			this.#backlog.shift();
		}

		const names = [...this.#dirty];

		if (names.length === 0) {
			return;
		}

		const bucket = this.#bucket;
		const entries = this.#entries(names);
		const writing = new Set(names);
		this.#dirty = new Set();
		this.#writing = writing;

		try {
			await this.#repository.write(bucket, entries);

			if (bucket === this.#bucket) {
				for (const name of names) {
					this.#stored.add(name);
				}
			}
		} catch (error) {
			if (bucket === this.#bucket) {
				for (const name of names) {
					this.#dirty.add(name);
				}
			}

			throw error;
		} finally {
			if (this.#writing === writing) {
				this.#writing = new Set();
			}
		}
	}

	#record(event: string, fields: Readonly<Record<string, MailLogValue>>): void {
		switch (event) {
			case "smtp.inbound": {
				this.count(fields.tls === true ? "tls" : "plain");

				if (fields.result === "rejected" || fields.result === "deferred" || fields.result === "failed") {
					this.count(fields.result);
				} else if (typeof fields.bytes === "number" && (fields.result === "stored" || fields.result === "junk" || fields.result === "partial")) {
					this.count("receivedBytes", fields.bytes);
				}

				if (typeof fields.rating === "string" && RATINGS.has(fields.rating)) {
					this.count(fields.rating);
				}

				return;
			}
			case "smtp.recipient":
				this.count(fields.result === "refused" ? "refusedRecipients" : "deferredRecipients");
				return;
			case "smtp.data":
				this.count("limitedMemory");
				return;
			case "outbound.queued":
				if (typeof fields.bytes === "number") {
					this.count("sentBytes", fields.bytes);
				}

				return;
			case "outbound.delivered":
				this.count("delivered");
				return;
			case "outbound.deferred":
				this.count("deliveryDeferred");
				return;
			case "outbound.bounced":
				this.count("bounced");
				return;
		}
	}

	#report(error: unknown): void {
		if (!this.#failed) {
			this.#failed = true;
			this.#log(`Server statistics could not be saved: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
