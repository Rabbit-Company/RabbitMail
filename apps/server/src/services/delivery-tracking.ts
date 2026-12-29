import type {
	DeliveryTrackingRepository,
	ReportedMessage,
	TrackedAttachment,
	TrackedMessage,
	TrackedStatus,
} from "../database/delivery-tracking-repository.ts";
import type { Suppression, SuppressionReason, SuppressionRepository } from "../database/suppression-repository.ts";
import { mailboxMissing } from "../mail/bounce-reason.ts";
import type { WebhookEventType } from "./webhooks.ts";

export interface DeliveryTracker {
	attach(value: TrackedAttachment, now?: Date): Promise<void>;
	record(outboundId: string, recipient: string, status: TrackedStatus, attempts: number, detail: string | null, now?: Date): Promise<void>;
	forget(trackingId: string): Promise<void>;
}

export interface WebhookEmitter {
	emit(accountId: string, type: WebhookEventType, data: Record<string, unknown>, now?: Date): Promise<void>;
}

export type TrackedOverall = "queued" | "deferred" | "delivered" | "bounced" | "partially_delivered";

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

export const REPUTATION_DAYS = 7;
export const HARD_BOUNCE_RATE_LIMIT = 0.01;
export const COMPLAINT_RATE_LIMIT = 0.003;
export const COMPLAINT_DETAIL = "The recipient reported this message as unwanted";

export function overallStatus(message: TrackedMessage): TrackedOverall {
	const statuses = new Set(
		message.recipients.map((recipient) => (recipient.status === "suppressed" ? "bounced" : recipient.status === "complained" ? "delivered" : recipient.status)),
	);

	if (statuses.has("queued")) {
		return "queued";
	}

	if (statuses.has("deferred")) {
		return "deferred";
	}

	if (statuses.size === 1 && statuses.has("delivered")) {
		return "delivered";
	}

	return statuses.has("delivered") ? "partially_delivered" : "bounced";
}

export function suppressionDetail(entry: Suppression): string {
	const since = entry.createdAt.slice(0, 10);

	switch (entry.reason) {
		case "bounce":
			return `Not sent. The address is suppressed since ${since} because its mailbox does not exist`;
		case "complaint":
			return `Not sent. The address is suppressed since ${since} because the recipient reported a message as unwanted`;
		default:
			return `Not sent. The address was added to the suppression list on ${since}`;
	}
}

function rate(part: number, whole: number): number {
	return whole > 0 ? Math.round((part / whole) * 100_000) / 100_000 : 0;
}

const EVENTS: Partial<Record<TrackedStatus, WebhookEventType>> = {
	delivered: "email.delivered",
	deferred: "email.delivery_delayed",
	bounced: "email.bounced",
	suppressed: "email.suppressed",
	complained: "email.complained",
};

export class DeliveryTracking implements DeliveryTracker {
	readonly #repository: DeliveryTrackingRepository;
	readonly #webhooks: WebhookEmitter | undefined;
	readonly #suppressions: SuppressionRepository | undefined;

	constructor(repository: DeliveryTrackingRepository, webhooks?: WebhookEmitter, suppressions?: SuppressionRepository) {
		this.#repository = repository;
		this.#webhooks = webhooks;
		this.#suppressions = suppressions;
	}

	async attach(value: TrackedAttachment, now = new Date()): Promise<void> {
		await this.#repository.attach(value, now);

		for (const entry of value.suppressed ?? []) {
			await this.#emit(value.accountId, "suppressed", value.trackingId, value.headerMessageId, entry.email, 0, entry.detail, now);
		}
	}

	async record(outboundId: string, recipient: string, status: TrackedStatus, attempts: number, detail: string | null, now = new Date()): Promise<void> {
		const change = await this.#repository.update(outboundId, recipient, status, attempts, detail, now);

		if (!change) {
			return;
		}

		if (status === "bounced" && mailboxMissing(detail)) {
			await this.#suppress(change.accountId, recipient, "bounce", detail, now);
		}

		if (status === "deferred" && change.previous === "deferred") {
			return;
		}

		await this.#emit(change.accountId, status, change.trackingId, change.headerMessageId, recipient, attempts, detail, now);
	}

	reported(headerMessageId: string): Promise<ReportedMessage | null> {
		return this.#repository.findByHeader(headerMessageId);
	}

	async bouncedLater(message: ReportedMessage, recipient: string, detail: string, status: string | null, now = new Date()): Promise<boolean> {
		const tracked = message.recipients.find((entry) => entry.email === recipient.toLowerCase());

		if (!tracked || !(await this.#repository.report(message.trackingId, recipient, "delivered", "bounced", detail, now))) {
			return false;
		}

		if (mailboxMissing(detail, status)) {
			await this.#suppress(message.accountId, recipient, "bounce", detail, now);
		}

		await this.#emit(message.accountId, "bounced", message.trackingId, message.headerMessageId, recipient, tracked.attempts, detail, now);
		return true;
	}

	async complained(message: ReportedMessage, recipient: string, now = new Date()): Promise<boolean> {
		const tracked = message.recipients.find((entry) => entry.email === recipient.toLowerCase());

		if (!tracked || !(await this.#repository.report(message.trackingId, recipient, "delivered", "complained", COMPLAINT_DETAIL, now))) {
			return false;
		}

		await this.#suppress(message.accountId, recipient, "complaint", COMPLAINT_DETAIL, now);
		await this.#emit(message.accountId, "complained", message.trackingId, message.headerMessageId, recipient, tracked.attempts, null, now);
		return true;
	}

	async reputation(accountId: string, now = new Date()): Promise<SendingReputation> {
		const since = new Date(now.valueOf() - REPUTATION_DAYS * 24 * 60 * 60 * 1000);
		const counts = await this.#repository.counts(accountId, since);
		const sent = counts.delivered + counts.bounced + counts.complained;
		const hardBounced = Math.min(counts.bounced, (await this.#suppressions?.addedSince(accountId, "bounce", since)) ?? 0);
		return {
			days: REPUTATION_DAYS,
			sent,
			delivered: counts.delivered + counts.complained,
			bounced: counts.bounced,
			hardBounced,
			complained: counts.complained,
			suppressed: counts.suppressed,
			hardBounceRate: rate(hardBounced, sent),
			complaintRate: rate(counts.complained, counts.delivered + counts.complained),
			hardBounceRateLimit: HARD_BOUNCE_RATE_LIMIT,
			complaintRateLimit: COMPLAINT_RATE_LIMIT,
		};
	}

	senders(now = new Date()): Promise<string[]> {
		return this.#repository.senders(new Date(now.valueOf() - REPUTATION_DAYS * 24 * 60 * 60 * 1000));
	}

	forget(trackingId: string): Promise<void> {
		return this.#repository.remove(trackingId);
	}

	find(accountId: string, id: string): Promise<TrackedMessage | null> {
		return this.#repository.find(accountId, id);
	}

	prune(now = new Date()): Promise<void> {
		return this.#repository.prune(now);
	}

	async #suppress(accountId: string, recipient: string, reason: SuppressionReason, detail: string | null, now: Date): Promise<void> {
		await this.#suppressions?.add(accountId, recipient, reason, detail, now).catch((error: unknown) => {
			console.error("The address could not be added to the suppression list", error);
		});
	}

	async #emit(
		accountId: string,
		status: TrackedStatus,
		trackingId: string,
		headerMessageId: string,
		recipient: string,
		attempts: number,
		detail: string | null,
		now: Date,
	): Promise<void> {
		const type = EVENTS[status];

		if (!type || !this.#webhooks) {
			return;
		}

		await this.#webhooks.emit(
			accountId,
			type,
			{
				id: trackingId,
				messageId: headerMessageId,
				to: recipient.toLowerCase(),
				attempts,
				...(status !== "delivered" && detail && { detail }),
			},
			now,
		);
	}
}
