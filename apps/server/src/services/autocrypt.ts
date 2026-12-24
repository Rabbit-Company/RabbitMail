import { autocryptHeader, autocryptKey, readKey } from "@rabbitmail/openpgp";
import type { PublishedOpenPgpKey } from "../database/openpgp-key-repository.ts";

export interface AutocryptKeySource {
	find(email: string): Promise<PublishedOpenPgpKey | null>;
}

export interface AutocryptHeaderSource {
	header(accountId: string, email: string, now?: Date): Promise<string | null>;
}

interface CachedHeader {
	fingerprint: string;
	updatedAt: string;
	value: string | null;
	expires: number | undefined;
}

const MAX_CACHED = 2000;

export async function autocryptFor(email: string, publicKey: Uint8Array, now = new Date()): Promise<{ value: string | null; expires: number | undefined }> {
	const key = await readKey(publicKey).catch(() => null);
	const minimal = key ? autocryptKey(key, email, Math.floor(now.valueOf() / 1000)) : null;
	return { value: minimal ? autocryptHeader(email, minimal.keydata) : null, expires: minimal?.expires };
}

export class AutocryptHeaders implements AutocryptHeaderSource {
	readonly #keys: AutocryptKeySource;
	readonly #cache = new Map<string, CachedHeader>();

	constructor(keys: AutocryptKeySource) {
		this.#keys = keys;
	}

	async header(accountId: string, email: string, now = new Date()): Promise<string | null> {
		const entry = await this.#keys.find(email);

		if (!entry || entry.accountId !== accountId) {
			return null;
		}

		let cached = this.#cache.get(entry.email);

		if (!cached || cached.fingerprint !== entry.fingerprint || cached.updatedAt !== entry.updatedAt) {
			cached = { fingerprint: entry.fingerprint, updatedAt: entry.updatedAt, ...(await autocryptFor(entry.email, entry.publicKey, now)) };

			if (this.#cache.size >= MAX_CACHED) {
				this.#cache.clear();
			}

			this.#cache.set(entry.email, cached);
		}

		return cached.expires !== undefined && cached.expires <= Math.floor(now.valueOf() / 1000) ? null : cached.value;
	}
}
