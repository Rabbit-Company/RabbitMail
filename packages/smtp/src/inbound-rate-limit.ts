export type InboundRateLimitReason = "ip" | "recipient";

export interface InboundRateLimitOptions {
	messagesPerIpPerMinute: number;
	messagesPerRecipientPerMinute: number;
	now?: () => number;
}

interface Bucket {
	tokens: number;
	updatedAt: number;
}

const MINUTE_MS = 60_000;
const MAX_BUCKETS = 50_000;

export class InboundRateLimiter {
	readonly #options: InboundRateLimitOptions;
	readonly #now: () => number;
	readonly #ips = new Map<string, Bucket>();
	readonly #recipients = new Map<string, Bucket>();
	readonly #rejections = { ip: 0, recipient: 0 };

	constructor(options: InboundRateLimitOptions) {
		this.#options = options;
		this.#now = options.now ?? Date.now;
	}

	get rejections(): Readonly<{ ip: number; recipient: number }> {
		return { ...this.#rejections };
	}

	limitFor(reason: InboundRateLimitReason): number {
		return reason === "ip" ? this.#options.messagesPerIpPerMinute : this.#options.messagesPerRecipientPerMinute;
	}

	check(ip: string, recipients: string[]): InboundRateLimitReason | null {
		const now = this.#now();
		const ipLimit = this.#options.messagesPerIpPerMinute;
		const recipientLimit = this.#options.messagesPerRecipientPerMinute;

		if (ipLimit > 0 && this.#available(this.#ips, ip, ipLimit, now) < 1) {
			this.#rejections.ip += 1;
			return "ip";
		}

		if (recipientLimit > 0) {
			for (const recipient of new Set(recipients.map((address) => address.toLowerCase()))) {
				if (this.#available(this.#recipients, recipient, recipientLimit, now) < 1) {
					this.#rejections.recipient += 1;
					return "recipient";
				}
			}
		}

		return null;
	}

	record(ip: string, recipients: string[]): void {
		const now = this.#now();
		if (this.#options.messagesPerIpPerMinute > 0) {
			this.#take(this.#ips, ip, this.#options.messagesPerIpPerMinute, now);
		}
		if (this.#options.messagesPerRecipientPerMinute > 0) {
			for (const recipient of new Set(recipients.map((address) => address.toLowerCase()))) {
				this.#take(this.#recipients, recipient, this.#options.messagesPerRecipientPerMinute, now);
			}
		}
	}

	#available(buckets: Map<string, Bucket>, key: string, limit: number, now: number): number {
		const bucket = buckets.get(key);
		return bucket ? Math.min(limit, bucket.tokens + (Math.max(0, now - bucket.updatedAt) * limit) / MINUTE_MS) : limit;
	}

	#take(buckets: Map<string, Bucket>, key: string, limit: number, now: number): void {
		const tokens = this.#available(buckets, key, limit, now);
		buckets.delete(key);
		buckets.set(key, { tokens: Math.max(0, tokens - 1), updatedAt: now });
		if (buckets.size > MAX_BUCKETS) {
			while (buckets.size > MAX_BUCKETS) buckets.delete(buckets.keys().next().value as string);
		}
	}
}
