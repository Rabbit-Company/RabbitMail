import { encoder } from "./bytes.ts";
import { digest, Hash } from "./hash.ts";

const ALPHABET = "ybndrfg8ejkmcpqxot1uwisza345h769";

function zBase32(bytes: Uint8Array): string {
	let result = "";
	let buffer = 0;
	let bits = 0;

	for (const byte of bytes) {
		buffer = (buffer << 8) | byte;
		bits += 8;

		while (bits >= 5) {
			result += ALPHABET[(buffer >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}

	if (bits > 0) result += ALPHABET[(buffer << (5 - bits)) & 31];
	return result;
}

export async function wkdHash(localPart: string): Promise<string> {
	return zBase32(await digest(Hash.SHA1, encoder.encode(localPart.toLowerCase())));
}
