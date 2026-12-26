import type { InboundEnvelope } from "@rabbitmail/smtp";
import type { MessageAssessment } from "../mail/mail-analyzer.ts";
import { encodeLocalStoredMailMessage, type VaultObjectDescriptor } from "@rabbitmail/protocol";
import type { HostedMailbox, HostedMailboxRepository } from "../database/hosted-mailbox-repository.ts";
import type { MailReceiptRecorder } from "../database/mail-usage-repository.ts";
import type { VaultObjectRepository } from "../database/vault-object-repository.ts";
import type { EncryptedMessageStore } from "./encrypted-message-store.ts";
import type { DeliveredMail } from "./mail-rules.ts";
import { StorageQuotaExceededError, type StorageQuotaPolicy } from "./quota-service.ts";
import { encryptedMailSummary } from "../mail/mail-summary.ts";
import { mailPreview, type NewMailNotifier } from "./push-notifier.ts";
import type { ReceivedMail } from "./received-mail-webhooks.ts";

export type { InboundEnvelope };

export interface InboundRecipientResult {
	email: string;
	delivered: boolean;
	reason?: "mailbox-unavailable" | "storage-limit" | "temporary-failure";
	duplicate?: boolean;
}

export interface InboundDeliveryResult {
	id: string;
	recipients: InboundRecipientResult[];
}

export interface DeliveryFiling {
	folder: string | null;
	flags: string[];
}

export interface DeliveryFiler {
	file(accountId: string, raw: Uint8Array, recipient: string): Promise<DeliveryFiling | null>;
}

export interface InboundMailDelivery {
	acceptsRecipient(email: string): Promise<boolean>;
	deliver(envelope: InboundEnvelope, raw: Uint8Array, assessment?: MessageAssessment): Promise<InboundDeliveryResult>;
}

function safeHeaderValue(value: string, fallback: string): string {
	const normalized = value.replace(/[\r\n\0]/gu, "").trim();
	return normalized.slice(0, 255) || fallback;
}

function traceHeader(serverName: string, mailbox: HostedMailbox, envelope: InboundEnvelope, id: string, receivedAt: Date): Uint8Array {
	const helo = safeHeaderValue(envelope.helo, "unknown");
	const remoteAddress = safeHeaderValue(envelope.remoteAddress, "unknown");
	const sender = safeHeaderValue(envelope.sender, "");
	const returnPath = sender ? `<${sender}>` : "<>";
	const value = [
		`Return-Path: ${returnPath}`,
		`Received: from ${helo} ([${remoteAddress}])`,
		`\tby ${serverName} with ${envelope.secure ? "ESMTPS" : "ESMTP"} id ${id}`,
		`\tfor <${mailbox.email}>; ${receivedAt.toUTCString()}`,
		...(envelope.addedHeaders ?? []).map((line) => line.replace(/\0/gu, "")),
		"",
	].join("\r\n");
	return new TextEncoder().encode(value);
}

function prepend(prefix: Uint8Array, raw: Uint8Array): Uint8Array {
	const output = new Uint8Array(prefix.length + raw.length);
	output.set(prefix);
	output.set(raw, prefix.length);
	return output;
}

async function digest(value: Uint8Array | string): Promise<string> {
	const source = typeof value === "string" ? new TextEncoder().encode(value) : value;
	const copy = new Uint8Array(source.byteLength);
	copy.set(source);
	const hash = await crypto.subtle.digest("SHA-256", copy);
	return Buffer.from(hash).toString("base64url");
}

export class EncryptedInboundMailDelivery implements InboundMailDelivery {
	readonly #mailboxes: HostedMailboxRepository;
	readonly #objects: VaultObjectRepository;
	readonly #messages: EncryptedMessageStore;
	readonly #quota: StorageQuotaPolicy;
	readonly #serverName: string;
	readonly #maxMessageBytes: () => number;
	readonly #receipts: MailReceiptRecorder | undefined;
	#rules: { afterDelivery(mail: DeliveredMail): Promise<void> } | undefined;
	#replies: { afterDelivery(mail: DeliveredMail): Promise<void> } | undefined;
	#filer: DeliveryFiler | undefined;
	#notifier: NewMailNotifier | undefined;
	#received: { received(mail: ReceivedMail): Promise<void> } | undefined;

	useReceivedListener(listener: { received(mail: ReceivedMail): Promise<void> }): void {
		this.#received = listener;
	}

	useNotifier(notifier: NewMailNotifier): void {
		this.#notifier = notifier;
	}

	useFiler(filer: DeliveryFiler): void {
		this.#filer = filer;
	}

	useRules(rules: { afterDelivery(mail: DeliveredMail): Promise<void> }): void {
		this.#rules = rules;
	}

	useReplyWatcher(watcher: { afterDelivery(mail: DeliveredMail): Promise<void> }): void {
		this.#replies = watcher;
	}

	constructor(
		mailboxes: HostedMailboxRepository,
		objects: VaultObjectRepository,
		messages: EncryptedMessageStore,
		quota: StorageQuotaPolicy,
		serverName: string,
		maxMessageBytes: number | (() => number),
		receipts?: MailReceiptRecorder,
	) {
		this.#receipts = receipts;
		this.#mailboxes = mailboxes;
		this.#objects = objects;
		this.#messages = messages;
		this.#quota = quota;
		this.#serverName = safeHeaderValue(serverName, "localhost");
		this.#maxMessageBytes = typeof maxMessageBytes === "number" ? () => maxMessageBytes : maxMessageBytes;
	}

	async acceptsRecipient(email: string): Promise<boolean> {
		if (await this.#mailboxes.findDeliverable(email)) {
			return true;
		}

		await this.#mailboxes.recordRefusal(email).catch((error: unknown) => console.error("Alias statistics could not be recorded", error));
		return false;
	}

	async deliver(envelope: InboundEnvelope, raw: Uint8Array, assessment?: MessageAssessment): Promise<InboundDeliveryResult> {
		if (raw.byteLength > this.#maxMessageBytes()) {
			throw new RangeError("Inbound message size is invalid");
		}

		const id = crypto.randomUUID();
		const receivedAt = new Date();
		const recipients = [...new Set(envelope.recipients.map((email) => email.toLowerCase()))];
		const contentId = await digest(raw);
		const resolved = await Promise.all(recipients.map(async (email) => ({ email, mailbox: await this.#mailboxes.findDeliverable(email) })));
		const deliveries = new Map<string, Promise<InboundRecipientResult>>();

		for (const { mailbox } of resolved) {
			if (mailbox && !deliveries.has(mailbox.id)) {
				deliveries.set(mailbox.id, this.#deliverTo(mailbox, envelope, raw, id, contentId, receivedAt, assessment));
			}
		}

		const results = await Promise.all(
			resolved.map(async ({ email, mailbox }): Promise<InboundRecipientResult> => {
				if (!mailbox) {
					return { email, delivered: false, reason: "mailbox-unavailable" };
				}

				const result = await (deliveries.get(mailbox.id) as Promise<InboundRecipientResult>);
				return { ...result, email };
			}),
		);

		const counted = new Set<string>();

		for (const [index, { mailbox }] of resolved.entries()) {
			if (mailbox?.alias && results[index]?.delivered && !results[index]?.duplicate && !counted.has(mailbox.alias)) {
				counted.add(mailbox.alias);
				await this.#mailboxes
					.recordAliasDelivery(mailbox.alias, receivedAt)
					.catch((error: unknown) => console.error("Alias statistics could not be recorded", error));
			}
		}

		return { id, recipients: results.map(({ duplicate: _duplicate, ...result }) => result) };
	}

	async #deliverTo(
		mailbox: HostedMailbox,
		envelope: InboundEnvelope,
		raw: Uint8Array,
		id: string,
		contentId: string,
		receivedAt: Date,
		assessment: MessageAssessment | undefined,
	): Promise<InboundRecipientResult> {
		const objectId = await digest(`${contentId}\0${envelope.sender.toLowerCase()}\0${mailbox.email}`);
		const descriptor: VaultObjectDescriptor = {
			accountId: `native:${mailbox.id}`,
			objectId: `smtp:${objectId}`,
			purpose: "message",
		};
		const existing = await this.#objects.findByDescriptor(mailbox.id, descriptor);

		if (existing) {
			return { email: mailbox.email, delivered: true, duplicate: true };
		}

		const verdict = assessment?.forRecipient(mailbox.address);
		const analyzedJunk = verdict ? verdict.junk : envelope.junk === true;
		const traced = prepend(traceHeader(this.#serverName, mailbox, envelope, id, receivedAt), raw);
		const filing = analyzedJunk
			? null
			: await this.#filer?.file(mailbox.id, traced, mailbox.address).catch((error: unknown) => {
					console.error("Filter rules could not run", error instanceof Error ? error.message : error);
					return null;
				});
		const junk = analyzedJunk || filing?.folder === "Junk";
		const folder = junk ? "Junk" : (filing?.folder ?? "INBOX");
		const plaintext = encodeLocalStoredMailMessage(
			{
				mailbox: folder,
				uidValidity: "1",
				uid: receivedAt.valueOf(),
				flags: filing?.flags ?? [],
				internalDate: receivedAt.toISOString(),
			},
			traced,
			verdict?.analysis,
		);
		try {
			const reservation = await this.#quota.reserveStorage(mailbox.id, plaintext.byteLength);

			try {
				const encrypted = await this.#messages.put(mailbox.id, mailbox.vaultRegistration, descriptor, plaintext);
				const summary = await encryptedMailSummary(mailbox.vaultRegistration, descriptor, plaintext);

				try {
					const stored = await this.#objects.save(mailbox.id, encrypted, undefined, summary);
					await reservation.complete();
					await this.#receipts
						?.recordReceived(mailbox.id, junk, receivedAt)
						.catch((error: unknown) => console.error("Mail statistics could not be recorded", error));
					await this.#rules
						?.afterDelivery({ mailbox, envelope, raw: traced, junk, receivedAt })
						.catch((error: unknown) => console.error("Mail rules could not run", error));
					await this.#replies
						?.afterDelivery({ mailbox, envelope, raw: traced, junk, receivedAt })
						.catch((error: unknown) => console.error("Reply reminders could not be checked", error));
					await this.#received
						?.received({ id, mailId: stored.id, mailbox, envelope, raw: traced, size: raw.byteLength, folder, junk, receivedAt })
						.catch((error: unknown) => console.error("Incoming mail webhook could not be queued", error instanceof Error ? error.message : error));

					if (this.#notifier && !junk && (!filing?.folder || filing.folder === "INBOX") && !filing?.flags.includes("\\Seen")) {
						const preview = mailPreview(traced);
						void this.#notifier
							.newMail({ accountId: mailbox.id, mailbox: mailbox.email, count: 1, ...(preview && { preview }) })
							.catch((error: unknown) => console.error("Push notification failed", error instanceof Error ? error.message : error));
					}
				} catch (error) {
					await this.#messages.delete(mailbox.id, descriptor).catch(() => undefined);
					throw error;
				}

				return { email: mailbox.email, delivered: true };
			} catch (error) {
				await reservation.cancel().catch(() => undefined);
				throw error;
			}
		} catch (error) {
			return {
				email: mailbox.email,
				delivered: false,
				reason: error instanceof StorageQuotaExceededError ? "storage-limit" : "temporary-failure",
			};
		} finally {
			traced.fill(0);
			plaintext.fill(0);
		}
	}
}
