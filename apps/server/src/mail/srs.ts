import { createHmac, timingSafeEqual } from "node:crypto";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const HASH_LENGTH = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_DAYS = 21;
const SRS_LOCAL = /^srs[01][=+-]/iu;

function base32(bytes: Uint8Array, length: number): string {
	let output = "";
	let buffer = 0;
	let bits = 0;

	for (const byte of bytes) {
		buffer = (buffer << 8) | byte;
		bits += 8;

		while (bits >= 5 && output.length < length) {
			output += BASE32[(buffer >> (bits - 5)) & 31];
			bits -= 5;
		}

		if (output.length >= length) {
			break;
		}
	}

	return output;
}

function split(address: string): { local: string; domain: string } | null {
	const at = address.lastIndexOf("@");
	return at > 0 && at < address.length - 1 ? { local: address.slice(0, at), domain: address.slice(at + 1).toLowerCase() } : null;
}

export function isSrsAddress(address: string): boolean {
	return SRS_LOCAL.test(address);
}

export class SenderRewriter {
	readonly #key: Buffer;

	constructor(secret: Uint8Array) {
		this.#key = createHmac("sha256", Buffer.from(secret)).update("rabbitmail:srs:v1").digest();
	}

	#hash(...parts: string[]): string {
		return base32(createHmac("sha256", this.#key).update(parts.join("\0").toLowerCase()).digest(), HASH_LENGTH);
	}

	#valid(expected: string, given: string): boolean {
		const a = Buffer.from(expected);
		const b = Buffer.from(given.toLowerCase());
		return a.length === b.length && timingSafeEqual(a, b);
	}

	#today(now: Date): number {
		return Math.floor(now.valueOf() / DAY_MS) % 1024;
	}

	forward(sender: string, domain: string, now = new Date()): string | null {
		const parts = split(sender);
		const target = domain.toLowerCase();

		if (!parts || !target) {
			return null;
		}

		let local: string;
		const srs1 = /^srs1[=+-]([^=]+)=([^=]+)==(.+)$/iu.exec(parts.local);

		if (srs1) {
			const [, , first, rest] = srs1;
			local = `SRS1=${this.#hash(first!, `=${rest}`)}=${first}==${rest}`;
		} else if (/^srs0[=+-]/iu.test(parts.local)) {
			const rest = parts.local.slice(4);
			local = `SRS1=${this.#hash(parts.domain, rest)}=${parts.domain}=${rest}`;
		} else {
			const day = this.#today(now);
			const stamp = `${BASE32[day >> 5]}${BASE32[day & 31]}`;
			local = `SRS0=${this.#hash(stamp, parts.domain, parts.local)}=${stamp}=${parts.domain}=${parts.local}`;
		}

		const address = `${local}@${target}`;
		return local.length <= 64 && address.length <= 254 ? address : null;
	}

	reverse(address: string, now = new Date()): string | null {
		const parts = split(address);

		if (!parts) {
			return null;
		}

		const srs0 = /^srs0[=+-]([^=]+)=([^=]{2})=([^=]+)=(.+)$/iu.exec(parts.local);

		if (srs0) {
			const [, hash, stamp, domain, local] = srs0;
			const value = stamp!.toLowerCase();
			const day = BASE32.indexOf(value[0]!) * 32 + BASE32.indexOf(value[1]!);

			if (BASE32.indexOf(value[0]!) < 0 || BASE32.indexOf(value[1]!) < 0 || (this.#today(now) - day + 1024) % 1024 > MAX_AGE_DAYS) {
				return null;
			}

			return this.#valid(this.#hash(value, domain!, local!), hash!) ? `${local}@${domain!.toLowerCase()}` : null;
		}

		const srs1 = /^srs1[=+-]([^=]+)=([^=]+)==(.+)$/iu.exec(parts.local);

		if (srs1) {
			const [, hash, domain, rest] = srs1;
			return this.#valid(this.#hash(domain!, `=${rest}`), hash!) ? `SRS0=${rest}@${domain!.toLowerCase()}` : null;
		}

		return null;
	}
}
