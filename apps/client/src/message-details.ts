import { t } from "./i18n.ts";
export interface MailHeader {
	name: string;
	value: string;
}

export interface RouteHop {
	from: string;
	address: string;
	by: string;
	protocol: string;
	tls: string;
	id: string;
	recipient: string;
	date: string;
	time: number | null;
	delay: number | null;
	warnings: string[];
}

export interface AuthenticationResult {
	server: string;
	method: string;
	result: string;
	properties: string[];
	comment: string;
}

export interface DkimSignature {
	domain: string;
	selector: string;
	algorithm: string;
	headers: string[];
}

export interface MimePart {
	depth: number;
	type: string;
	charset: string;
	encoding: string;
	disposition: string;
	filename: string;
	size: number;
}

export interface MessageDetails {
	headers: MailHeader[];
	headerBytes: number;
	size: number;
	route: RouteHop[];
	authentication: AuthenticationResult[];
	dkim: DkimSignature[];
	spam: MailHeader[];
	parts: MimePart[];
	partsTruncated: boolean;
	source: string;
	sourceTruncated: boolean;
}

const MAX_SOURCE = 2 * 1024 * 1024;
const MAX_PARTS = 300;
const MAX_DEPTH = 20;
const latin1 = new TextDecoder("latin1");
const utf8 = new TextDecoder("utf-8");

function headerEnd(raw: Uint8Array, start: number, end: number): { body: number; head: number } {
	if (raw[start] === 0x0d && raw[start + 1] === 0x0a) {
		return { head: start, body: start + 2 };
	}

	if (raw[start] === 0x0a) {
		return { head: start, body: start + 1 };
	}

	for (let index = start; index < end - 1; index++) {
		if (raw[index] === 0x0a) {
			if (raw[index + 1] === 0x0a) {
				return { head: index, body: index + 2 };
			}

			if (raw[index + 1] === 0x0d && raw[index + 2] === 0x0a) {
				return { head: index, body: index + 3 };
			}
		}
	}

	return { head: end, body: end };
}

export function parseHeaderBlock(text: string): MailHeader[] {
	const headers: MailHeader[] = [];

	for (const line of text.split(/\r?\n/u)) {
		if (/^[ \t]/u.test(line) && headers.length > 0) {
			headers[headers.length - 1]!.value += ` ${line.trim()}`;
			continue;
		}

		const colon = line.indexOf(":");

		if (colon > 0) {
			headers.push({ name: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() });
		}
	}

	return headers;
}

function headerValues(headers: MailHeader[], name: string): string[] {
	const lower = name.toLowerCase();
	return headers.filter((header) => header.name.toLowerCase() === lower).map((header) => header.value);
}

function stripComments(value: string): string {
	let depth = 0;
	let output = "";

	for (const character of value) {
		if (character === "(") {
			depth++;
		} else if (character === ")" && depth > 0) {
			depth--;
		} else if (depth === 0) {
			output += character;
		}
	}

	return output.replace(/\s+/gu, " ").trim();
}

function comments(value: string): string[] {
	const found: string[] = [];
	let depth = 0;
	let current = "";

	for (const character of value) {
		if (character === "(") {
			if (depth > 0) {
				current += character;
			}

			depth++;
		} else if (character === ")" && depth > 0) {
			depth--;

			if (depth === 0) {
				found.push(current.trim());
				current = "";
			} else {
				current += character;
			}
		} else if (depth > 0) {
			current += character;
		}
	}

	return found;
}

export function privateAddress(address: string): boolean {
	const value = address.replace(/^ipv6:/iu, "").toLowerCase();
	const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/u.exec(value);

	if (v4) {
		const first = Number(v4[1]);
		const second = Number(v4[2]);
		return (
			first === 10 ||
			first === 127 ||
			(first === 172 && second >= 16 && second <= 31) ||
			(first === 192 && second === 168) ||
			(first === 169 && second === 254) ||
			(first === 100 && second >= 64 && second <= 127)
		);
	}

	return value === "::1" || /^f[cd][0-9a-f]{2}:/u.test(value) || /^fe[89ab][0-9a-f]:/u.test(value);
}

function addressIn(value: string): string {
	return /\[(?:ipv6:)?([0-9a-f:.]+)\]/iu.exec(value)?.[1] ?? /\b(\d{1,3}(?:\.\d{1,3}){3})\b/u.exec(value)?.[1] ?? "";
}

export function parseReceived(value: string): Omit<RouteHop, "delay" | "warnings"> {
	const semicolon = value.lastIndexOf(";");
	const date = semicolon >= 0 ? value.slice(semicolon + 1).trim() : "";
	const body = semicolon >= 0 ? value.slice(0, semicolon) : value;
	const clauses = new Map<string, string>();
	const pattern = /\b(from|by|via|with|id|for)\s+/giu;
	const marks = [...body.matchAll(pattern)];

	for (const [index, mark] of marks.entries()) {
		const key = mark[1]!.toLowerCase();

		if (!clauses.has(key)) {
			clauses.set(key, body.slice(mark.index! + mark[0].length, marks[index + 1]?.index ?? body.length).trim());
		}
	}

	const from = clauses.get("from") ?? "";
	const withClause = clauses.get("with") ?? "";
	const tls = [...comments(body), ...comments(withClause)].find((comment) => /tls|ssl|cipher|version=/iu.test(comment)) ?? "";
	const time = Date.parse(stripComments(date));

	return {
		from: stripComments(from).split(" ")[0] ?? "",
		address: addressIn(from),
		by: stripComments(clauses.get("by") ?? "").split(" ")[0] ?? "",
		protocol: stripComments(withClause).split(" ")[0] ?? "",
		tls,
		id: stripComments(clauses.get("id") ?? "").split(" ")[0] ?? "",
		recipient: stripComments(clauses.get("for") ?? "").replace(/^<|>$/gu, ""),
		date: stripComments(date),
		time: Number.isFinite(time) ? time : null,
	};
}

export function routeFrom(headers: MailHeader[]): RouteHop[] {
	const hops = headerValues(headers, "received").map(parseReceived).reverse();
	return hops.map((hop, index) => {
		const previous = index > 0 ? hops[index - 1]!.time : null;
		const delay = hop.time !== null && previous !== null ? hop.time - previous : null;
		const warnings: string[] = [];

		if (delay !== null && delay < -60_000) {
			warnings.push(t("The time is earlier than the previous hop, so a clock is wrong or the header was edited"));
		}

		if (hop.address && privateAddress(hop.address) && index > 0) {
			warnings.push(t("Private network address"));
		}

		if (/^e?smtp$/iu.test(hop.protocol) && !hop.tls) {
			warnings.push(t("No encryption reported for this hop"));
		}

		return { ...hop, delay, warnings };
	});
}

export function authenticationFrom(headers: MailHeader[]): AuthenticationResult[] {
	const results: AuthenticationResult[] = [];

	for (const value of [...headerValues(headers, "authentication-results"), ...headerValues(headers, "arc-authentication-results")]) {
		const [server = "", ...entries] = value.split(";");

		for (const entry of entries) {
			const clean = stripComments(entry);
			const match = /^([a-z0-9_.-]+)\s*=\s*([a-z]+)\s*(.*)$/iu.exec(clean);

			if (match) {
				results.push({
					server: stripComments(server).replace(/^i=\d+\s*;?\s*/u, ""),
					method: match[1]!.toLowerCase(),
					result: match[2]!.toLowerCase(),
					properties: match[3]!.split(/\s+/u).filter(Boolean),
					comment: comments(entry).join(" "),
				});
			}
		}
	}

	return results;
}

export function dkimFrom(headers: MailHeader[]): DkimSignature[] {
	return headerValues(headers, "dkim-signature").map((value) => {
		const tags = new Map(
			value
				.split(";")
				.map((part) => part.trim())
				.filter((part) => part.includes("="))
				.map((part) => [part.slice(0, part.indexOf("=")).trim().toLowerCase(), part.slice(part.indexOf("=") + 1).replace(/\s+/gu, "")] as const),
		);
		return {
			domain: tags.get("d") ?? "",
			selector: tags.get("s") ?? "",
			algorithm: tags.get("a") ?? "",
			headers: (tags.get("h") ?? "").split(":").filter(Boolean),
		};
	});
}

function parameter(value: string, name: string): string {
	const match = new RegExp(`(?:^|;)\\s*${name}\\*?\\s*=\\s*(?:"([^"]*)"|([^;\\s]*))`, "iu").exec(value);
	return (match?.[1] ?? match?.[2] ?? "").replace(/^utf-8''/iu, "");
}

function mimeParts(raw: Uint8Array, start: number, end: number, depth: number, parts: MimePart[]): boolean {
	if (parts.length >= MAX_PARTS || depth > MAX_DEPTH) {
		return true;
	}

	const { head, body } = headerEnd(raw, start, end);
	const headers = parseHeaderBlock(latin1.decode(raw.subarray(start, head)));
	const contentType = headerValues(headers, "content-type")[0] ?? "text/plain";
	const disposition = headerValues(headers, "content-disposition")[0] ?? "";
	const type = (contentType.split(";")[0] ?? "text/plain").trim().toLowerCase() || "text/plain";
	parts.push({
		depth,
		type,
		charset: parameter(contentType, "charset"),
		encoding: (headerValues(headers, "content-transfer-encoding")[0] ?? "").toLowerCase(),
		disposition: (disposition.split(";")[0] ?? "").trim().toLowerCase(),
		filename: parameter(disposition, "filename") || parameter(contentType, "name"),
		size: Math.max(0, end - body),
	});

	if (type === "message/rfc822") {
		return mimeParts(raw, body, end, depth + 1, parts);
	}

	const boundary = type.startsWith("multipart/") ? parameter(contentType, "boundary") : "";

	if (!boundary) {
		return false;
	}

	const text = latin1.decode(raw.subarray(body, end));
	const delimiter = `--${boundary}`;
	const offsets: number[] = [];
	let position = text.indexOf(delimiter);

	while (position >= 0) {
		if (position === 0 || text[position - 1] === "\n") {
			offsets.push(position);
		}

		position = text.indexOf(delimiter, position + delimiter.length);
	}

	let truncated = false;

	for (let index = 0; index < offsets.length; index++) {
		const at = offsets[index]!;

		if (text.startsWith(`${delimiter}--`, at)) {
			break;
		}

		const lineEnd = text.indexOf("\n", at);

		if (lineEnd < 0) {
			break;
		}

		const next = offsets[index + 1] ?? text.length;
		const partEnd = next > 0 && text[next - 1] === "\n" ? next - (text[next - 2] === "\r" ? 2 : 1) : next;
		truncated = mimeParts(raw, body + lineEnd + 1, body + Math.max(lineEnd + 1, partEnd), depth + 1, parts) || truncated;

		if (truncated) {
			break;
		}
	}

	return truncated;
}

export function messageDetails(raw: Uint8Array): MessageDetails {
	const { head } = headerEnd(raw, 0, raw.length);
	const headers = parseHeaderBlock(utf8.decode(raw.subarray(0, head)));
	const parts: MimePart[] = [];
	const partsTruncated = mimeParts(raw, 0, raw.length, 0, parts);
	const sourceTruncated = raw.length > MAX_SOURCE;

	return {
		headers,
		headerBytes: head,
		size: raw.length,
		route: routeFrom(headers),
		authentication: authenticationFrom(headers),
		dkim: dkimFrom(headers),
		spam: headers.filter((header) => /^x-(?:spam|spamd|rspamd)[a-z-]*$/iu.test(header.name)),
		parts,
		partsTruncated,
		source: utf8.decode(sourceTruncated ? raw.subarray(0, MAX_SOURCE) : raw),
		sourceTruncated,
	};
}

export function firstHeader(details: MessageDetails, name: string): string {
	return headerValues(details.headers, name)[0] ?? "";
}

export function formatDelay(milliseconds: number): string {
	const seconds = Math.round(Math.abs(milliseconds) / 1000);
	const sign = milliseconds < 0 ? "-" : "+";

	if (seconds < 60) {
		return `${sign}${seconds} s`;
	}

	if (seconds < 3600) {
		return t("{sign}{floor} min {seconds} s", { sign, floor: Math.floor(seconds / 60), seconds: seconds % 60 });
	}

	return t("{sign}{floor} h {floor2} min", { sign, floor: Math.floor(seconds / 3600), floor2: Math.floor((seconds % 3600) / 60) });
}
