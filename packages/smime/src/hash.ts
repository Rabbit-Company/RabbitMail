import { concat, fail, type Bytes } from "./der.ts";

export type HashName = "SHA-1" | "SHA-256" | "SHA-384" | "SHA-512";

export const HASH_LENGTH: Record<HashName, number> = { "SHA-1": 20, "SHA-256": 32, "SHA-384": 48, "SHA-512": 64 };
export const HASH_BLOCK: Record<HashName, number> = { "SHA-1": 64, "SHA-256": 64, "SHA-384": 128, "SHA-512": 128 };

const K256 = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74,
	0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d,
	0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e,
	0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
	0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function padded(data: Uint8Array): DataView {
	const length = Math.ceil((data.length + 9) / 64) * 64;
	const block = new Uint8Array(length);
	block.set(data);
	block[data.length] = 0x80;
	const view = new DataView(block.buffer);
	view.setUint32(length - 8, Math.floor((data.length * 8) / 0x100000000));
	view.setUint32(length - 4, (data.length * 8) >>> 0);
	return view;
}

export function sha1(data: Uint8Array): Bytes {
	const view = padded(data);
	const state = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
	const words = new Uint32Array(80);

	for (let offset = 0; offset < view.byteLength; offset += 64) {
		for (let index = 0; index < 16; index += 1) words[index] = view.getUint32(offset + index * 4);

		for (let index = 16; index < 80; index += 1) {
			const mixed = words[index - 3]! ^ words[index - 8]! ^ words[index - 14]! ^ words[index - 16]!;
			words[index] = (mixed << 1) | (mixed >>> 31);
		}

		let [a, b, c, d, e] = state as unknown as [number, number, number, number, number];

		for (let index = 0; index < 80; index += 1) {
			const f = index < 20 ? (b & c) | (~b & d) : index < 40 ? b ^ c ^ d : index < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
			const k = index < 20 ? 0x5a827999 : index < 40 ? 0x6ed9eba1 : index < 60 ? 0x8f1bbcdc : 0xca62c1d6;
			const next = (((a << 5) | (a >>> 27)) + f + e + k + words[index]!) | 0;
			e = d;
			d = c;
			c = (b << 30) | (b >>> 2);
			b = a;
			a = next;
		}

		state[0] = (state[0]! + a) | 0;
		state[1] = (state[1]! + b) | 0;
		state[2] = (state[2]! + c) | 0;
		state[3] = (state[3]! + d) | 0;
		state[4] = (state[4]! + e) | 0;
	}

	const out = new Uint8Array(20);
	const result = new DataView(out.buffer);
	state.forEach((word, index) => result.setUint32(index * 4, word));
	return out;
}

export function sha256(data: Uint8Array): Bytes {
	const view = padded(data);
	const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
	const words = new Uint32Array(64);
	const rotate = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));

	for (let offset = 0; offset < view.byteLength; offset += 64) {
		for (let index = 0; index < 16; index += 1) words[index] = view.getUint32(offset + index * 4);

		for (let index = 16; index < 64; index += 1) {
			const low = words[index - 15]!;
			const high = words[index - 2]!;
			words[index] =
				(words[index - 16]! + (rotate(low, 7) ^ rotate(low, 18) ^ (low >>> 3)) + words[index - 7]! + (rotate(high, 17) ^ rotate(high, 19) ^ (high >>> 10))) | 0;
		}

		let [a, b, c, d, e, f, g, h] = state as unknown as [number, number, number, number, number, number, number, number];

		for (let index = 0; index < 64; index += 1) {
			const first = (h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + K256[index]! + words[index]!) | 0;
			const second = ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
			h = g;
			g = f;
			f = e;
			e = (d + first) | 0;
			d = c;
			c = b;
			b = a;
			a = (first + second) | 0;
		}

		state[0] = (state[0]! + a) | 0;
		state[1] = (state[1]! + b) | 0;
		state[2] = (state[2]! + c) | 0;
		state[3] = (state[3]! + d) | 0;
		state[4] = (state[4]! + e) | 0;
		state[5] = (state[5]! + f) | 0;
		state[6] = (state[6]! + g) | 0;
		state[7] = (state[7]! + h) | 0;
	}

	const out = new Uint8Array(32);
	const result = new DataView(out.buffer);
	state.forEach((word, index) => result.setUint32(index * 4, word));
	return out;
}

export async function digest(name: HashName, data: Uint8Array): Promise<Bytes> {
	return new Uint8Array(await crypto.subtle.digest(name, data as Bytes));
}

export async function repeatedDigest(name: HashName, data: Uint8Array, rounds: number): Promise<Bytes> {
	if (rounds < 1 || rounds > 10_000_000) fail("The file asks for too much work to open");
	const sync = name === "SHA-1" ? sha1 : name === "SHA-256" ? sha256 : undefined;
	let current = data as Bytes;

	for (let round = 0; round < rounds; round += 1) {
		current = sync ? sync(current) : await digest(name, current);
	}

	return current;
}

export async function hmac(name: HashName, key: Uint8Array, data: Uint8Array): Promise<Bytes> {
	const imported = await crypto.subtle.importKey(
		"raw",
		key.length > 0 ? (key as Bytes) : new Uint8Array(HASH_BLOCK[name]),
		{ name: "HMAC", hash: name },
		false,
		["sign"],
	);
	return new Uint8Array(await crypto.subtle.sign("HMAC", imported, data as Bytes));
}

export async function pbkdf2(name: HashName, password: Uint8Array, salt: Uint8Array, iterations: number, length: number): Promise<Bytes> {
	if (iterations < 1 || iterations > 10_000_000) fail("The file asks for too much work to open");
	const key = await crypto.subtle.importKey("raw", password as Bytes, "PBKDF2", false, ["deriveBits"]);
	return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: name, salt: salt as Bytes, iterations }, key, length * 8));
}

export async function x963(name: HashName, secret: Uint8Array, info: Uint8Array, length: number): Promise<Bytes> {
	const parts: Bytes[] = [];

	for (let counter = 1; parts.length * HASH_LENGTH[name] < length; counter += 1) {
		parts.push(await digest(name, concat(secret, Uint8Array.of(counter >>> 24, (counter >>> 16) & 0xff, (counter >>> 8) & 0xff, counter & 0xff), info)));
	}

	return concat(...parts).slice(0, length);
}
