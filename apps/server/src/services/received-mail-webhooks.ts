import PostalMime, { type Address } from "postal-mime";
import type { InboundEnvelope } from "@rabbitmail/smtp";
import type { HostedMailbox } from "../database/hosted-mailbox-repository.ts";
import type { MailboxMode } from "../database/vault-key-repository.ts";
import { htmlText } from "../mail/message-content.ts";
import type { WebhookEventType } from "./webhooks.ts";

export interface ReceivedMail {
	id: string;
	mailId: string;
	mailbox: HostedMailbox;
	envelope: InboundEnvelope;
	raw: Uint8Array;
	size: number;
	folder: string;
	junk: boolean;
	receivedAt: Date;
}

export interface ReceivedMailEmitter {
	wants(accountId: string, type: WebhookEventType): Promise<boolean>;
	emit(accountId: string, type: WebhookEventType, data: Record<string, unknown>, now?: Date): Promise<void>;
}

export const MAX_RECEIVED_TEXT = 16_000;
export const MAX_RECEIVED_PAYLOAD_BYTES = 40_000;
const MAX_ATTACHMENTS = 50;
const MAX_RECIPIENTS = 50;

function clean(value: string, limit: number): string {
	return value.replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]+/gu, " ").slice(0, limit);
}

function addresses(list: Address[] | Address | undefined): Array<{ name: string; address: string }> {
	const flat = (Array.isArray(list) ? list : list ? [list] : []).flatMap((entry) => (entry.group ? entry.group : [entry]));
	return flat
		.filter((entry) => entry.address)
		.slice(0, MAX_RECIPIENTS)
		.map((entry) => ({ name: clean(entry.name ?? "", 200), address: clean(entry.address ?? "", 320).toLowerCase() }));
}

function messageIdValue(value: string | undefined): string | null {
	return value?.match(/<[^<>\s]{1,990}>/u)?.[0] ?? null;
}

function bodyText(text: string | undefined, html: string | undefined): string {
	const plain = (text ?? "").replace(/\r\n?/gu, "\n").trim();
	return plain || (html ? htmlText(html).visible : "");
}

async function messageDetails(raw: Uint8Array): Promise<Record<string, unknown> | null> {
	try {
		const email = await PostalMime.parse(raw, {
			attachmentEncoding: "arraybuffer",
			maxNestingDepth: 50,
			maxPartCount: 500,
			maxRfc822NestingDepth: 3,
		});
		const text = clean(bodyText(email.text, email.html), Number.MAX_SAFE_INTEGER);
		const attachments = email.attachments.filter((attachment) => attachment.disposition !== "inline" || attachment.filename);
		return {
			from: addresses(email.from)[0] ?? null,
			to: addresses(email.to),
			cc: addresses(email.cc),
			replyTo: addresses(email.replyTo),
			subject: clean(email.subject ?? "", 1000),
			date: email.date ? new Date(email.date).toISOString() : null,
			messageId: messageIdValue(email.messageId),
			text: text.slice(0, MAX_RECEIVED_TEXT),
			textTruncated: text.length > MAX_RECEIVED_TEXT,
			attachments: attachments.slice(0, MAX_ATTACHMENTS).map((attachment) => ({
				filename: clean(attachment.filename ?? "", 255),
				contentType: clean(attachment.mimeType.toLowerCase(), 255),
				size: typeof attachment.content === "string" ? attachment.content.length : attachment.content.byteLength,
			})),
		};
	} catch {
		return null;
	}
}

function fit(data: Record<string, unknown>): Record<string, unknown> {
	const size = () => Buffer.byteLength(JSON.stringify(data));
	const message = data.message as { text: string; textTruncated: boolean; attachments: unknown[] } | null | undefined;

	if (!message) {
		return data;
	}

	while (size() > MAX_RECEIVED_PAYLOAD_BYTES && message.text.length > 0) {
		message.text = message.text.slice(0, Math.floor(message.text.length / 2));
		message.textTruncated = true;
	}

	while (size() > MAX_RECEIVED_PAYLOAD_BYTES && message.attachments.length > 0) {
		message.attachments = message.attachments.slice(0, Math.floor(message.attachments.length / 2));
	}

	return data;
}

export class ReceivedMailWebhooks {
	readonly #webhooks: ReceivedMailEmitter;
	readonly #mode: (accountId: string) => Promise<MailboxMode>;

	constructor(webhooks: ReceivedMailEmitter, mode: (accountId: string) => Promise<MailboxMode>) {
		this.#webhooks = webhooks;
		this.#mode = mode;
	}

	async received(mail: ReceivedMail): Promise<void> {
		if (!(await this.#webhooks.wants(mail.mailbox.id, "email.received"))) {
			return;
		}

		const standard = (await this.#mode(mail.mailbox.id)) === "standard";
		const data: Record<string, unknown> = {
			id: mail.id,
			mailId: mail.mailId,
			mailbox: mail.mailbox.email,
			recipient: mail.mailbox.address,
			sender: mail.envelope.sender,
			folder: mail.folder === "INBOX" ? "Inbox" : mail.folder,
			junk: mail.junk,
			size: mail.size,
			receivedAt: mail.receivedAt.toISOString(),
			zeroAccess: !standard,
			message: standard ? await messageDetails(mail.raw) : null,
		};
		await this.#webhooks.emit(mail.mailbox.id, "email.received", fit(data), mail.receivedAt);
	}
}
