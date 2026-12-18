const ROUND_CONSTANTS = [
	[0x00000001, 0x00000000],
	[0x00008082, 0x00000000],
	[0x0000808a, 0x80000000],
	[0x80008000, 0x80000000],
	[0x0000808b, 0x00000000],
	[0x80000001, 0x00000000],
	[0x80008081, 0x80000000],
	[0x00008009, 0x80000000],
	[0x0000008a, 0x00000000],
	[0x00000088, 0x00000000],
	[0x80008009, 0x00000000],
	[0x8000000a, 0x00000000],
	[0x8000808b, 0x00000000],
	[0x0000008b, 0x80000000],
	[0x00008089, 0x80000000],
	[0x00008003, 0x80000000],
	[0x00008002, 0x80000000],
	[0x00000080, 0x80000000],
	[0x0000800a, 0x00000000],
	[0x8000000a, 0x80000000],
	[0x80008081, 0x80000000],
	[0x00008080, 0x80000000],
	[0x80000001, 0x00000000],
	[0x80008008, 0x80000000],
] as const;

const ROTATIONS = [
	[0, 36, 3, 41, 18],
	[1, 44, 10, 45, 2],
	[62, 6, 43, 15, 61],
	[28, 55, 25, 21, 56],
	[27, 20, 39, 8, 14],
] as const;

function permute(state: Uint32Array): void {
	const cLow = new Uint32Array(5);
	const cHigh = new Uint32Array(5);
	const bLow = new Uint32Array(25);
	const bHigh = new Uint32Array(25);

	for (const [constantLow, constantHigh] of ROUND_CONSTANTS) {
		for (let x = 0; x < 5; x += 1) {
			cLow[x] = state[2 * x]! ^ state[2 * (x + 5)]! ^ state[2 * (x + 10)]! ^ state[2 * (x + 15)]! ^ state[2 * (x + 20)]!;
			cHigh[x] = state[2 * x + 1]! ^ state[2 * (x + 5) + 1]! ^ state[2 * (x + 10) + 1]! ^ state[2 * (x + 15) + 1]! ^ state[2 * (x + 20) + 1]!;
		}

		for (let x = 0; x < 5; x += 1) {
			const nextLow = cLow[(x + 1) % 5]!;
			const nextHigh = cHigh[(x + 1) % 5]!;
			const dLow = cLow[(x + 4) % 5]! ^ ((nextLow << 1) | (nextHigh >>> 31));
			const dHigh = cHigh[(x + 4) % 5]! ^ ((nextHigh << 1) | (nextLow >>> 31));

			for (let y = 0; y < 25; y += 5) {
				state[2 * (x + y)] = state[2 * (x + y)]! ^ dLow;
				state[2 * (x + y) + 1] = state[2 * (x + y) + 1]! ^ dHigh;
			}
		}

		for (let x = 0; x < 5; x += 1) {
			for (let y = 0; y < 5; y += 1) {
				const index = x + 5 * y;
				const target = y + 5 * ((2 * x + 3 * y) % 5);
				let low = state[2 * index]!;
				let high = state[2 * index + 1]!;
				let shift = ROTATIONS[x]![y]!;

				if (shift >= 32) {
					[low, high] = [high, low];
					shift -= 32;
				}

				if (shift > 0) {
					const rotatedLow = (low << shift) | (high >>> (32 - shift));
					const rotatedHigh = (high << shift) | (low >>> (32 - shift));
					low = rotatedLow;
					high = rotatedHigh;
				}

				bLow[target] = low;
				bHigh[target] = high;
			}
		}

		for (let y = 0; y < 25; y += 5) {
			for (let x = 0; x < 5; x += 1) {
				state[2 * (x + y)] = bLow[x + y]! ^ (~bLow[((x + 1) % 5) + y]! & bLow[((x + 2) % 5) + y]!);
				state[2 * (x + y) + 1] = bHigh[x + y]! ^ (~bHigh[((x + 1) % 5) + y]! & bHigh[((x + 2) % 5) + y]!);
			}
		}

		state[0] = state[0]! ^ constantLow;
		state[1] = state[1]! ^ constantHigh;
	}
}

function absorb(state: Uint32Array, block: Uint8Array, rate: number): void {
	for (let lane = 0; lane < rate / 8; lane += 1) {
		const offset = lane * 8;
		state[2 * lane] = state[2 * lane]! ^ (block[offset]! | (block[offset + 1]! << 8) | (block[offset + 2]! << 16) | (block[offset + 3]! << 24));
		state[2 * lane + 1] = state[2 * lane + 1]! ^ (block[offset + 4]! | (block[offset + 5]! << 8) | (block[offset + 6]! << 16) | (block[offset + 7]! << 24));
	}

	permute(state);
}

export function sha3(data: Uint8Array, outputBytes: 32 | 64): Uint8Array<ArrayBuffer> {
	const rate = 200 - 2 * outputBytes;
	const state = new Uint32Array(50);
	let offset = 0;

	for (; offset + rate <= data.length; offset += rate) {
		absorb(state, data.subarray(offset, offset + rate), rate);
	}

	const last = new Uint8Array(rate);
	last.set(data.subarray(offset));
	last[data.length - offset] = last[data.length - offset]! ^ 0x06;
	last[rate - 1] = last[rate - 1]! ^ 0x80;
	absorb(state, last, rate);

	const output = new Uint8Array(outputBytes);

	for (let index = 0; index < outputBytes; index += 1) {
		const word = state[index >>> 2]!;
		output[index] = (word >>> (8 * (index & 3))) & 0xff;
	}

	return output;
}
