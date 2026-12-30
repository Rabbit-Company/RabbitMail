import { headerRequest, type EmailAddress, type EmailAddressGroup, type HeaderForm } from "./message.ts";
import { isObject, type Json, type JsonObject } from "./types.ts";

export class ComposeError extends Error {
	readonly properties: string[];

	constructor(message: string, properties: string[]) {
		super(message);
		this.properties = properties;
	}
}

export interface ComposeInput {
	blob(id: string): Promise<{ bytes: Uint8Array; type: string | null } | null>;
	now: Date;
	domain: string;
}

interface OutPart {
	headers: string[];
	body: Buffer;
}

const SHORTHAND: Record<string, { name: string; form: HeaderForm }> = {
	messageId: { name: "Message-ID", form: "messageids" },
	inReplyTo: { name: "In-Reply-To", form: "messageids" },
	references: { name: "References", form: "messageids" },
	sender: { name: "Sender", form: "addresses" },
	from: { name: "From", form: "addresses" },
	to: { name: "To", form: "addresses" },
	cc: { name: "Cc", form: "addresses" },
	bcc: { name: "Bcc", form: "addresses" },
	replyTo: { name: "Reply-To", form: "addresses" },
	subject: { name: "Subject", form: "text" },
	sentAt: { name: "Date", form: "date" },
};

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PART_KEYS = new Set(["partId", "blobId", "size", "name", "type", "charset", "disposition", "cid", "language", "location", "subParts"]);

function ascii(value: string): boolean {
	return /^[\x20-\x7e]*$/u.test(value);
}

function encodedWords(value: string): string {
	const words: string[] = [];
	let chunk = "";

	for (const char of value) {
		if (Buffer.byteLength(chunk + char, "utf8") > 42) {
			words.push(chunk);
			chunk = "";
		}

		chunk += char;
	}

	if (chunk) {
		words.push(chunk);
	}

	return words.map((word) => `=?UTF-8?B?${Buffer.from(word, "utf8").toString("base64")}?=`).join("\r\n ");
}

function fold(name: string, value: string): string {
	const lines: string[] = [];
	let line = `${name}:`;

	for (const piece of value.split("\r\n ")) {
		for (const word of piece.split(" ")) {
			if (line.length + 1 + word.length > 76 && line.trim() !== "" && line !== `${name}:`) {
				lines.push(line);
				line = ` ${word}`;
			} else {
				line += ` ${word}`;
			}
		}

		lines.push(line);
		line = "";
	}

	return lines.filter((item) => item !== "").join("\r\n");
}

function textValue(value: string): string {
	const clean = value.replace(/[\r\n]+/gu, " ");
	return ascii(clean) ? clean : encodedWords(clean);
}

function displayName(name: string): string {
	const clean = name.replace(/[\r\n]+/gu, " ");

	if (!ascii(clean)) {
		return encodedWords(clean);
	}

	return /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~ -]+$/u.test(clean) ? clean : `"${clean.replace(/(["\\])/gu, "\\$1")}"`;
}

function addressValue(value: Json, property: string): string {
	if (!isObject(value) || typeof value.email !== "string" || (value.name !== null && value.name !== undefined && typeof value.name !== "string")) {
		throw new ComposeError("An address needs an email and an optional name", [property]);
	}

	const address = value as unknown as EmailAddress;

	if (
		!/^[^\s<>()\[\],;:"\x00-\x1f\x7f]+@[^\s<>()\[\],;:"@\x00-\x1f\x7f]+$/u.test(address.email) &&
		!/^"(?:[^"\\\r\n]|\\[^\r\n])*"@[^\s<>()\[\],;:"@\x00-\x1f\x7f]+$/u.test(address.email)
	) {
		throw new ComposeError(`${address.email} is not a valid address`, [property]);
	}

	return address.name ? `${displayName(address.name)} <${address.email}>` : address.email;
}

function addressList(value: Json, property: string): string {
	if (!Array.isArray(value)) {
		throw new ComposeError("A list of addresses is needed", [property]);
	}

	return value.map((item) => addressValue(item, property)).join(",\r\n ");
}

function groupList(value: Json, property: string): string {
	if (!Array.isArray(value)) {
		throw new ComposeError("A list of address groups is needed", [property]);
	}

	return value
		.map((item) => {
			if (!isObject(item) || !Array.isArray(item.addresses)) {
				throw new ComposeError("An address group needs a list of addresses", [property]);
			}

			const group = item as unknown as EmailAddressGroup;
			const list = addressList(item.addresses, property);
			return group.name === null || group.name === undefined ? list : `${displayName(String(group.name))}: ${list};`;
		})
		.filter(Boolean)
		.join(",\r\n ");
}

export function formatDate(date: Date): string {
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${DAYS[date.getUTCDay()]}, ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`;
}

function dateValue(value: Json, property: string): string {
	const match = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/u.exec(value) : null;
	const date = match ? new Date(value as string) : null;

	if (!match || !date || Number.isNaN(date.valueOf())) {
		throw new ComposeError("A date with a time zone is needed", [property]);
	}

	const zone = match[7] === "Z" ? "+0000" : match[7]!.replace(":", "");
	const local = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6])));
	return formatDate(local).replace("+0000", zone);
}

function headerLine(name: string, form: HeaderForm, value: Json, property: string): string {
	switch (form) {
		case "raw": {
			if (typeof value !== "string" || /\r(?!\n)|(?<!\r)\n|\r\n(?![ \t])|[\x00]/u.test(value) || /\r\n[ \t]*(?:\r\n|$)/u.test(value)) {
				throw new ComposeError("A raw header must be one folded line", [property]);
			}

			return `${name}:${value.startsWith(" ") || value === "" ? value : ` ${value}`}`;
		}
		case "text":
			if (typeof value !== "string") {
				throw new ComposeError("Text is needed", [property]);
			}

			return fold(name, textValue(value));
		case "addresses":
			return fold(name, addressList(value, property));
		case "groupedaddresses":
			return fold(name, groupList(value, property));
		case "messageids":
		case "urls": {
			if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || /[\s<>\x00-\x1f\x7f]/u.test(item) || item === "")) {
				throw new ComposeError("A list of values without spaces or angle brackets is needed", [property]);
			}

			return fold(name, (value as string[]).map((item) => `<${item}>`).join(form === "urls" ? ", " : " "));
		}
		case "date":
			return `${name}: ${dateValue(value, property)}`;
	}
}

function headerLines(source: JsonObject, part: boolean): { lines: string[]; names: Set<string> } {
	const lines: string[] = [];
	const names = new Set<string>();
	const add = (property: string, name: string, form: HeaderForm, all: boolean, value: Json) => {
		const lower = name.toLowerCase();

		if (names.has(lower)) {
			throw new ComposeError(`${name} is set more than once`, [property]);
		}

		if (part ? lower === "content-transfer-encoding" : lower.startsWith("content-")) {
			throw new ComposeError(`${name} cannot be set here`, [property]);
		}

		names.add(lower);

		if (value === null) {
			return;
		}

		if (all) {
			if (!Array.isArray(value)) {
				throw new ComposeError("A list of values is needed", [property]);
			}

			for (const item of value) {
				lines.push(headerLine(name, form, item, property));
			}
		} else {
			lines.push(headerLine(name, form, value, property));
		}
	};

	for (const [property, value] of Object.entries(source)) {
		const shorthand = part ? undefined : SHORTHAND[property];

		if (shorthand) {
			add(property, shorthand.name, shorthand.form, false, value);
			continue;
		}

		if (property.startsWith("header:")) {
			let request;

			try {
				request = headerRequest(property);
			} catch {
				request = null;
			}

			if (!request) {
				throw new ComposeError("This header property is not valid", [property]);
			}

			add(property, property.split(":")[1]!, request.form, request.all, value);
		}
	}

	return { lines, names };
}

function quotedPrintable(bytes: Buffer): Buffer {
	const lines: string[] = [];
	let line = "";
	const push = (token: string) => {
		if (line.length + token.length > 75) {
			lines.push(`${line}=`);
			line = "";
		}

		line += token;
	};

	for (let index = 0; index < bytes.length; index += 1) {
		const byte = bytes[index]!;

		if (byte === 13 && bytes[index + 1] === 10) {
			const trailing = /[ \t]$/u.exec(line);

			if (trailing) {
				line = `${line.slice(0, -1)}=${trailing[0] === " " ? "20" : "09"}`;
			}

			lines.push(line);
			line = "";
			index += 1;
		} else if ((byte >= 33 && byte <= 126 && byte !== 61) || byte === 32 || byte === 9) {
			push(String.fromCharCode(byte));
		} else {
			push(`=${byte.toString(16).toUpperCase().padStart(2, "0")}`);
		}
	}

	const trailing = /[ \t]$/u.exec(line);

	if (trailing) {
		line = `${line.slice(0, -1)}=${trailing[0] === " " ? "20" : "09"}`;
	}

	lines.push(line);
	return Buffer.from(lines.join("\r\n"), "latin1");
}

function base64(bytes: Uint8Array): Buffer {
	const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
	const lines: string[] = [];

	for (let start = 0; start < text.length; start += 76) {
		lines.push(text.slice(start, start + 76));
	}

	return Buffer.from(lines.join("\r\n"), "latin1");
}

function plainSafe(bytes: Buffer): boolean {
	let length = 0;

	for (let index = 0; index < bytes.length; index += 1) {
		const byte = bytes[index]!;

		if (byte === 13 && bytes[index + 1] === 10) {
			length = 0;
			index += 1;
			continue;
		}

		length += 1;

		if (byte > 126 || byte === 0 || byte === 13 || byte === 10 || length > 998) {
			return false;
		}
	}

	return true;
}

function parameterValue(name: string, value: string): string {
	const clean = value.replace(/[\r\n]+/gu, " ");

	if (ascii(clean)) {
		return `${name}="${clean.replace(/(["\\])/gu, "\\$1")}"`;
	}

	return `${name}*=UTF-8''${encodeURIComponent(clean).replace(/['()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

function boundary(): string {
	return `rm-${Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("base64url")}`;
}

function mediaType(value: Json | undefined, fallback: string, property: string): string {
	if (value === undefined || value === null) {
		return fallback;
	}

	if (typeof value !== "string" || !/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/u.test(value)) {
		throw new ComposeError("The media type is not valid", [property]);
	}

	return value.toLowerCase();
}

async function buildPart(source: Json, path: string, values: JsonObject, input: ComposeInput, depth: number): Promise<OutPart> {
	if (!isObject(source) || depth > 20) {
		throw new ComposeError("A body part is not valid", [path]);
	}

	for (const key of Object.keys(source)) {
		if (!PART_KEYS.has(key) && !key.startsWith("header:")) {
			throw new ComposeError(`${key} cannot be set on a body part`, [`${path}/${key}`]);
		}
	}

	const extra = headerLines(source, true);
	const has = (name: string) => extra.names.has(name);
	const headers: string[] = [];
	const type = mediaType(source.type, source.subParts ? "multipart/mixed" : "text/plain", `${path}/type`);
	let body: Buffer;

	if (type.startsWith("multipart/")) {
		if (!Array.isArray(source.subParts) || source.partId || source.blobId) {
			throw new ComposeError("A multipart part needs subParts and no content of its own", [path]);
		}

		const mark = boundary();
		const chunks: Buffer[] = [];

		for (const [index, child] of source.subParts.entries()) {
			const built = await buildPart(child, `${path}/subParts/${index}`, values, input, depth + 1);
			chunks.push(
				Buffer.from(`--${mark}\r\n${built.headers.join("\r\n")}${built.headers.length > 0 ? "\r\n" : ""}\r\n`, "latin1"),
				built.body,
				Buffer.from("\r\n", "latin1"),
			);
		}

		chunks.push(Buffer.from(`--${mark}--\r\n`, "latin1"));
		body = Buffer.concat(chunks);

		if (!has("content-type")) {
			headers.push(`Content-Type: ${type};\r\n boundary="${mark}"`);
		}

		return { headers: [...headers, ...extra.lines], body };
	}

	if (source.subParts) {
		throw new ComposeError("Only multipart parts have subParts", [`${path}/subParts`]);
	}

	let bytes: Buffer;
	let charset: string | null = null;

	if (typeof source.partId === "string") {
		if (source.blobId || (source.charset !== undefined && source.charset !== null) || (source.size !== undefined && source.size !== null)) {
			throw new ComposeError("A part with a partId takes no blobId, charset or size", [path]);
		}

		const value = values[source.partId];

		if (!isObject(value) || typeof value.value !== "string" || value.isEncodingProblem === true || value.isTruncated === true) {
			throw new ComposeError("The body value for this part is missing or not complete", [`bodyValues/${source.partId}`]);
		}

		if (!type.startsWith("text/")) {
			throw new ComposeError("Only text parts can take their content from bodyValues", [`${path}/type`]);
		}

		bytes = Buffer.from(value.value.replace(/\r?\n/gu, "\r\n"), "utf8");
		charset = "utf-8";
	} else if (typeof source.blobId === "string") {
		const blob = await input.blob(source.blobId);

		if (!blob) {
			throw new ComposeBlobError(source.blobId);
		}

		bytes = Buffer.from(blob.bytes.buffer, blob.bytes.byteOffset, blob.bytes.byteLength);
		charset = typeof source.charset === "string" && /^[A-Za-z0-9._:-]+$/u.test(source.charset) ? source.charset : null;
	} else {
		throw new ComposeError("A body part needs a partId or a blobId", [path]);
	}

	if (!has("content-type")) {
		const name = typeof source.name === "string" && source.name ? `;\r\n ${parameterValue("name", source.name)}` : "";
		headers.push(`Content-Type: ${type}${charset && type.startsWith("text/") ? `; charset=${charset}` : ""}${name}`);
	}

	if (!has("content-disposition") && (typeof source.disposition === "string" || typeof source.name === "string")) {
		const kind = typeof source.disposition === "string" && /^[A-Za-z0-9-]+$/u.test(source.disposition) ? source.disposition.toLowerCase() : "attachment";
		headers.push(`Content-Disposition: ${kind}${typeof source.name === "string" && source.name ? `;\r\n ${parameterValue("filename", source.name)}` : ""}`);
	}

	if (!has("content-id") && typeof source.cid === "string" && source.cid) {
		if (/[\s<>\x00-\x1f\x7f]/u.test(source.cid)) {
			throw new ComposeError("The content id is not valid", [`${path}/cid`]);
		}

		headers.push(`Content-ID: <${source.cid}>`);
	}

	if (!has("content-language") && Array.isArray(source.language) && source.language.length > 0) {
		if (source.language.some((item) => typeof item !== "string" || !/^[A-Za-z0-9-]+$/u.test(item))) {
			throw new ComposeError("The language list is not valid", [`${path}/language`]);
		}

		headers.push(`Content-Language: ${source.language.join(", ")}`);
	}

	if (!has("content-location") && typeof source.location === "string" && source.location) {
		if (/[\s\x00-\x1f\x7f]/u.test(source.location)) {
			throw new ComposeError("The content location is not valid", [`${path}/location`]);
		}

		headers.push(`Content-Location: ${source.location}`);
	}

	if (type === "message/rfc822" || type === "message/global") {
		body = bytes;
		headers.push(`Content-Transfer-Encoding: ${plainSafe(bytes) ? "7bit" : "8bit"}`);
	} else if (type.startsWith("text/") && plainSafe(bytes)) {
		body = bytes;
		headers.push("Content-Transfer-Encoding: 7bit");
	} else if (type.startsWith("text/")) {
		body = quotedPrintable(bytes);
		headers.push("Content-Transfer-Encoding: quoted-printable");
	} else {
		body = base64(bytes);
		headers.push("Content-Transfer-Encoding: base64");
	}

	return { headers: [...headers, ...extra.lines], body };
}

export class ComposeBlobError extends Error {
	readonly blobId: string;

	constructor(blobId: string) {
		super("Blob not found");
		this.blobId = blobId;
	}
}

function single(value: Json | undefined, property: string, type: string): JsonObject | null {
	if (value === undefined || value === null) {
		return null;
	}

	if (!Array.isArray(value) || value.length !== 1 || !isObject(value[0])) {
		throw new ComposeError(`${property} takes exactly one part`, [property]);
	}

	const part = value[0];

	if (part.type !== undefined && part.type !== null && part.type !== type) {
		throw new ComposeError(`${property} must be ${type}`, [property]);
	}

	return { ...part, type };
}

export async function composeMessage(source: JsonObject, input: ComposeInput): Promise<Buffer> {
	if (source.headers !== undefined) {
		throw new ComposeError("Set each header as its own property", ["headers"]);
	}

	const values = source.bodyValues === undefined || source.bodyValues === null ? {} : source.bodyValues;

	if (!isObject(values)) {
		throw new ComposeError("bodyValues is not valid", ["bodyValues"]);
	}

	const top = headerLines(source, false);
	let structure: Json;

	if (source.bodyStructure !== undefined && source.bodyStructure !== null) {
		for (const property of ["textBody", "htmlBody", "attachments"]) {
			if (source[property] !== undefined && source[property] !== null) {
				throw new ComposeError("Use bodyStructure or the body lists, not both", [property]);
			}
		}

		structure = source.bodyStructure;
	} else {
		const text = single(source.textBody, "textBody", "text/plain");
		const html = single(source.htmlBody, "htmlBody", "text/html");
		const attachments = source.attachments === undefined || source.attachments === null ? [] : source.attachments;

		if (!Array.isArray(attachments) || attachments.some((item) => !isObject(item))) {
			throw new ComposeError("attachments must be a list of parts", ["attachments"]);
		}

		const files: JsonObject[] = (attachments as JsonObject[]).map((item) => ({ ...item, disposition: item.disposition ?? "attachment" }));
		const related = html ? files.filter((item) => item.disposition === "inline" && typeof item.cid === "string" && item.cid) : [];
		const others = files.filter((item) => !related.includes(item));
		const rich: JsonObject | null = html && related.length > 0 ? { type: "multipart/related", subParts: [html, ...related] } : html;
		let body: JsonObject = text && rich ? { type: "multipart/alternative", subParts: [text, rich] } : (text ?? rich ?? { type: "text/plain", partId: "" });

		if (!text && !rich) {
			values[""] = { value: "" };
		}

		if (others.length > 0) {
			body = { type: "multipart/mixed", subParts: [body, ...others] };
		}

		structure = body;
	}

	const built = await buildPart(structure, "bodyStructure", values, input, 0);
	const lines: string[] = [];

	if (!top.names.has("message-id")) {
		lines.push(`Message-ID: <${crypto.randomUUID()}@${input.domain}>`);
	}

	if (!top.names.has("date")) {
		lines.push(`Date: ${formatDate(input.now)}`);
	}

	lines.push(...top.lines, "MIME-Version: 1.0", ...built.headers);
	return Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "utf8"), built.body]);
}
