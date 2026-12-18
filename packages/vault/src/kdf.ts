import Argon2id from "@rabbit-company/argon2id";
import type { PasswordKdfParameters } from "@rabbitmail/protocol";
import { decodeHex } from "./encoding.ts";

export async function derivePasswordKey(password: string, parameters: PasswordKdfParameters): Promise<Uint8Array> {
	if (parameters.algorithm !== "Argon2id" || parameters.outputLength !== 32) {
		throw new TypeError("Unsupported password derivation parameters");
	}

	const hash = await Argon2id.hash(
		password,
		parameters.salt,
		parameters.parallelism,
		parameters.memoryExponent,
		parameters.iterations,
		parameters.outputLength,
	);

	return decodeHex(hash);
}
