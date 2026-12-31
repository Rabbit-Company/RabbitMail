import { t } from "./i18n.ts";
import { wkdHash } from "@rabbitmail/openpgp";
import { invoke } from "@tauri-apps/api/core";
import { fromBase64, LocalCache } from "./local-mail.ts";
import type { KeyStore, KeyStoreKind } from "./openpgp.ts";

const NAMES: Record<KeyStoreKind, string> = { private: "openpgp-private-keys", contacts: "openpgp-contact-keys" };
const ADDRESS = /^([^\s@<>"]{1,64})@([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/u;
const stores = new Map<string, Promise<{ cache: LocalCache; store: KeyStore }>>();

export async function lookupWkd(email: string): Promise<{ key: Uint8Array | null; source: "wkd" | null }> {
	const match = ADDRESS.exec(email.trim().toLowerCase());

	if (!match) {
		return { key: null, source: null };
	}

	const found = await invoke<string | null>("local_openpgp_lookup", { domain: match[2], hash: await wkdHash(match[1]!), local: match[1] });
	return found ? { key: fromBase64(found), source: "wkd" } : { key: null, source: null };
}

async function open(id: string): Promise<{ cache: LocalCache; store: KeyStore }> {
	const cache = await LocalCache.open(id);

	if (!cache) {
		throw new Error(t("OpenPGP keys cannot be kept on this device, because its secure storage is not available"));
	}

	return {
		cache,
		store: {
			id: `local:${id}`,
			passphrase: false,
			read: (kind) => cache.read(NAMES[kind]),
			write: (kind, value) => cache.write(NAMES[kind], value),
			lookup: lookupWkd,
		},
	};
}

export async function localKeyStore(id: string): Promise<KeyStore> {
	let known = stores.get(id);

	if (!known) {
		known = open(id);
		stores.set(id, known);
		known.catch(() => stores.delete(id));
	}

	return (await known).store;
}

export async function closeLocalKeyStore(id: string): Promise<void> {
	const known = stores.get(id);
	stores.delete(id);
	(await known?.catch(() => undefined))?.cache.close();
}
