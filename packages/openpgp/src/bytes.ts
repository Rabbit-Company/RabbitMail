export class OpenPgpError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OpenPgpError";
	}
}

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();

export function fail(message: string): never {
	throw new OpenPgpError(message);
}

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;

	for (const part of parts) {
		result.set(part, offset);
		offset += part.length;
	}

	return result;
}

export function copy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	const result = new Uint8Array(bytes.length);
	result.set(bytes);
	return result;
}

export function u16(value: number): Uint8Array<ArrayBuffer> {
	return Uint8Array.of((value >>> 8) & 0xff, value & 0xff);
}

export function u32(value: number): Uint8Array<ArrayBuffer> {
	return Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

export function u64(value: number): Uint8Array<ArrayBuffer> {
	const high = Math.floor(value / 0x100000000);
	return concat(u32(high), u32(value >>> 0));
}

export function readU16(bytes: Uint8Array, offset: number): number {
	if (offset + 2 > bytes.length) fail("The OpenPGP data ends too early");
	return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

export function readU32(bytes: Uint8Array, offset: number): number {
	if (offset + 4 > bytes.length) fail("The OpenPGP data ends too early");
	return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}

export function slice(bytes: Uint8Array, start: number, length: number): Uint8Array<ArrayBuffer> {
	if (start < 0 || length < 0 || start + length > bytes.length) fail("The OpenPGP data ends too early");
	return copy(bytes.subarray(start, start + length));
}

export function equal(left: Uint8Array, right: Uint8Array): boolean {
	if (left.length !== right.length) return false;
	let difference = 0;

	for (let index = 0; index < left.length; index += 1) {
		difference |= left[index]! ^ right[index]!;
	}

	return difference === 0;
}

export function random(length: number): Uint8Array<ArrayBuffer> {
	return crypto.getRandomValues(new Uint8Array(length));
}

export function toHex(bytes: Uint8Array): string {
	return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array<ArrayBuffer> {
	if (!/^(?:[0-9a-f]{2})*$/iu.test(hex)) fail("Invalid hexadecimal data");
	return Uint8Array.from(hex.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));
}

export function toBase64(bytes: Uint8Array): string {
	let binary = "";

	for (let index = 0; index < bytes.length; index += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	}

	return btoa(binary);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
	const clean = text.replace(/\s+/gu, "");
	if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(clean)) fail("The armored data is not valid base64");
	const binary = atob(clean);
	const result = new Uint8Array(binary.length);

	for (let index = 0; index < binary.length; index += 1) {
		result[index] = binary.charCodeAt(index);
	}

	return result;
}

export function wipe(...buffers: Array<Uint8Array | undefined>): void {
	for (const buffer of buffers) {
		buffer?.fill(0);
	}
}

export function toBigInt(bytes: Uint8Array): bigint {
	return bytes.length === 0 ? 0n : BigInt(`0x${toHex(bytes)}`);
}

export function fromBigInt(value: bigint, length = 0): Uint8Array<ArrayBuffer> {
	let hex = value.toString(16);
	if (hex.length % 2) hex = `0${hex}`;
	const bytes = fromHex(hex);
	if (length === 0 || bytes.length === length) return bytes;
	if (bytes.length > length) fail("A number is larger than its field");
	return concat(new Uint8Array(length - bytes.length), bytes);
}

export function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
	let result = 1n;
	let value = base % modulus;
	let power = exponent;

	while (power > 0n) {
		if (power & 1n) result = (result * value) % modulus;
		value = (value * value) % modulus;
		power >>= 1n;
	}

	return result;
}

export function modInverse(value: bigint, modulus: bigint): bigint {
	let [oldR, r] = [((value % modulus) + modulus) % modulus, modulus];
	let [oldS, s] = [1n, 0n];

	while (r !== 0n) {
		const quotient = oldR / r;
		[oldR, r] = [r, oldR - quotient * r];
		[oldS, s] = [s, oldS - quotient * s];
	}

	if (oldR !== 1n) fail("A number has no modular inverse");
	return ((oldS % modulus) + modulus) % modulus;
}

export function bitLength(bytes: Uint8Array): number {
	let start = 0;
	while (start < bytes.length && bytes[start] === 0) start += 1;
	if (start === bytes.length) return 0;
	return (bytes.length - start - 1) * 8 + (32 - Math.clz32(bytes[start]!));
}

export function mpi(value: Uint8Array): Uint8Array<ArrayBuffer> {
	let start = 0;
	while (start < value.length - 1 && value[start] === 0) start += 1;
	const trimmed = value.subarray(start);
	return concat(u16(bitLength(trimmed)), trimmed);
}

export class Reader {
	offset = 0;

	constructor(readonly bytes: Uint8Array) {}

	get remaining(): number {
		return this.bytes.length - this.offset;
	}

	byte(): number {
		if (this.offset >= this.bytes.length) fail("The OpenPGP data ends too early");
		return this.bytes[this.offset++]!;
	}

	u16(): number {
		const value = readU16(this.bytes, this.offset);
		this.offset += 2;
		return value;
	}

	u32(): number {
		const value = readU32(this.bytes, this.offset);
		this.offset += 4;
		return value;
	}

	take(length: number): Uint8Array<ArrayBuffer> {
		const value = slice(this.bytes, this.offset, length);
		this.offset += length;
		return value;
	}

	rest(): Uint8Array<ArrayBuffer> {
		return this.take(this.remaining);
	}

	mpi(): Uint8Array<ArrayBuffer> {
		const bits = this.u16();
		return this.take(Math.ceil(bits / 8));
	}

	sized(): Uint8Array<ArrayBuffer> {
		return this.take(this.byte());
	}
}
