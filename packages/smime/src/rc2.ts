import { fromBase64, fail, type Bytes } from "./der.ts";
import { unpad } from "./des.ts";

const PI = fromBase64(
	"2Xj5xBndte0o6f15SqDYncZ+N4MrdlOOYkxkiESL+6IXmln1h7NPE2FFbY0JgX0yvY9A64a3ewvwlSEiXGtOglTWZZPOYLIcc1bAFKeM8dwSdcofO77k0UI91DCjPLYmb78O2kZpB1cn8h2bvJRDA/gRx/aQ7z7nBsPVL8hmHtcI6OregFLu94Sqcqw1TWoqlhrScVoVSXRLn9BeBBik7MLgQW4PUcvMJJGvUKH0cDmZfDqFI7i0evwCNlslVZcxLV36mOOKkq4F3ykQZ2y6ydMA5s/hnqgsYxYBP1jiiakNODQbqzP/sLtIDF+5sc0uxfPbR+WlnHcKpiBo/n/BrQ==",
);

function expand(key: Uint8Array, bits: number): Uint16Array {
	if (key.length < 1 || key.length > 128) fail("The data could not be decrypted");
	const buffer = new Uint8Array(128);
	buffer.set(key);
	const effective = Math.ceil(bits / 8);
	const mask = 255 >> (8 * effective - bits);
	for (let index = key.length; index < 128; index += 1) buffer[index] = PI[(buffer[index - 1]! + buffer[index - key.length]!) & 255]!;
	buffer[128 - effective] = PI[buffer[128 - effective]! & mask]!;
	for (let index = 127 - effective; index >= 0; index -= 1) buffer[index] = PI[buffer[index + 1]! ^ buffer[index + effective]!]!;
	const words = new Uint16Array(64);
	for (let index = 0; index < 64; index += 1) words[index] = buffer[index * 2]! | (buffer[index * 2 + 1]! << 8);
	return words;
}

const ROTATE = [1, 2, 3, 5];

export function rc2CbcDecrypt(key: Uint8Array, bits: number, iv: Uint8Array, data: Uint8Array): Bytes {
	if (iv.length !== 8 || data.length === 0 || data.length % 8 !== 0) fail("The data could not be decrypted");
	const words = expand(key, bits);
	const out = new Uint8Array(data.length);
	const state = new Uint16Array(4);

	for (let offset = 0; offset < data.length; offset += 8) {
		for (let index = 0; index < 4; index += 1) state[index] = data[offset + index * 2]! | (data[offset + index * 2 + 1]! << 8);
		let position = 63;

		const mix = () => {
			for (let index = 3; index >= 0; index -= 1) {
				const rotated = ((state[index]! >>> ROTATE[index]!) | (state[index]! << (16 - ROTATE[index]!))) & 0xffff;
				const previous = state[(index + 3) & 3]!;
				state[index] = rotated - words[position]! - (previous & state[(index + 2) & 3]!) - (~previous & state[(index + 1) & 3]!);
				position -= 1;
			}
		};

		const mash = () => {
			for (let index = 3; index >= 0; index -= 1) state[index] = state[index]! - words[state[(index + 3) & 3]! & 63]!;
		};

		for (let round = 0; round < 5; round += 1) mix();
		mash();
		for (let round = 0; round < 6; round += 1) mix();
		mash();
		for (let round = 0; round < 5; round += 1) mix();

		for (let index = 0; index < 4; index += 1) {
			out[offset + index * 2] = (state[index]! & 0xff) ^ (offset === 0 ? iv[index * 2]! : data[offset - 8 + index * 2]!);
			out[offset + index * 2 + 1] = (state[index]! >>> 8) ^ (offset === 0 ? iv[index * 2 + 1]! : data[offset - 8 + index * 2 + 1]!);
		}
	}

	return unpad(out, 8);
}
