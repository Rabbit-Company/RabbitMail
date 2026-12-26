export interface MimeAttachment {
	name: string;
	type: string;
	content: Uint8Array;
}

export interface MimeDraft {
	from: { name: string; address: string };
	to: string[];
	cc?: string[];
	bcc?: string[];
	replyTo?: string;
	subject: string;
	text: string;
	html?: string;
	attachments?: MimeAttachment[];
	inReplyTo?: string;
	references?: string[];
	openpgp?: string;
	keepBcc?: boolean;
	date?: Date;
	messageId?: string;
}

export interface ComposedMime {
	raw: Uint8Array<ArrayBuffer>;
	messageId: string;
	envelope: string[];
}

const encoder = new TextEncoder();
const ADDRESS = /^[^\s<>@]+@[^\s<>@]+$/u;

function base64(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary);
}

function wrapped(bytes: Uint8Array): string {
	return (base64(bytes).match(/.{1,76}/gu) ?? []).join("\r\n");
}

export function encodedWords(value: string): string {
	if (!/[^\x20-\x7e]/u.test(value)) return value;
	const words: string[] = [];
	let current = "";

	for (const character of value) {
		if (encoder.encode(current + character).length > 45) {
			words.push(current);
			current = "";
		}
		current += character;
	}

	if (current) words.push(current);
	return words.map((word) => `=?UTF-8?B?${base64(encoder.encode(word))}?=`).join("\r\n ");
}

function foldedText(name: string, value: string): string {
	if (/[^\x20-\x7e]/u.test(value)) return `${name}: ${encodedWords(value)}`;
	const words = value.split(" ");
	const lines: string[] = [];
	let line = `${name}:`;

	for (const word of words) {
		if (line.length + word.length + 1 > 76 && line.length > name.length + 1) {
			lines.push(line);
			line = "";
		}
		line += ` ${word}`;
	}

	lines.push(line);
	return lines.join("\r\n");
}

export function parseAddress(value: string): { name: string; address: string } | null {
	const trimmed = value.trim();
	const angled = /^(.*?)<([^<>]+)>$/u.exec(trimmed);
	const address = (angled ? angled[2]! : trimmed).trim();

	if (!ADDRESS.test(address) || address.length > 320) {
		return null;
	}

	const name = (angled ? angled[1]! : "")
		.trim()
		.replace(/^"(.*)"$/u, "$1")
		.replace(/\\(.)/gu, "$1")
		.replace(/[\r\n]/gu, " ");
	return { name, address };
}

function mailbox(entry: { name: string; address: string }): string {
	if (!entry.name) return entry.address;
	const shown = /^[\x20-\x7e]*$/u.test(entry.name) ? `"${entry.name.replace(/["\\]/gu, "\\$&")}"` : encodedWords(entry.name);
	return `${shown} <${entry.address}>`;
}

function addressHeader(name: string, values: string[]): string {
	return `${name}: ${values
		.map((value) => parseAddress(value))
		.filter((entry): entry is { name: string; address: string } => entry !== null)
		.map(mailbox)
		.join(",\r\n ")}`;
}

function parameter(name: string, value: string): string {
	const clean = value.replace(/[\r\n"\\]/gu, "_");
	if (/^[\x20-\x7e]*$/u.test(clean)) return `${name}="${clean}"`;
	return `${name}*=UTF-8''${encodeURIComponent(clean).replace(/['()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

function boundary(): string {
	return `rabbitmail-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function rfc5322Date(date: Date): string {
	const offset = -date.getTimezoneOffset();
	const sign = offset >= 0 ? "+" : "-";
	const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
	const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
	const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getDay()];
	const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getMonth()];
	const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map((value) => String(value).padStart(2, "0")).join(":");
	return `${day}, ${date.getDate()} ${month} ${date.getFullYear()} ${time} ${sign}${hours}${minutes}`;
}

export function quotedPrintable(value: string): string {
	const lines = value.replace(/\r\n?/gu, "\n").split("\n");
	return lines
		.map((line) => {
			const bytes = encoder.encode(line);
			let output = "";
			let length = 0;

			for (let index = 0; index < bytes.length; index += 1) {
				const byte = bytes[index]!;
				const last = index === bytes.length - 1;
				const plain = (byte >= 33 && byte <= 126 && byte !== 61) || ((byte === 32 || byte === 9) && !last);
				const token = plain ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, "0")}`;

				if (length + token.length > 75) {
					output += "=\r\n";
					length = 0;
				}

				output += token;
				length += token.length;
			}

			return output.startsWith(".") ? `=2E${output.slice(1)}` : output;
		})
		.join("\r\n");
}

function textPart(type: "plain" | "html", value: string): string {
	return `Content-Type: text/${type}; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${quotedPrintable(value)}\r\n`;
}

function contentBody(draft: MimeDraft): string {
	const alternative = boundary();
	const body = draft.html
		? `Content-Type: multipart/alternative; boundary="${alternative}"\r\n\r\n--${alternative}\r\n${textPart("plain", draft.text)}--${alternative}\r\n${textPart("html", draft.html)}--${alternative}--\r\n`
		: textPart("plain", draft.text);
	const attachments = draft.attachments ?? [];

	if (attachments.length === 0) {
		return body;
	}

	const mixed = boundary();
	const parts = attachments.map(
		(attachment) =>
			`--${mixed}\r\nContent-Type: ${/^[\w.+-]+\/[\w.+-]+$/u.test(attachment.type) ? attachment.type : "application/octet-stream"}; ${parameter("name", attachment.name)}\r\nContent-Disposition: attachment; ${parameter("filename", attachment.name)}\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapped(attachment.content)}\r\n`,
	);
	return `Content-Type: multipart/mixed; boundary="${mixed}"\r\n\r\n--${mixed}\r\n${body}${parts.join("")}--${mixed}--\r\n`;
}

function encryptedBody(armored: string): string {
	const marker = boundary();
	return `Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="${marker}"\r\n\r\nThis is an OpenPGP/MIME encrypted message (RFC 4880 and 3156)\r\n--${marker}\r\nContent-Type: application/pgp-encrypted\r\nContent-Description: PGP/MIME version identification\r\n\r\nVersion: 1\r\n\r\n--${marker}\r\nContent-Type: application/octet-stream; name="encrypted.asc"\r\nContent-Description: OpenPGP encrypted message\r\nContent-Disposition: inline; filename="encrypted.asc"\r\n\r\n${armored.replace(/\r?\n/gu, "\r\n").trim()}\r\n\r\n--${marker}--\r\n`;
}

export function newMessageId(address: string): string {
	const domain = /@([^\s<>@]+)$/u.exec(address)?.[1] ?? "localhost";
	const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `<${token}@${domain}>`;
}

export function envelopeOf(values: string[]): string[] {
	return [
		...new Set(
			values
				.map((value) => parseAddress(value)?.address)
				.filter((address): address is string => address !== undefined)
				.map((address) => address.toLowerCase()),
		),
	];
}

export function composeMime(draft: MimeDraft): ComposedMime {
	const cc = draft.cc ?? [];
	const bcc = draft.bcc ?? [];
	const messageId = draft.messageId ?? newMessageId(draft.from.address);
	const headers = [
		`From: ${mailbox(draft.from)}`,
		...(draft.to.length > 0 ? [addressHeader("To", draft.to)] : []),
		...(cc.length > 0 ? [addressHeader("Cc", cc)] : []),
		...(draft.keepBcc && bcc.length > 0 ? [addressHeader("Bcc", bcc)] : []),
		...(draft.replyTo && parseAddress(draft.replyTo) ? [addressHeader("Reply-To", [draft.replyTo])] : []),
		foldedText("Subject", draft.openpgp ? "..." : draft.subject.replace(/[\r\n]+/gu, " ")),
		`Date: ${rfc5322Date(draft.date ?? new Date())}`,
		`Message-ID: ${messageId}`,
		...(draft.inReplyTo ? [`In-Reply-To: ${draft.inReplyTo}`] : []),
		...(draft.references && draft.references.length > 0 ? [`References: ${draft.references.join("\r\n ")}`] : []),
		"MIME-Version: 1.0",
	];
	const body = draft.openpgp ? encryptedBody(draft.openpgp) : contentBody(draft);
	return {
		raw: encoder.encode(`${headers.join("\r\n")}\r\n${body}`),
		messageId,
		envelope: envelopeOf([...draft.to, ...cc, ...bcc]),
	};
}
