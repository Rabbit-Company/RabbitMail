import { Aes } from "./aes.ts";
import { concat, copy, equal, fail, u64 } from "./bytes.ts";

export const Cipher = {
	AES128: 7,
	AES192: 8,
	AES256: 9,
} as const;

export const Aead = {
	EAX: 1,
	OCB: 2,
	GCM: 3,
} as const;

export function keyLength(cipher: number): number {
	switch (cipher) {
		case Cipher.AES128:
			return 16;
		case Cipher.AES192:
			return 24;
		case Cipher.AES256:
			return 32;
		default:
			return fail(`Cipher ${cipher} is not supported. RabbitMail reads AES-128, AES-192 and AES-256`);
	}
}

export function nonceLength(aead: number): number {
	switch (aead) {
		case Aead.OCB:
			return 15;
		case Aead.GCM:
			return 12;
		default:
			return fail(`AEAD mode ${aead} is not supported. RabbitMail reads OCB and GCM`);
	}
}

export function cfb(key: Uint8Array, iv: Uint8Array, data: Uint8Array, decrypt: boolean): Uint8Array<ArrayBuffer> {
	const aes = new Aes(key);
	const output = new Uint8Array(data.length);
	const register = copy(iv);
	const stream = new Uint8Array(16);

	for (let offset = 0; offset < data.length; offset += 16) {
		aes.encryptBlock(register, 0, stream, 0);
		const length = Math.min(16, data.length - offset);

		for (let index = 0; index < length; index += 1) {
			const value = data[offset + index]!;
			const result = value ^ stream[index]!;
			output[offset + index] = result;
			register[index] = decrypt ? value : result;
		}
	}

	aes.wipe();
	return output;
}

function double(block: Uint8Array): Uint8Array<ArrayBuffer> {
	const result = new Uint8Array(16);
	const carry = block[0]! >>> 7;

	for (let index = 0; index < 15; index += 1) {
		result[index] = ((block[index]! << 1) | (block[index + 1]! >>> 7)) & 0xff;
	}

	result[15] = ((block[15]! << 1) & 0xff) ^ (carry ? 0x87 : 0);
	return result;
}

function xorInto(target: Uint8Array, source: Uint8Array, length = 16): void {
	for (let index = 0; index < length; index += 1) {
		target[index] = target[index]! ^ source[index]!;
	}
}

function trailingZeros(value: number): number {
	let count = 0;
	let current = value;

	while ((current & 1) === 0) {
		current >>>= 1;
		count += 1;
	}

	return count;
}

class Ocb {
	readonly aes: Aes;
	readonly lStar = new Uint8Array(16);
	readonly lDollar: Uint8Array;
	readonly table: Uint8Array[] = [];

	constructor(key: Uint8Array) {
		this.aes = new Aes(key);
		this.aes.encryptBlock(new Uint8Array(16), 0, this.lStar, 0);
		this.lDollar = double(this.lStar);
		this.table.push(double(this.lDollar));
	}

	l(index: number): Uint8Array {
		while (this.table.length <= index) {
			this.table.push(double(this.table.at(-1)!));
		}

		return this.table[index]!;
	}

	hash(data: Uint8Array): Uint8Array<ArrayBuffer> {
		const sum = new Uint8Array(16);
		const offset = new Uint8Array(16);
		const block = new Uint8Array(16);
		const full = Math.floor(data.length / 16);

		for (let index = 1; index <= full; index += 1) {
			xorInto(offset, this.l(trailingZeros(index)));
			block.set(data.subarray((index - 1) * 16, index * 16));
			xorInto(block, offset);
			this.aes.encryptBlock(block, 0, block, 0);
			xorInto(sum, block);
		}

		const rest = data.length % 16;

		if (rest > 0) {
			xorInto(offset, this.lStar);
			block.fill(0);
			block.set(data.subarray(full * 16));
			block[rest] = 0x80;
			xorInto(block, offset);
			this.aes.encryptBlock(block, 0, block, 0);
			xorInto(sum, block);
		}

		return sum;
	}

	initial(nonce: Uint8Array): Uint8Array<ArrayBuffer> {
		const formatted = new Uint8Array(16);
		formatted[0] = (128 % 128) << 1;
		formatted.set(nonce, 16 - nonce.length);
		formatted[15 - nonce.length] = formatted[15 - nonce.length]! | 1;
		const bottom = formatted[15]! & 0x3f;
		formatted[15] = formatted[15]! & 0xc0;
		const top = new Uint8Array(16);
		this.aes.encryptBlock(formatted, 0, top, 0);
		const stretch = new Uint8Array(24);
		stretch.set(top);

		for (let index = 0; index < 8; index += 1) {
			stretch[16 + index] = top[index]! ^ top[index + 1]!;
		}

		const result = new Uint8Array(16);
		const bytes = bottom >>> 3;
		const bits = bottom & 7;

		for (let index = 0; index < 16; index += 1) {
			const high = stretch[index + bytes]!;
			const low = stretch[index + bytes + 1] ?? 0;
			result[index] = bits === 0 ? high : ((high << bits) | (low >>> (8 - bits))) & 0xff;
		}

		return result;
	}

	run(nonce: Uint8Array, input: Uint8Array, associated: Uint8Array, decrypt: boolean): { output: Uint8Array<ArrayBuffer>; tag: Uint8Array<ArrayBuffer> } {
		if (nonce.length < 1 || nonce.length > 15) fail("The OCB nonce has the wrong size");
		const offset = this.initial(nonce);
		const checksum = new Uint8Array(16);
		const output = new Uint8Array(input.length);
		const block = new Uint8Array(16);
		const full = Math.floor(input.length / 16);

		for (let index = 1; index <= full; index += 1) {
			xorInto(offset, this.l(trailingZeros(index)));
			const start = (index - 1) * 16;
			block.set(input.subarray(start, start + 16));
			xorInto(block, offset);

			if (decrypt) {
				this.aes.decryptBlock(block, 0, block, 0);
			} else {
				xorInto(checksum, input.subarray(start, start + 16));
				this.aes.encryptBlock(block, 0, block, 0);
			}

			xorInto(block, offset);
			output.set(block, start);

			if (decrypt) {
				xorInto(checksum, block);
			}
		}

		const rest = input.length % 16;

		if (rest > 0) {
			xorInto(offset, this.lStar);
			const pad = new Uint8Array(16);
			this.aes.encryptBlock(offset, 0, pad, 0);
			const start = full * 16;

			for (let index = 0; index < rest; index += 1) {
				output[start + index] = input[start + index]! ^ pad[index]!;
			}

			const plain = decrypt ? output.subarray(start) : input.subarray(start);
			const padded = new Uint8Array(16);
			padded.set(plain);
			padded[rest] = 0x80;
			xorInto(checksum, padded);
		}

		xorInto(checksum, offset);
		xorInto(checksum, this.lDollar);
		const tag = new Uint8Array(16);
		this.aes.encryptBlock(checksum, 0, tag, 0);
		xorInto(tag, this.hash(associated));
		return { output, tag };
	}
}

export function ocbEncrypt(key: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, associated: Uint8Array): Uint8Array<ArrayBuffer> {
	const ocb = new Ocb(key);
	const { output, tag } = ocb.run(nonce, plaintext, associated, false);
	ocb.aes.wipe();
	return concat(output, tag);
}

export function ocbDecrypt(key: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, associated: Uint8Array): Uint8Array<ArrayBuffer> {
	if (ciphertext.length < 16) fail("The encrypted data is too short");
	const ocb = new Ocb(key);
	const body = ciphertext.subarray(0, ciphertext.length - 16);
	const { output, tag } = ocb.run(nonce, body, associated, true);
	ocb.aes.wipe();

	if (!equal(tag, ciphertext.subarray(ciphertext.length - 16))) {
		output.fill(0);
		fail("The message was changed or the key is wrong. Its authentication tag does not match");
	}

	return output;
}

async function gcm(key: Uint8Array, nonce: Uint8Array, data: Uint8Array, associated: Uint8Array, decrypt: boolean): Promise<Uint8Array<ArrayBuffer>> {
	const imported = await crypto.subtle.importKey("raw", copy(key), "AES-GCM", false, [decrypt ? "decrypt" : "encrypt"]);
	const parameters = { name: "AES-GCM", iv: copy(nonce), additionalData: copy(associated), tagLength: 128 };

	try {
		return new Uint8Array(
			decrypt ? await crypto.subtle.decrypt(parameters, imported, copy(data)) : await crypto.subtle.encrypt(parameters, imported, copy(data)),
		);
	} catch {
		return fail("The message was changed or the key is wrong. Its authentication tag does not match");
	}
}

export async function aeadEncrypt(
	mode: number,
	key: Uint8Array,
	nonce: Uint8Array,
	plaintext: Uint8Array,
	associated: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
	if (mode === Aead.OCB) return ocbEncrypt(key, nonce, plaintext, associated);
	if (mode === Aead.GCM) return gcm(key, nonce, plaintext, associated, false);
	return fail(`AEAD mode ${mode} is not supported`);
}

export async function aeadDecrypt(
	mode: number,
	key: Uint8Array,
	nonce: Uint8Array,
	ciphertext: Uint8Array,
	associated: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
	if (mode === Aead.OCB) return ocbDecrypt(key, nonce, ciphertext, associated);
	if (mode === Aead.GCM) return gcm(key, nonce, ciphertext, associated, true);
	return fail(`AEAD mode ${mode} is not supported`);
}

const WRAP_IV = Uint8Array.of(0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6, 0xa6);

export function keyWrap(kek: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> {
	if (data.length % 8 !== 0 || data.length < 16) fail("Key wrap needs a multiple of 8 bytes");
	const aes = new Aes(kek);
	const blocks = data.length / 8;
	const a = copy(WRAP_IV);
	const r = copy(data);
	const buffer = new Uint8Array(16);

	for (let step = 0; step < 6; step += 1) {
		for (let index = 0; index < blocks; index += 1) {
			buffer.set(a);
			buffer.set(r.subarray(index * 8, index * 8 + 8), 8);
			aes.encryptBlock(buffer, 0, buffer, 0);
			const counter = u64(blocks * step + index + 1);
			for (let byte = 0; byte < 8; byte += 1) a[byte] = buffer[byte]! ^ counter[byte]!;
			r.set(buffer.subarray(8), index * 8);
		}
	}

	aes.wipe();
	return concat(a, r);
}

export function keyUnwrap(kek: Uint8Array, wrapped: Uint8Array): Uint8Array<ArrayBuffer> {
	if (wrapped.length % 8 !== 0 || wrapped.length < 24) fail("The wrapped key has the wrong size");
	const aes = new Aes(kek);
	const blocks = wrapped.length / 8 - 1;
	const a = copy(wrapped.subarray(0, 8));
	const r = copy(wrapped.subarray(8));
	const buffer = new Uint8Array(16);

	for (let step = 5; step >= 0; step -= 1) {
		for (let index = blocks - 1; index >= 0; index -= 1) {
			const counter = u64(blocks * step + index + 1);
			for (let byte = 0; byte < 8; byte += 1) buffer[byte] = a[byte]! ^ counter[byte]!;
			buffer.set(r.subarray(index * 8, index * 8 + 8), 8);
			aes.decryptBlock(buffer, 0, buffer, 0);
			a.set(buffer.subarray(0, 8));
			r.set(buffer.subarray(8), index * 8);
		}
	}

	aes.wipe();

	if (!equal(a, WRAP_IV)) {
		r.fill(0);
		fail("The session key could not be unwrapped. The message was not encrypted to this key");
	}

	return r;
}

export async function hkdf(
	hash: "SHA-256" | "SHA-512",
	input: Uint8Array,
	salt: Uint8Array,
	info: Uint8Array,
	length: number,
): Promise<Uint8Array<ArrayBuffer>> {
	const key = await crypto.subtle.importKey("raw", copy(input), "HKDF", false, ["deriveBits"]);
	return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash, salt: copy(salt), info: copy(info) }, key, length * 8));
}
