import { concat, fail, fromHex } from "./bytes.ts";
import { sha3 } from "./sha3.ts";

export const Hash = {
	SHA1: 2,
	SHA256: 8,
	SHA384: 9,
	SHA512: 10,
	SHA3_256: 12,
	SHA3_512: 14,
} as const;

const SUBTLE: Record<number, string> = {
	[Hash.SHA1]: "SHA-1",
	[Hash.SHA256]: "SHA-256",
	[Hash.SHA384]: "SHA-384",
	[Hash.SHA512]: "SHA-512",
};

const LENGTHS: Record<number, number> = {
	[Hash.SHA1]: 20,
	[Hash.SHA256]: 32,
	[Hash.SHA384]: 48,
	[Hash.SHA512]: 64,
	[Hash.SHA3_256]: 32,
	[Hash.SHA3_512]: 64,
};

const SALT_LENGTHS: Record<number, number> = {
	[Hash.SHA256]: 16,
	[Hash.SHA384]: 24,
	[Hash.SHA512]: 32,
	[Hash.SHA3_256]: 16,
	[Hash.SHA3_512]: 32,
};

const DIGEST_INFO: Record<number, string> = {
	[Hash.SHA1]: "3021300906052b0e03021a05000414",
	[Hash.SHA256]: "3031300d060960864801650304020105000420",
	[Hash.SHA384]: "3041300d060960864801650304020205000430",
	[Hash.SHA512]: "3051300d060960864801650304020305000440",
};

export function supportedHash(id: number): boolean {
	return id in LENGTHS;
}

export function hashLength(id: number): number {
	return LENGTHS[id] ?? fail(`Hash algorithm ${id} is not supported`);
}

export function saltLength(id: number): number {
	return SALT_LENGTHS[id] ?? fail(`Hash algorithm ${id} cannot be used in a version 6 signature`);
}

export function subtleHash(id: number): string {
	return SUBTLE[id] ?? fail(`Hash algorithm ${id} is not available here`);
}

export function digestInfo(id: number): Uint8Array<ArrayBuffer> {
	return fromHex(DIGEST_INFO[id] ?? fail(`Hash algorithm ${id} cannot be used with RSA here`));
}

export async function digest(id: number, ...parts: Uint8Array[]): Promise<Uint8Array<ArrayBuffer>> {
	const data = concat(...parts);

	if (id === Hash.SHA3_256) return sha3(data, 32);
	if (id === Hash.SHA3_512) return sha3(data, 64);
	return new Uint8Array(await crypto.subtle.digest(subtleHash(id), data));
}
