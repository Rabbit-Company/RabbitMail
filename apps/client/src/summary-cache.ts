import { t } from "./i18n.ts";
import { validMailSummary, type MailSummary } from "@rabbitmail/protocol";

const STORE = "summaries";

interface StoredEntry {
	iv: Uint8Array<ArrayBuffer>;
	data: ArrayBuffer;
}

function databaseName(accountId: string): string {
	return `rabbitmail-summaries-${accountId}`;
}

function completed(request: IDBRequest): Promise<void> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve();
		request.onerror = () => reject(request.error);
	});
}

function finished(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onerror = () => reject(transaction.error);
		transaction.onabort = () => reject(transaction.error);
	});
}

export class SummaryCache {
	readonly #database: IDBDatabase;
	readonly #key: CryptoKey;
	readonly keyId: string;

	private constructor(database: IDBDatabase, key: CryptoKey, keyId: string) {
		this.#database = database;
		this.#key = key;
		this.keyId = keyId;
	}

	static async open(accountId: string, keyId: string, key: CryptoKey): Promise<SummaryCache | undefined> {
		if (typeof indexedDB === "undefined") {
			return undefined;
		}

		try {
			const database = await new Promise<IDBDatabase>((resolve, reject) => {
				const request = indexedDB.open(databaseName(accountId), 1);
				request.onupgradeneeded = () => request.result.createObjectStore(STORE);
				request.onsuccess = () => resolve(request.result);
				request.onerror = () => reject(request.error);
				request.onblocked = () => reject(new Error(t("Summary cache is blocked")));
			});
			return new SummaryCache(database, key, keyId);
		} catch {
			return undefined;
		}
	}

	static async destroy(accountId: string): Promise<void> {
		if (typeof indexedDB === "undefined") {
			return;
		}

		await completed(indexedDB.deleteDatabase(databaseName(accountId))).catch(() => undefined);
	}

	close(): void {
		this.#database.close();
	}

	#aad(id: string): Uint8Array<ArrayBuffer> {
		return new TextEncoder().encode(`${this.keyId}:${id}`);
	}

	async getMany(ids: string[]): Promise<Map<string, MailSummary>> {
		const found = new Map<string, MailSummary>();

		if (ids.length === 0) {
			return found;
		}

		const transaction = this.#database.transaction(STORE, "readonly");
		const store = transaction.objectStore(STORE);
		const entries = await Promise.all(
			ids.map(
				(id) =>
					new Promise<[string, StoredEntry | undefined]>((resolve) => {
						const request = store.get(id);
						request.onsuccess = () => resolve([id, request.result as StoredEntry | undefined]);
						request.onerror = () => resolve([id, undefined]);
					}),
			),
		);

		await Promise.all(
			entries.map(async ([id, entry]) => {
				if (!entry) {
					return;
				}

				try {
					const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: entry.iv, additionalData: this.#aad(id) }, this.#key, entry.data);
					const summary: unknown = JSON.parse(new TextDecoder().decode(plain));

					if (validMailSummary(summary)) {
						found.set(id, summary);
					}
				} catch {
					return;
				}
			}),
		);

		return found;
	}

	async putMany(entries: Array<[string, MailSummary]>): Promise<void> {
		if (entries.length === 0) {
			return;
		}

		const encrypted = await Promise.all(
			entries.map(async ([id, summary]): Promise<[string, StoredEntry]> => {
				const iv = crypto.getRandomValues(new Uint8Array(12));
				const data = await crypto.subtle.encrypt(
					{ name: "AES-GCM", iv, additionalData: this.#aad(id) },
					this.#key,
					new TextEncoder().encode(JSON.stringify(summary)),
				);
				return [id, { iv, data }];
			}),
		);
		const transaction = this.#database.transaction(STORE, "readwrite");
		const store = transaction.objectStore(STORE);

		for (const [id, entry] of encrypted) {
			store.put(entry, id);
		}

		await finished(transaction).catch(() => undefined);
	}

	async delete(ids: string[]): Promise<void> {
		if (ids.length === 0) {
			return;
		}

		const transaction = this.#database.transaction(STORE, "readwrite");
		const store = transaction.objectStore(STORE);

		for (const id of ids) {
			store.delete(id);
		}

		await finished(transaction).catch(() => undefined);
	}
}
