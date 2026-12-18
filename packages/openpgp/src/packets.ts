import { concat, fail, fromBase64, toBase64, u32 } from "./bytes.ts";

export const Tag = {
	PKESK: 1,
	Signature: 2,
	SKESK: 3,
	OnePassSignature: 4,
	SecretKey: 5,
	PublicKey: 6,
	SecretSubkey: 7,
	Compressed: 8,
	SymmetricallyEncrypted: 9,
	Marker: 10,
	Literal: 11,
	Trust: 12,
	UserId: 13,
	PublicSubkey: 14,
	UserAttribute: 17,
	SEIPD: 18,
	MDC: 19,
	AeadEncrypted: 20,
	Padding: 21,
} as const;

export interface Packet {
	tag: number;
	body: Uint8Array<ArrayBuffer>;
}

const MAX_PACKETS = 100_000;

export function encodeLength(length: number): Uint8Array<ArrayBuffer> {
	if (length < 192) return Uint8Array.of(length);
	if (length < 8384) return Uint8Array.of(((length - 192) >> 8) + 192, (length - 192) & 0xff);
	return concat(Uint8Array.of(0xff), u32(length));
}

export function packet(tag: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
	return concat(Uint8Array.of(0xc0 | tag), encodeLength(body.length), body);
}

function newLength(bytes: Uint8Array, offset: number): { length: number; size: number; partial: boolean } {
	const first = bytes[offset];
	if (first === undefined) fail("An OpenPGP packet ends too early");
	if (first < 192) return { length: first, size: 1, partial: false };
	if (first < 224) {
		const second = bytes[offset + 1];
		if (second === undefined) fail("An OpenPGP packet ends too early");
		return { length: ((first - 192) << 8) + second + 192, size: 2, partial: false };
	}
	if (first === 255) {
		if (offset + 5 > bytes.length) fail("An OpenPGP packet ends too early");
		return {
			length: ((bytes[offset + 1]! << 24) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 8) | bytes[offset + 4]!) >>> 0,
			size: 5,
			partial: false,
		};
	}
	return { length: 1 << (first & 0x1f), size: 1, partial: true };
}

export function readPackets(bytes: Uint8Array): Packet[] {
	const packets: Packet[] = [];
	let offset = 0;

	while (offset < bytes.length) {
		if (packets.length >= MAX_PACKETS) fail("The OpenPGP data has too many packets");
		const header = bytes[offset]!;
		if ((header & 0x80) === 0) fail("The data is not OpenPGP");
		offset += 1;
		let tag: number;
		let body: Uint8Array<ArrayBuffer>;

		if (header & 0x40) {
			tag = header & 0x3f;
			const chunks: Uint8Array[] = [];

			for (;;) {
				const { length, size, partial } = newLength(bytes, offset);
				offset += size;
				if (offset + length > bytes.length) fail("An OpenPGP packet ends too early");
				chunks.push(bytes.subarray(offset, offset + length));
				offset += length;
				if (!partial) break;
			}

			body = concat(...chunks);
		} else {
			tag = (header >> 2) & 0x0f;
			const type = header & 3;
			let length: number;

			if (type === 0) {
				length = bytes[offset] ?? fail("An OpenPGP packet ends too early");
				offset += 1;
			} else if (type === 1) {
				if (offset + 2 > bytes.length) fail("An OpenPGP packet ends too early");
				length = (bytes[offset]! << 8) | bytes[offset + 1]!;
				offset += 2;
			} else if (type === 2) {
				if (offset + 4 > bytes.length) fail("An OpenPGP packet ends too early");
				length = ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
				offset += 4;
			} else {
				length = bytes.length - offset;
			}

			if (offset + length > bytes.length) fail("An OpenPGP packet ends too early");
			body = bytes.slice(offset, offset + length);
			offset += length;
		}

		packets.push({ tag, body });
	}

	return packets;
}

export type ArmorType = "PUBLIC KEY BLOCK" | "PRIVATE KEY BLOCK" | "MESSAGE" | "SIGNATURE";

function crc24(bytes: Uint8Array): number {
	let crc = 0xb704ce;

	for (const byte of bytes) {
		crc ^= byte << 16;

		for (let bit = 0; bit < 8; bit += 1) {
			crc <<= 1;
			if (crc & 0x1000000) crc ^= 0x1864cfb;
		}
	}

	return crc & 0xffffff;
}

export function armor(type: ArmorType, bytes: Uint8Array, checksum = true): string {
	const lines = toBase64(bytes).match(/.{1,64}/gu) ?? [];
	const footer = checksum ? [`=${toBase64(u32(crc24(bytes)).subarray(1))}`] : [];
	return [`-----BEGIN PGP ${type}-----`, "", ...lines, ...footer, `-----END PGP ${type}-----`, ""].join("\r\n");
}

export interface Armored {
	type: string;
	data: Uint8Array<ArrayBuffer>;
}

export function dearmor(text: string): Armored {
	const lines = text.split(/\r?\n/u).map((line) => line.trimEnd());
	const begin = lines.findIndex((line) => /^-----BEGIN PGP [A-Z ,0-9/]+-----$/u.test(line.trim()));
	if (begin < 0) fail("No OpenPGP armor was found");
	const type = lines[begin]!.trim().slice(15, -5);
	let index = begin + 1;

	while (index < lines.length && lines[index]!.trim() !== "" && /^[A-Za-z][A-Za-z0-9-]*: /u.test(lines[index]!.trim())) {
		index += 1;
	}

	if (lines[index]?.trim() === "") index += 1;
	const body: string[] = [];
	let checksum: string | undefined;

	for (; index < lines.length; index += 1) {
		const line = lines[index]!.trim();
		if (line.startsWith("-----END PGP ")) break;
		if (/^=[A-Za-z0-9+/]{4}$/u.test(line)) {
			checksum = line.slice(1);
			continue;
		}
		if (line !== "") body.push(line);
	}

	if (index >= lines.length) fail("The OpenPGP armor has no end line");
	const data = fromBase64(body.join(""));

	if (checksum !== undefined) {
		const expected = fromBase64(checksum);
		const actual = crc24(data);
		if (((expected[0]! << 16) | (expected[1]! << 8) | expected[2]!) !== actual) fail("The OpenPGP armor checksum does not match");
	}

	return { type, data };
}

export function isArmored(text: string): boolean {
	return /-----BEGIN PGP [A-Z ,0-9/]+-----/u.test(text);
}

export function dearmorAll(text: string): Uint8Array<ArrayBuffer> {
	const blocks = text.match(/-----BEGIN PGP [A-Z ,0-9/]+-----[\s\S]*?-----END PGP [A-Z ,0-9/]+-----/gu);
	if (!blocks) fail("No OpenPGP armor was found");
	return concat(...blocks.map((block) => dearmor(block).data));
}

export function binaryOrArmored(input: string | Uint8Array): Uint8Array<ArrayBuffer> {
	if (typeof input === "string") return dearmorAll(input);
	const head = new TextDecoder().decode(input.subarray(0, Math.min(input.length, 2048)));
	if (isArmored(head)) return dearmorAll(new TextDecoder().decode(input));
	return Uint8Array.from(input);
}
