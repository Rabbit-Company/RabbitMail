import type { DeliveryTrackingRepository, TrackedMessage, TrackedStatus } from "../database/delivery-tracking-repository.ts";
import type { WebhookEventType } from "./webhooks.ts";

export interface DeliveryTracker {
	attach(value: { trackingId: string; accountId: string; outboundId: string; headerMessageId: string; recipients: string[] }, now?: Date): Promise<void>;
	record(outboundId: string, recipient: string, status: TrackedStatus, attempts: number, detail: string | null, now?: Date): Promise<void>;
	forget(trackingId: string): Promise<void>;
}

export interface WebhookEmitter {
	emit(accountId: string, type: WebhookEventType, data: Record<string, unknown>, now?: Date): Promise<void>;
}

export type TrackedOverall = "queued" | "deferred" | "delivered" | "bounced" | "partially_delivered";

export function overallStatus(message: TrackedMessage): TrackedOverall {
	const statuses = new Set(message.recipients.map((recipient) => recipient.status));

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

const EVENTS: Partial<Record<TrackedStatus, WebhookEventType>> = {
	delivered: "email.delivered",
	deferred: "email.delivery_delayed",
	bounced: "email.bounced",
};

export class DeliveryTracking implements DeliveryTracker {
	readonly #repository: DeliveryTrackingRepository;
	readonly #webhooks: WebhookEmitter | undefined;

	constructor(repository: DeliveryTrackingRepository, webhooks?: WebhookEmitter) {
		this.#repository = repository;
		this.#webhooks = webhooks;
	}

	attach(value: { trackingId: string; accountId: string; outboundId: string; headerMessageId: string; recipients: string[] }, now = new Date()): Promise<void> {
		return this.#repository.attach(value, now);
	}

	async record(outboundId: string, recipient: string, status: TrackedStatus, attempts: number, detail: string | null, now = new Date()): Promise<void> {
		const change = await this.#repository.update(outboundId, recipient, status, attempts, detail, now);
		const type = EVENTS[status];

		if (!change || !type || !this.#webhooks || (status === "deferred" && change.previous === "deferred")) {
			return;
		}

		await this.#webhooks.emit(
			change.accountId,
			type,
			{
				id: change.trackingId,
				messageId: change.headerMessageId,
				to: recipient.toLowerCase(),
				attempts,
				...(status !== "delivered" && detail && { detail }),
			},
			now,
		);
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
}
