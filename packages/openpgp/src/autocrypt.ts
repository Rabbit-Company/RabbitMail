import { concat, encoder, toBase64 } from "./bytes.ts";
import { encryptionKeys, type PgpKey } from "./keys.ts";
import { packet, Tag } from "./packets.ts";
import { canSign } from "./public-key.ts";
import type { Signature } from "./signature.ts";

export const AUTOCRYPT_MAX_HEADER_BYTES = 10 * 1024;

const ADDRESS = /^[^\s@<>";,]{1,64}@[a-z0-9.-]{1,253}$/u;

export interface AutocryptKey {
	keydata: Uint8Array<ArrayBuffer>;
	expires: number | undefined;
}

export interface AutocryptHeaderOptions {
	preferEncrypt?: boolean;
}

function newest(signatures: Signature[]): Signature | undefined {
	return [...signatures].sort((left, right) => right.created - left.created)[0];
}

function earliest(...values: Array<number | undefined>): number | undefined {
	const known = values.filter((value): value is number => value !== undefined);
	return known.length > 0 ? Math.min(...known) : undefined;
}

export function autocryptKey(key: PgpKey, email: string, now = Math.floor(Date.now() / 1000)): AutocryptKey | null {
	const address = email.trim().toLowerCase();

	if (key.revoked || (key.expires !== undefined && key.expires <= now)) return null;
	if (!canSign(key.primary.algorithm) || (key.flags !== undefined && (key.flags & 0x02) === 0)) return null;

	const users = key.userIds.filter((user) => user.valid && !user.revoked && user.selfSignature && user.email === address);
	const user = users.find((candidate) => candidate.primary) ?? users.sort((left, right) => right.selfSignature!.created - left.selfSignature!.created)[0];
	const encryption = encryptionKeys(key, now)[0];
	const subkey = key.subkeys.find((candidate) => candidate.key === encryption && candidate.binding);

	if (!user || !subkey) return null;

	const direct = key.primary.version === 6 ? newest(key.directSignatures) : undefined;

	if (key.primary.version === 6 && !direct) return null;

	const keydata = concat(
		packet(Tag.PublicKey, key.primary.publicBody),
		...(direct ? [packet(Tag.Signature, direct.encoded)] : []),
		packet(Tag.UserId, encoder.encode(user.text)),
		packet(Tag.Signature, user.selfSignature!.encoded),
		packet(Tag.PublicSubkey, subkey.key.publicBody),
		packet(Tag.Signature, subkey.binding!.encoded),
	);
	return { keydata, expires: earliest(key.expires, subkey.expires) };
}

export function autocryptHeader(email: string, keydata: Uint8Array, options: AutocryptHeaderOptions = {}): string | null {
	const address = email.trim().toLowerCase();

	if (!ADDRESS.test(address) || keydata.length === 0) return null;

	const encoded = toBase64(keydata);
	const lines = encoded.match(/.{1,76}/gu) ?? [];
	const value = `addr=${address};${options.preferEncrypt ? " prefer-encrypt=mutual;" : ""} keydata=\r\n ${lines.join("\r\n ")}`;
	return `Autocrypt: ${value}`.length <= AUTOCRYPT_MAX_HEADER_BYTES ? value : null;
}
