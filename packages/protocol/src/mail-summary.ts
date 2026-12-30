import { isFlag } from "./labels.ts";
import { validMailAnalysis, type MailAnalysis } from "./mail-analysis.ts";
import type { StoredMailMessageMetadata } from "./mail-message.ts";

export interface MailSummaryAddress {
	name: string;
	address: string;
}

export interface MailSummaryAttachment {
	name: string;
	size: number;
}

export interface MailSummary {
	version: 1;
	from: MailSummaryAddress | null;
	to: string[];
	cc: string[];
	bcc: string[];
	replyTo: string | null;
	subject: string;
	date: string | null;
	preview: string;
	messageId: string | null;
	inReplyTo: string | null;
	references: string[];
	attachments: MailSummaryAttachment[];
	encrypted: boolean;
	source: StoredMailMessageMetadata["source"];
	mailbox: string;
	flags: string[];
	internalDate: string | null;
	rawSize: number;
	analysis?: MailAnalysis;
}

interface SummaryMailbox {
	name?: string | undefined;
	address?: string | undefined;
	group?: SummaryMailbox[] | undefined;
}

export interface SummarySourceEmail {
	from?: SummaryMailbox | undefined;
	to?: SummaryMailbox[] | undefined;
	cc?: SummaryMailbox[] | undefined;
	bcc?: SummaryMailbox[] | undefined;
	replyTo?: SummaryMailbox[] | undefined;
	subject?: string | undefined;
	date?: string | undefined;
	messageId?: string | undefined;
	inReplyTo?: string | undefined;
	references?: string | undefined;
	text?: string | undefined;
	html?: string | undefined;
	headers: Array<{ key: string; value: string }>;
	attachments: Array<{
		filename: string | null;
		mimeType: string;
		disposition?: string | null | undefined;
		contentId?: string | undefined;
		encoding?: string | undefined;
		content: ArrayBuffer | Uint8Array | string;
	}>;
}

export const MAX_SUMMARY_BYTES = 48 * 1024;
const MAX_PREVIEW = 200;
const MAX_SUBJECT = 1000;
const MAX_ADDRESSES = 100;
const MAX_ATTACHMENTS = 100;
const MAX_REFERENCES = 50;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const KEYS = [
	"version",
	"from",
	"to",
	"cc",
	"bcc",
	"replyTo",
	"subject",
	"date",
	"preview",
	"messageId",
	"inReplyTo",
	"references",
	"attachments",
	"encrypted",
	"source",
	"mailbox",
	"flags",
	"internalDate",
	"rawSize",
	"analysis",
];

function clean(value: string | undefined, maximum: number): string {
	return (value ?? "")
		.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]+/gu, " ")
		.trim()
		.slice(0, maximum);
}

function flatten(values: SummaryMailbox[] | undefined): SummaryMailbox[] {
	return (values ?? []).flatMap((value) => (value.group ? value.group : [value]));
}

function addressList(values: SummaryMailbox[] | undefined): string[] {
	return flatten(values)
		.map((value) => clean(value.address, 320).toLowerCase())
		.filter(Boolean)
		.slice(0, MAX_ADDRESSES);
}

function decodeEntities(value: string): string {
	return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/giu, (match, entity: string) => {
		const lower = entity.toLowerCase();

		if (lower.startsWith("#")) {
			const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
		}

		return ENTITIES[lower] ?? match;
	});
}

export function previewText(text: string | undefined, html: string | undefined): string {
	const source = text?.trim()
		? text
		: decodeEntities(
				(html ?? "")
					.slice(0, 256 * 1024)
					.replace(/<!--[\s\S]*?-->/gu, " ")
					.replace(/<(script|style|head|title|blockquote)\b[\s\S]*?<\/\1\s*>/giu, " ")
					.replace(/<[^>]*>/gu, " "),
			);
	const lines = source
		.slice(0, 64 * 1024)
		.split(/\r?\n/u)
		.filter((line) => !line.trimStart().startsWith(">"));
	return clean(lines.join(" ").replace(/\s+/gu, " "), MAX_PREVIEW);
}

function byteSize(content: ArrayBuffer | Uint8Array | string, encoding?: string): number {
	if (typeof content === "string") {
		return encoding === "base64" ? Math.floor(content.length * 0.75) : new TextEncoder().encode(content).length;
	}

	return content.byteLength;
}

function identifier(value: string | undefined): string | null {
	const match = value?.match(/<[^\s<>]{1,990}>/u);
	return match ? match[0] : null;
}

function isoDate(value: string | undefined): string | null {
	const time = value ? Date.parse(value) : Number.NaN;
	return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function smimeEncrypted(contentType: string): boolean {
	return /^\s*application\/(?:x-)?pkcs7-mime/iu.test(contentType) && !/smime-type\s*=\s*"?(?:signed-data|certs-only|compressed-data)/iu.test(contentType);
}

export function summarizeMail(email: SummarySourceEmail, metadata: StoredMailMessageMetadata): MailSummary {
	const from = flatten(email.from ? [email.from] : [])[0];
	const contentType = email.headers.find((header) => header.key === "content-type")?.value ?? "";

	return {
		version: 1,
		from: from ? { name: clean(from.name, 200), address: clean(from.address, 320).toLowerCase() } : null,
		to: addressList(email.to),
		cc: addressList(email.cc),
		bcc: addressList(email.bcc),
		replyTo: addressList(email.replyTo)[0] ?? null,
		subject: clean(email.subject, MAX_SUBJECT),
		date: isoDate(email.date),
		preview: previewText(email.text, email.html),
		messageId: identifier(email.messageId),
		inReplyTo: identifier(email.inReplyTo),
		references: (email.references ?? "").match(/<[^\s<>]{1,990}>/gu)?.slice(-MAX_REFERENCES) ?? [],
		attachments: (/multipart\/encrypted/iu.test(contentType) || smimeEncrypted(contentType) ? [] : email.attachments)
			.filter((attachment) => attachment.disposition !== "inline" || !attachment.contentId)
			.filter((attachment) => !/^application\/(?:pgp-(?:signature|encrypted)|(?:x-)?pkcs7-signature)$/iu.test(attachment.mimeType))
			.slice(0, MAX_ATTACHMENTS)
			.map((attachment) => ({ name: clean(attachment.filename ?? "", 255), size: byteSize(attachment.content, attachment.encoding) })),
		encrypted:
			/multipart\/encrypted|application\/pgp-encrypted/iu.test(contentType) ||
			smimeEncrypted(contentType) ||
			email.attachments.some((attachment) => attachment.mimeType === "application/pgp-encrypted"),
		source: metadata.source,
		mailbox: metadata.mailbox,
		flags: metadata.flags.filter(isFlag).slice(0, 50),
		internalDate: metadata.internalDate,
		rawSize: metadata.rawSize,
		...(metadata.analysis && { analysis: metadata.analysis }),
	};
}

function text(value: unknown, maximum: number): boolean {
	return typeof value === "string" && value.length <= maximum;
}

function nullableText(value: unknown, maximum: number): boolean {
	return value === null || text(value, maximum);
}

function texts(value: unknown, count: number, maximum: number): boolean {
	return Array.isArray(value) && value.length <= count && value.every((item) => text(item, maximum));
}

export function validMailSummary(value: unknown): value is MailSummary {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}

	const source = value as Record<string, unknown>;
	const from = source.from as Record<string, unknown> | null;

	return (
		Object.keys(source).every((key) => KEYS.includes(key)) &&
		KEYS.filter((key) => key !== "analysis").every((key) => Object.hasOwn(source, key)) &&
		source.version === 1 &&
		(from === null || (typeof from === "object" && !Array.isArray(from) && text(from.name, 200) && text(from.address, 320))) &&
		texts(source.to, MAX_ADDRESSES, 320) &&
		texts(source.cc, MAX_ADDRESSES, 320) &&
		texts(source.bcc, MAX_ADDRESSES, 320) &&
		nullableText(source.replyTo, 320) &&
		text(source.subject, MAX_SUBJECT) &&
		(source.date === null || (typeof source.date === "string" && Number.isFinite(Date.parse(source.date)))) &&
		text(source.preview, MAX_PREVIEW) &&
		nullableText(source.messageId, 1000) &&
		nullableText(source.inReplyTo, 1000) &&
		texts(source.references, MAX_REFERENCES, 1000) &&
		Array.isArray(source.attachments) &&
		source.attachments.length <= MAX_ATTACHMENTS &&
		source.attachments.every(
			(item) =>
				typeof item === "object" &&
				item !== null &&
				text((item as Record<string, unknown>).name, 255) &&
				Number.isSafeInteger((item as Record<string, unknown>).size) &&
				((item as Record<string, unknown>).size as number) >= 0,
		) &&
		typeof source.encrypted === "boolean" &&
		(source.source === "imap" || source.source === "local") &&
		text(source.mailbox, 1024) &&
		texts(source.flags, 50, 64) &&
		(source.internalDate === null || (typeof source.internalDate === "string" && Number.isFinite(Date.parse(source.internalDate)))) &&
		Number.isSafeInteger(source.rawSize) &&
		(source.rawSize as number) >= 0 &&
		(source.analysis === undefined || validMailAnalysis(source.analysis))
	);
}

export function encodeMailSummary(summary: MailSummary): Uint8Array {
	if (!validMailSummary(summary)) {
		throw new TypeError("Mail summary is invalid");
	}

	const encoded = new TextEncoder().encode(JSON.stringify(summary));

	if (encoded.byteLength > MAX_SUMMARY_BYTES) {
		throw new RangeError("Mail summary is too large");
	}

	return encoded;
}

export function decodeMailSummary(value: Uint8Array): MailSummary {
	let parsed: unknown;

	try {
		parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(value));
	} catch {
		throw new TypeError("Mail summary is invalid");
	}

	if (!validMailSummary(parsed)) {
		throw new TypeError("Mail summary is invalid");
	}

	return parsed;
}
