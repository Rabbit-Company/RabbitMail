import { timingSafeEqual } from "node:crypto";
import type { SQL } from "bun";
import type { PasswordKdfParameters } from "@rabbitmail/protocol";
import type { InboundEnvelope } from "@rabbitmail/smtp";
import type { BlobStore } from "@rabbitmail/storage";
import { protectedAccessDigest, type ProtectedEnvelope } from "@rabbitmail/vault";
import type { Account } from "../database/account-repository.ts";
import { composeRawMail } from "../mail/smtp-sender.ts";
import type { OutgoingMailMessage } from "../mail/types.ts";
import type { InboundDeliveryResult } from "./inbound-mail-delivery.ts";
import type { NativeSendOutcome } from "./native-send.ts";

export const PROTECTED_MAX_RECIPIENTS = 10;
export const PROTECTED_MAX_DAYS = 90;
export const PROTECTED_DEFAULT_DAYS = 28;
export const PROTECTED_MAX_FAILURES = 10;
export const PROTECTED_MAX_REPLIES = 10;
export const PROTECTED_MAX_REPLY_CHARACTERS = 20_000;
export const PROTECTED_ACCOUNT_BYTES = 100 * 1024 * 1024;
export const PROTECTED_ACCOUNT_MESSAGES = 100;

export class ProtectedMessageError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 502 = 400,
	) {
		super(message);
		this.name = "ProtectedMessageError";
	}
}

export interface ProtectedMessageOptions {
	database: SQL;
	blobs: BlobStore;
	publicUrl: string;
	send(owner: Account, message: OutgoingMailMessage): Promise<NativeSendOutcome>;
	deliver(envelope: InboundEnvelope, raw: Uint8Array): Promise<InboundDeliveryResult>;
}

export interface CreateProtectedMessage {
	from?: string;
	recipients: string[];
	hint: string;
	expiresInDays: number;
	envelope: ProtectedEnvelope;
	access: string;
	secret: string;
}

export interface ProtectedLinkView {
	id: string;
	recipient: string;
	openedAt: string | null;
	replies: number;
}

export interface ProtectedMessageView {
	id: string;
	sender: string;
	createdAt: string;
	expiresAt: string;
	links: ProtectedLinkView[];
}

export interface PublicProtectedMessage {
	senderName: string;
	sender: string;
	recipient: string;
	hint: string | null;
	expiresAt: string;
	kdf: PasswordKdfParameters;
	attemptsLeft: number;
	repliesLeft: number;
}

interface LinkRow {
	id: string;
	message_id: string;
	recipient: string;
	failed_attempts: number | string | bigint;
	replies: number | string | bigint;
	opened_at: string | null;
	notice_id: string | null;
	account_id: string;
	sender: string;
	sender_name: string;
	hint: string | null;
	kdf: string;
	verifier: string;
	expires_at: string;
	account_email: string;
}

function token(bytes: number): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

function blobKey(messageId: string): string {
	return `protected/p-${messageId}.json`;
}

function escapeHtml(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

function plainLine(value: string, limit: number): string {
	return value
		.replace(/[\u0000-\u001f\u007f]+/gu, " ")
		.trim()
		.slice(0, limit);
}

function noticeSubject(senderName: string, sender: string): string {
	return `${senderName || sender} sent you a password-protected message`;
}

function sameDigest(left: string, right: string): boolean {
	const a = Buffer.from(left, "hex");
	const b = Buffer.from(right, "hex");
	return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

export class ProtectedMessages {
	readonly #database: SQL;
	readonly #blobs: BlobStore;
	readonly #publicUrl: string;
	readonly #send: ProtectedMessageOptions["send"];
	readonly #deliver: ProtectedMessageOptions["deliver"];

	constructor(options: ProtectedMessageOptions) {
		this.#database = options.database;
		this.#blobs = options.blobs;
		this.#publicUrl = options.publicUrl;
		this.#send = options.send;
		this.#deliver = options.deliver;
	}

	async create(owner: Account, input: CreateProtectedMessage, now = new Date()): Promise<{ id: string; expiresAt: string; sent: string[]; failed: string[] }> {
		const envelope = JSON.stringify(input.envelope);
		const size = Buffer.byteLength(envelope);
		const [usage] = await this.#database<Array<{ total: number | string | bigint; bytes: number | string | bigint | null }>>`
      SELECT COUNT(*) AS total, SUM(size_bytes) AS bytes
      FROM rabbitmail_protected_messages
      WHERE account_id = ${owner.id} AND expires_at > ${now.toISOString()}
    `;

		if (Number(usage?.total ?? 0) >= PROTECTED_ACCOUNT_MESSAGES) {
			throw new ProtectedMessageError(`You can have at most ${PROTECTED_ACCOUNT_MESSAGES} password-protected messages at a time`, 429);
		}

		if (Number(usage?.bytes ?? 0) + size > PROTECTED_ACCOUNT_BYTES) {
			throw new ProtectedMessageError("Your password-protected messages use all their space. Revoke some or wait until they expire", 413);
		}

		const id = crypto.randomUUID();
		const createdAt = now.toISOString();
		const expiresAt = new Date(now.valueOf() + input.expiresInDays * 24 * 60 * 60 * 1000).toISOString();
		const sender = input.from ?? owner.email;
		const senderName = plainLine(owner.displayName ?? "", 200);
		const links = input.recipients.map((recipient) => ({ id: token(18), recipient }));
		const verifier = await protectedAccessDigest(input.access);

		await this.#blobs.put(blobKey(id), new TextEncoder().encode(envelope));

		try {
			await this.#database.begin(async (transaction) => {
				await transaction`
          INSERT INTO rabbitmail_protected_messages (id, account_id, sender, sender_name, hint, kdf, verifier, size_bytes, created_at, expires_at)
          VALUES (${id}, ${owner.id}, ${sender}, ${senderName}, ${input.hint || null}, ${JSON.stringify(input.envelope.kdf)}, ${verifier}, ${size}, ${createdAt}, ${expiresAt})
        `;

				for (const link of links) {
					await transaction`
            INSERT INTO rabbitmail_protected_links (id, message_id, recipient) VALUES (${link.id}, ${id}, ${link.recipient})
          `;
				}
			});
		} catch (error) {
			await this.#blobs.delete(blobKey(id)).catch(() => undefined);
			throw error;
		}

		const sent: string[] = [];
		const failed: string[] = [];
		let firstError = "";

		for (const link of links) {
			const outcome = await this.#send(owner, this.#notice(sender, senderName, link, input.secret, expiresAt, input.from)).catch(
				(error: unknown): NativeSendOutcome => ({ ok: false, status: 500, error: error instanceof Error ? error.message : "The message could not be sent" }),
			);

			if (outcome.ok && outcome.result.accepted.length > 0) {
				sent.push(link.recipient);
				await this.#database`UPDATE rabbitmail_protected_links SET notice_id = ${outcome.result.messageId.slice(0, 255)} WHERE id = ${link.id}`;
			} else {
				failed.push(link.recipient);
				firstError ||= outcome.ok ? "The recipient was refused" : outcome.error;
				await this.#database`DELETE FROM rabbitmail_protected_links WHERE id = ${link.id}`;
			}
		}

		if (sent.length === 0) {
			await this.#remove(id);
			throw new ProtectedMessageError(firstError || "The message could not be sent", 502);
		}

		return { id, expiresAt, sent, failed };
	}

	#notice(sender: string, senderName: string, link: { id: string; recipient: string }, secret: string, expiresAt: string, from?: string): OutgoingMailMessage {
		const url = `${this.#publicUrl}/s/${link.id}#${secret}`;
		const who = senderName ? `${senderName} (${sender})` : sender;
		const until = new Date(expiresAt).toUTCString().replace(/ \d\d:\d\d:\d\d GMT$/u, "");
		const text = [
			`${who} sent you a password-protected message.`,
			"",
			"Open it here:",
			url,
			"",
			`You need the password ${senderName || sender} gave you. The message can be opened until ${until}.`,
			"",
			"You can reply securely from the same page. If you did not expect this message, you can ignore it.",
		].join("\n");
		const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f3f5fa;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2839">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #dfe3ea;border-radius:14px;padding:28px">
<p style="margin:0 0 16px;font-size:16px;line-height:1.5"><strong>${escapeHtml(who)}</strong> sent you a password-protected message.</p>
<p style="margin:0 0 22px"><a href="${escapeHtml(url)}" style="display:inline-block;padding:11px 18px;border-radius:10px;background:#2f6fec;color:#ffffff;text-decoration:none;font-weight:700">Open the message</a></p>
<p style="margin:0 0 10px;font-size:13px;line-height:1.5;color:#5a616c">You need the password ${escapeHtml(senderName || sender)} gave you. The message can be opened until ${escapeHtml(until)}, and you can reply securely from the same page.</p>
<p style="margin:0;font-size:12px;line-height:1.5;color:#747b87;word-break:break-all">${escapeHtml(url)}</p>
</div></body></html>`;

		return {
			...(from && { from }),
			to: [link.recipient],
			subject: noticeSubject(senderName, sender),
			text,
			html,
			headers: { "X-RabbitMail-Protected": "1" },
		};
	}

	async #link(linkId: string, now: Date): Promise<LinkRow | null> {
		if (!/^[A-Za-z0-9_-]{16,64}$/u.test(linkId)) {
			return null;
		}

		const [row] = await this.#database<LinkRow[]>`
      SELECT link.id, link.message_id, link.recipient, link.failed_attempts, link.replies, link.opened_at, link.notice_id,
             message.account_id, message.sender, message.sender_name, message.hint, message.kdf, message.verifier, message.expires_at,
             account.email AS account_email
      FROM rabbitmail_protected_links link
      JOIN rabbitmail_protected_messages message ON message.id = link.message_id
      JOIN rabbitmail_accounts account ON account.id = message.account_id
      WHERE link.id = ${linkId}
    `;

		if (!row) {
			return null;
		}

		if (row.expires_at <= now.toISOString()) {
			await this.#remove(row.message_id);
			return null;
		}

		return row;
	}

	async describe(linkId: string, now = new Date()): Promise<PublicProtectedMessage | null> {
		const row = await this.#link(linkId, now);

		if (!row) {
			return null;
		}

		return {
			senderName: row.sender_name,
			sender: row.sender,
			recipient: row.recipient,
			hint: row.hint,
			expiresAt: row.expires_at,
			kdf: JSON.parse(row.kdf) as PasswordKdfParameters,
			attemptsLeft: PROTECTED_MAX_FAILURES - Number(row.failed_attempts),
			repliesLeft: PROTECTED_MAX_REPLIES - Number(row.replies),
		};
	}

	async #authorize(linkId: string, access: string, now: Date): Promise<LinkRow> {
		const row = await this.#link(linkId, now);

		if (!row) {
			throw new ProtectedMessageError("This message does not exist or has expired", 404);
		}

		let digest = "";

		try {
			digest = await protectedAccessDigest(access);
		} catch {
			digest = "";
		}

		if (digest && sameDigest(digest, row.verifier)) {
			return row;
		}

		const counted = await this.#database`
      UPDATE rabbitmail_protected_links SET failed_attempts = failed_attempts + 1
      WHERE id = ${row.id} AND failed_attempts < ${PROTECTED_MAX_FAILURES}
    `;
		const [stored] = await this.#database<Array<{ failed_attempts: number | string | bigint }>>`
      SELECT failed_attempts FROM rabbitmail_protected_links WHERE id = ${row.id}
    `;
		const failures = stored ? Number(stored.failed_attempts) : PROTECTED_MAX_FAILURES;

		if (counted.count === 0 || failures >= PROTECTED_MAX_FAILURES) {
			await this.#database`DELETE FROM rabbitmail_protected_links WHERE id = ${row.id}`;
			await this.#dropIfUnlinked(row.message_id);
			throw new ProtectedMessageError("Too many wrong passwords. This link no longer works, ask the sender to send the message again", 404);
		}

		const left = PROTECTED_MAX_FAILURES - failures;
		throw new ProtectedMessageError(`The password is wrong. ${left} ${left === 1 ? "attempt is" : "attempts are"} left`, 403);
	}

	async open(linkId: string, access: string, now = new Date()): Promise<ProtectedEnvelope> {
		const row = await this.#authorize(linkId, access, now);
		await this.#database`
      UPDATE rabbitmail_protected_links SET failed_attempts = 0, opened_at = COALESCE(opened_at, ${now.toISOString()}) WHERE id = ${row.id}
    `;
		return JSON.parse(new TextDecoder().decode(await this.#blobs.get(blobKey(row.message_id)))) as ProtectedEnvelope;
	}

	async reply(linkId: string, access: string, textValue: string, now = new Date()): Promise<{ repliesLeft: number }> {
		const row = await this.#authorize(linkId, access, now);
		const text = textValue.replace(/\r\n?/gu, "\n").trim();

		if (!text) {
			throw new ProtectedMessageError("Write a reply before sending");
		}

		if (text.length > PROTECTED_MAX_REPLY_CHARACTERS) {
			throw new ProtectedMessageError(`A reply can have at most ${PROTECTED_MAX_REPLY_CHARACTERS} characters`);
		}

		const claimed = await this.#database`
      UPDATE rabbitmail_protected_links SET replies = replies + 1 WHERE id = ${row.id} AND replies < ${PROTECTED_MAX_REPLIES}
    `;

		if (claimed.count === 0) {
			throw new ProtectedMessageError("No more replies can be sent through this link", 429);
		}

		const notice = row.notice_id && /^<[^<>\s]{1,250}>$/u.test(row.notice_id) ? row.notice_id : null;
		const composed = await composeRawMail(
			{ email: row.recipient, displayName: "" },
			{
				to: [row.account_email],
				subject: `Re: ${noticeSubject(row.sender_name, row.sender)}`,
				...(notice && { inReplyTo: notice, references: [notice] }),
				text: `${text}\n\n-- \nThis reply was written on the secure page of your password-protected message. RabbitMail cannot confirm that ${row.recipient} wrote it, only that the writer had the link and the password.`,
				headers: { "X-RabbitMail-Protected-Reply": row.message_id },
			},
			now,
		);

		try {
			const result = await this.#deliver(
				{ sender: row.recipient, recipients: [row.account_email], remoteAddress: "127.0.0.1", helo: "protected-reply" },
				new Uint8Array(composed.raw),
			);

			if (!result.recipients.some((recipient) => recipient.delivered)) {
				throw new ProtectedMessageError("The reply could not be delivered, try again later", 502);
			}
		} catch (error) {
			await this.#database`UPDATE rabbitmail_protected_links SET replies = replies - 1 WHERE id = ${row.id}`;
			throw error instanceof ProtectedMessageError ? error : new ProtectedMessageError("The reply could not be delivered, try again later", 502);
		}

		return { repliesLeft: PROTECTED_MAX_REPLIES - Number(row.replies) - 1 };
	}

	async list(accountId: string, now = new Date()): Promise<ProtectedMessageView[]> {
		const messages = await this.#database<Array<{ id: string; sender: string; created_at: string; expires_at: string }>>`
      SELECT id, sender, created_at, expires_at FROM rabbitmail_protected_messages
      WHERE account_id = ${accountId} AND expires_at > ${now.toISOString()}
      ORDER BY created_at DESC
    `;
		const links = await this.#database<
			Array<{ id: string; message_id: string; recipient: string; opened_at: string | null; replies: number | string | bigint }>
		>`
      SELECT link.id, link.message_id, link.recipient, link.opened_at, link.replies
      FROM rabbitmail_protected_links link
      JOIN rabbitmail_protected_messages message ON message.id = link.message_id
      WHERE message.account_id = ${accountId}
      ORDER BY link.recipient
    `;
		return messages.map((message) => ({
			id: message.id,
			sender: message.sender,
			createdAt: message.created_at,
			expiresAt: message.expires_at,
			links: links
				.filter((link) => link.message_id === message.id)
				.map((link) => ({ id: link.id, recipient: link.recipient, openedAt: link.opened_at, replies: Number(link.replies) })),
		}));
	}

	async revoke(accountId: string, id: string): Promise<boolean> {
		const rows = await this.#database`SELECT id FROM rabbitmail_protected_messages WHERE id = ${id} AND account_id = ${accountId}`;

		if (rows.length === 0) {
			return false;
		}

		await this.#remove(id);
		return true;
	}

	async sweep(now = new Date()): Promise<number> {
		const rows = await this.#database<Array<{ id: string }>>`
      SELECT id FROM rabbitmail_protected_messages WHERE expires_at <= ${now.toISOString()} LIMIT 500
    `;

		for (const row of rows) {
			await this.#remove(row.id);
		}

		return rows.length;
	}

	async removeAccount(accountId: string): Promise<void> {
		const rows = await this.#database<Array<{ id: string }>>`SELECT id FROM rabbitmail_protected_messages WHERE account_id = ${accountId}`;

		for (const row of rows) {
			await this.#remove(row.id);
		}
	}

	async #dropIfUnlinked(messageId: string): Promise<void> {
		const rows = await this.#database`SELECT id FROM rabbitmail_protected_links WHERE message_id = ${messageId} LIMIT 1`;

		if (rows.length === 0) {
			await this.#remove(messageId);
		}
	}

	async #remove(messageId: string): Promise<void> {
		await this.#blobs.delete(blobKey(messageId)).catch(() => undefined);
		await this.#database`DELETE FROM rabbitmail_protected_links WHERE message_id = ${messageId}`;
		await this.#database`DELETE FROM rabbitmail_protected_messages WHERE id = ${messageId}`;
	}
}
