import type { BlobStore } from "@rabbitmail/storage";
import type { SecretCipher } from "../auth/secret-cipher.ts";
import type { DkimKeyProvider } from "../database/dkim-key-repository.ts";
import type { HostedMailboxRepository } from "../database/hosted-mailbox-repository.ts";
import type { ClaimedOutboundDelivery, OutboundQueueRepository, QueueEntry, QueueSelection, QueueSummary } from "../database/outbound-queue-repository.ts";
import type { OutboundTransport } from "@rabbitmail/smtp";
import { mailLog } from "@rabbitmail/smtp";
import { composeRawMail, signRawMail } from "../mail/smtp-sender.ts";
import { isSrsAddress, type SenderRewriter } from "../mail/srs.ts";
import { outgoingRecipients, type OutgoingMailMessage } from "../mail/types.ts";
import type { AutocryptHeaderSource } from "./autocrypt.ts";
import type { DeliveryTracker } from "./delivery-tracking.ts";
import type { InboundMailDelivery } from "./inbound-mail-delivery.ts";

export interface NativeMailSender {
	id: string;
	email: string;
}

export interface NativeMailSubmission {
	messageId: string;
	queued: string[];
	raw: Buffer;
	sentAt: string;
}

export interface NativeMailSubmitter {
	senderFor(accountId: string, from?: string): Promise<NativeMailSender | null>;
	submit(accountId: string, message: OutgoingMailMessage, now?: Date, options?: SubmitOptions): Promise<NativeMailSubmission>;
}

export interface SubmitOptions {
	trackingId?: string;
	suppressed?: Array<{ email: string; detail: string }>;
}

export class NativeSenderUnavailableError extends Error {
	constructor() {
		super("Native sending requires an enabled mailbox on a verified hosted domain");
		this.name = "NativeSenderUnavailableError";
	}
}

export interface OutboundMailOptions {
	serverName: string;
	maxAgeMs?: number;
	leaseMs?: number;
	batchSize?: number;
	concurrency?: number;
	srs?: SenderRewriter;
	tracking?: DeliveryTracker;
	autocrypt?: AutocryptHeaderSource;
	requireTls?: () => boolean;
}

export const QUEUE_REMOVED_DETAIL = "Removed from the queue by an administrator";

const RETRY_DELAYS_MS = [5, 15, 30, 60, 120, 240, 480, 720].map((minutes) => minutes * 60 * 1000);
const DEFAULT_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

export function outboundBlobKey(messageId: string): string {
	return `outbound/m-${messageId}.bin`;
}

function domainOf(address: string): string {
	return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

function printable(value: string): string {
	return value.replace(/[^\x20-\x7e]+/gu, " ").trim();
}

function originalHeaders(raw: Uint8Array): string {
	const text = Buffer.from(raw.subarray(0, 64 * 1024)).toString("latin1");
	const end = text.indexOf("\r\n\r\n");
	return (end < 0 ? text : text.slice(0, end)).replace(/[^\t\r\n\x20-\x7e]/gu, "?");
}

export interface BounceFailure {
	recipient: string;
	detail: string;
}

export function composeBounce(serverName: string, sender: string, failures: BounceFailure[], raw: Uint8Array, now = new Date()): Uint8Array {
	const boundary = `rabbitmail-${crypto.randomUUID()}`;
	const lines = [
		`From: Mail Delivery System <mailer-daemon@${serverName}>`,
		`To: <${sender}>`,
		"Subject: Undelivered mail returned to sender",
		`Date: ${now.toUTCString().replace("GMT", "+0000")}`,
		`Message-ID: <${crypto.randomUUID()}@${serverName}>`,
		"Auto-Submitted: auto-replied",
		"MIME-Version: 1.0",
		`Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
		"",
		`--${boundary}`,
		"Content-Type: text/plain; charset=us-ascii",
		"",
		`This is the mail system at ${serverName}.`,
		"",
		"Your message could not be delivered to one or more recipients.",
		"It will not be retried.",
		"",
		...failures.flatMap((failure) => [`<${failure.recipient}>: ${printable(failure.detail)}`, ""]),
		`--${boundary}`,
		"Content-Type: message/delivery-status",
		"",
		`Reporting-MTA: dns; ${serverName}`,
		"",
		...failures.flatMap((failure) => [
			`Final-Recipient: rfc822; ${failure.recipient}`,
			"Action: failed",
			"Status: 5.0.0",
			`Diagnostic-Code: smtp; ${printable(failure.detail)}`,
			"",
		]),
		`--${boundary}`,
		"Content-Type: text/rfc822-headers",
		"",
		originalHeaders(raw),
		"",
		`--${boundary}--`,
		"",
	];
	return new TextEncoder().encode(lines.join("\r\n"));
}

interface DeliveryOutcome {
	delivery: ClaimedOutboundDelivery;
	status: "delivered" | "retry" | "failed";
	detail: string;
}

export class OutboundMailService implements NativeMailSubmitter {
	readonly #queue: OutboundQueueRepository;
	readonly #blobs: BlobStore;
	readonly #cipher: SecretCipher;
	readonly #mailboxes: HostedMailboxRepository;
	readonly #dkimKeys: DkimKeyProvider;
	readonly #transport: OutboundTransport;
	readonly #local: InboundMailDelivery;
	readonly #options: OutboundMailOptions;
	#running: Promise<number> | null = null;
	#rerun = false;
	#timer: ReturnType<typeof setInterval> | null = null;

	constructor(
		queue: OutboundQueueRepository,
		blobs: BlobStore,
		cipher: SecretCipher,
		mailboxes: HostedMailboxRepository,
		dkimKeys: DkimKeyProvider,
		transport: OutboundTransport,
		local: InboundMailDelivery,
		options: OutboundMailOptions,
	) {
		this.#queue = queue;
		this.#blobs = blobs;
		this.#cipher = cipher;
		this.#mailboxes = mailboxes;
		this.#dkimKeys = dkimKeys;
		this.#transport = transport;
		this.#local = local;
		this.#options = options;
	}

	async senderFor(accountId: string, from?: string): Promise<NativeMailSender | null> {
		const sender = await this.#mailboxes.findSender(accountId, from);
		return sender ? { id: sender.id, email: sender.email } : null;
	}

	async submit(accountId: string, message: OutgoingMailMessage, now = new Date(), options: SubmitOptions = {}): Promise<NativeMailSubmission> {
		const sender = await this.#mailboxes.findSender(accountId, message.from);

		if (!sender) {
			throw new NativeSenderUnavailableError();
		}

		await this.#dkimKeys.ensure(sender.domainId);
		const key = await this.#dkimKeys.signingKey(sender.domainId);

		if (!key) {
			throw new Error("Domain signing key is unavailable");
		}

		const autocrypt = await this.#options.autocrypt?.header(sender.id, sender.email, now).catch((error: unknown) => {
			console.error("Autocrypt header could not be built", error);
			return null;
		});
		const skipped = new Set((options.suppressed ?? []).map((entry) => entry.email.toLowerCase()));
		const recipients = outgoingRecipients(message).filter((recipient) => !skipped.has(recipient.toLowerCase()));
		const reported = Object.keys(message.headers ?? {}).some((name) => name.toLowerCase() === "cfbl-address");
		const composed = await composeRawMail(
			{ email: sender.email, displayName: message.fromName ?? sender.displayName },
			options.trackingId && !reported ? { ...message, headers: { ...message.headers, "CFBL-Address": `${sender.email}; report=arf` } } : message,
			now,
			{
				domainName: sender.domainName,
				selector: key.selector,
				privateKey: key.privateKey,
			},
			autocrypt ? { autocrypt } : {},
		);

		try {
			await this.#enqueue(sender, composed.messageId, recipients, composed.raw, now, sender.email, options.trackingId, options.suppressed);
		} catch (error) {
			composed.raw.fill(0);
			throw error;
		}

		return {
			messageId: composed.messageId,
			queued: recipients,
			raw: composed.raw,
			sentAt: composed.sentAt,
		};
	}

	async submitRaw(
		accountId: string,
		recipients: string[],
		raw: Uint8Array,
		headerMessageId: string,
		now = new Date(),
		from?: string,
		envelopeFrom?: string,
	): Promise<string> {
		const sender = await this.#mailboxes.findSender(accountId, from);

		if (!sender) {
			throw new NativeSenderUnavailableError();
		}

		await this.#dkimKeys.ensure(sender.domainId);
		const key = await this.#dkimKeys.signingKey(sender.domainId);

		if (!key) {
			throw new Error("Domain signing key is unavailable");
		}

		const signed = await signRawMail(raw, {
			domainName: sender.domainName,
			selector: key.selector,
			privateKey: key.privateKey,
		});

		try {
			return await this.#enqueue(sender, headerMessageId, recipients, signed, now, envelopeFrom);
		} finally {
			signed.fill(0);
		}
	}

	async forwardRaw(
		accountId: string,
		recipients: string[],
		raw: Uint8Array,
		headerMessageId: string,
		now = new Date(),
		envelopeFrom?: string,
	): Promise<string> {
		const sender = await this.#mailboxes.findSender(accountId);

		if (!sender) {
			throw new NativeSenderUnavailableError();
		}

		return await this.#enqueue(sender, headerMessageId, recipients, raw, now, envelopeFrom);
	}

	async relayBounce(accountId: string, recipient: string, raw: Uint8Array, now = new Date()): Promise<string> {
		const header = Buffer.from(raw.subarray(0, 64 * 1024))
			.toString("latin1")
			.match(/^message-id:[ \t]*(<[^<>\s]{1,990}>)/imu)?.[1];
		return this.#enqueue({ id: accountId, email: "" }, header ?? `<${crypto.randomUUID()}@${this.#options.serverName}>`, [recipient], raw, now);
	}

	async #enqueue(
		sender: { id: string; email: string },
		headerMessageId: string,
		recipients: string[],
		raw: Uint8Array,
		now: Date,
		envelopeFrom = sender.email,
		trackingId?: string,
		suppressed?: Array<{ email: string; detail: string }>,
	): Promise<string> {
		const id = crypto.randomUUID();
		const encrypted = await this.#cipher.encrypt(`outbound:${id}`, raw);
		await this.#blobs.put(outboundBlobKey(id), encrypted);
		const tracking = trackingId ? this.#options.tracking : undefined;

		try {
			await tracking?.attach(
				{ trackingId: trackingId!, accountId: sender.id, outboundId: id, headerMessageId, recipients, ...(suppressed && { suppressed }) },
				now,
			);
		} catch (error) {
			await this.#blobs.delete(outboundBlobKey(id)).catch(() => undefined);
			throw error;
		}

		try {
			await this.#queue.enqueue(
				{
					id,
					accountId: sender.id,
					envelopeFrom,
					headerMessageId,
					sizeBytes: raw.byteLength,
					recipients,
					expiresAt: new Date(now.valueOf() + (this.#options.maxAgeMs ?? DEFAULT_MAX_AGE_MS)),
				},
				now,
			);
		} catch (error) {
			await this.#blobs.delete(outboundBlobKey(id)).catch(() => undefined);
			await tracking?.forget(trackingId!).catch(() => undefined);
			throw error;
		}

		mailLog("outbound.queued", {
			id,
			from: envelopeFrom,
			to: recipients,
			bytes: raw.byteLength,
		});

		if (this.#timer) {
			void this.runOnce().catch((error) => {
				console.error("Outbound mail delivery failed", error);
			});
		}

		return id;
	}

	async queue(search: string, limit: number, now = new Date()): Promise<{ entries: QueueEntry[]; summary: QueueSummary }> {
		const [entries, summary] = await Promise.all([this.#queue.list(search, limit, now), this.#queue.summary()]);
		return { entries, summary };
	}

	async retry(selection: QueueSelection, now = new Date()): Promise<number> {
		const changed = await this.#queue.retry(selection, now);

		if (changed > 0) {
			void this.runOnce().catch((error) => {
				console.error("Outbound mail delivery failed", error);
			});
		}

		return changed;
	}

	async remove(selection: { ids: string[] } | { domain: string }, now = new Date()): Promise<number> {
		const removed = await this.#queue.remove(selection, now);
		const messages = new Set<string>();

		for (const delivery of removed) {
			messages.add(delivery.messageId);
			await this.#options.tracking
				?.record(delivery.messageId, delivery.recipient, "bounced", delivery.attempts, QUEUE_REMOVED_DETAIL, now)
				.catch((error: unknown) => {
					console.error("Delivery status could not be recorded", error);
				});
			mailLog("outbound.removed", {
				id: delivery.messageId,
				from: delivery.envelopeFrom,
				to: [delivery.recipient],
				attempt: delivery.attempts,
				detail: QUEUE_REMOVED_DETAIL,
			});
		}

		for (const messageId of messages) {
			await this.#finishMessage(messageId);
		}

		return removed.length;
	}

	async drain(): Promise<void> {
		this.stop();
		await this.#running?.catch(() => undefined);
	}

	start(intervalMs = 30_000): void {
		if (this.#timer) {
			return;
		}

		const tick = () => {
			void this.runOnce().catch((error) => {
				console.error("Outbound mail delivery failed", error);
			});
		};
		this.#timer = setInterval(tick, intervalMs);
		tick();
	}

	stop(): void {
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = null;
		}
	}

	runOnce(now = new Date()): Promise<number> {
		if (this.#running) {
			this.#rerun = true;
			return this.#running;
		}

		this.#running = this.#run(now).finally(() => {
			this.#running = null;

			if (this.#rerun && this.#timer) {
				this.#rerun = false;
				void this.runOnce().catch((error) => {
					console.error("Outbound mail delivery failed", error);
				});
			}
		});
		return this.#running;
	}

	async #run(now: Date): Promise<number> {
		const claimed = await this.#queue.claimDue(this.#options.batchSize ?? 100, this.#options.leaseMs ?? 30 * 60 * 1000, now);
		const messages = new Map<string, ClaimedOutboundDelivery[]>();

		for (const delivery of claimed) {
			const group = messages.get(delivery.messageId) ?? [];
			group.push(delivery);
			messages.set(delivery.messageId, group);
		}

		const pending = [...messages.values()];
		const concurrency = this.#options.concurrency ?? 5;

		while (pending.length > 0) {
			await Promise.all(
				pending.splice(0, concurrency).map((deliveries) =>
					this.#deliverMessage(deliveries, now).catch((error) => {
						console.error("Outbound mail delivery failed", error);
					}),
				),
			);
		}

		return claimed.length;
	}

	async #deliverMessage(deliveries: ClaimedOutboundDelivery[], now: Date): Promise<void> {
		const first = deliveries[0];

		if (!first) {
			return;
		}

		let raw: Uint8Array;

		try {
			raw = await this.#cipher.decrypt(`outbound:${first.messageId}`, await this.#blobs.get(outboundBlobKey(first.messageId)));
		} catch (error) {
			console.error("Queued outbound message is unreadable", error);
			await Promise.all(
				deliveries.map(async (delivery) => {
					await this.#queue.markFailed(delivery, "Queued message could not be read", now);
					await this.#track(delivery, "bounced", "Queued message could not be read", now);
				}),
			);
			await this.#finishMessage(first.messageId);
			return;
		}

		try {
			const byDomain = new Map<string, ClaimedOutboundDelivery[]>();

			for (const delivery of deliveries) {
				const domain = domainOf(delivery.recipient);
				const group = byDomain.get(domain) ?? [];
				group.push(delivery);
				byDomain.set(domain, group);
			}

			const outcomes = (await Promise.all([...byDomain].map(([domain, group]) => this.#deliverDomain(domain, group, raw)))).flat();
			const failures: BounceFailure[] = [];

			for (const outcome of outcomes) {
				const entry = {
					id: outcome.delivery.messageId,
					from: outcome.delivery.envelopeFrom,
					to: [outcome.delivery.recipient],
					attempt: outcome.delivery.attempts + 1,
					detail: outcome.detail,
				};

				if (outcome.status === "delivered") {
					await this.#queue.markDelivered(outcome.delivery, now);
					await this.#track(outcome.delivery, "delivered", outcome.detail, now);
					mailLog("outbound.delivered", entry);
					continue;
				}

				const nextAttempt = new Date(now.valueOf() + (RETRY_DELAYS_MS[Math.min(outcome.delivery.attempts, RETRY_DELAYS_MS.length - 1)] ?? 0));
				const expired = nextAttempt.valueOf() >= new Date(outcome.delivery.expiresAt).valueOf();

				if (outcome.status === "retry" && !expired) {
					await this.#queue.reschedule(outcome.delivery, nextAttempt, outcome.detail, now);
					await this.#track(outcome.delivery, "deferred", outcome.detail, now);
					mailLog("outbound.deferred", { ...entry, next: nextAttempt.toISOString() });
					continue;
				}

				const reason =
					outcome.status === "retry" ? `Delivery was abandoned after ${outcome.delivery.attempts + 1} attempts: ${outcome.detail}` : outcome.detail;
				await this.#queue.markFailed(outcome.delivery, reason, now);
				await this.#track(outcome.delivery, "bounced", reason, now);
				mailLog("outbound.bounced", { ...entry, detail: reason });
				failures.push({ recipient: outcome.delivery.recipient, detail: reason });
			}

			if (failures.length > 0) {
				await this.#bounce(first.envelopeFrom, first.accountId, failures, raw, now);
			}
		} finally {
			raw.fill(0);
		}

		await this.#finishMessage(first.messageId);
	}

	async #track(delivery: ClaimedOutboundDelivery, status: "delivered" | "deferred" | "bounced", detail: string, now: Date): Promise<void> {
		await this.#options.tracking?.record(delivery.messageId, delivery.recipient, status, delivery.attempts + 1, detail, now).catch((error: unknown) => {
			console.error("Delivery status could not be recorded", error);
		});
	}

	async #finishMessage(messageId: string): Promise<void> {
		if (await this.#queue.removeIfFinished(messageId)) {
			await this.#blobs.delete(outboundBlobKey(messageId)).catch(() => undefined);
		}
	}

	async #deliverDomain(domain: string, deliveries: ClaimedOutboundDelivery[], raw: Uint8Array): Promise<DeliveryOutcome[]> {
		const first = deliveries[0];

		if (!first) {
			return [];
		}

		try {
			if (await this.#mailboxes.hostsDomain(domain)) {
				return await Promise.all(deliveries.map((delivery) => this.#deliverLocal(delivery, raw)));
			}

			const results = await this.#transport.deliver(
				first.envelopeFrom,
				domain,
				deliveries.map((delivery) => delivery.recipient),
				raw,
				this.#options.requireTls?.() ? { requireTls: true } : undefined,
			);
			return deliveries.map((delivery) => {
				const result = results.find((entry) => entry.recipient === delivery.recipient);
				return {
					delivery,
					status: result?.status ?? "retry",
					detail: result?.detail ?? "Delivery result is unknown",
				};
			});
		} catch (error) {
			const text = error instanceof Error ? error.message : "Delivery failed";
			return deliveries.map((delivery) => ({ delivery, status: "retry", detail: text }));
		}
	}

	async #deliverLocal(delivery: ClaimedOutboundDelivery, raw: Uint8Array): Promise<DeliveryOutcome> {
		const result = await this.#local.deliver(
			{
				sender: delivery.envelopeFrom,
				recipients: [delivery.recipient],
				remoteAddress: "127.0.0.1",
				helo: this.#options.serverName,
				secure: true,
			},
			raw,
		);
		const recipient = result.recipients[0];

		if (recipient?.delivered) {
			return { delivery, status: "delivered", detail: "Delivered locally" };
		}

		if (recipient?.reason === "temporary-failure") {
			return { delivery, status: "retry", detail: "Mailbox is temporarily unavailable" };
		}

		return {
			delivery,
			status: "failed",
			detail: recipient?.reason === "storage-limit" ? "Mailbox storage limit reached" : "Mailbox does not exist",
		};
	}

	async #bounce(sender: string, accountId: string, failures: BounceFailure[], raw: Uint8Array, now: Date): Promise<void> {
		if (!sender) {
			return;
		}

		if (isSrsAddress(sender)) {
			const original = this.#options.srs?.reverse(sender, now);

			if (!original) {
				mailLog("outbound.bounce-dropped", { from: sender, detail: "Forwarding address is not valid" });
				return;
			}

			const notice = composeBounce(this.#options.serverName, original, failures, raw, now);

			try {
				await this.relayBounce(accountId, original, notice, now);
			} catch (error) {
				console.error(`Bounce for ${original} could not be queued`, error);
			} finally {
				notice.fill(0);
			}

			return;
		}

		const bounce = composeBounce(this.#options.serverName, sender, failures, raw, now);

		try {
			const result = await this.#local.deliver(
				{
					sender: "",
					recipients: [sender],
					remoteAddress: "127.0.0.1",
					helo: this.#options.serverName,
					secure: true,
				},
				bounce,
			);

			if (!result.recipients[0]?.delivered) {
				console.error(`Bounce for ${sender} could not be stored`);
			}
		} catch (error) {
			console.error(`Bounce for ${sender} could not be stored`, error);
		} finally {
			bounce.fill(0);
		}
	}
}
