import Argon2id from "@rabbit-company/argon2id";
import { concat, encoder, fail, fromHex, Reader, wipe } from "./bytes.ts";
import { digest, hashLength } from "./hash.ts";

export interface S2k {
	type: number;
	hash?: number;
	salt?: Uint8Array<ArrayBuffer>;
	count?: number;
	passes?: number;
	parallelism?: number;
	memoryExponent?: number;
	encoded: Uint8Array<ArrayBuffer>;
}

export function readS2k(reader: Reader): S2k {
	const start = reader.offset;
	const type = reader.byte();
	const result: S2k = { type, encoded: new Uint8Array() };

	switch (type) {
		case 0:
			result.hash = reader.byte();
			break;
		case 1:
			result.hash = reader.byte();
			result.salt = reader.take(8);
			break;
		case 3:
			result.hash = reader.byte();
			result.salt = reader.take(8);
			result.count = reader.byte();
			break;
		case 4:
			result.salt = reader.take(16);
			result.passes = reader.byte();
			result.parallelism = reader.byte();
			result.memoryExponent = reader.byte();
			break;
		case 101: {
			reader.byte();
			const marker = reader.take(3);
			if (marker[0] !== 0x47 || marker[1] !== 0x4e || marker[2] !== 0x55) fail("The secret key uses an unknown S2K extension");
			reader.byte();
			break;
		}
		default:
			fail(`S2K type ${type} is not supported`);
	}

	result.encoded = Uint8Array.from(reader.bytes.subarray(start, reader.offset));
	return result;
}

export async function deriveS2k(s2k: S2k, passphrase: string, length: number): Promise<Uint8Array<ArrayBuffer>> {
	const secret = encoder.encode(passphrase);

	try {
		if (s2k.type === 4) {
			if (s2k.salt!.some((byte) => byte >= 0x80)) {
				fail("This key is protected with an Argon2 salt that RabbitMail cannot use yet. Export it again without a passphrase or with another protection");
			}
			const hex = await Argon2id.hash(passphrase, new TextDecoder().decode(s2k.salt), s2k.parallelism, s2k.memoryExponent, s2k.passes, length);
			return fromHex(hex);
		}

		if (s2k.type === 101) fail("This secret key is stored on a smartcard or was exported without its secret part");
		const size = hashLength(s2k.hash!);
		const unit = s2k.type === 0 ? secret : concat(s2k.salt!, secret);
		const total = s2k.type === 3 ? Math.max((16 + (s2k.count! & 15)) << ((s2k.count! >> 4) + 6), unit.length) : unit.length;
		const output = new Uint8Array(Math.ceil(length / size) * size);

		for (let context = 0; context * size < length; context += 1) {
			const buffer = new Uint8Array(context + total);

			for (let offset = context; offset < buffer.length; offset += unit.length) {
				buffer.set(unit.subarray(0, Math.min(unit.length, buffer.length - offset)), offset);
			}

			output.set(await digest(s2k.hash!, buffer), context * size);
			buffer.fill(0);
		}

		const result = output.slice(0, length);
		output.fill(0);
		return result;
	} finally {
		wipe(secret);
	}
}
