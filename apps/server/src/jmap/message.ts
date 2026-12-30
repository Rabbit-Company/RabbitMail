import { parseMime, parseParameters, type MimeNode } from "../imap/mime.ts";
import { invalid, type Json, type JsonObject } from "./types.ts";

export interface RawHeader {
	name: string;
	value: string;
}

export interface EmailAddress {
	name: string | null;
	email: string;
}

export interface EmailAddressGroup {
	name: string | null;
	addresses: EmailAddress[];
}

export interface ParsedMessage {
	raw: Buffer;
	root: MimeNode;
}

export type HeaderForm = "raw" | "text" | "addresses" | "groupedaddresses" | "messageids" | "date" | "urls";

const FORMS: Record<string, HeaderForm> = {
	asraw: "raw",
	astext: "text",
	asaddresses: "addresses",
	asgroupedaddresses: "groupedaddresses",
	asmessageids: "messageids",
	asdate: "date",
	asurls: "urls",
};

const KNOWN_FORMS: Record<string, HeaderForm[]> = {
	subject: ["text"],
	comments: ["text"],
	keywords: ["text"],
	"list-id": ["text"],
	from: ["addresses", "groupedaddresses"],
	sender: ["addresses", "groupedaddresses"],
	"reply-to": ["addresses", "groupedaddresses"],
	to: ["addresses", "groupedaddresses"],
	cc: ["addresses", "groupedaddresses"],
	bcc: ["addresses", "groupedaddresses"],
	"resent-from": ["addresses", "groupedaddresses"],
	"resent-sender": ["addresses", "groupedaddresses"],
	"resent-reply-to": ["addresses", "groupedaddresses"],
	"resent-to": ["addresses", "groupedaddresses"],
	"resent-cc": ["addresses", "groupedaddresses"],
	"resent-bcc": ["addresses", "groupedaddresses"],
	"message-id": ["messageids"],
	"in-reply-to": ["messageids"],
	references: ["messageids"],
	"resent-message-id": ["messageids"],
	date: ["date"],
	"resent-date": ["date"],
	"list-help": ["urls"],
	"list-unsubscribe": ["urls"],
	"list-subscribe": ["urls"],
	"list-post": ["urls"],
	"list-owner": ["urls"],
	"list-archive": ["urls"],
	received: [],
	"return-path": [],
	"mime-version": [],
	"content-type": [],
	"content-transfer-encoding": [],
	"content-disposition": [],
	"content-id": [],
	"content-language": [],
	"content-location": [],
	"content-description": [],
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const ZONES: Record<string, string> = {
	ut: "+0000",
	gmt: "+0000",
	z: "+0000",
	est: "-0500",
	edt: "-0400",
	cst: "-0600",
	cdt: "-0500",
	mst: "-0700",
	mdt: "-0600",
	pst: "-0800",
	pdt: "-0700",
};
const PREVIEW_LENGTH = 256;

export interface HeaderRequest {
	property: string;
	name: string;
	form: HeaderForm;
	all: boolean;
}

export function headerRequest(property: string): HeaderRequest | null {
	const parts = property.split(":");

	if (parts[0] !== "header" || parts.length < 2 || parts.length > 4 || !/^[\x21-\x39\x3b-\x7e]+$/u.test(parts[1]!)) {
		return null;
	}

	let form: HeaderForm = "raw";
	let all = false;

	for (const [index, option] of parts.slice(2).entries()) {
		const lower = option.toLowerCase();

		if (lower === "all" && index === parts.length - 3) {
			all = true;
		} else if (index === 0 && FORMS[lower]) {
			form = FORMS[lower];
		} else {
			return null;
		}
	}

	const name = parts[1]!.toLowerCase();
	const allowed = KNOWN_FORMS[name];

	if (form !== "raw" && allowed && !allowed.includes(form)) {
		throw invalid(`${parts[1]} cannot be read as ${form}`);
	}

	return { property, name, form, all };
}

export function withCrlf(raw: Uint8Array): Buffer {
	const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
	let bare = 0;

	for (let index = buffer.indexOf(10); index >= 0; index = buffer.indexOf(10, index + 1)) {
		if (index === 0 || buffer[index - 1] !== 13) {
			bare += 1;
		}
	}

	if (bare === 0) {
		return buffer;
	}

	const fixed = Buffer.allocUnsafe(buffer.length + bare);
	let offset = 0;

	for (let index = 0; index < buffer.length; index += 1) {
		const byte = buffer[index]!;

		if (byte === 10 && (index === 0 || buffer[index - 1] !== 13)) {
			fixed[offset] = 13;
			offset += 1;
		}

		fixed[offset] = byte;
		offset += 1;
	}

	return fixed;
}

export function parseMessage(raw: Uint8Array): ParsedMessage {
	const buffer = withCrlf(raw);
	return { raw: buffer, root: parseMime(buffer) };
}

export function rawHeaders(raw: Buffer, node: MimeNode): RawHeader[] {
	const block = raw
		.subarray(node.headerStart, node.bodyStart)
		.toString("utf8")
		.replace(/\r\n\r\n$/u, "")
		.replace(/\r\n$/u, "");
	const headers: RawHeader[] = [];

	for (const line of block.split(/\r\n(?![ \t])/u)) {
		const colon = line.indexOf(":");

		if (colon > 0) {
			headers.push({ name: line.slice(0, colon), value: line.slice(colon + 1) });
		}
	}

	return headers;
}

function decoder(charset: string): TextDecoder {
	try {
		return new TextDecoder(charset.toLowerCase() === "us-ascii" ? "utf-8" : charset);
	} catch {
		return new TextDecoder("utf-8");
	}
}

function knownCharset(charset: string): boolean {
	try {
		new TextDecoder(charset);
		return true;
	} catch {
		return false;
	}
}

export function decodeWords(value: string): string {
	return value
		.replace(/(=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)/gu, "$1")
		.replace(/=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bBqQ])\?([^?\s]*)\?=/gu, (whole, charset: string, kind: string, text: string) => {
			try {
				const bytes =
					kind.toLowerCase() === "b"
						? Buffer.from(text, "base64")
						: Buffer.from(
								text.replace(/_/gu, " ").replace(/=([0-9A-Fa-f]{2})/gu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
								"latin1",
							);
				return decoder(charset).decode(bytes);
			} catch {
				return whole;
			}
		});
}

function unfold(value: string): string {
	return value.replace(/\r\n/gu, "");
}

export function headerText(value: string): string {
	return decodeWords(unfold(value)).trim().normalize("NFC");
}

function unquote(value: string): string {
	return value.replace(/"((?:[^"\\]|\\.)*)"/gu, (_match, inner: string) => inner.replace(/\\(.)/gu, "$1"));
}

function phrase(value: string): string | null {
	const text = decodeWords(unquote(value)).replace(/\s+/gu, " ").trim();
	return text ? text : null;
}

function mailbox(value: string): EmailAddress | null {
	const comments: string[] = [];
	let text = "";
	let depth = 0;
	let quoted = false;
	let comment = "";

	for (let index = 0; index < value.length; index += 1) {
		const char = value[index]!;

		if (quoted) {
			text += char;

			if (char === "\\" && index + 1 < value.length) {
				text += value[index + 1]!;
				index += 1;
			} else if (char === '"') {
				quoted = false;
			}
		} else if (depth > 0) {
			if (char === "\\" && index + 1 < value.length) {
				comment += value[index + 1]!;
				index += 1;
			} else if (char === "(") {
				depth += 1;
				comment += char;
			} else if (char === ")") {
				depth -= 1;

				if (depth === 0) {
					comments.push(comment);
					comment = "";
				} else {
					comment += char;
				}
			} else {
				comment += char;
			}
		} else if (char === '"') {
			quoted = true;
			text += char;
		} else if (char === "(") {
			depth = 1;
		} else {
			text += char;
		}
	}

	const open = text.lastIndexOf("<");
	const close = text.indexOf(">", open + 1);

	if (open >= 0 && close > open) {
		const email = text
			.slice(open + 1, close)
			.replace(/^[^:]*:/u, "")
			.replace(/\s+/gu, "");
		return email ? { name: phrase(text.slice(0, open)), email } : null;
	}

	const email = text.replace(/\s+/gu, "");

	if (!email) {
		return null;
	}

	const note = comments.at(-1);
	return { name: note ? phrase(note) : null, email };
}

export function addressGroups(valueRaw: string): EmailAddressGroup[] {
	const value = unfold(valueRaw);
	const groups: EmailAddressGroup[] = [];
	let loose: EmailAddress[] = [];
	let group: EmailAddressGroup | null = null;
	let buffer = "";
	let quoted = false;
	let depth = 0;
	let angle = false;
	let total = 0;
	const flush = () => {
		const parsed = mailbox(buffer);
		buffer = "";

		if (parsed && total < 1000) {
			total += 1;
			(group ? group.addresses : loose).push(parsed);
		}
	};
	const closeLoose = () => {
		if (loose.length > 0) {
			groups.push({ name: null, addresses: loose });
			loose = [];
		}
	};

	for (let index = 0; index < value.length; index += 1) {
		const char = value[index]!;

		if (quoted) {
			buffer += char;

			if (char === "\\" && index + 1 < value.length) {
				buffer += value[index + 1]!;
				index += 1;
			} else if (char === '"') {
				quoted = false;
			}
		} else if (depth > 0) {
			buffer += char;

			if (char === "\\" && index + 1 < value.length) {
				buffer += value[index + 1]!;
				index += 1;
			} else if (char === "(") {
				depth += 1;
			} else if (char === ")") {
				depth -= 1;
			}
		} else if (char === '"') {
			quoted = true;
			buffer += char;
		} else if (char === "(") {
			depth = 1;
			buffer += char;
		} else if (char === "<") {
			angle = true;
			buffer += char;
		} else if (char === ">") {
			angle = false;
			buffer += char;
		} else if (char === "," && !angle) {
			flush();
		} else if (char === ":" && !angle && !group && !buffer.includes("<")) {
			closeLoose();
			group = { name: phrase(buffer), addresses: [] };
			buffer = "";
		} else if (char === ";" && !angle && group) {
			flush();
			groups.push(group);
			group = null;
		} else {
			buffer += char;
		}
	}

	flush();

	if (group) {
		groups.push(group);
	}

	closeLoose();
	return groups;
}

export function addresses(value: string): EmailAddress[] {
	return addressGroups(value).flatMap((group) => group.addresses);
}

export function messageIds(value: string): string[] | null {
	const found = [...unfold(value).matchAll(/<([^<>]+)>/gu)].map((match) => match[1]!.replace(/\s+/gu, ""));
	return found.length > 0 ? found : null;
}

export function urls(value: string): string[] | null {
	const found = [...unfold(value).matchAll(/<([^<>]+)>/gu)].map((match) => match[1]!.replace(/\s+/gu, ""));
	return found.length > 0 ? found : null;
}

export function headerDate(valueRaw: string): string | null {
	const value = unfold(valueRaw)
		.replace(/\([^()]*\)/gu, " ")
		.trim();
	const match = /^(?:[A-Za-z]{3},?\s+)?(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([+-]\d{4}|[A-Za-z]+)?/u.exec(value);

	if (!match) {
		return null;
	}

	const month = MONTHS.indexOf(match[2]!.toLowerCase());
	let year = Number(match[3]);

	if (match[3]!.length <= 2) {
		year += year < 50 ? 2000 : 1900;
	} else if (match[3]!.length === 3) {
		year += 1900;
	}

	const zoneText = match[7] ?? "+0000";
	const zone = /^[+-]\d{4}$/u.test(zoneText) ? zoneText : (ZONES[zoneText.toLowerCase()] ?? "+0000");
	const day = Number(match[1]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = Number(match[6] ?? "0");
	const zoneHours = Number(zone.slice(1, 3));
	const zoneMinutes = Number(zone.slice(3, 5));

	if (month < 0 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60 || zoneHours > 23 || zoneMinutes > 59) {
		return null;
	}

	const pad = (amount: number, width = 2) => String(amount).padStart(width, "0");
	const offset = zone === "+0000" || zone === "-0000" ? "Z" : `${zone.slice(0, 3)}:${zone.slice(3)}`;
	return `${pad(year, 4)}-${pad(month + 1)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(Math.min(second, 59))}${offset}`;
}

export function headerValue(value: string, form: HeaderForm): Json {
	switch (form) {
		case "raw":
			return value;
		case "text":
			return headerText(value);
		case "addresses":
			return addresses(value) as unknown as Json;
		case "groupedaddresses":
			return addressGroups(value) as unknown as Json;
		case "messageids":
			return messageIds(value);
		case "date":
			return headerDate(value);
		case "urls":
			return urls(value);
	}
}

export function headerProperty(headers: RawHeader[], request: HeaderRequest): Json {
	const matching = headers.filter((header) => header.name.toLowerCase() === request.name);

	if (request.all) {
		return matching.map((header) => headerValue(header.value, request.form));
	}

	const last = matching.at(-1);
	return last ? headerValue(last.value, request.form) : null;
}

function utf8(value: string): string {
	if (!/[\x80-\xff]/u.test(value)) {
		return value;
	}

	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(value, "latin1"));
	} catch {
		return value;
	}
}

function percent(value: string, charset: string): string {
	const bytes: number[] = [];

	for (let index = 0; index < value.length; index += 1) {
		if (value[index] === "%" && /^[0-9A-Fa-f]{2}$/u.test(value.slice(index + 1, index + 3))) {
			bytes.push(Number.parseInt(value.slice(index + 1, index + 3), 16));
			index += 2;
		} else {
			bytes.push(value.charCodeAt(index) & 0xff);
		}
	}

	return decoder(charset || "utf-8").decode(Uint8Array.from(bytes));
}

export function parameter(parameters: Array<[string, string]>, name: string): string | null {
	const extended = parameters.find(([key]) => key === `${name}*`);

	if (extended) {
		const match = /^([^']*)'[^']*'(.*)$/su.exec(extended[1]);
		return match ? percent(match[2]!, match[1]!) : utf8(extended[1]);
	}

	const pieces = parameters
		.map(([key, value]) => ({ match: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\*(\\d+)(\\*)?$`, "u").exec(key), value }))
		.filter((piece): piece is { match: RegExpExecArray; value: string } => piece.match !== null)
		.sort((left, right) => Number(left.match[1]) - Number(right.match[1]));

	if (pieces.length > 0) {
		let charset = "utf-8";
		let text = "";

		for (const [index, piece] of pieces.entries()) {
			if (piece.match[2]) {
				const first = index === 0 ? /^([^']*)'[^']*'(.*)$/su.exec(piece.value) : null;

				if (first) {
					charset = first[1] || "utf-8";
					text += percent(first[2]!, charset);
				} else {
					text += percent(piece.value, charset);
				}
			} else {
				text += utf8(piece.value);
			}
		}

		return text;
	}

	const plain = parameters.find(([key]) => key === name);
	return plain ? decodeWords(utf8(plain[1])) : null;
}

function nodeHeader(node: MimeNode, name: string): string | undefined {
	return node.headers.find((header) => header.name === name)?.value;
}

function transferEncoding(node: MimeNode): string {
	return (nodeHeader(node, "content-transfer-encoding") ?? "7bit").trim().toLowerCase();
}

function decodeQuotedPrintable(body: Buffer): Buffer {
	const out = Buffer.allocUnsafe(body.length);
	let length = 0;

	for (let index = 0; index < body.length; index += 1) {
		const byte = body[index]!;

		if (byte !== 61) {
			out[length] = byte;
			length += 1;
			continue;
		}

		if (body[index + 1] === 13 && body[index + 2] === 10) {
			index += 2;
			continue;
		}

		if (body[index + 1] === 10) {
			index += 1;
			continue;
		}

		const hex = body.subarray(index + 1, index + 3).toString("latin1");

		if (/^[0-9A-Fa-f]{2}$/u.test(hex)) {
			out[length] = Number.parseInt(hex, 16);
			length += 1;
			index += 2;
		} else {
			out[length] = byte;
			length += 1;
		}
	}

	return out.subarray(0, length);
}

export function partBytes(raw: Buffer, node: MimeNode): Buffer {
	const body = raw.subarray(node.bodyStart, node.bodyEnd);
	const encoding = transferEncoding(node);

	if (encoding === "base64") {
		return Buffer.from(body.toString("latin1"), "base64");
	}

	if (encoding === "quoted-printable") {
		return decodeQuotedPrintable(body);
	}

	return body;
}

function partSize(raw: Buffer, node: MimeNode): number {
	const encoding = transferEncoding(node);

	if (encoding === "base64") {
		let symbols = 0;

		for (let index = node.bodyStart; index < node.bodyEnd; index += 1) {
			const byte = raw[index]!;

			if ((byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || (byte >= 48 && byte <= 57) || byte === 43 || byte === 47) {
				symbols += 1;
			}
		}

		return Math.floor((symbols * 3) / 4);
	}

	if (encoding === "quoted-printable") {
		return decodeQuotedPrintable(raw.subarray(node.bodyStart, node.bodyEnd)).length;
	}

	return Math.max(0, node.bodyEnd - node.bodyStart);
}

function mediaType(node: MimeNode): string {
	return `${node.type}/${node.subtype}`;
}

function disposition(node: MimeNode): { value: string | null; parameters: Array<[string, string]> } {
	const header = nodeHeader(node, "content-disposition");

	if (!header) {
		return { value: null, parameters: [] };
	}

	const parsed = parseParameters(header);
	return { value: parsed.value.toLowerCase() || null, parameters: parsed.parameters };
}

function partName(node: MimeNode): string | null {
	return parameter(disposition(node).parameters, "filename") ?? parameter(node.parameters, "name");
}

function partCharset(node: MimeNode): string | null {
	return node.type === "text" ? (parameter(node.parameters, "charset") ?? "us-ascii") : null;
}

export interface PartRef {
	node: MimeNode;
	path: string;
}

export function partAt(root: MimeNode, path: string): MimeNode | null {
	const steps = path.split("_").map(Number);

	if (steps[0] !== 1 || steps.some((step) => !Number.isSafeInteger(step) || step < 1)) {
		return null;
	}

	let node: MimeNode | undefined = root;

	for (const step of steps.slice(1)) {
		node = node?.type === "multipart" ? node.children[step - 1] : undefined;
	}

	return node ?? null;
}

export const BODY_PROPERTIES = ["partId", "blobId", "size", "name", "type", "charset", "disposition", "cid", "language", "location"];
const ALL_BODY_PROPERTIES = new Set([...BODY_PROPERTIES, "headers", "subParts"]);

export function bodyPropertyList(value: string[] | null): string[] {
	const list = value ?? BODY_PROPERTIES;

	for (const property of list) {
		if (!ALL_BODY_PROPERTIES.has(property) && !headerRequest(property)) {
			throw invalid(`Unknown body property ${property}`);
		}
	}

	return list;
}

function bodyPart(message: ParsedMessage, ref: PartRef, blob: string, properties: string[], deep: boolean): JsonObject {
	const { node, path } = ref;
	const multipart = node.type === "multipart";
	const part: JsonObject = {};
	let headers: RawHeader[] | null = null;

	for (const property of properties) {
		switch (property) {
			case "partId":
				part.partId = multipart ? null : path;
				break;
			case "blobId":
				part.blobId = multipart ? null : `${blob}p${path}`;
				break;
			case "size":
				part.size = multipart ? 0 : partSize(message.raw, node);
				break;
			case "headers":
				headers ??= rawHeaders(message.raw, node);
				part.headers = headers as unknown as Json;
				break;
			case "name":
				part.name = partName(node);
				break;
			case "type":
				part.type = mediaType(node);
				break;
			case "charset":
				part.charset = partCharset(node);
				break;
			case "disposition":
				part.disposition = disposition(node).value;
				break;
			case "cid": {
				const cid = nodeHeader(node, "content-id");
				part.cid = cid ? cid.trim().replace(/^<|>$/gu, "") || null : null;
				break;
			}
			case "language": {
				const language = nodeHeader(node, "content-language");
				part.language = language
					? language
							.split(",")
							.map((item) => item.trim())
							.filter(Boolean)
					: null;
				break;
			}
			case "location":
				part.location = nodeHeader(node, "content-location")?.trim() || null;
				break;
			case "subParts":
				if (deep) {
					part.subParts = multipart
						? node.children.map((child, index) => bodyPart(message, { node: child, path: `${path}_${index + 1}` }, blob, properties, true))
						: null;
				}

				break;
			default: {
				const request = headerRequest(property);

				if (request) {
					headers ??= rawHeaders(message.raw, node);
					part[property] = headerProperty(headers, request);
				}
			}
		}
	}

	return part;
}

function inlineMedia(node: MimeNode): boolean {
	return node.type === "image" || node.type === "audio" || node.type === "video";
}

export interface BodyLists {
	text: PartRef[];
	html: PartRef[];
	attachments: PartRef[];
}

export function bodyLists(root: MimeNode): BodyLists {
	const lists: BodyLists = { text: [], html: [], attachments: [] };
	const walk = (parts: PartRef[], multipartType: string, inAlternative: boolean, text: PartRef[] | null, html: PartRef[] | null) => {
		const textLength = text ? text.length : -1;
		const htmlLength = html ? html.length : -1;

		for (const [index, ref] of parts.entries()) {
			const { node } = ref;
			const multipart = node.type === "multipart";
			const isInline =
				disposition(node).value !== "attachment" &&
				((node.type === "text" && (node.subtype === "plain" || node.subtype === "html")) || inlineMedia(node)) &&
				(index === 0 || (multipartType !== "related" && (inlineMedia(node) || !partName(node))));

			if (multipart) {
				walk(
					node.children.map((child, childIndex) => ({ node: child, path: `${ref.path}_${childIndex + 1}` })),
					node.subtype,
					inAlternative || node.subtype === "alternative",
					text,
					html,
				);
			} else if (isInline) {
				if (multipartType === "alternative") {
					if (node.type === "text" && node.subtype === "plain") {
						text?.push(ref);
					} else if (node.type === "text" && node.subtype === "html") {
						html?.push(ref);
					} else {
						lists.attachments.push(ref);
					}

					continue;
				}

				if (inAlternative) {
					if (node.type === "text" && node.subtype === "plain") {
						html = null;
					}

					if (node.type === "text" && node.subtype === "html") {
						text = null;
					}
				}

				text?.push(ref);
				html?.push(ref);

				if ((!text || !html) && inlineMedia(node)) {
					lists.attachments.push(ref);
				}
			} else {
				lists.attachments.push(ref);
			}
		}

		if (multipartType === "alternative" && text && html) {
			if (textLength === text.length && htmlLength !== html.length) {
				text.push(...html.slice(htmlLength));
			}

			if (htmlLength === html.length && textLength !== text.length) {
				html.push(...text.slice(textLength));
			}
		}
	};

	walk([{ node: root, path: "1" }], "mixed", false, lists.text, lists.html);
	return lists;
}

export function partText(raw: Buffer, node: MimeNode): { value: string; problem: boolean } {
	const bytes = partBytes(raw, node);
	const charset = partCharset(node) ?? "utf-8";
	let problem = !knownCharset(charset === "us-ascii" ? "utf-8" : charset);
	let value: string;

	try {
		value = new TextDecoder(problem || charset.toLowerCase() === "us-ascii" ? "utf-8" : charset, { fatal: true }).decode(bytes);
	} catch {
		problem = true;
		value = decoder(charset).decode(bytes);
	}

	return { value: value.replace(/\r\n/gu, "\n"), problem };
}

export function plainFromHtml(html: string): string {
	return html
		.replace(/<(style|script|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, " ")
		.replace(/<!--[\s\S]*?-->/gu, " ")
		.replace(/<(?:br|\/p|\/div|\/tr|\/li|\/h[1-6])\b[^>]*>/giu, "\n")
		.replace(/<[^>]*>/gu, " ")
		.replace(/&nbsp;/giu, " ")
		.replace(/&amp;/giu, "&")
		.replace(/&lt;/giu, "<")
		.replace(/&gt;/giu, ">")
		.replace(/&quot;/giu, '"')
		.replace(/&#(\d+);/gu, (_match, code: string) => {
			const point = Number(code);
			return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : " ";
		})
		.replace(/&#x([0-9a-f]+);/giu, (_match, code: string) => {
			const point = Number.parseInt(code, 16);
			return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : " ";
		});
}

export function bodyText(message: ParsedMessage, limit = 1024 * 1024): string {
	const lists = bodyLists(message.root);
	const refs = lists.text.length > 0 ? lists.text : lists.html;
	let text = "";

	for (const ref of refs) {
		if (ref.node.type !== "text" || text.length >= limit) {
			continue;
		}

		const value = partText(message.raw, ref.node).value;
		text += `${ref.node.subtype === "html" ? plainFromHtml(value) : value}\n`;
	}

	return text.slice(0, limit);
}

function preview(message: ParsedMessage): string {
	const text = bodyText(message, 16 * 1024)
		.replace(/\s+/gu, " ")
		.trim();
	const cut = [...text].slice(0, PREVIEW_LENGTH).join("");
	return cut;
}

function truncate(value: string, maxBytes: number): { value: string; truncated: boolean } {
	if (maxBytes <= 0 || Buffer.byteLength(value, "utf8") <= maxBytes) {
		return { value, truncated: false };
	}

	let end = Math.min(value.length, maxBytes);

	while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) {
		end -= Math.max(1, Math.ceil((Buffer.byteLength(value.slice(0, end), "utf8") - maxBytes) / 4));
	}

	if (end > 0 && /[\ud800-\udbff]/u.test(value[end - 1]!)) {
		end -= 1;
	}

	return { value: value.slice(0, end), truncated: true };
}

export interface BodyOptions {
	bodyProperties: string[];
	fetchTextBodyValues: boolean;
	fetchHTMLBodyValues: boolean;
	fetchAllBodyValues: boolean;
	maxBodyValueBytes: number;
}

export const HEADER_PROPERTIES: Record<string, string> = {
	messageId: "header:Message-ID:asMessageIds",
	inReplyTo: "header:In-Reply-To:asMessageIds",
	references: "header:References:asMessageIds",
	sender: "header:Sender:asAddresses",
	from: "header:From:asAddresses",
	to: "header:To:asAddresses",
	cc: "header:Cc:asAddresses",
	bcc: "header:Bcc:asAddresses",
	replyTo: "header:Reply-To:asAddresses",
	subject: "header:Subject:asText",
	sentAt: "header:Date:asDate",
};

export const CONTENT_PROPERTIES = new Set([
	...Object.keys(HEADER_PROPERTIES),
	"headers",
	"bodyStructure",
	"bodyValues",
	"textBody",
	"htmlBody",
	"attachments",
	"hasAttachment",
	"preview",
]);

export function contentProperties(message: ParsedMessage, blob: string, properties: string[], options: BodyOptions): JsonObject {
	const result: JsonObject = {};
	const headers = rawHeaders(message.raw, message.root);
	let lists: BodyLists | null = null;
	const listed = () => (lists ??= bodyLists(message.root));
	const flat = options.bodyProperties.filter((property) => property !== "subParts");
	const parts = (refs: PartRef[]) => refs.map((ref) => bodyPart(message, ref, blob, flat, false));

	for (const property of properties) {
		const shorthand = HEADER_PROPERTIES[property];

		if (shorthand) {
			result[property] = headerProperty(headers, headerRequest(shorthand)!);
			continue;
		}

		switch (property) {
			case "headers":
				result.headers = headers as unknown as Json;
				break;
			case "bodyStructure":
				result.bodyStructure = bodyPart(message, { node: message.root, path: "1" }, blob, [...new Set([...options.bodyProperties, "subParts"])], true);
				break;
			case "textBody":
				result.textBody = parts(listed().text);
				break;
			case "htmlBody":
				result.htmlBody = parts(listed().html);
				break;
			case "attachments":
				result.attachments = parts(listed().attachments);
				break;
			case "hasAttachment":
				result.hasAttachment = listed().attachments.some((ref) => disposition(ref.node).value !== "inline");
				break;
			case "preview":
				result.preview = preview(message);
				break;
			case "bodyValues": {
				const wanted = new Map<string, PartRef>();
				const collect = (refs: PartRef[]) => {
					for (const ref of refs) {
						if (ref.node.type === "text") {
							wanted.set(ref.path, ref);
						}
					}
				};

				if (options.fetchAllBodyValues) {
					const all = (ref: PartRef) => {
						if (ref.node.type === "multipart") {
							ref.node.children.forEach((child, index) => all({ node: child, path: `${ref.path}_${index + 1}` }));
						} else if (ref.node.type === "text") {
							wanted.set(ref.path, ref);
						}
					};
					all({ node: message.root, path: "1" });
				} else {
					if (options.fetchTextBodyValues) {
						collect(listed().text);
					}

					if (options.fetchHTMLBodyValues) {
						collect(listed().html);
					}
				}

				const values: JsonObject = {};

				for (const [path, ref] of wanted) {
					const decoded = partText(message.raw, ref.node);
					const cut = truncate(decoded.value, options.maxBodyValueBytes);
					values[path] = { value: cut.value, isEncodingProblem: decoded.problem, isTruncated: cut.truncated };
				}

				result.bodyValues = values;
				break;
			}
			default: {
				const request = headerRequest(property);

				if (request) {
					result[property] = headerProperty(headers, request);
				}
			}
		}
	}

	return result;
}

export function hasAttachment(message: ParsedMessage): boolean {
	return bodyLists(message.root).attachments.some((ref) => disposition(ref.node).value !== "inline");
}

export function headerValues(message: ParsedMessage, name: string): string[] {
	const lower = name.toLowerCase();
	return rawHeaders(message.raw, message.root)
		.filter((header) => header.name.toLowerCase() === lower)
		.map((header) => header.value);
}
