import { fail } from "./bytes.ts";

const SBOX = new Uint8Array(256);
const INVERSE = new Uint8Array(256);
const T0 = new Uint32Array(256);
const T1 = new Uint32Array(256);
const T2 = new Uint32Array(256);
const T3 = new Uint32Array(256);
const D0 = new Uint32Array(256);
const D1 = new Uint32Array(256);
const D2 = new Uint32Array(256);
const D3 = new Uint32Array(256);

function multiply(left: number, right: number): number {
	let result = 0;
	let a = left;
	let b = right;

	while (b > 0) {
		if (b & 1) result ^= a;
		a = (a << 1) ^ (a & 0x80 ? 0x11b : 0);
		b >>= 1;
	}

	return result & 0xff;
}

function rotate8(value: number, shift: number): number {
	return ((value << shift) | (value >>> (8 - shift))) & 0xff;
}

function rotate32(value: number, shift: number): number {
	return ((value >>> shift) | (value << (32 - shift))) >>> 0;
}

{
	let p = 1;
	let q = 1;

	do {
		p = (p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0)) & 0xff;
		q ^= q << 1;
		q ^= q << 2;
		q ^= q << 4;
		q &= 0xff;
		if (q & 0x80) q ^= 0x09;
		const value = q ^ rotate8(q, 1) ^ rotate8(q, 2) ^ rotate8(q, 3) ^ rotate8(q, 4) ^ 0x63;
		SBOX[p] = value;
		INVERSE[value] = p;
	} while (p !== 1);

	SBOX[0] = 0x63;
	INVERSE[0x63] = 0;

	for (let index = 0; index < 256; index += 1) {
		const s = SBOX[index]!;
		const encrypt = ((multiply(s, 2) << 24) | (s << 16) | (s << 8) | multiply(s, 3)) >>> 0;
		T0[index] = encrypt;
		T1[index] = rotate32(encrypt, 8);
		T2[index] = rotate32(encrypt, 16);
		T3[index] = rotate32(encrypt, 24);
		const i = INVERSE[index]!;
		const decrypt = ((multiply(i, 14) << 24) | (multiply(i, 9) << 16) | (multiply(i, 13) << 8) | multiply(i, 11)) >>> 0;
		D0[index] = decrypt;
		D1[index] = rotate32(decrypt, 8);
		D2[index] = rotate32(decrypt, 16);
		D3[index] = rotate32(decrypt, 24);
	}
}

function substitute(word: number): number {
	return ((SBOX[word >>> 24]! << 24) | (SBOX[(word >>> 16) & 0xff]! << 16) | (SBOX[(word >>> 8) & 0xff]! << 8) | SBOX[word & 0xff]!) >>> 0;
}

function load(bytes: Uint8Array, offset: number): number {
	return ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0;
}

function store(bytes: Uint8Array, offset: number, value: number): void {
	bytes[offset] = value >>> 24;
	bytes[offset + 1] = (value >>> 16) & 0xff;
	bytes[offset + 2] = (value >>> 8) & 0xff;
	bytes[offset + 3] = value & 0xff;
}

export class Aes {
	readonly #rounds: number;
	readonly #encryption: Uint32Array;
	readonly #decryption: Uint32Array;

	constructor(key: Uint8Array) {
		if (key.length !== 16 && key.length !== 24 && key.length !== 32) fail("AES keys are 16, 24 or 32 bytes");
		const words = key.length / 4;
		this.#rounds = words + 6;
		const total = (this.#rounds + 1) * 4;
		const schedule = new Uint32Array(total);
		let constant = 1;

		for (let index = 0; index < total; index += 1) {
			if (index < words) {
				schedule[index] = load(key, index * 4);
				continue;
			}

			let previous = schedule[index - 1]!;

			if (index % words === 0) {
				previous = substitute(((previous << 8) | (previous >>> 24)) >>> 0) ^ (constant << 24);
				constant = multiply(constant, 2);
			} else if (words > 6 && index % words === 4) {
				previous = substitute(previous);
			}

			schedule[index] = (schedule[index - words]! ^ previous) >>> 0;
		}

		const inverse = new Uint32Array(total);

		for (let round = 0; round <= this.#rounds; round += 1) {
			for (let column = 0; column < 4; column += 1) {
				const word = schedule[(this.#rounds - round) * 4 + column]!;
				inverse[round * 4 + column] =
					round === 0 || round === this.#rounds
						? word
						: (D0[SBOX[word >>> 24]!]! ^ D1[SBOX[(word >>> 16) & 0xff]!]! ^ D2[SBOX[(word >>> 8) & 0xff]!]! ^ D3[SBOX[word & 0xff]!]!) >>> 0;
			}
		}

		this.#encryption = schedule;
		this.#decryption = inverse;
	}

	encryptBlock(input: Uint8Array, inputOffset: number, output: Uint8Array, outputOffset: number): void {
		const key = this.#encryption;
		const rounds = this.#rounds;
		const t0 = T0;
		const t1 = T1;
		const t2 = T2;
		const t3 = T3;
		const box = SBOX;
		let s0 = (load(input, inputOffset) ^ key[0]!) >>> 0;
		let s1 = (load(input, inputOffset + 4) ^ key[1]!) >>> 0;
		let s2 = (load(input, inputOffset + 8) ^ key[2]!) >>> 0;
		let s3 = (load(input, inputOffset + 12) ^ key[3]!) >>> 0;
		let base = 4;

		for (let round = 1; round < rounds; round += 1) {
			const a = t0[s0 >>> 24]! ^ t1[(s1 >>> 16) & 0xff]! ^ t2[(s2 >>> 8) & 0xff]! ^ t3[s3 & 0xff]! ^ key[base]!;
			const b = t0[s1 >>> 24]! ^ t1[(s2 >>> 16) & 0xff]! ^ t2[(s3 >>> 8) & 0xff]! ^ t3[s0 & 0xff]! ^ key[base + 1]!;
			const c = t0[s2 >>> 24]! ^ t1[(s3 >>> 16) & 0xff]! ^ t2[(s0 >>> 8) & 0xff]! ^ t3[s1 & 0xff]! ^ key[base + 2]!;
			const d = t0[s3 >>> 24]! ^ t1[(s0 >>> 16) & 0xff]! ^ t2[(s1 >>> 8) & 0xff]! ^ t3[s2 & 0xff]! ^ key[base + 3]!;
			s0 = a >>> 0;
			s1 = b >>> 0;
			s2 = c >>> 0;
			s3 = d >>> 0;
			base += 4;
		}

		store(output, outputOffset, ((box[s0 >>> 24]! << 24) | (box[(s1 >>> 16) & 0xff]! << 16) | (box[(s2 >>> 8) & 0xff]! << 8) | box[s3 & 0xff]!) ^ key[base]!);
		store(
			output,
			outputOffset + 4,
			((box[s1 >>> 24]! << 24) | (box[(s2 >>> 16) & 0xff]! << 16) | (box[(s3 >>> 8) & 0xff]! << 8) | box[s0 & 0xff]!) ^ key[base + 1]!,
		);
		store(
			output,
			outputOffset + 8,
			((box[s2 >>> 24]! << 24) | (box[(s3 >>> 16) & 0xff]! << 16) | (box[(s0 >>> 8) & 0xff]! << 8) | box[s1 & 0xff]!) ^ key[base + 2]!,
		);
		store(
			output,
			outputOffset + 12,
			((box[s3 >>> 24]! << 24) | (box[(s0 >>> 16) & 0xff]! << 16) | (box[(s1 >>> 8) & 0xff]! << 8) | box[s2 & 0xff]!) ^ key[base + 3]!,
		);
	}

	decryptBlock(input: Uint8Array, inputOffset: number, output: Uint8Array, outputOffset: number): void {
		const key = this.#decryption;
		const rounds = this.#rounds;
		const d0 = D0;
		const d1 = D1;
		const d2 = D2;
		const d3 = D3;
		const box = INVERSE;
		let s0 = (load(input, inputOffset) ^ key[0]!) >>> 0;
		let s1 = (load(input, inputOffset + 4) ^ key[1]!) >>> 0;
		let s2 = (load(input, inputOffset + 8) ^ key[2]!) >>> 0;
		let s3 = (load(input, inputOffset + 12) ^ key[3]!) >>> 0;
		let base = 4;

		for (let round = 1; round < rounds; round += 1) {
			const a = d0[s0 >>> 24]! ^ d1[(s3 >>> 16) & 0xff]! ^ d2[(s2 >>> 8) & 0xff]! ^ d3[s1 & 0xff]! ^ key[base]!;
			const b = d0[s1 >>> 24]! ^ d1[(s0 >>> 16) & 0xff]! ^ d2[(s3 >>> 8) & 0xff]! ^ d3[s2 & 0xff]! ^ key[base + 1]!;
			const c = d0[s2 >>> 24]! ^ d1[(s1 >>> 16) & 0xff]! ^ d2[(s0 >>> 8) & 0xff]! ^ d3[s3 & 0xff]! ^ key[base + 2]!;
			const d = d0[s3 >>> 24]! ^ d1[(s2 >>> 16) & 0xff]! ^ d2[(s1 >>> 8) & 0xff]! ^ d3[s0 & 0xff]! ^ key[base + 3]!;
			s0 = a >>> 0;
			s1 = b >>> 0;
			s2 = c >>> 0;
			s3 = d >>> 0;
			base += 4;
		}

		store(output, outputOffset, ((box[s0 >>> 24]! << 24) | (box[(s3 >>> 16) & 0xff]! << 16) | (box[(s2 >>> 8) & 0xff]! << 8) | box[s1 & 0xff]!) ^ key[base]!);
		store(
			output,
			outputOffset + 4,
			((box[s1 >>> 24]! << 24) | (box[(s0 >>> 16) & 0xff]! << 16) | (box[(s3 >>> 8) & 0xff]! << 8) | box[s2 & 0xff]!) ^ key[base + 1]!,
		);
		store(
			output,
			outputOffset + 8,
			((box[s2 >>> 24]! << 24) | (box[(s1 >>> 16) & 0xff]! << 16) | (box[(s0 >>> 8) & 0xff]! << 8) | box[s3 & 0xff]!) ^ key[base + 2]!,
		);
		store(
			output,
			outputOffset + 12,
			((box[s3 >>> 24]! << 24) | (box[(s2 >>> 16) & 0xff]! << 16) | (box[(s1 >>> 8) & 0xff]! << 8) | box[s0 & 0xff]!) ^ key[base + 3]!,
		);
	}

	wipe(): void {
		this.#encryption.fill(0);
		this.#decryption.fill(0);
	}
}
