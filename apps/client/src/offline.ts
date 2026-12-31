import { t } from "./i18n.ts";
import type { OfflineSource, ServerAccount } from "./api.ts";
import { forgetOfflineDeviceKey, nativeApp, offlineDeviceKey, rememberOfflineDeviceKey } from "./native.ts";

export const OFFLINE_MESSAGE_CHOICES = [0, 200, 1000, 5000] as const;
export const DEFAULT_OFFLINE_MESSAGES = 1000;
export const OFFLINE_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;
const STALE_AFTER_MS = 60 * 24 * 60 * 60 * 1000;
const TOUCH_AFTER_MS = 60 * 60 * 1000;
const OBJECT_PATH = /^\/api\/v1\/vault\/objects\/[^/?]+$/u;
const QUEUE_PREFIX = "queue:";

export interface OfflineAccount {
	account: ServerAccount;
	vaultKey?: string;
}

interface Sealed {
	iv: Uint8Array<ArrayBuffer>;
	data: ArrayBuffer;
}

interface IndexEntry {
	size: number;
	at: number;
	object: boolean;
}

function databaseName(accountId: string): string {
	return `rabbitmail-offline-${accountId}`;
}

function done<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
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

async function openDatabase(accountId: string): Promise<IDBDatabase | undefined> {
	if (typeof indexedDB === "undefined") {
		return undefined;
	}

	try {
		const opening = indexedDB.open(databaseName(accountId), 1);
		opening.onupgradeneeded = () => {
			for (const name of ["device", "account", "index", "responses"]) {
				opening.result.createObjectStore(name);
			}
		};
		return await done(opening);
	} catch {
		return undefined;
	}
}

function preference(name: string, accountId: string): string | null {
	try {
		return localStorage.getItem(`rabbitmail.${name}.${accountId}`);
	} catch {
		return null;
	}
}

function setPreference(name: string, accountId: string, value: string): void {
	try {
		localStorage.setItem(`rabbitmail.${name}.${accountId}`, value);
	} catch {
		return;
	}
}

export function offlineKept(accountId: string): boolean {
	const stored = preference("offline", accountId);
	return stored === null ? nativeApp : stored === "on";
}

export function keepOffline(accountId: string, kept: boolean): void {
	setPreference("offline", accountId, kept ? "on" : "off");
}

export function offlineMessages(accountId: string): number {
	const stored = Number(preference("offlineMessages", accountId) ?? Number.NaN);
	return (OFFLINE_MESSAGE_CHOICES as readonly number[]).includes(stored) ? stored : DEFAULT_OFFLINE_MESSAGES;
}

export function setOfflineMessages(accountId: string, count: number): void {
	if ((OFFLINE_MESSAGE_CHOICES as readonly number[]).includes(count)) {
		setPreference("offlineMessages", accountId, String(count));
	}
}

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
	const binary = atob(text.replace(/-/gu, "+").replace(/_/gu, "/"));
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function deviceKey(database: IDBDatabase, serverUrl: string, slot: string, create: boolean): Promise<CryptoKey | undefined> {
	if (nativeApp) {
		let stored = await offlineDeviceKey(serverUrl, slot);

		if (!stored && create) {
			const fresh = base64Url(crypto.getRandomValues(new Uint8Array(32)));
			stored = (await rememberOfflineDeviceKey(serverUrl, fresh, slot)) ? fresh : null;
		}

		if (!stored) {
			return undefined;
		}

		const raw = fromBase64Url(stored);

		try {
			return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
		} finally {
			raw.fill(0);
		}
	}

	const known = (await done(database.transaction("device", "readonly").objectStore("device").get("key"))) as CryptoKey | undefined;

	if (known || !create) {
		return known;
	}

	const fresh = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
	const transaction = database.transaction("device", "readwrite");
	transaction.objectStore("device").put(fresh, "key");
	await finished(transaction);
	return fresh;
}

function accountAad(accountId: string): Uint8Array<ArrayBuffer> {
	return new TextEncoder().encode(`rabbitmail offline account ${accountId}`);
}

export async function saveOfflineAccount(serverUrl: string, slot: string, value: OfflineAccount): Promise<boolean> {
	const database = await openDatabase(value.account.id);

	if (!database) {
		return false;
	}

	try {
		const key = await deviceKey(database, serverUrl, slot, true);

		if (!key) {
			return false;
		}

		const iv = crypto.getRandomValues(new Uint8Array(12));
		const plain = new TextEncoder().encode(JSON.stringify(value));
		const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: accountAad(value.account.id) }, key, plain);
		plain.fill(0);
		const transaction = database.transaction("account", "readwrite");
		transaction.objectStore("account").put({ iv, data } satisfies Sealed, "account");
		await finished(transaction);
		return true;
	} catch {
		return false;
	} finally {
		database.close();
	}
}

export async function loadOfflineAccount(serverUrl: string, slot: string, accountId: string): Promise<OfflineAccount | null> {
	if (!accountId || !offlineKept(accountId)) {
		return null;
	}

	const database = await openDatabase(accountId);

	if (!database) {
		return null;
	}

	try {
		const sealed = (await done(database.transaction("account", "readonly").objectStore("account").get("account"))) as Sealed | undefined;
		const key = sealed ? await deviceKey(database, serverUrl, slot, false) : undefined;

		if (!sealed || !key) {
			return null;
		}

		const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.iv, additionalData: accountAad(accountId) }, key, sealed.data);
		const value = JSON.parse(new TextDecoder().decode(plain)) as Partial<OfflineAccount> | null;
		const account = value?.account;

		if (!account || account.id !== accountId || typeof account.email !== "string" || typeof account.vaultRegistration !== "object") {
			return null;
		}

		return { account, ...(typeof value.vaultKey === "string" && { vaultKey: value.vaultKey }) };
	} catch {
		return null;
	} finally {
		database.close();
	}
}

export async function destroyOfflineCopy(serverUrl: string, slot: string, accountId: string): Promise<void> {
	if (preference("offline", accountId) === "on") {
		try {
			localStorage.removeItem(`rabbitmail.offline.${accountId}`);
		} catch {
			return;
		}
	}

	if (typeof indexedDB !== "undefined") {
		await done(indexedDB.deleteDatabase(databaseName(accountId))).catch(() => undefined);
	}

	await forgetOfflineDeviceKey(serverUrl, slot);
}

const SHELL = "rabbitmail-shell";
const SHELL_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:js|css|wasm|svg|png|woff2?|webmanifest)$/u;

export async function keepShell(): Promise<void> {
	if (nativeApp || typeof caches === "undefined" || typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
		return;
	}

	try {
		await navigator.serviceWorker.register("sw.js");
		const base = new URL("./", location.href).href;
		const list = new URL("shell.json", base).href;
		const listed = await fetch(list, { cache: "no-cache" });
		const text = listed.ok ? await listed.text() : "";
		const files: unknown = text ? JSON.parse(text) : null;

		if (!Array.isArray(files) || !files.every((name): name is string => typeof name === "string" && SHELL_FILE.test(name))) {
			return;
		}

		const cache = await caches.open(SHELL);
		const known = await cache.match(list);

		if (known && (await known.text()) === text) {
			return;
		}

		const wanted = new Set([base, ...files.map((name) => new URL(name, base).href)]);
		await Promise.all(
			[...wanted].map(async (url) => {
				const response = await fetch(url, { cache: "no-cache" });

				if (!response.ok) {
					throw new Error(t("A file of the app could not be kept"));
				}

				await cache.put(url, response);
			}),
		);

		for (const request of await cache.keys()) {
			if (!wanted.has(request.url)) {
				await cache.delete(request);
			}
		}

		await cache.put(list, new Response(text, { headers: { "Content-Type": "application/json" } }));
	} catch {
		return;
	}
}

export async function dropShell(): Promise<void> {
	if (typeof caches !== "undefined") {
		await caches.delete(SHELL).catch(() => false);
	}
}

export class OfflineCopy implements OfflineSource {
	readonly serverUrl: string;
	readonly slot: string;
	readonly accountId: string;
	readonly keyId: string;
	readonly #database: IDBDatabase;
	readonly #key: CryptoKey;
	readonly #secret: Uint8Array<ArrayBuffer>;
	readonly #index: Map<string, IndexEntry>;
	readonly #names = new Map<string, string>();
	#bytes: number;
	#closed = false;

	private constructor(
		source: { serverUrl: string; slot: string; accountId: string; keyId: string },
		database: IDBDatabase,
		key: CryptoKey,
		secret: Uint8Array<ArrayBuffer>,
		index: Map<string, IndexEntry>,
	) {
		this.serverUrl = source.serverUrl;
		this.slot = source.slot;
		this.accountId = source.accountId;
		this.keyId = source.keyId;
		this.#database = database;
		this.#key = key;
		this.#secret = secret;
		this.#index = index;
		this.#bytes = [...index.values()].reduce((total, entry) => total + entry.size, 0);
	}

	static async open(
		source: { serverUrl: string; slot: string; accountId: string; keyId: string },
		key: CryptoKey,
		nameKey: CryptoKey,
	): Promise<OfflineCopy | undefined> {
		const database = await openDatabase(source.accountId);

		if (!database) {
			return undefined;
		}

		try {
			const secret = new Uint8Array(
				await crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, nameKey, new TextEncoder().encode(`rabbitmail offline names ${source.keyId}`)),
			);
			const sealedWith = await done(database.transaction("account", "readonly").objectStore("account").get("vault"));

			if (sealedWith !== source.keyId) {
				const reset = database.transaction(["account", "responses", "index"], "readwrite");
				reset.objectStore("responses").clear();
				reset.objectStore("index").clear();
				reset.objectStore("account").put(source.keyId, "vault");
				await finished(reset);
			}

			const store = database.transaction("index", "readonly").objectStore("index");
			const [names, entries] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
			const index = new Map<string, IndexEntry>();
			names.forEach((name, position) => {
				const entry = entries[position] as Partial<IndexEntry> | undefined;

				if (typeof name === "string" && entry && Number.isFinite(entry.size) && Number.isFinite(entry.at)) {
					index.set(name, { size: entry.size!, at: entry.at!, object: entry.object === true });
				}
			});
			const copy = new OfflineCopy(source, database, key, secret, index);
			await copy.#dropStale();
			return copy;
		} catch {
			database.close();
			return undefined;
		}
	}

	close(): void {
		this.#closed = true;
		this.#secret.fill(0);
		this.#database.close();
	}

	async #name(path: string): Promise<string> {
		const known = this.#names.get(path);

		if (known) {
			return known;
		}

		const text = new TextEncoder().encode(path);
		const input = new Uint8Array(this.#secret.length + text.length);
		input.set(this.#secret);
		input.set(text, this.#secret.length);
		const name = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", input)));
		input.fill(0);

		if (this.#names.size > 20_000) {
			this.#names.clear();
		}

		this.#names.set(path, name);
		return name;
	}

	async has(path: string): Promise<boolean> {
		return !this.#closed && this.#index.has(await this.#name(path));
	}

	async get(path: string): Promise<unknown> {
		if (this.#closed) {
			return undefined;
		}

		try {
			const name = await this.#name(path);
			const entry = this.#index.get(name);

			if (!entry) {
				return undefined;
			}

			const sealed = (await done(this.#database.transaction("responses", "readonly").objectStore("responses").get(name))) as Sealed | undefined;

			if (!sealed) {
				return undefined;
			}

			const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.iv, additionalData: new TextEncoder().encode(name) }, this.#key, sealed.data);

			if (Date.now() - entry.at > TOUCH_AFTER_MS) {
				entry.at = Date.now();
				void this.#writeIndex(name, entry);
			}

			return JSON.parse(new TextDecoder().decode(plain));
		} catch {
			return undefined;
		}
	}

	async put(path: string, text: string): Promise<void> {
		if (this.#closed) {
			return;
		}

		try {
			const name = await this.#name(path);
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const data = await crypto.subtle.encrypt(
				{ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(name) },
				this.#key,
				new TextEncoder().encode(text),
			);
			const entry: IndexEntry = { size: data.byteLength, at: Date.now(), object: OBJECT_PATH.test(path) };

			if (this.#bytes - (this.#index.get(name)?.size ?? 0) + entry.size > OFFLINE_BUDGET_BYTES) {
				await this.#evictTo(OFFLINE_BUDGET_BYTES * 0.9 - entry.size);
			}

			await this.#store(name, { iv, data }, entry).catch(async () => {
				await this.#evictTo(this.#bytes * 0.8 - entry.size);
				await this.#store(name, { iv, data }, entry);
			});
		} catch {
			return;
		}
	}

	async #store(name: string, sealed: Sealed, entry: IndexEntry): Promise<void> {
		const transaction = this.#database.transaction(["responses", "index"], "readwrite");
		transaction.objectStore("responses").put(sealed, name);
		transaction.objectStore("index").put(entry, name);
		await finished(transaction);
		this.#bytes += entry.size - (this.#index.get(name)?.size ?? 0);
		this.#index.set(name, entry);
	}

	async #writeIndex(name: string, entry: IndexEntry): Promise<void> {
		try {
			const transaction = this.#database.transaction("index", "readwrite");
			transaction.objectStore("index").put(entry, name);
			await finished(transaction);
		} catch {
			return;
		}
	}

	async #drop(names: string[]): Promise<void> {
		if (names.length === 0) {
			return;
		}

		const transaction = this.#database.transaction(["responses", "index"], "readwrite");

		for (const name of names) {
			transaction.objectStore("responses").delete(name);
			transaction.objectStore("index").delete(name);
		}

		await finished(transaction).catch(() => undefined);

		for (const name of names) {
			this.#bytes -= this.#index.get(name)?.size ?? 0;
			this.#index.delete(name);
		}
	}

	async #evictTo(target: number): Promise<void> {
		const oldest = [...this.#index.entries()].sort((left, right) => left[1].at - right[1].at);
		const names: string[] = [];
		let remaining = this.#bytes;

		for (const [name, entry] of oldest) {
			if (remaining <= Math.max(0, target)) break;
			names.push(name);
			remaining -= entry.size;
		}

		await this.#drop(names);
	}

	async #dropStale(): Promise<void> {
		const limit = Date.now() - STALE_AFTER_MS;
		await this.#drop([...this.#index.entries()].filter(([, entry]) => !entry.object && entry.at < limit).map(([name]) => name));
	}

	async #sealedQueue(name: string, text: string): Promise<Sealed> {
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const data = await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(name) },
			this.#key,
			new TextEncoder().encode(text),
		);
		return { iv, data };
	}

	async queued(): Promise<unknown[]> {
		if (this.#closed) {
			return [];
		}

		const store = this.#database.transaction("account", "readonly").objectStore("account");
		const [names, entries] = await Promise.all([done(store.getAllKeys()), done(store.getAll())]);
		const changes: unknown[] = [];
		const broken: string[] = [];

		for (const [position, name] of names.entries()) {
			if (typeof name !== "string" || !name.startsWith(QUEUE_PREFIX)) {
				continue;
			}

			try {
				const sealed = entries[position] as Sealed;
				const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.iv, additionalData: new TextEncoder().encode(name) }, this.#key, sealed.data);
				changes.push(JSON.parse(new TextDecoder().decode(plain)));
			} catch {
				broken.push(name);
			}
		}

		if (broken.length > 0) {
			const transaction = this.#database.transaction("account", "readwrite");
			broken.forEach((name) => transaction.objectStore("account").delete(name));
			await finished(transaction).catch(() => undefined);
		}

		return changes;
	}

	async queue(id: string, text: string): Promise<void> {
		if (this.#closed) {
			throw new Error(t("The change could not be kept on this device"));
		}

		const name = `${QUEUE_PREFIX}${id}`;
		const sealed = await this.#sealedQueue(name, text);
		const transaction = this.#database.transaction("account", "readwrite");
		transaction.objectStore("account").put(sealed, name);
		await finished(transaction);
	}

	async unqueue(id: string): Promise<void> {
		if (this.#closed) {
			return;
		}

		const transaction = this.#database.transaction("account", "readwrite");
		transaction.objectStore("account").delete(`${QUEUE_PREFIX}${id}`);
		await finished(transaction).catch(() => undefined);
	}

	async remove(path: string): Promise<void> {
		if (!this.#closed) {
			await this.#drop([await this.#name(path)]).catch(() => undefined);
		}
	}

	get bytes(): number {
		return this.#bytes;
	}
}
