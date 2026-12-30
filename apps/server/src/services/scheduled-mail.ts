import type { BlobStore } from "@rabbitmail/storage";
import type { SecretCipher } from "../auth/secret-cipher.ts";
import type { Account } from "../database/account-repository.ts";
import type { ScheduledMessageRecord, ScheduledMessageRepository, ScheduledMessageStatus } from "../database/scheduled-message-repository.ts";
import { eraseOutgoingAttachments, outgoingRecipients, parseOutgoingMailMessage, type OutgoingMailMessage } from "../mail/types.ts";
import { sendNativeMessage, type NativeSendServices } from "./native-send.ts";

export const DEFAULT_SCHEDULED_MESSAGE_LIMIT = 50;
export const MAX_SCHEDULE_DAYS = 366;
const PAST_TOLERANCE_MS = 60_000;
const SEND_LEASE_MS = 10 * 60_000;

export function scheduledBlobKey(id: string): string {
	return `scheduled/${id}`;
}

export class ScheduleError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 403 | 404 | 409 | 429,
	) {
		super(message);
		this.name = "ScheduleError";
	}
}

export interface ScheduledMessageSummary {
	id: string;
	sendAt: string;
	status: ScheduledMessageStatus;
	error: string | null;
	from: string | null;
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	encrypted: boolean;
	attachments: number;
	sizeBytes: number;
	createdAt: string;
}

interface StoredSummary {
	from: string | null;
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	encrypted: boolean;
	attachments: number;
}

export interface ScheduledMailOptions {
	repository: ScheduledMessageRepository;
	blobs: BlobStore;
	cipher: SecretCipher;
	accounts: { findById(id: string): Promise<Account | null>; isEnabled(id: string): Promise<boolean> };
	sending: () => NativeSendServices | undefined;
	limit: () => Promise<number>;
	log?: (message: string) => void;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function serialize(message: OutgoingMailMessage): Uint8Array {
	return encoder.encode(
		JSON.stringify({
			...message,
			...(message.attachments && {
				attachments: message.attachments.map((attachment) => ({
					filename: attachment.filename,
					contentType: attachment.contentType,
					content: Buffer.from(attachment.content).toString("base64"),
					...(attachment.contentId && { contentId: attachment.contentId }),
				})),
			}),
		}),
	);
}

export class ScheduledMailService {
	readonly #options: ScheduledMailOptions;
	#timer: ReturnType<typeof setInterval> | null = null;
	#running: Promise<number> | null = null;

	#sent: ((accountId: string, scheduledId: string, messageId: string) => Promise<void>) | undefined;

	constructor(options: ScheduledMailOptions) {
		this.#options = options;
	}

	onSent(handler: (accountId: string, scheduledId: string, messageId: string) => Promise<void>): void {
		this.#sent = handler;
	}

	async #encryptText(context: string, value: unknown): Promise<string> {
		return Buffer.from(await this.#options.cipher.encrypt(context, encoder.encode(JSON.stringify(value)))).toString("base64");
	}

	async #summary(record: ScheduledMessageRecord): Promise<ScheduledMessageSummary> {
		let stored: StoredSummary = { from: null, to: [], cc: [], bcc: [], subject: "", encrypted: false, attachments: 0 };

		try {
			stored = JSON.parse(
				decoder.decode(await this.#options.cipher.decrypt(`scheduled-summary:${record.id}`, Buffer.from(record.summary, "base64"))),
			) as StoredSummary;
		} catch {
			stored = { ...stored, subject: "Unreadable message" };
		}

		return {
			id: record.id,
			sendAt: record.sendAt,
			status: record.status,
			error: record.lastError,
			from: stored.from,
			to: stored.to,
			cc: stored.cc,
			bcc: stored.bcc,
			subject: stored.subject,
			encrypted: stored.encrypted,
			attachments: stored.attachments,
			sizeBytes: record.sizeBytes,
			createdAt: record.createdAt,
		};
	}

	async #checkTime(sendAt: Date, now: Date): Promise<void> {
		if (!Number.isFinite(sendAt.valueOf())) {
			throw new ScheduleError("The send time is invalid", 400);
		}

		if (sendAt.valueOf() < now.valueOf() - PAST_TOLERANCE_MS) {
			throw new ScheduleError("The send time has already passed", 400);
		}

		if (sendAt.valueOf() > now.valueOf() + MAX_SCHEDULE_DAYS * 24 * 60 * 60_000) {
			throw new ScheduleError(`Messages can be scheduled at most ${MAX_SCHEDULE_DAYS} days ahead`, 400);
		}
	}

	async schedule(
		owner: Account,
		message: OutgoingMailMessage,
		sendAt: Date,
		now = new Date(),
		options: { tracked?: boolean } = {},
	): Promise<ScheduledMessageSummary> {
		try {
			await this.#checkTime(sendAt, now);
			const limit = await this.#options.limit();

			if (limit <= 0) {
				throw new ScheduleError("Scheduled sending is turned off on this server", 403);
			}

			if ((await this.#options.repository.count(owner.id)) >= limit) {
				throw new ScheduleError(`You can have at most ${limit} scheduled messages. Send or cancel one first`, 429);
			}

			const sending = this.#options.sending();

			if (!sending || !(await sending.outboundMail.senderFor(owner.id, message.from))) {
				throw new ScheduleError(message.from ? "You cannot send from this address" : "This account cannot send mail", 403);
			}

			const id = crypto.randomUUID();
			const payload = serialize(message);
			const sizeBytes = payload.byteLength;
			const envelope = await this.#options.cipher.encrypt(`scheduled:${id}`, payload);
			payload.fill(0);
			const stored: StoredSummary = {
				from: message.from ?? null,
				to: message.to,
				cc: message.cc ?? [],
				bcc: message.bcc ?? [],
				subject: message.openpgp ? "" : message.subject,
				encrypted: message.openpgp !== undefined || (message.smime !== undefined && message.smime.type !== "signed"),
				attachments: message.attachments?.length ?? 0,
			};
			await this.#options.blobs.put(scheduledBlobKey(id), envelope);

			try {
				await this.#options.repository.insert(
					{
						id,
						accountId: owner.id,
						sendAt,
						summary: await this.#encryptText(`scheduled-summary:${id}`, stored),
						sizeBytes,
						tracked: options.tracked === true,
					},
					now,
				);
			} catch (error) {
				await this.#options.blobs.delete(scheduledBlobKey(id)).catch(() => undefined);
				throw error;
			}

			const record = await this.#options.repository.find(owner.id, id);

			if (!record) {
				throw new Error("The scheduled message disappeared");
			}

			return this.#summary(record);
		} finally {
			eraseOutgoingAttachments(message);
		}
	}

	async list(accountId: string): Promise<ScheduledMessageSummary[]> {
		return Promise.all((await this.#options.repository.list(accountId)).map((record) => this.#summary(record)));
	}

	async #payload(id: string): Promise<Record<string, unknown>> {
		const plaintext = await this.#options.cipher.decrypt(`scheduled:${id}`, await this.#options.blobs.get(scheduledBlobKey(id)));

		try {
			return JSON.parse(decoder.decode(plaintext)) as Record<string, unknown>;
		} finally {
			plaintext.fill(0);
		}
	}

	async message(accountId: string, id: string): Promise<{ summary: ScheduledMessageSummary; message: Record<string, unknown> }> {
		const record = await this.#options.repository.find(accountId, id);

		if (!record) {
			throw new ScheduleError("The scheduled message was not found", 404);
		}

		return { summary: await this.#summary(record), message: await this.#payload(id) };
	}

	async cancel(accountId: string, id: string): Promise<void> {
		const record = await this.#options.repository.find(accountId, id);

		if (!record) {
			throw new ScheduleError("The scheduled message was not found", 404);
		}

		if (!(await this.#options.repository.remove(accountId, id))) {
			throw new ScheduleError("The message is being sent right now", 409);
		}

		await this.#options.blobs.delete(scheduledBlobKey(id)).catch(() => undefined);
	}

	async reschedule(accountId: string, id: string, sendAt: Date, now = new Date()): Promise<ScheduledMessageSummary> {
		await this.#checkTime(sendAt, now);

		if (!(await this.#options.repository.find(accountId, id))) {
			throw new ScheduleError("The scheduled message was not found", 404);
		}

		if (!(await this.#options.repository.reschedule(accountId, id, sendAt))) {
			throw new ScheduleError("The message is being sent right now", 409);
		}

		const record = await this.#options.repository.find(accountId, id);

		if (!record) {
			throw new ScheduleError("The scheduled message was not found", 404);
		}

		return this.#summary(record);
	}

	async removeAccount(accountId: string): Promise<void> {
		for (const id of await this.#options.repository.idsForAccount(accountId)) {
			await this.#options.blobs.delete(scheduledBlobKey(id)).catch(() => undefined);
		}
	}

	start(intervalMs = 30_000): void {
		if (this.#timer) {
			return;
		}

		const tick = () => {
			void this.runOnce().catch((error) => {
				console.error("Scheduled mail delivery failed", error);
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

	async drain(): Promise<void> {
		this.stop();
		await this.#running?.catch(() => undefined);
	}

	runOnce(now = new Date()): Promise<number> {
		if (this.#running) {
			return this.#running;
		}

		this.#running = this.#run(now).finally(() => {
			this.#running = null;
		});
		return this.#running;
	}

	async #run(now: Date): Promise<number> {
		await this.#options.repository.abandonExpired(now);
		const claimed = await this.#options.repository.claimDue(25, SEND_LEASE_MS, now);
		let sent = 0;

		for (const record of claimed) {
			const error = await this.#deliver(record);

			if (error === null) {
				await this.#options.repository.finish(record.id);
				await this.#options.blobs.delete(scheduledBlobKey(record.id)).catch(() => undefined);
				sent += 1;
			} else {
				await this.#options.repository.fail(record.id, error);
				this.#options.log?.(`Scheduled message ${record.id} was not sent: ${error}`);
			}
		}

		return sent;
	}

	async #deliver(record: ScheduledMessageRecord): Promise<string | null> {
		const sending = this.#options.sending();

		if (!sending) {
			return "Sending mail is unavailable on this server";
		}

		const owner = await this.#options.accounts.findById(record.accountId);

		if (!owner || !(await this.#options.accounts.isEnabled(record.accountId))) {
			return "The account is turned off";
		}

		let message: OutgoingMailMessage;

		try {
			message = parseOutgoingMailMessage(await this.#payload(record.id), { allowFrom: true, maxMessageBytes: Number.MAX_SAFE_INTEGER });
		} catch {
			return "The scheduled message could not be read";
		}

		if (outgoingRecipients(message).length === 0) {
			return "The message has no recipients";
		}

		const outcome = await sendNativeMessage(owner, message, sending, record.tracked ? { trackingId: record.id } : {});

		if (!outcome.ok) {
			return outcome.error;
		}

		await this.#sent?.(owner.id, record.id, outcome.result.messageId).catch(() => undefined);
		return null;
	}
}
