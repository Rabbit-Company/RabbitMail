export interface MimeHeader {
	name: string;
	value: string;
}

export interface MimeNode {
	headerStart: number;
	bodyStart: number;
	bodyEnd: number;
	headers: MimeHeader[];
	type: string;
	subtype: string;
	parameters: Array<[string, string]>;
	children: MimeNode[];
	message: MimeNode | undefined;
	lines: number;
}

const MAX_DEPTH = 20;
const MAX_PARTS = 1000;
const MAX_HEADER_BYTES = 512 * 1024;

function headerValue(node: MimeNode, name: string): string | undefined {
	return node.headers.find((header) => header.name === name)?.value;
}

function parseHeaders(raw: Buffer, start: number, end: number): { headers: MimeHeader[]; bodyStart: number } {
	if (raw[start] === 13 && raw[start + 1] === 10) {
		return { headers: [], bodyStart: Math.min(end, start + 2) };
	}

	const limit = Math.min(end, start + MAX_HEADER_BYTES);
	const blank = raw.subarray(start, limit).indexOf("\r\n\r\n");
	const headerEnd = blank < 0 ? end : start + blank + 2;
	const bodyStart = blank < 0 ? end : start + blank + 4;
	const headers: MimeHeader[] = [];

	for (const line of raw
		.subarray(start, headerEnd)
		.toString("latin1")
		.split(/\r\n(?![ \t])/u)) {
		const colon = line.indexOf(":");

		if (colon > 0) {
			headers.push({
				name: line.slice(0, colon).trim().toLowerCase(),
				value: line
					.slice(colon + 1)
					.replace(/\r\n/gu, "")
					.trim(),
			});
		}
	}

	return { headers, bodyStart };
}

export function parseParameters(value: string): { value: string; parameters: Array<[string, string]> } {
	const parameters: Array<[string, string]> = [];
	const semicolon = value.indexOf(";");
	const main = (semicolon < 0 ? value : value.slice(0, semicolon)).trim();
	const pattern = /;\s*([^\s=;]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/gu;
	let match: RegExpExecArray | null;

	while (semicolon >= 0 && (match = pattern.exec(value.slice(semicolon))) !== null) {
		const text = match[2] !== undefined ? match[2].replace(/\\(.)/gu, "$1") : (match[3] ?? "").trim();
		parameters.push([match[1]!.toLowerCase(), text]);
	}

	return { value: main, parameters };
}

function countLines(raw: Buffer, start: number, end: number): number {
	let lines = 0;

	for (let index = start; index < end; index += 1) {
		if (raw[index] === 10) {
			lines += 1;
		}
	}

	return lines;
}

interface ParseState {
	parts: number;
}

function parseNode(raw: Buffer, start: number, end: number, depth: number, state: ParseState): MimeNode {
	const { headers, bodyStart } = parseHeaders(raw, start, end);
	const contentType = parseParameters(headers.find((header) => header.name === "content-type")?.value ?? "text/plain");
	const [typeValue = "text", subtypeValue = "plain"] = contentType.value.toLowerCase().split("/");
	const valid = /^[a-z0-9.+-]+$/u;
	const node: MimeNode = {
		headerStart: start,
		bodyStart,
		bodyEnd: end,
		headers,
		type: valid.test(typeValue) ? typeValue : "text",
		subtype: valid.test(subtypeValue) ? subtypeValue : "plain",
		parameters: contentType.parameters,
		children: [],
		message: undefined,
		lines: countLines(raw, bodyStart, end),
	};
	state.parts += 1;

	if (depth >= MAX_DEPTH || state.parts > MAX_PARTS) {
		if (node.type === "multipart" || node.type === "message") {
			node.type = "application";
			node.subtype = "octet-stream";
		}

		return node;
	}

	if (node.type === "message" && node.subtype === "rfc822") {
		node.message = parseNode(raw, bodyStart, end, depth + 1, state);
		return node;
	}

	if (node.type !== "multipart") {
		return node;
	}

	const boundary = node.parameters.find(([name]) => name === "boundary")?.[1];

	if (!boundary) {
		node.type = "application";
		node.subtype = "octet-stream";
		return node;
	}

	const delimiter = Buffer.from(`--${boundary}`, "latin1");
	let position = bodyStart;
	let partStart = -1;

	while (position < end) {
		const found = raw.subarray(position, end).indexOf(delimiter);

		if (found < 0) {
			break;
		}

		const at = position + found;
		const lineStart = at === bodyStart || (raw[at - 2] === 13 && raw[at - 1] === 10);
		const after = at + delimiter.length;
		const closing = raw[after] === 45 && raw[after + 1] === 45;
		const lineEnd = raw.subarray(after, end).indexOf("\r\n");
		const rest = raw.subarray(closing ? after + 2 : after, lineEnd < 0 ? end : after + lineEnd).toString("latin1");

		if (!lineStart || rest.trim() !== "") {
			position = after;
			continue;
		}

		if (partStart >= 0) {
			node.children.push(parseNode(raw, partStart, Math.max(partStart, at - 2), depth + 1, state));
		}

		if (closing || lineEnd < 0) {
			partStart = -1;
			break;
		}

		partStart = after + lineEnd + 2;
		position = partStart;
	}

	if (partStart >= 0 && partStart <= end) {
		node.children.push(parseNode(raw, partStart, end, depth + 1, state));
	}

	return node;
}

export function parseMime(raw: Uint8Array): MimeNode {
	const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
	return parseNode(buffer, 0, buffer.length, 0, { parts: 0 });
}

export function imapString(value: string | undefined | null): string {
	if (value === undefined || value === null) {
		return "NIL";
	}

	if (/^[\x20\x21\x23-\x5b\x5d-\x7e]*$/u.test(value) && value.length <= 1000) {
		return `"${value}"`;
	}

	const bytes = Buffer.from(value, "latin1");
	return `{${bytes.length}}\r\n${bytes.toString("latin1")}`;
}

interface ParsedAddress {
	name: string | null;
	mailbox: string;
	host: string;
}

function splitAddresses(value: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quoted = false;
	let comment = 0;
	let angle = false;

	for (let index = 0; index < value.length; index += 1) {
		const character = value[index]!;

		if (character === "\\" && (quoted || comment > 0)) {
			current += character + (value[index + 1] ?? "");
			index += 1;
			continue;
		}

		if (comment === 0 && character === '"') quoted = !quoted;
		else if (!quoted && character === "(") comment += 1;
		else if (!quoted && character === ")" && comment > 0) comment -= 1;
		else if (!quoted && comment === 0 && character === "<") angle = true;
		else if (!quoted && comment === 0 && character === ">") angle = false;

		if (!quoted && comment === 0 && !angle && (character === "," || character === ";")) {
			parts.push(current);
			current = "";
			continue;
		}

		current += character;
	}

	parts.push(current);
	return parts;
}

export function parseAddresses(value: string | undefined): ParsedAddress[] {
	const addresses: ParsedAddress[] = [];

	for (const partValue of splitAddresses(value ?? "")) {
		const part = partValue.replace(/^[^<"@]*:/u, "").trim();

		if (!part) {
			continue;
		}

		const angle = /^(.*)<([^<>]*)>[^<>]*$/su.exec(part);
		const address = (angle ? angle[2]! : part.replace(/\([^()]*\)/gu, "")).trim();
		const nameValue = angle ? angle[1]!.trim() : "";
		const name = nameValue.startsWith('"') && nameValue.endsWith('"') && nameValue.length >= 2 ? nameValue.slice(1, -1).replace(/\\(.)/gu, "$1") : nameValue;
		const at = address.lastIndexOf("@");

		if (!address || /\s/u.test(address)) {
			continue;
		}

		addresses.push({
			name: name || null,
			mailbox: at < 0 ? address : address.slice(0, at),
			host: at < 0 ? "" : address.slice(at + 1),
		});

		if (addresses.length >= 500) {
			break;
		}
	}

	return addresses;
}

function addressList(value: string | undefined): string {
	const addresses = parseAddresses(value);

	if (addresses.length === 0) {
		return "NIL";
	}

	return `(${addresses.map((address) => `(${imapString(address.name)} NIL ${imapString(address.mailbox)} ${imapString(address.host || null)})`).join("")})`;
}

export function envelope(node: MimeNode): string {
	const from = headerValue(node, "from");
	return `(${[
		imapString(headerValue(node, "date")),
		imapString(headerValue(node, "subject")),
		addressList(from),
		addressList(headerValue(node, "sender") ?? from),
		addressList(headerValue(node, "reply-to") ?? from),
		addressList(headerValue(node, "to")),
		addressList(headerValue(node, "cc")),
		addressList(headerValue(node, "bcc")),
		imapString(headerValue(node, "in-reply-to")),
		imapString(headerValue(node, "message-id")),
	].join(" ")})`;
}

function parameterList(parameters: Array<[string, string]>): string {
	return parameters.length === 0 ? "NIL" : `(${parameters.map(([name, value]) => `${imapString(name.toUpperCase())} ${imapString(value)}`).join(" ")})`;
}

function disposition(node: MimeNode): string {
	const value = headerValue(node, "content-disposition");

	if (!value) {
		return "NIL";
	}

	const parsed = parseParameters(value);
	return `(${imapString(parsed.value.toUpperCase())} ${parameterList(parsed.parameters)})`;
}

export function bodyStructure(node: MimeNode, extensible: boolean): string {
	if (node.type === "multipart") {
		const parts =
			node.children.length > 0 ? node.children.map((child) => bodyStructure(child, extensible)).join("") : '("TEXT" "PLAIN" NIL NIL NIL "7BIT" 0 0)';
		return `(${parts} ${imapString(node.subtype.toUpperCase())}${extensible ? ` ${parameterList(node.parameters)} ${disposition(node)} NIL NIL` : ""})`;
	}

	const fields = [
		imapString(node.type.toUpperCase()),
		imapString(node.subtype.toUpperCase()),
		parameterList(node.parameters),
		imapString(headerValue(node, "content-id")),
		imapString(headerValue(node, "content-description")),
		imapString((headerValue(node, "content-transfer-encoding") ?? "7BIT").toUpperCase()),
		String(node.bodyEnd - node.bodyStart),
	];

	if (node.message) {
		fields.push(envelope(node.message), bodyStructure(node.message, extensible), String(node.lines));
	} else if (node.type === "text") {
		fields.push(String(node.lines));
	}

	if (extensible) {
		fields.push("NIL", disposition(node), "NIL", "NIL");
	}

	return `(${fields.join(" ")})`;
}

export interface SectionRequest {
	path: number[];
	specifier: "" | "HEADER" | "TEXT" | "MIME" | "HEADER.FIELDS" | "HEADER.FIELDS.NOT";
	fields: string[];
}

function filteredHeaders(raw: Buffer, node: MimeNode, fields: string[], exclude: boolean): Buffer {
	const wanted = new Set(fields.map((field) => field.toLowerCase()));
	const lines = raw
		.subarray(node.headerStart, node.bodyStart)
		.toString("latin1")
		.split(/\r\n(?![ \t])/u)
		.filter((line) => {
			const colon = line.indexOf(":");
			return colon > 0 && wanted.has(line.slice(0, colon).trim().toLowerCase()) !== exclude;
		});
	return Buffer.from(`${lines.map((line) => `${line}\r\n`).join("")}\r\n`, "latin1");
}

export function extractSection(rawValue: Uint8Array, root: MimeNode, request: SectionRequest): Buffer | null {
	const raw = Buffer.isBuffer(rawValue) ? rawValue : Buffer.from(rawValue.buffer, rawValue.byteOffset, rawValue.byteLength);
	let node = root;
	let container: MimeNode | undefined = root;

	for (const index of request.path) {
		const parent: MimeNode = container ?? node;

		if (parent.type === "multipart") {
			const child = parent.children[index - 1];

			if (!child) {
				return null;
			}

			node = child;
		} else if (index === 1) {
			node = parent;
		} else {
			return null;
		}

		container = node.message;
	}

	if (request.path.length === 0) {
		if (request.specifier === "") return raw;
		if (request.specifier === "MIME") return null;
	} else if (request.specifier === "") {
		return raw.subarray(node.bodyStart, node.bodyEnd);
	} else if (request.specifier === "MIME") {
		return raw.subarray(node.headerStart, node.bodyStart);
	}

	const message = request.path.length === 0 ? root : node.message;

	if (!message) {
		return null;
	}

	if (request.specifier === "HEADER") {
		return raw.subarray(message.headerStart, message.bodyStart);
	}

	if (request.specifier === "TEXT") {
		return raw.subarray(message.bodyStart, message.bodyEnd);
	}

	return filteredHeaders(raw, message, request.fields, request.specifier === "HEADER.FIELDS.NOT");
}
