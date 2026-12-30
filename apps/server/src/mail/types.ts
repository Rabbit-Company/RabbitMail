import { parseCalendarEvent } from "@rabbitmail/protocol";

export type MailTransportSecurity = "tls" | "starttls";

export interface MailServerSettings {
	host: string;
	port: number;
	security: MailTransportSecurity;
	username: string;
}

export interface MailAccountConfiguration {
	label: string;
	email: string;
	displayName: string;
	imap: MailServerSettings;
	smtp: MailServerSettings;
}

export interface MailAccountCredentials {
	imapPassword: string;
	smtpPassword: string;
}

export interface CreateMailAccountInput extends MailAccountConfiguration {
	credentials: MailAccountCredentials;
}

export interface MailAccount extends MailAccountConfiguration {
	id: string;
	createdAt: string;
	updatedAt: string;
}

export interface OutgoingAttachment {
	filename: string;
	contentType: string;
	content: Uint8Array;
	contentId?: string;
}

export interface OutgoingMailMessage {
	from?: string;
	fromName?: string;
	replyTo?: string[];
	headers?: Record<string, string>;
	to: string[];
	cc?: string[];
	bcc?: string[];
	subject: string;
	text: string;
	html?: string;
	inReplyTo?: string;
	references?: string[];
	attachments?: OutgoingAttachment[];
	openpgp?: string;
	smime?: OutgoingSmime;
	openpgpSigned?: OutgoingSignedMail;
	calendar?: OutgoingCalendar;
}

export interface OutgoingCalendar {
	method: "REQUEST" | "REPLY" | "CANCEL";
	content: string;
}

export interface OutgoingSignedMail {
	content: string;
	signature: string;
	micalg: string;
}

export interface OutgoingSmime {
	type: "signed" | "enveloped" | "auth-enveloped";
	data: string;
	content?: string;
	micalg?: string;
}

export const DEFAULT_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
export const MAX_OUTGOING_ATTACHMENTS = 50;
export const MAX_OUTGOING_RECIPIENTS = 500;
export const MAX_REPLY_TO = 10;
export const MAX_CUSTOM_HEADERS = 20;
const CUSTOM_HEADER_NAMES = new Set([
	"list-unsubscribe",
	"list-unsubscribe-post",
	"list-id",
	"list-help",
	"feedback-id",
	"cfbl-address",
	"cfbl-feedback-id",
	"auto-submitted",
	"precedence",
]);
const RESERVED_HEADER = /^x-(?:spam|rspamd|virus|rabbitmail)/iu;

export class MessageTooLargeError extends TypeError {
	constructor(readonly maxMessageBytes: number) {
		super(`The message is larger than the ${Math.floor(maxMessageBytes / (1024 * 1024))} MB this server accepts`);
		this.name = "MessageTooLargeError";
	}
}

function base64Bytes(length: number): number {
	return Math.ceil(length / 57) * 78;
}

export function encodedMessageBytes(text: string, attachmentBytes: readonly number[]): number {
	return 16 * 1024 + base64Bytes(new TextEncoder().encode(text).byteLength) + attachmentBytes.reduce((total, bytes) => total + 1024 + base64Bytes(bytes), 0);
}

export function maxSendRequestBytes(maxMessageBytes: number): number {
	return Math.ceil(maxMessageBytes * 1.4) + 1024 * 1024;
}

export function outgoingRecipients(message: OutgoingMailMessage): string[] {
	return [...new Set([...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])])];
}

type RecordValue = Record<string, unknown>;

function record(value: unknown, keys: readonly string[], path: string, optional: readonly string[] = []): RecordValue {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new TypeError(`${path} must be an object`);
	}

	const result = value as RecordValue;
	const actual = Object.keys(result);

	if (actual.some((key) => !keys.includes(key) && !optional.includes(key)) || keys.some((key) => !Object.hasOwn(result, key))) {
		throw new TypeError(`${path} has invalid properties`);
	}

	return result;
}

function text(value: unknown, minimum: number, maximum: number, path: string): string {
	if (typeof value !== "string") {
		throw new TypeError(`${path} must be a string`);
	}

	const result = value.trim();

	if (result.length < minimum || result.length > maximum) {
		throw new TypeError(`${path} length is invalid`);
	}

	return result;
}

function singleLineText(value: unknown, minimum: number, maximum: number, path: string): string {
	const result = text(value, minimum, maximum, path);

	if (/[\r\n]/u.test(result)) {
		throw new TypeError(`${path} must be a single line`);
	}

	return result;
}

function email(value: unknown, path: string): string {
	const result = text(value, 3, 320, path).toLowerCase();

	if (!/^[^\s@]+@[^\s@]+$/u.test(result)) {
		throw new TypeError(`${path} is invalid`);
	}

	return result;
}

export function recipientAddress(value: unknown): string | null {
	try {
		return email(value, "email");
	} catch {
		return null;
	}
}

function displayName(value: unknown, path: string): string {
	const result = singleLineText(value, 1, 200, path);

	if (/[\u0000-\u001f\u007f]/u.test(result)) {
		throw new TypeError(`${path} must not contain control characters`);
	}

	return result;
}

function listHelpTargets(value: string): boolean {
	const targets = value.split(",").map((entry) => entry.trim());
	return targets.length > 0 && targets.every((target) => /^<(?:mailto:[^<>\s@]+@[^<>\s@]+|https:\/\/[^<>\s]+)>$/iu.test(target));
}

function customHeaders(value: unknown, path: string): Record<string, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new TypeError(`${path} must be an object`);
	}

	const entries = Object.entries(value as RecordValue);

	if (entries.length > MAX_CUSTOM_HEADERS) {
		throw new TypeError(`${path} can contain at most ${MAX_CUSTOM_HEADERS} headers`);
	}

	const result: Record<string, string> = {};
	const seen = new Set<string>();

	for (const [name, headerValue] of entries) {
		const lower = name.toLowerCase();

		if (!/^[A-Za-z0-9-]{1,64}$/u.test(name) || !(CUSTOM_HEADER_NAMES.has(lower) || lower.startsWith("x-")) || RESERVED_HEADER.test(name)) {
			throw new TypeError(
				`${path}.${name} is not a header that can be set. Use X- headers, List-Unsubscribe, List-Unsubscribe-Post, List-Id, List-Help, Feedback-ID, CFBL-Address, CFBL-Feedback-ID, Auto-Submitted or Precedence`,
			);
		}

		if (seen.has(lower)) {
			throw new TypeError(`${path}.${name} is set more than once`);
		}

		if (typeof headerValue !== "string" || headerValue.length > 998 || /[\u0000-\u0008\u000a-\u001f\u007f]/u.test(headerValue)) {
			throw new TypeError(`${path}.${name} must be a single line of at most 998 characters`);
		}

		if (lower === "list-help" && !listHelpTargets(headerValue)) {
			throw new TypeError(`${path}.${name} must list mailto: or https: addresses in angle brackets, such as <https://example.com/help>`);
		}

		seen.add(lower);
		result[name] = headerValue.trim();
	}

	return result;
}

function htmlBody(value: unknown, path: string): string {
	if (typeof value !== "string") {
		throw new TypeError(`${path} must be a string`);
	}

	if (new TextEncoder().encode(value).byteLength > 5 * 1024 * 1024) {
		throw new TypeError(`${path} is too large`);
	}

	return value;
}

const PGP_MESSAGE = /^-----BEGIN PGP MESSAGE-----\r?\n(?:[\x20-\x7e]*\r?\n)*-----END PGP MESSAGE-----\r?\n?$/u;

const PGP_SIGNATURE = /^-----BEGIN PGP SIGNATURE-----\r?\n(?:(?!-----)[\x20-\x7e]*\r?\n)*-----END PGP SIGNATURE-----\r?\n?$/u;
const PGP_MICALGS = ["pgp-sha256", "pgp-sha384", "pgp-sha512"];
const MAX_PGP_SIGNATURE_LENGTH = 128 * 1024;
const MAX_CALENDAR_LENGTH = 1024 * 1024;

const SMIME_TYPES: Record<string, string> = {
	signed: "06092a864886f70d010702",
	enveloped: "06092a864886f70d010703",
	"auth-enveloped": "060b2a864886f70d0109100117",
};

function smimeKind(data: string): string | undefined {
	const start = Buffer.from(data.slice(0, 64), "base64");
	if (start[0] !== 0x30) return undefined;
	const first = start[1] ?? 0;
	const offset = first < 0x80 ? 2 : 2 + (first & 0x7f);
	const identifier = start.subarray(offset, offset + 13).toString("hex");
	return Object.keys(SMIME_TYPES).find((type) => identifier.startsWith(SMIME_TYPES[type]!));
}
const SMIME_MICALGS = ["sha-256", "sha-384", "sha-512"];

function signedEntity(value: unknown): value is string {
	if (typeof value !== "string" || !/^content-type:/iu.test(value)) return false;
	let line = 0;

	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);

		if (code === 13 && value.charCodeAt(index + 1) === 10) {
			index += 1;
			line = 0;
		} else if ((code === 9 || (code >= 32 && code <= 126)) && line < 998) {
			line += 1;
		} else {
			return false;
		}
	}

	return true;
}

function smimeBody(value: unknown, source: RecordValue): OutgoingSmime {
	const body = value as RecordValue | null;

	if (
		typeof body !== "object" ||
		body === null ||
		Array.isArray(body) ||
		Object.keys(body).some((key) => !["type", "data", "content", "micalg"].includes(key))
	) {
		throw new TypeError("message.smime must be an S/MIME body");
	}

	const { type, data, content, micalg } = body;

	if (typeof type !== "string" || !Object.hasOwn(SMIME_TYPES, type)) {
		throw new TypeError("message.smime.type must be signed, enveloped or auth-enveloped");
	}

	if (typeof data !== "string" || data.length === 0 || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) {
		throw new TypeError("message.smime.data must be base64");
	}

	if (smimeKind(data) !== type) {
		throw new TypeError("message.smime.data does not hold the kind of S/MIME message its type names");
	}

	if (source.html !== undefined || source.attachments !== undefined || source.openpgp !== undefined || source.openpgpSigned !== undefined) {
		throw new TypeError("An S/MIME message carries its body and attachments inside message.smime");
	}

	if (type !== "signed") {
		if (content !== undefined || micalg !== undefined) {
			throw new TypeError("Only a signed S/MIME message has content and micalg");
		}

		return { type: type as OutgoingSmime["type"], data };
	}

	if (!signedEntity(content)) {
		throw new TypeError("message.smime.content must be the signed MIME part in 7bit form with CRLF line endings");
	}

	if (typeof micalg !== "string" || !SMIME_MICALGS.includes(micalg)) {
		throw new TypeError("message.smime.micalg must be sha-256, sha-384 or sha-512");
	}

	return { type, data, content, micalg };
}

function signedBody(value: unknown, source: RecordValue): OutgoingSignedMail {
	const body = value as RecordValue | null;

	if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !["content", "signature", "micalg"].includes(key))) {
		throw new TypeError("message.openpgpSigned has invalid properties");
	}

	const { content, signature, micalg } = body;

	if (!signedEntity(content)) {
		throw new TypeError("message.openpgpSigned.content must be the signed MIME part in 7bit form with CRLF line endings");
	}

	if (typeof signature !== "string" || signature.length > MAX_PGP_SIGNATURE_LENGTH || !PGP_SIGNATURE.test(signature)) {
		throw new TypeError("message.openpgpSigned.signature must be one ASCII armored OpenPGP signature");
	}

	if (typeof micalg !== "string" || !PGP_MICALGS.includes(micalg)) {
		throw new TypeError("message.openpgpSigned.micalg must be pgp-sha256, pgp-sha384 or pgp-sha512");
	}

	if (source.html !== undefined || source.attachments !== undefined || source.openpgp !== undefined) {
		throw new TypeError("A signed message carries its body and attachments inside message.openpgpSigned");
	}

	return { content, signature, micalg };
}

function calendarBody(value: unknown, source: RecordValue): OutgoingCalendar {
	const body = value as RecordValue | null;

	if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !["method", "content"].includes(key))) {
		throw new TypeError("message.calendar has invalid properties");
	}

	const { method, content } = body;

	if (method !== "REQUEST" && method !== "REPLY" && method !== "CANCEL") {
		throw new TypeError("message.calendar.method must be REQUEST, REPLY or CANCEL");
	}

	if (
		typeof content !== "string" ||
		content.length > MAX_CALENDAR_LENGTH ||
		/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(content) ||
		!new RegExp(`^METHOD:${method}\\r?$`, "mu").test(content) ||
		!parseCalendarEvent(content)
	) {
		throw new TypeError("message.calendar.content must be one calendar event with the same method");
	}

	if (source.openpgp !== undefined || source.smime !== undefined || source.openpgpSigned !== undefined) {
		throw new TypeError("A calendar message cannot be signed or encrypted");
	}

	return { method, content };
}

function encryptedBody(value: unknown, source: RecordValue): string {
	if (typeof value !== "string" || !PGP_MESSAGE.test(value)) {
		throw new TypeError("message.openpgp must be one ASCII armored OpenPGP message");
	}

	if (source.html !== undefined || source.attachments !== undefined) {
		throw new TypeError("An encrypted message carries its body and attachments inside message.openpgp");
	}

	return value;
}

function messageBody(value: unknown, path: string, allowEmpty = false): string {
	if (typeof value !== "string") {
		throw new TypeError(`${path} must be a string`);
	}

	const normalized = value.replace(/\r\n?/gu, "\n");

	if (!allowEmpty && !normalized.trim()) {
		throw new TypeError(`${path} must not be empty`);
	}

	if (new TextEncoder().encode(normalized).byteLength > 5 * 1024 * 1024) {
		throw new TypeError(`${path} is too large`);
	}

	return normalized;
}

function host(value: unknown, path: string): string {
	const result = text(value, 1, 253, path).toLowerCase();

	if (result.includes("://") || result.startsWith(".") || result.endsWith(".") || !/^[a-z0-9:[\]._-]+$/u.test(result)) {
		throw new TypeError(`${path} is invalid`);
	}

	return result;
}

function port(value: unknown, path: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 65_535) {
		throw new TypeError(`${path} is invalid`);
	}

	return value as number;
}

export function parseMailServerSettings(value: unknown, path: string): MailServerSettings {
	const source = record(value, ["host", "port", "security", "username"], path);

	if (source.security !== "tls" && source.security !== "starttls") {
		throw new TypeError(`${path}.security is invalid`);
	}

	return {
		host: host(source.host, `${path}.host`),
		port: port(source.port, `${path}.port`),
		security: source.security,
		username: text(source.username, 1, 320, `${path}.username`),
	};
}

export function parseMailAccountConfiguration(value: unknown): MailAccountConfiguration {
	const source = record(value, ["label", "email", "displayName", "imap", "smtp"], "mailAccount");

	return {
		label: singleLineText(source.label, 1, 100, "mailAccount.label"),
		email: email(source.email, "mailAccount.email"),
		displayName: singleLineText(source.displayName, 1, 200, "mailAccount.displayName"),
		imap: parseMailServerSettings(source.imap, "mailAccount.imap"),
		smtp: parseMailServerSettings(source.smtp, "mailAccount.smtp"),
	};
}

export function parseMailAccountCredentials(value: unknown): MailAccountCredentials {
	const source = record(value, ["imapPassword", "smtpPassword"], "credentials");

	return {
		imapPassword: text(source.imapPassword, 1, 4096, "credentials.imapPassword"),
		smtpPassword: text(source.smtpPassword, 1, 4096, "credentials.smtpPassword"),
	};
}

export interface UpdateMailAccountInput extends MailAccountConfiguration {
	credentials: Partial<MailAccountCredentials>;
}

function optionalPassword(value: unknown, path: string): string | undefined {
	if (typeof value !== "string") {
		throw new TypeError(`${path} must be a string`);
	}

	return value.trim() === "" ? undefined : text(value, 1, 4096, path);
}

export function parseUpdateMailAccount(value: unknown): UpdateMailAccountInput {
	const source = record(value, ["label", "email", "displayName", "imap", "smtp", "credentials"], "mailAccount");
	const configuration = parseMailAccountConfiguration({
		label: source.label,
		email: source.email,
		displayName: source.displayName,
		imap: source.imap,
		smtp: source.smtp,
	});
	const credentials = record(source.credentials, ["imapPassword", "smtpPassword"], "credentials");
	const imapPassword = optionalPassword(credentials.imapPassword, "credentials.imapPassword");
	const smtpPassword = optionalPassword(credentials.smtpPassword, "credentials.smtpPassword");

	return {
		...configuration,
		credentials: { ...(imapPassword !== undefined && { imapPassword }), ...(smtpPassword !== undefined && { smtpPassword }) },
	};
}

export function parseCreateMailAccount(value: unknown): CreateMailAccountInput {
	const source = record(value, ["label", "email", "displayName", "imap", "smtp", "credentials"], "mailAccount");
	const configuration = parseMailAccountConfiguration({
		label: source.label,
		email: source.email,
		displayName: source.displayName,
		imap: source.imap,
		smtp: source.smtp,
	});

	return {
		...configuration,
		credentials: parseMailAccountCredentials(source.credentials),
	};
}

function messageIdentifier(value: unknown, path: string): string {
	const result = singleLineText(value, 3, 998, path);

	if (!/^<[^\s<>]+>$/u.test(result)) {
		throw new TypeError(`${path} is invalid`);
	}

	return result;
}

function attachmentName(value: unknown, path: string): string {
	if (typeof value !== "string") {
		throw new TypeError(`${path} must be a string`);
	}

	const result = value
		.replace(/[\0-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, "")
		.replace(/[\\/]/gu, "_")
		.trim();

	if (result.length < 1 || result.length > 255) {
		throw new TypeError(`${path} length is invalid`);
	}

	return result;
}

function attachmentType(value: unknown, path: string): string {
	if (typeof value !== "string") {
		throw new TypeError(`${path} must be a string`);
	}

	const result = value.trim().toLowerCase();

	if (result.length > 255 || !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/u.test(result)) {
		throw new TypeError(`${path} is invalid`);
	}

	return result;
}

function attachmentContent(value: unknown, path: string): Uint8Array {
	if (typeof value !== "string" || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) {
		throw new TypeError(`${path} must be Base64`);
	}

	return new Uint8Array(Buffer.from(value, "base64"));
}

function attachmentContentId(value: unknown, path: string): string {
	const result = typeof value === "string" ? value.trim().replace(/^<(.*)>$/u, "$1") : "";

	if (!/^[\x21-\x3b\x3d\x3f-\x7e]{1,255}$/u.test(result)) {
		throw new TypeError(`${path} must be 1 to 255 visible characters without < or >`);
	}

	return result;
}

function attachmentList(value: unknown, path: string): OutgoingAttachment[] {
	if (!Array.isArray(value) || value.length > MAX_OUTGOING_ATTACHMENTS) {
		throw new TypeError(`${path} must contain at most ${MAX_OUTGOING_ATTACHMENTS} files`);
	}

	return value.map((item, index) => {
		const source = record(item, ["filename", "contentType", "content"], `${path}[${index}]`, ["contentId"]);
		return {
			filename: attachmentName(source.filename, `${path}[${index}].filename`),
			contentType: attachmentType(source.contentType, `${path}[${index}].contentType`),
			content: attachmentContent(source.content, `${path}[${index}].content`),
			...(source.contentId !== undefined && { contentId: attachmentContentId(source.contentId, `${path}[${index}].contentId`) }),
		};
	});
}

function addressList(value: unknown, path: string): string[] {
	if (!Array.isArray(value) || value.length > MAX_OUTGOING_RECIPIENTS) {
		throw new TypeError(`${path} must contain at most ${MAX_OUTGOING_RECIPIENTS} recipients`);
	}

	return [...new Set(value.map((recipient, index) => email(recipient, `${path}[${index}]`)))];
}

export function parseOutgoingMailMessage(
	value: unknown,
	options: { allowFrom?: boolean; maxMessageBytes?: number; draft?: boolean } = {},
): OutgoingMailMessage {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new TypeError("message must be an object");
	}

	const source = value as RecordValue;
	const allowed = [
		...(options.allowFrom ? ["from", "fromName"] : []),
		"replyTo",
		"headers",
		"to",
		"cc",
		"bcc",
		"subject",
		"text",
		"html",
		"inReplyTo",
		"references",
		"attachments",
		"openpgp",
		"smime",
		"openpgpSigned",
		"calendar",
	];

	if (Object.keys(source).some((key) => !allowed.includes(key)) || ["to", "subject", "text"].some((key) => !Object.hasOwn(source, key))) {
		throw new TypeError("message has invalid properties");
	}

	const to = addressList(source.to, "message.to");
	const replyTo = source.replyTo === undefined ? [] : addressList(source.replyTo, "message.replyTo");

	if (replyTo.length > MAX_REPLY_TO) {
		throw new TypeError(`message.replyTo must contain at most ${MAX_REPLY_TO} addresses`);
	}

	const headers = source.headers === undefined ? undefined : customHeaders(source.headers, "message.headers");

	const cc = source.cc === undefined ? [] : addressList(source.cc, "message.cc");
	const bcc = source.bcc === undefined ? [] : addressList(source.bcc, "message.bcc");
	const total = new Set([...to, ...cc, ...bcc]).size;

	if (!options.draft && to.length < 1) {
		throw new TypeError("message.to must contain at least one recipient");
	}

	if (total > MAX_OUTGOING_RECIPIENTS) {
		throw new TypeError(`A message can contain at most ${MAX_OUTGOING_RECIPIENTS} recipients across To, Cc and Bcc`);
	}

	if (source.references !== undefined && (!Array.isArray(source.references) || source.references.length > 50)) {
		throw new TypeError("message.references must contain at most 50 identifiers");
	}

	const references = (source.references as unknown[] | undefined)?.map((reference, index) => messageIdentifier(reference, `message.references[${index}]`));
	const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
	const sizes = Array.isArray(source.attachments)
		? source.attachments.map((item) => Math.floor(String((item as RecordValue | null)?.content ?? "").length * 0.75))
		: [];

	const openpgp = source.openpgp === undefined ? undefined : encryptedBody(source.openpgp, source);
	const smime = source.smime === undefined ? undefined : smimeBody(source.smime, source);
	const openpgpSigned = source.openpgpSigned === undefined ? undefined : signedBody(source.openpgpSigned, source);
	const calendar = source.calendar === undefined ? undefined : calendarBody(source.calendar, source);
	const sealed = `${openpgp ?? ""}${smime?.data ?? ""}${smime?.content ?? ""}${openpgpSigned?.content ?? ""}${openpgpSigned?.signature ?? ""}`;
	const bodies = `${typeof source.text === "string" ? source.text : ""}${typeof source.html === "string" ? source.html : ""}${sealed}${calendar ? calendar.content.repeat(2) : ""}`;

	if (encodedMessageBytes(bodies, sizes) > maxMessageBytes) {
		throw new MessageTooLargeError(maxMessageBytes);
	}

	const attachments = source.attachments === undefined ? [] : attachmentList(source.attachments, "message.attachments");

	return {
		...(source.from !== undefined && { from: email(source.from, "message.from") }),
		...(source.fromName !== undefined && { fromName: displayName(source.fromName, "message.fromName") }),
		...(replyTo.length > 0 && { replyTo }),
		...(headers && Object.keys(headers).length > 0 && { headers }),
		to,
		...(cc.length > 0 && { cc }),
		...(bcc.length > 0 && { bcc }),
		subject: singleLineText(source.subject, options.draft ? 0 : 1, 998, "message.subject"),
		text: messageBody(source.text, "message.text", options.draft || attachments.length > 0 || sealed.length > 0),
		...(openpgp !== undefined && { openpgp }),
		...(smime !== undefined && { smime }),
		...(openpgpSigned !== undefined && { openpgpSigned }),
		...(calendar !== undefined && { calendar }),
		...(source.html !== undefined && { html: htmlBody(source.html, "message.html") }),
		...(source.inReplyTo !== undefined && {
			inReplyTo: messageIdentifier(source.inReplyTo, "message.inReplyTo"),
		}),
		...(references && references.length > 0 && { references }),
		...(attachments.length > 0 && { attachments }),
	};
}

export function eraseOutgoingAttachments(message: OutgoingMailMessage): void {
	for (const attachment of message.attachments ?? []) {
		attachment.content.fill(0);
	}
}
