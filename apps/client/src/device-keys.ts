import { t } from "./i18n.ts";
import type { DeviceKeys } from "./openpgp.ts";

const STORE = "keys";
const ENTRY = "private";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface StoredEntry {
	iv: Uint8Array<ArrayBuffer>;
	data: ArrayBuffer;
}

function databaseName(accountId: string): string {
	return `rabbitmail-openpgp-${accountId}`;
}

function open(accountId: string): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(databaseName(accountId), 1);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error(t("The key storage of this device could not be opened")));
		request.onblocked = () => reject(new Error(t("The key storage of this device is in use")));
	});
}

async function stored(accountId: string): Promise<StoredEntry | undefined> {
	const database = await open(accountId);

	try {
		return await new Promise<StoredEntry | undefined>((resolve, reject) => {
			const request = database.transaction(STORE, "readonly").objectStore(STORE).get(ENTRY);
			request.onsuccess = () => resolve(request.result as StoredEntry | undefined);
			request.onerror = () => reject(request.error ?? new Error(t("The keys on this device could not be read")));
		});
	} finally {
		database.close();
	}
}

async function store(accountId: string, entry: StoredEntry): Promise<void> {
	const database = await open(accountId);

	try {
		await new Promise<void>((resolve, reject) => {
			const transaction = database.transaction(STORE, "readwrite");
			transaction.objectStore(STORE).put(entry, ENTRY);
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => reject(transaction.error ?? new Error(t("The keys could not be saved on this device")));
			transaction.onabort = () => reject(transaction.error ?? new Error(t("The keys could not be saved on this device")));
		});
	} finally {
		database.close();
	}
}

function cipherKey(key: Uint8Array): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", Uint8Array.from(key), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function destroyDeviceKeys(accountId: string): Promise<void> {
	if (typeof indexedDB === "undefined") {
		return;
	}

	await new Promise<void>((resolve, reject) => {
		const request = indexedDB.deleteDatabase(databaseName(accountId));
		request.onsuccess = () => resolve();
		request.onerror = () => reject(request.error ?? new Error(t("The keys on this device could not be removed")));
	});
}

export async function deviceKeysExist(accountId: string): Promise<boolean> {
	if (typeof indexedDB === "undefined") {
		return false;
	}

	try {
		if (typeof indexedDB.databases === "function") {
			const known = await indexedDB.databases();

			if (!known.some((item) => item.name === databaseName(accountId))) {
				return false;
			}
		}

		return (await stored(accountId)) !== undefined;
	} catch {
		return false;
	}
}

export function deviceKeys(accountId: string): DeviceKeys | undefined {
	if (typeof indexedDB === "undefined") {
		return undefined;
	}

	const additionalData = encoder.encode(`rabbitmail openpgp device keys ${accountId}`);

	return {
		async read(key) {
			const entry = await stored(accountId);

			if (!entry) {
				return null;
			}

			let plaintext: Uint8Array;

			try {
				plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: entry.iv, additionalData }, await cipherKey(key), entry.data));
			} catch {
				return null;
			}

			try {
				return JSON.parse(decoder.decode(plaintext));
			} catch {
				return null;
			} finally {
				plaintext.fill(0);
			}
		},
		async write(key, value) {
			const plaintext = encoder.encode(JSON.stringify(value));

			try {
				const iv = crypto.getRandomValues(new Uint8Array(12));
				const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, await cipherKey(key), plaintext);
				await store(accountId, { iv, data });
			} finally {
				plaintext.fill(0);
			}

			void navigator.storage?.persist?.().catch(() => false);
		},
		clear: () => destroyDeviceKeys(accountId),
	};
}
