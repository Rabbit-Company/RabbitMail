import { mailLog, type InboundEnvelope } from "@rabbitmail/smtp";
import type { HostedMailbox } from "../database/hosted-mailbox-repository.ts";
import type { AutoReplyRepository, ForwardingRepository } from "../database/mail-routing-repository.ts";
import { headerAddresses, splitMessage, type ParsedHeader } from "../mail/headers.ts";
import type { SenderRewriter } from "../mail/srs.ts";
import type { OutgoingMailMessage } from "../mail/types.ts";
import type { SendQuotaPolicy } from "./quota-service.ts";

export const FORWARDED_HEADER = "X-RabbitMail-Forwarded";

const MAX_RECEIVED_HEADERS = 25;
const AUTOMATED_SENDERS = /^(?:mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?|listserv|majordomo|owner-.+|.+-request|.+-bounces?)$/u;

export interface MailRuleSender {
	submit(accountId: string, message: OutgoingMailMessage, now?: Date): Promise<unknown>;
	submitRaw(
		accountId: string,
		recipients: string[],
		raw: Uint8Array,
		headerMessageId: string,
		now?: Date,
		from?: string,
		envelopeFrom?: string,
	): Promise<string>;
}

export interface MailRulesOptions {
	forwarding: ForwardingRepository;
	autoReplies: AutoReplyRepository;
	sender: MailRuleSender;
	quota?: SendQuotaPolicy;
	serverName: string;
	srs?: SenderRewriter;
}

export interface DeliveredMail {
	mailbox: HostedMailbox;
	envelope: InboundEnvelope;
	raw: Uint8Array;
	junk: boolean;
	receivedAt: Date;
}

function header(headers: ParsedHeader[], name: string): string | undefined {
	return headers.find((entry) => entry.name === name)?.value;
}

function messageId(headers: ParsedHeader[]): string | null {
	return header(headers, "message-id")?.match(/<[^<>\s]{1,990}>/u)?.[0] ?? null;
}

export function automatedMessage(headers: ParsedHeader[], sender: string): boolean {
	const local = sender.slice(0, sender.lastIndexOf("@")).toLowerCase();
	const autoSubmitted = header(headers, "auto-submitted")?.toLowerCase();
	const precedence = header(headers, "precedence")?.toLowerCase();
	const suppress = header(headers, "x-auto-response-suppress")?.toLowerCase() ?? "";

	return (
		!sender ||
		AUTOMATED_SENDERS.test(local) ||
		(autoSubmitted !== undefined && autoSubmitted !== "no") ||
		precedence === "bulk" ||
		precedence === "list" ||
		precedence === "junk" ||
		headers.some((entry) => ["list-id", "list-unsubscribe", "list-post", "feedback-id"].includes(entry.name)) ||
		/\b(?:all|oof|autoreply)\b/u.test(suppress)
	);
}

export class MailRules {
	readonly #options: MailRulesOptions;

	constructor(options: MailRulesOptions) {
		this.#options = options;
	}

	async afterDelivery(mail: DeliveredMail): Promise<void> {
		const parsed = splitMessage(mail.raw);

		if (!parsed || mail.junk) {
			return;
		}

		await Promise.all([
			this.#forward(mail, parsed.headers).catch((error: unknown) => console.error("Forwarding failed", error instanceof Error ? error.message : error)),
			this.#autoReply(mail, parsed.headers).catch((error: unknown) => console.error("Auto-reply failed", error instanceof Error ? error.message : error)),
		]);
	}

	async #withQuota(accountId: string, send: () => Promise<unknown>): Promise<boolean> {
		let reservation;

		try {
			reservation = await this.#options.quota?.reserveSend(accountId, 1);
		} catch {
			return false;
		}

		try {
			await send();
		} catch (error) {
			await reservation?.cancel().catch(() => undefined);
			throw error;
		}

		await reservation?.settle(1).catch(() => undefined);
		return true;
	}

	async #forward(mail: DeliveredMail, headers: ParsedHeader[]): Promise<void> {
		const target = await this.#options.forwarding.activeTarget(mail.mailbox.id);

		if (
			!target ||
			target === mail.mailbox.email ||
			target === mail.mailbox.address ||
			headers.some((entry) => entry.name === FORWARDED_HEADER.toLowerCase()) ||
			headers.filter((entry) => entry.name === "received").length > MAX_RECEIVED_HEADERS
		) {
			return;
		}

		const domain = mail.mailbox.email.slice(mail.mailbox.email.lastIndexOf("@") + 1);
		const id = messageId(headers) ?? `<${crypto.randomUUID()}@${domain}>`;
		const original = mail.envelope.sender.trim();
		const envelopeFrom = original ? (this.#options.srs?.forward(original, domain, mail.receivedAt) ?? undefined) : "";
		const prefix = new TextEncoder().encode(`${FORWARDED_HEADER}: ${this.#options.serverName}\r\n`);
		const forwarded = new Uint8Array(prefix.length + mail.raw.length);
		forwarded.set(prefix);
		forwarded.set(mail.raw, prefix.length);

		try {
			const sent = await this.#withQuota(mail.mailbox.id, () =>
				this.#options.sender.submitRaw(mail.mailbox.id, [target], forwarded, id, mail.receivedAt, undefined, envelopeFrom),
			);
			mailLog("mail.forward", { mailbox: mail.mailbox.email, to: target, from: envelopeFrom ?? mail.mailbox.email, result: sent ? "queued" : "over-limit" });
		} finally {
			forwarded.fill(0);
		}
	}

	async #autoReply(mail: DeliveredMail, headers: ParsedHeader[]): Promise<void> {
		const sender = mail.envelope.sender.trim().toLowerCase();
		const own = new Set([mail.mailbox.email, mail.mailbox.address, ...(mail.mailbox.alias ? [mail.mailbox.alias] : [])]);

		if (mail.mailbox.route === "role" || !sender || own.has(sender) || automatedMessage(headers, sender)) {
			return;
		}

		const addressed = headers.filter((entry) => entry.name === "to" || entry.name === "cc").flatMap((entry) => headerAddresses(entry.value));

		if (!addressed.some((address) => own.has(address))) {
			return;
		}

		const reply = await this.#options.autoReplies.active(mail.mailbox.id, mail.receivedAt);

		if (!reply || !(await this.#options.autoReplies.claimReply(mail.mailbox.id, sender, mail.receivedAt))) {
			return;
		}

		const original = messageId(headers);
		const message: OutgoingMailMessage = {
			...(mail.mailbox.alias && { from: mail.mailbox.alias }),
			to: [sender],
			subject: reply.subject,
			text: reply.body,
			...(original && { inReplyTo: original, references: [original] }),
			headers: { "Auto-Submitted": "auto-replied", "X-Auto-Response-Suppress": "All" },
		};
		const sent = await this.#withQuota(mail.mailbox.id, () => this.#options.sender.submit(mail.mailbox.id, message, mail.receivedAt));
		mailLog("mail.auto-reply", { mailbox: mail.mailbox.email, to: sender, result: sent ? "queued" : "over-limit" });
	}
}
