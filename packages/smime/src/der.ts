export class SmimeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SmimeError";
	}
}

export function fail(message: string): never {
	throw new SmimeError(message);
}

export type Bytes = Uint8Array<ArrayBuffer>;

export interface Node {
	tag: number;
	number: number;
	context: boolean;
	constructed: boolean;
	value: Bytes;
	raw: Bytes;
}

export const Tag = {
	BOOLEAN: 0x01,
	INTEGER: 0x02,
	BIT_STRING: 0x03,
	OCTET_STRING: 0x04,
	NULL: 0x05,
	OID: 0x06,
	UTF8: 0x0c,
	SEQUENCE: 0x30,
	SET: 0x31,
	PRINTABLE: 0x13,
	T61: 0x14,
	IA5: 0x16,
	UTC_TIME: 0x17,
	GENERALIZED_TIME: 0x18,
	VISIBLE: 0x1a,
	UNIVERSAL: 0x1c,
	BMP: 0x1e,
} as const;

const MAX_DEPTH = 64;
const encoder = new TextEncoder();

export function concat(...parts: Uint8Array[]): Bytes {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;

	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}

	return out;
}

export function equal(left: Uint8Array, right: Uint8Array): boolean {
	if (left.length !== right.length) return false;
	let difference = 0;
	for (let index = 0; index < left.length; index += 1) difference |= left[index]! ^ right[index]!;
	return difference === 0;
}

export function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function fromBase64(text: string): Bytes {
	const binary = atob(text.replace(/\s+/gu, ""));
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary);
}

function readAt(source: Bytes, offset: number, depth: number): { node: Node; end: number } {
	if (depth > MAX_DEPTH) fail("The data is nested too deeply");
	if (offset + 2 > source.length) fail("The data ends too early");
	const tag = source[offset]!;
	if ((tag & 0x1f) === 0x1f) fail("The data uses a tag this app cannot read");
	const first = source[offset + 1]!;
	let position = offset + 2;
	let length = first;

	if (first === 0x80) {
		if ((tag & 0x20) === 0) fail("The data has an invalid length");
		let cursor = position;

		for (;;) {
			if (cursor + 2 > source.length) fail("The data ends too early");

			if (source[cursor] === 0 && source[cursor + 1] === 0) {
				const value = source.subarray(position, cursor);
				return {
					node: { tag, number: tag & 0x1f, context: (tag & 0xc0) === 0x80, constructed: true, value, raw: source.subarray(offset, cursor + 2) },
					end: cursor + 2,
				};
			}

			cursor = readAt(source, cursor, depth + 1).end;
		}
	}

	if (first > 0x80) {
		const count = first & 0x7f;
		if (count > 4 || position + count > source.length) fail("The data has an invalid length");
		length = 0;
		for (let index = 0; index < count; index += 1) length = length * 256 + source[position + index]!;
		position += count;
	}

	if (position + length > source.length) fail("The data ends too early");
	const value = source.subarray(position, position + length);
	return {
		node: { tag, number: tag & 0x1f, context: (tag & 0xc0) === 0x80, constructed: (tag & 0x20) !== 0, value, raw: source.subarray(offset, position + length) },
		end: position + length,
	};
}

export function parse(source: Uint8Array): Node {
	const bytes = source as Bytes;
	const { node, end } = readAt(bytes, 0, 0);
	if (end !== bytes.length && bytes.subarray(end).some((byte) => byte !== 0x0a && byte !== 0x0d && byte !== 0)) fail("The data has extra bytes at the end");
	return node;
}

export function children(node: Node): Node[] {
	if (!node.constructed) fail("The data is not built as expected");
	const list: Node[] = [];
	let offset = 0;

	while (offset < node.value.length) {
		const child = readAt(node.value, offset, 1);
		list.push(child.node);
		offset = child.end;
	}

	return list;
}

export function sequence(node: Node | undefined): Node[] {
	if (!node || node.tag !== Tag.SEQUENCE) fail("The data is not built as expected");
	return children(node);
}

export function octets(node: Node | undefined, depth = 0): Bytes {
	if (!node) fail("The data is not built as expected");
	if (!node.constructed) return node.value;
	if (depth > 8) fail("The data is nested too deeply");
	return concat(...children(node).map((child) => octets(child, depth + 1)));
}

export function oidOf(node: Node | undefined): string {
	if (!node || node.tag !== Tag.OID || node.value.length === 0) fail("The data is not built as expected");
	const parts: number[] = [];
	let current = 0;

	for (const byte of node.value) {
		current = current * 128 + (byte & 0x7f);

		if ((byte & 0x80) === 0) {
			if (parts.length === 0) {
				const first = Math.min(Math.floor(current / 40), 2);
				parts.push(first, current - first * 40);
			} else {
				parts.push(current);
			}

			current = 0;
		}
	}

	return parts.join(".");
}

export function integerOf(node: Node | undefined): number {
	if (!node || node.tag !== Tag.INTEGER || node.value.length === 0 || node.value.length > 6) fail("The data is not built as expected");
	let value = 0;
	for (const byte of node.value) value = value * 256 + byte;
	return value;
}

export function bigOf(bytes: Uint8Array): bigint {
	let value = 0n;
	for (const byte of bytes) value = (value << 8n) | BigInt(byte);
	return value;
}

export function bitsOf(node: Node | undefined): Bytes {
	if (!node || node.tag !== Tag.BIT_STRING || node.value.length === 0) fail("The data is not built as expected");
	return node.value.subarray(1);
}

export function textOf(node: Node): string {
	const value = octets(node);

	switch (node.tag & 0x1f) {
		case Tag.UTF8:
			return new TextDecoder("utf-8").decode(value);
		case Tag.BMP: {
			let text = "";
			for (let index = 0; index + 1 < value.length; index += 2) text += String.fromCharCode((value[index]! << 8) | value[index + 1]!);
			return text;
		}
		case Tag.UNIVERSAL: {
			let text = "";
			for (let index = 0; index + 3 < value.length; index += 4) {
				const point = ((value[index]! << 24) | (value[index + 1]! << 16) | (value[index + 2]! << 8) | value[index + 3]!) >>> 0;
				text += point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd";
			}
			return text;
		}
		default: {
			let text = "";
			for (const byte of value) text += String.fromCharCode(byte);
			return text;
		}
	}
}

export function timeOf(node: Node | undefined): Date {
	if (!node || (node.tag !== Tag.UTC_TIME && node.tag !== Tag.GENERALIZED_TIME)) fail("The data has an invalid date");
	const text = textOf(node);
	const match =
		node.tag === Tag.UTC_TIME
			? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?Z$/u.exec(text)
			: /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?(?:\.\d+)?Z$/u.exec(text);
	if (!match) fail("The data has an invalid date");
	const year = node.tag === Tag.UTC_TIME ? Number(match[1]) + (Number(match[1]) >= 50 ? 1900 : 2000) : Number(match[1]);
	const date = new Date(Date.UTC(year, Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] ?? 0)));
	if (Number.isNaN(date.valueOf())) fail("The data has an invalid date");
	return date;
}

export function tlv(tag: number, ...contents: Uint8Array[]): Bytes {
	const length = contents.reduce((total, part) => total + part.length, 0);
	const header = [tag];

	if (length < 0x80) {
		header.push(length);
	} else {
		const size: number[] = [];
		for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) size.unshift(rest % 256);
		header.push(0x80 | size.length, ...size);
	}

	return concat(Uint8Array.from(header), ...contents);
}

export const seq = (...contents: Uint8Array[]): Bytes => tlv(Tag.SEQUENCE, ...contents);
export const set = (...contents: Uint8Array[]): Bytes => tlv(Tag.SET, ...contents);
export const octet = (value: Uint8Array): Bytes => tlv(Tag.OCTET_STRING, value);
export const nul = (): Bytes => Uint8Array.from([Tag.NULL, 0]);
export const explicit = (number: number, ...contents: Uint8Array[]): Bytes => tlv(0xa0 | number, ...contents);
export const bitString = (value: Uint8Array): Bytes => tlv(Tag.BIT_STRING, Uint8Array.of(0), value);
export const utf8 = (text: string): Bytes => tlv(Tag.UTF8, encoder.encode(text));

export function retag(tag: number, encoded: Uint8Array): Bytes {
	const copy = Uint8Array.from(encoded);
	copy[0] = tag;
	return copy;
}

export function oid(text: string): Bytes {
	const parts = text.split(".").map(Number);
	const bytes: number[] = [];

	for (const part of [parts[0]! * 40 + parts[1]!, ...parts.slice(2)]) {
		const chunk = [part % 128];
		for (let rest = Math.floor(part / 128); rest > 0; rest = Math.floor(rest / 128)) chunk.unshift((rest % 128) | 0x80);
		bytes.push(...chunk);
	}

	return tlv(Tag.OID, Uint8Array.from(bytes));
}

export function int(value: number | bigint | Uint8Array): Bytes {
	if (value instanceof Uint8Array) {
		let start = 0;
		while (start < value.length - 1 && value[start] === 0) start += 1;
		const trimmed = value.subarray(start);
		return (trimmed[0] ?? 0) & 0x80 ? tlv(Tag.INTEGER, Uint8Array.of(0), trimmed) : tlv(Tag.INTEGER, trimmed.length > 0 ? trimmed : Uint8Array.of(0));
	}

	const bytes: number[] = [];
	for (let rest = BigInt(value); rest > 0n; rest >>= 8n) bytes.unshift(Number(rest & 0xffn));
	return int(Uint8Array.from(bytes.length > 0 ? bytes : [0]));
}

export function utcTime(date: Date): Bytes {
	const pad = (value: number) => String(value).padStart(2, "0");
	const year = date.getUTCFullYear();
	const rest = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
	return year >= 1950 && year < 2050
		? tlv(Tag.UTC_TIME, encoder.encode(`${pad(year % 100)}${rest}`))
		: tlv(Tag.GENERALIZED_TIME, encoder.encode(`${year}${rest}`));
}

export function pemBlocks(text: string, label?: string): Array<{ label: string; data: Bytes }> {
	const blocks: Array<{ label: string; data: Bytes }> = [];
	const pattern = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/gu;

	for (const match of text.matchAll(pattern)) {
		if (label && match[1] !== label) continue;

		try {
			blocks.push({ label: match[1]!, data: fromBase64(match[2]!.replace(/^[A-Za-z-]+:.*$/gmu, "")) });
		} catch {
			fail("The file is damaged");
		}
	}

	return blocks;
}
