import { fail, type Bytes } from "./der.ts";

const IP = [
	58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59,
	51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7,
];
const EXPANSION = [
	32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28,
	29, 30, 31, 32, 1,
];
const PERMUTATION = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
const PC1 = [
	57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30,
	22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];
const PC2 = [
	14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34,
	53, 46, 42, 50, 36, 29, 32,
];
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const BOXES = [
	[
		14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10,
		5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
	],
	[
		15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3,
		2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
	],
	[
		10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10,
		14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
	],
	[
		7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2,
		8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
	],
	[
		2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3,
		0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
	],
	[
		12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13,
		11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
	],
	[
		4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5,
		9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
	],
	[
		13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3,
		5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
	],
];

const SP: Uint32Array[] = BOXES.map((box, index) => {
	const table = new Uint32Array(64);

	for (let input = 0; input < 64; input += 1) {
		const row = ((input >> 4) & 2) | (input & 1);
		const column = (input >> 1) & 15;
		const placed = box[row * 16 + column]! << (28 - index * 4);
		let permuted = 0;
		PERMUTATION.forEach((from, to) => {
			if ((placed >>> (32 - from)) & 1) permuted |= 1 << (31 - to);
		});
		table[input] = permuted >>> 0;
	}

	return table;
});

function schedule(key: Uint8Array): Uint8Array[] {
	const bit = (position: number) => (key[(position - 1) >> 3]! >> (7 - ((position - 1) & 7))) & 1;
	let halves = PC1.map(bit);
	const subkeys: Uint8Array[] = [];

	for (const shift of SHIFTS) {
		const left = halves.slice(0, 28);
		const right = halves.slice(28);
		halves = [...left.slice(shift), ...left.slice(0, shift), ...right.slice(shift), ...right.slice(0, shift)];
		const chunks = new Uint8Array(8);
		PC2.forEach((from, to) => {
			chunks[Math.floor(to / 6)] = (chunks[Math.floor(to / 6)]! << 1) | halves[from - 1]!;
		});
		subkeys.push(chunks);
	}

	return subkeys;
}

function permute64(high: number, low: number, table: number[]): [number, number] {
	let outHigh = 0;
	let outLow = 0;

	for (let index = 0; index < 64; index += 1) {
		const from = table[index]! - 1;
		const bit = from < 32 ? (high >>> (31 - from)) & 1 : (low >>> (63 - from)) & 1;
		if (!bit) continue;
		if (index < 32) outHigh |= 1 << (31 - index);
		else outLow |= 1 << (63 - index);
	}

	return [outHigh >>> 0, outLow >>> 0];
}

const FP = IP.map((_, index) => IP.indexOf(index + 1) + 1);

function crypt(block: Uint8Array, offset: number, out: Uint8Array, subkeys: Uint8Array[], decrypt: boolean): void {
	const view = new DataView(block.buffer, block.byteOffset + offset, 8);
	let [left, right] = permute64(view.getUint32(0), view.getUint32(4), IP);

	for (let round = 0; round < 16; round += 1) {
		const subkey = subkeys[decrypt ? 15 - round : round]!;
		let mixed = 0;

		for (let box = 0; box < 8; box += 1) {
			let chunk = 0;
			for (let index = 0; index < 6; index += 1) chunk = (chunk << 1) | ((right >>> (32 - EXPANSION[box * 6 + index]!)) & 1);
			mixed |= SP[box]![chunk ^ subkey[box]!]!;
		}

		const next = (left ^ mixed) >>> 0;
		left = right;
		right = next;
	}

	const [high, low] = permute64(right, left, FP);
	const target = new DataView(out.buffer, out.byteOffset + offset, 8);
	target.setUint32(0, high);
	target.setUint32(4, low);
}

export function tripleDesCbcDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Bytes {
	if ((key.length !== 24 && key.length !== 16) || iv.length !== 8 || data.length === 0 || data.length % 8 !== 0) fail("The data could not be decrypted");
	const first = schedule(key.subarray(0, 8));
	const second = schedule(key.subarray(8, 16));
	const third = key.length === 24 ? schedule(key.subarray(16, 24)) : first;
	const out = new Uint8Array(data.length);
	const scratch = new Uint8Array(8);

	for (let offset = 0; offset < data.length; offset += 8) {
		crypt(data, offset, out, third, true);
		scratch.set(out.subarray(offset, offset + 8));
		crypt(scratch, 0, scratch, second, false);
		crypt(scratch, 0, scratch, first, true);

		for (let index = 0; index < 8; index += 1) {
			out[offset + index] = scratch[index]! ^ (offset === 0 ? iv[index]! : data[offset - 8 + index]!);
		}
	}

	return unpad(out, 8);
}

export function unpad(data: Bytes, block: number): Bytes {
	const count = data[data.length - 1] ?? 0;
	if (count < 1 || count > block || count > data.length) fail("The data could not be decrypted");
	for (let index = data.length - count; index < data.length; index += 1) if (data[index] !== count) fail("The data could not be decrypted");
	return data.subarray(0, data.length - count);
}
