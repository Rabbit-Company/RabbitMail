import { t } from "./i18n.ts";
import { Channel, invoke } from "@tauri-apps/api/core";
import { previewText, summarizeMail, validMailSummary, type MailSummary, type StoredMailMessageMetadata } from "@rabbitmail/protocol";
import PostalMime from "postal-mime";
import { JmapBridge, type JmapStore, type JmapTransport } from "./local-jmap.ts";
import { JmapCalendars } from "./local-jmap-calendars.ts";
import { JmapContacts } from "./local-jmap-contacts.ts";

export type LocalSecurity = "tls" | "starttls";
export type LocalAuth = "password" | "oauth";
export type OAuthProvider = "google" | "microsoft";

export interface LocalServer {
	host: string;
	port: number;
	security: LocalSecurity;
	username: string;
	pinnedCertificate?: string;
}

export interface LocalJmap {
	url: string;
	username: string;
	token?: boolean;
	pinnedCertificate?: string;
}

export interface LocalAccount {
	id: string;
	email: string;
	displayName: string;
	imap: LocalServer;
	smtp: LocalServer;
	auth: LocalAuth;
	oauthProvider?: OAuthProvider;
	jmap?: LocalJmap;
}

export interface LocalCapabilities {
	idle: boolean;
	move: boolean;
	uidplus: boolean;
	condstore: boolean;
	specialUse: boolean;
}

export interface LocalEndpoint {
	host: string;
	port: number;
	security: LocalSecurity;
	username: string;
}

export interface LocalSuggestion {
	imap: LocalEndpoint;
	smtp: LocalEndpoint;
	source: "known" | "autoconfig" | "guess";
	oauth?: OAuthProvider;
	note?: string;
}

export interface LocalFolder {
	path: string;
	name: string;
	delimiter: string | null;
	special: string | null;
	selectable: boolean;
}

export interface LocalSendResult {
	accepted: string[];
	rejected: string[];
}

export type WatchEvent = { kind: "changed" } | { kind: "online"; idle: boolean } | { kind: "offline"; message: string };

export type FolderRole = "inbox" | "sent" | "drafts" | "archive" | "junk" | "trash" | "snoozed";

export interface FolderStatus {
	uidValidity: number;
	uidNext: number;
	exists: number;
	highestModseq: number | null;
}

export interface RemoteSummary {
	uid: number;
	flags: string[];
	size: number;
	internalDate: string | null;
	header: string;
	text: string;
	preview?: { text?: string; html?: string };
	attachments: Array<{ name: string; size: number }>;
}

export interface FlagState {
	uid: number;
	flags: string[];
	modseq: number | null;
}

export interface FolderCount {
	path: string;
	messages: number;
	unseen: number;
}

export interface LocalEntry {
	id: string;
	folder: string;
	path: string;
	uid: number;
	summary: MailSummary;
}

export interface UntrustedCertificate {
	part: "imap" | "smtp" | "jmap";
	fingerprint: string;
}

const UNTRUSTED = /^untrusted-certificate:(imap|smtp|jmap):([0-9a-f]{64})$/u;
const FIRST_WINDOW = 100;
const WINDOW_STEP = 200;
const MAX_WINDOW = 5000;
const SUMMARY_BATCH = 100;
const FLAG_BATCH = 500;
const POSTAL_OPTIONS = { attachmentEncoding: "arraybuffer", maxNestingDepth: 64, maxHeadersSize: 2 * 1024 * 1024, maxRfc822NestingDepth: 5 } as const;
const AUTO_SAVED_SENT = new Set(["smtp.gmail.com", "smtp-mail.outlook.com", "smtp.office365.com"]);
const HIDDEN_SPECIAL = new Set(["all", "flagged"]);

const ROLE_NAMES: Array<[FolderRole, RegExp]> = [
	["sent", /^(?:sent|sent items|sent mail|sent messages|gesendet|gesendete objekte|poslano|envoy[eé]s|enviados|inviata|posta inviata)$/iu],
	["drafts", /^(?:drafts?|entw[uü]rfe|osnutki|brouillons|borradores|bozze)$/iu],
	["archive", /^(?:archives?|archiv|arhiv|archivio|archivo)$/iu],
	["junk", /^(?:junk|junk e-?mail|junk mail|spam|bulk mail|neza[zž]elena po[sš]ta|spam-verdacht|courrier ind[eé]sirable)$/iu],
	["trash", /^(?:trash|deleted|deleted items|deleted messages|bin|papierkorb|ko[sš]|corbeille|papelera|cestino)$/iu],
	["snoozed", /^snoozed$/iu],
];

export function untrustedCertificate(error: unknown): UntrustedCertificate | null {
	const match = UNTRUSTED.exec(error instanceof Error ? error.message : String(error));
	return match ? { part: match[1] as UntrustedCertificate["part"], fingerprint: match[2]! } : null;
}

export function groupedFingerprint(value: string): string {
	return (value.match(/.{1,4}/gu) ?? []).join(" ").toUpperCase();
}

export function localErrorText(error: unknown): string {
	if (untrustedCertificate(error)) return t("The mail server uses a certificate this device does not trust");
	if (error instanceof Error) return error.message;
	return typeof error === "string" && error ? error : t("The mail server could not be reached");
}

export function saveLocalAccount(
	account: LocalAccount,
	imapPassword?: string,
	smtpPassword?: string,
): Promise<{ account: LocalAccount; capabilities: LocalCapabilities }> {
	return invoke("local_account_save", { account, imapPassword: imapPassword || null, smtpPassword: smtpPassword || null });
}

export function localAccountConfig(id: string): Promise<LocalAccount> {
	return invoke("local_account_config", { id });
}

export function removeLocalAccount(id: string): Promise<void> {
	return invoke("local_account_remove", { id });
}

export function discoverLocal(email: string): Promise<LocalSuggestion | null> {
	return invoke("local_discover", { email });
}

export function localOAuthProviders(): Promise<OAuthProvider[]> {
	return invoke<OAuthProvider[]>("local_oauth_providers").catch(() => []);
}

export function localOAuthSignIn(id: string, provider: OAuthProvider, email: string): Promise<void> {
	return invoke("local_oauth_sign_in", { id, provider, email });
}

export function localUnsubscribe(url: string): Promise<void> {
	return invoke("local_unsubscribe", { url });
}

const BACKGROUND_KEY = "rabbitmail.localBackground";

export function localBackgroundEnabled(): boolean {
	try {
		return localStorage.getItem(BACKGROUND_KEY) !== "off";
	} catch {
		return true;
	}
}

export async function setLocalBackground(enabled: boolean): Promise<boolean> {
	try {
		localStorage.setItem(BACKGROUND_KEY, enabled ? "on" : "off");
	} catch {}
	return invoke<boolean>("local_background", { enabled });
}

function lastSegment(folder: LocalFolder): string {
	const parts = folder.delimiter ? folder.name.split(folder.delimiter) : [folder.name];
	return (parts.at(-1) ?? folder.name).trim();
}

function label(folder: LocalFolder): string {
	const parts = folder.delimiter ? folder.name.split(folder.delimiter) : [folder.name];
	const trimmed = parts[0]?.toUpperCase() === "INBOX" && parts.length > 1 ? parts.slice(1) : parts;
	return trimmed.join("/");
}

export interface FolderMap {
	roles: Map<FolderRole, string>;
	custom: Array<{ id: string; label: string; path: string }>;
}

export function mapFolders(folders: LocalFolder[]): FolderMap {
	const roles = new Map<FolderRole, string>();
	const used = new Set<string>();
	const selectable = folders.filter((folder) => folder.selectable);
	const inbox = selectable.find((folder) => folder.path.toUpperCase() === "INBOX");

	if (inbox) {
		roles.set("inbox", inbox.path);
		used.add(inbox.path);
	}

	for (const folder of selectable) {
		const role = folder.special as FolderRole | null;
		if (role && ["sent", "drafts", "archive", "junk", "trash"].includes(role) && !roles.has(role)) {
			roles.set(role, folder.path);
			used.add(folder.path);
		}
	}

	for (const [role, pattern] of ROLE_NAMES) {
		if (roles.has(role)) continue;
		const found = selectable.find((folder) => !used.has(folder.path) && !folder.special && pattern.test(lastSegment(folder)));
		if (found) {
			roles.set(role, found.path);
			used.add(found.path);
		}
	}

	if (!roles.has("archive")) {
		const all = selectable.find((folder) => folder.special === "all");
		if (all) {
			roles.set("archive", all.path);
			used.add(all.path);
		}
	}

	const custom = selectable
		.filter((folder) => !used.has(folder.path) && !HIDDEN_SPECIAL.has(folder.special ?? "") && !/^\[gmail\]\/important$/iu.test(folder.name))
		.map((folder) => ({ id: `custom:${label(folder)}`, label: label(folder), path: folder.path }))
		.sort((left, right) => left.label.localeCompare(right.label));
	return { roles, custom };
}

export function fromBase64(value: string): Uint8Array<ArrayBuffer> {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary);
}

function hash(value: string): string {
	let result = 0x811c9dc5;
	for (const byte of new TextEncoder().encode(value)) {
		result ^= byte;
		result = Math.imul(result, 0x01000193) >>> 0;
	}
	return result.toString(36);
}

function metadataFor(
	path: string,
	uidValidity: number,
	item: { uid: number; flags: string[]; size: number; internalDate: string | null },
): StoredMailMessageMetadata {
	return {
		version: 1,
		source: "imap",
		mailbox: path.slice(0, 1024) || "INBOX",
		uidValidity: String(uidValidity),
		uid: item.uid,
		flags: item.flags,
		internalDate: item.internalDate,
		rawSize: item.size,
	};
}

export async function summaryFrom(path: string, uidValidity: number, item: RemoteSummary): Promise<MailSummary> {
	return (await describeRemote(path, uidValidity, item)).summary;
}

async function describeRemote(path: string, uidValidity: number, item: RemoteSummary): Promise<{ summary: MailSummary; list: string }> {
	const header = fromBase64(item.header);
	const text = fromBase64(item.text);
	const raw = new Uint8Array(header.length + text.length);
	raw.set(header);
	raw.set(text, header.length);
	const metadata = metadataFor(path, uidValidity, item);

	try {
		const email = await PostalMime.parse(raw, POSTAL_OPTIONS);
		const summary = summarizeMail(email, metadata);
		return {
			summary: {
				...summary,
				...(item.preview && { preview: previewText(item.preview.text, item.preview.html) }),
				attachments: item.attachments.slice(0, 50).map((attachment) => ({ name: attachment.name.slice(0, 255), size: attachment.size })),
			},
			list: (email.headers.find((entry) => entry.key === "list-id")?.value ?? "").slice(0, 500),
		};
	} catch {
		return { summary: summarizeMail({ headers: [], attachments: [] }, metadata), list: "" };
	}
}

interface StoredFolder {
	uidValidity: number;
	uidNext: number;
	exists: number;
	modseq: number | null;
	window: number;
	uids: number[];
	summaries: Array<[number, MailSummary]>;
	lists?: Array<[number, string]>;
}

interface FolderState {
	uidValidity: number;
	uidNext: number;
	exists: number;
	modseq: number | null;
	window: number;
	uids: number[];
	summaries: Map<number, MailSummary>;
	lists: Map<number, string>;
	synced: boolean;
}

function freshState(uidValidity: number): FolderState {
	return { uidValidity, uidNext: 0, exists: 0, modseq: null, window: FIRST_WINDOW, uids: [], summaries: new Map(), lists: new Map(), synced: false };
}

function validStored(value: unknown): value is StoredFolder {
	if (typeof value !== "object" || value === null) return false;
	const item = value as Record<string, unknown>;
	return (
		Number.isSafeInteger(item.uidValidity) &&
		Number.isSafeInteger(item.uidNext) &&
		Number.isSafeInteger(item.exists) &&
		Number.isSafeInteger(item.window) &&
		Array.isArray(item.uids) &&
		item.uids.every((uid) => Number.isSafeInteger(uid)) &&
		Array.isArray(item.summaries)
	);
}

function request<T>(value: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		value.onsuccess = () => resolve(value.result);
		value.onerror = () => reject(value.error);
	});
}

export class LocalCache {
	readonly #database: IDBDatabase;
	readonly #key: CryptoKey;
	readonly #id: string;

	private constructor(database: IDBDatabase, key: CryptoKey, id: string) {
		this.#database = database;
		this.#key = key;
		this.#id = id;
	}

	static databaseName(id: string): string {
		return `rabbitmail-local-${id}`;
	}

	static async open(id: string): Promise<LocalCache | undefined> {
		if (typeof indexedDB === "undefined") return undefined;

		try {
			const secret = fromBase64(await invoke<string>("local_cache_key", { id }));
			const key = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt", "decrypt"]);
			secret.fill(0);
			const opening = indexedDB.open(LocalCache.databaseName(id), 1);
			opening.onupgradeneeded = () => opening.result.createObjectStore("records");
			const database = await request(opening);
			return new LocalCache(database, key, id);
		} catch {
			return undefined;
		}
	}

	static async destroy(id: string): Promise<void> {
		if (typeof indexedDB === "undefined") return;
		await request(indexedDB.deleteDatabase(LocalCache.databaseName(id))).catch(() => undefined);
	}

	close(): void {
		this.#database.close();
	}

	#aad(name: string): Uint8Array<ArrayBuffer> {
		return new TextEncoder().encode(`${this.#id}:${name}`);
	}

	async get(name: string): Promise<unknown> {
		try {
			const entry = (await request(this.#database.transaction("records", "readonly").objectStore("records").get(name))) as
				{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer } | undefined;
			if (!entry) return undefined;
			const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: entry.iv, additionalData: this.#aad(name) }, this.#key, entry.data);
			return JSON.parse(new TextDecoder().decode(plain));
		} catch {
			return undefined;
		}
	}

	async put(name: string, value: unknown): Promise<void> {
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const data = await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: this.#aad(name) },
			this.#key,
			new TextEncoder().encode(JSON.stringify(value)),
		);
		const transaction = this.#database.transaction("records", "readwrite");
		transaction.objectStore("records").put({ iv, data }, name);
		await new Promise<void>((resolve) => {
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => resolve();
			transaction.onabort = () => resolve();
		});
	}

	async read(name: string): Promise<unknown> {
		const entry = (await request(this.#database.transaction("records", "readonly").objectStore("records").get(name))) as
			{ iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer } | undefined;
		if (!entry) return null;
		const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: entry.iv, additionalData: this.#aad(name) }, this.#key, entry.data);
		return JSON.parse(new TextDecoder().decode(plain));
	}

	async write(name: string, value: unknown): Promise<void> {
		const iv = crypto.getRandomValues(new Uint8Array(12));
		const data = await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: this.#aad(name) },
			this.#key,
			new TextEncoder().encode(JSON.stringify(value)),
		);
		const transaction = this.#database.transaction("records", "readwrite");
		transaction.objectStore("records").put({ iv, data }, name);
		await new Promise<void>((resolve, reject) => {
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => reject(transaction.error ?? new Error(t("This could not be saved on this device")));
			transaction.onabort = () => reject(transaction.error ?? new Error(t("This could not be saved on this device")));
		});
	}

	async remove(name: string): Promise<void> {
		const transaction = this.#database.transaction("records", "readwrite");
		transaction.objectStore("records").delete(name);
		await new Promise<void>((resolve) => {
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => resolve();
		});
	}
}

function jmapTransport(id: string): JmapTransport {
	return {
		session: () => invoke("local_jmap_session", { id }),
		request: (request) => invoke("local_jmap_request", { id, request }),
		download: (url) => invoke<ArrayBuffer>("local_jmap_download", { id, url }),
	};
}

function jmapStore(cache: LocalCache | undefined): JmapStore | undefined {
	return cache && { get: (name) => cache.get(name), put: (name, value) => cache.write(name, value), remove: (name) => cache.remove(name) };
}

export async function forgetLocalCache(id: string): Promise<void> {
	await LocalCache.destroy(id);
}

export class LocalMailbox {
	readonly account: LocalAccount;
	capabilities: LocalCapabilities | null = null;
	map: FolderMap = { roles: new Map(), custom: [] };
	readonly counts = new Map<string, { messages: number; unseen: number }>();
	readonly #cache: LocalCache | undefined;
	readonly #states = new Map<string, FolderState>();
	readonly #locations = new Map<string, { path: string; uid: number }>();
	readonly #saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
	readonly #syncing = new Map<string, Promise<boolean>>();
	readonly #jmap: JmapBridge | undefined;
	readonly contacts: JmapContacts | null;
	readonly calendars: JmapCalendars | null;
	#folders: LocalFolder[] = [];
	#watching = false;

	private constructor(account: LocalAccount, cache: LocalCache | undefined) {
		this.account = account;
		this.#cache = cache;
		this.#jmap = account.jmap ? new JmapBridge(jmapTransport(account.id), jmapStore(cache)) : undefined;
		this.contacts = this.#jmap ? new JmapContacts(this.#jmap.contactLink(), jmapStore(cache)) : null;
		this.calendars = this.#jmap ? new JmapCalendars(this.#jmap.calendarLink(), jmapStore(cache)) : null;
	}

	#call<T>(command: string, input: Record<string, unknown> = {}): Promise<T> {
		return this.#jmap ? (this.#jmap.run(command, input) as Promise<T>) : invoke<T>(command, { id: this.account.id, ...input });
	}

	static async open(id: string): Promise<LocalMailbox> {
		const account = await localAccountConfig(id);
		const mailbox = new LocalMailbox(account, await LocalCache.open(id));
		await mailbox.#restore();
		return mailbox;
	}

	close(): void {
		this.unwatch();
		for (const timer of this.#saveTimers.values()) clearTimeout(timer);
		this.#cache?.close();
	}

	async #restore(): Promise<void> {
		const folders = await this.#cache?.get("folders");

		if (!Array.isArray(folders)) return;
		this.#folders = folders.filter(
			(folder): folder is LocalFolder => typeof folder === "object" && folder !== null && typeof folder.path === "string" && typeof folder.name === "string",
		);
		this.map = mapFolders(this.#folders);
		const counts = await this.#cache?.get("counts");

		if (Array.isArray(counts)) {
			for (const count of counts as FolderCount[]) {
				if (typeof count?.path === "string") this.counts.set(count.path, { messages: count.messages, unseen: count.unseen });
			}
		}

		await Promise.all(
			this.#paths().map(async (path) => {
				const stored = await this.#cache?.get(`folder:${path}`);

				if (!validStored(stored)) return;
				const state: FolderState = {
					uidValidity: stored.uidValidity,
					uidNext: stored.uidNext,
					exists: stored.exists,
					modseq: stored.modseq,
					window: stored.window,
					uids: stored.uids,
					summaries: new Map(stored.summaries.filter(([uid, summary]) => Number.isSafeInteger(uid) && validMailSummary(summary))),
					lists: new Map(
						(Array.isArray(stored.lists) ? stored.lists : []).filter(
							(item) => Array.isArray(item) && Number.isSafeInteger(item[0]) && typeof item[1] === "string",
						),
					),
					synced: false,
				};
				this.#states.set(path, state);
				for (const uid of state.summaries.keys()) this.#locations.set(this.messageId(path, uid), { path, uid });
			}),
		);
	}

	#paths(): string[] {
		return [...new Set([...this.map.roles.values(), ...this.map.custom.map((folder) => folder.path)])];
	}

	folderId(path: string): string {
		for (const [role, value] of this.map.roles) if (value === path) return role;
		return this.map.custom.find((folder) => folder.path === path)?.id ?? `custom:${path}`;
	}

	pathOf(folder: string): string | undefined {
		return this.map.roles.get(folder as FolderRole) ?? this.map.custom.find((item) => item.id === folder)?.path;
	}

	messageId(path: string, uid: number): string {
		return `imap-${hash(path)}-${uid}`;
	}

	locate(id: string): { path: string; uid: number } | undefined {
		return this.#locations.get(id);
	}

	synced(folder: string): boolean {
		const path = this.pathOf(folder);
		return path ? this.#states.get(path)?.synced === true : false;
	}

	hasOlder(folder: string): boolean {
		const path = this.pathOf(folder);
		const state = path ? this.#states.get(path) : undefined;
		return state ? state.uids.length > state.window && state.window < MAX_WINDOW : false;
	}

	entries(): LocalEntry[] {
		const entries: LocalEntry[] = [];

		for (const path of this.#paths()) {
			const state = this.#states.get(path);
			if (!state) continue;
			const folder = this.folderId(path);
			for (const [uid, summary] of state.summaries) entries.push({ id: this.messageId(path, uid), folder, path, uid, summary });
		}

		return entries;
	}

	entry(id: string): LocalEntry | undefined {
		const location = this.#locations.get(id);
		const summary = location ? this.#states.get(location.path)?.summaries.get(location.uid) : undefined;
		return location && summary ? { id, folder: this.folderId(location.path), ...location, summary } : undefined;
	}

	position(folder: string): { uidValidity: number; uidNext: number } | null {
		const path = this.pathOf(folder);
		const state = path ? this.#states.get(path) : undefined;
		return state?.synced ? { uidValidity: state.uidValidity, uidNext: state.uidNext } : null;
	}

	listId(id: string): string {
		const location = this.#locations.get(id);
		return (location && this.#states.get(location.path)?.lists.get(location.uid)) || "";
	}

	async stored(name: string): Promise<unknown> {
		return (await this.#cache?.read(name)) ?? null;
	}

	async store(name: string, value: unknown): Promise<void> {
		if (!this.#cache) throw new Error(t("This cannot be kept on this device, because its secure storage is not available"));
		await this.#cache.write(name, value);
	}

	describe(id: string, subject: string, preview: string): void {
		const location = this.#locations.get(id);
		const state = location ? this.#states.get(location.path) : undefined;
		const summary = location ? state?.summaries.get(location.uid) : undefined;

		if (!location || !state || !summary || (summary.subject === subject && summary.preview === preview)) return;
		state.summaries.set(location.uid, { ...summary, subject, preview });
		this.#schedule(location.path);
	}

	#schedule(path: string): void {
		if (!this.#cache) return;
		clearTimeout(this.#saveTimers.get(path));
		this.#saveTimers.set(
			path,
			setTimeout(() => {
				this.#saveTimers.delete(path);
				const state = this.#states.get(path);
				if (!state) return;
				const stored: StoredFolder = {
					uidValidity: state.uidValidity,
					uidNext: state.uidNext,
					exists: state.exists,
					modseq: state.modseq,
					window: state.window,
					uids: state.uids,
					summaries: [...state.summaries],
					lists: [...state.lists],
				};
				void this.#cache?.put(`folder:${path}`, stored);
			}, 800),
		);
	}

	async refreshFolders(): Promise<void> {
		const folders = await this.#call<LocalFolder[]>("local_folders");
		this.#folders = folders;
		this.map = mapFolders(folders);
		const paths = new Set(this.#paths());

		for (const path of [...this.#states.keys()]) {
			if (!paths.has(path)) {
				this.#forgetFolder(path);
				void this.#cache?.remove(`folder:${path}`);
			}
		}

		void this.#cache?.put("folders", folders);
	}

	async refreshCounts(): Promise<void> {
		const counts = await this.#call<FolderCount[]>("local_folder_counts", { paths: this.#paths() });
		this.counts.clear();
		for (const count of counts) this.counts.set(count.path, { messages: count.messages, unseen: count.unseen });
		void this.#cache?.put("counts", counts);
	}

	count(folder: string, unreadOnly: boolean): number | null {
		const path = this.pathOf(folder);
		const count = path ? this.counts.get(path) : undefined;
		return count ? (unreadOnly ? count.unseen : count.messages) : null;
	}

	#adjustCount(path: string, messages: number, unseen: number): void {
		const count = this.counts.get(path);
		if (count) this.counts.set(path, { messages: Math.max(0, count.messages + messages), unseen: Math.max(0, count.unseen + unseen) });
	}

	#forgetFolder(path: string): void {
		const state = this.#states.get(path);
		if (state) for (const uid of state.summaries.keys()) this.#locations.delete(this.messageId(path, uid));
		this.#states.delete(path);
	}

	sync(folder: string, grow = false): Promise<boolean> {
		const path = this.pathOf(folder);
		if (!path) return Promise.resolve(false);
		const running = this.#syncing.get(path);
		if (running && !grow) return running;
		const work = (running ?? Promise.resolve(false))
			.then(() => this.#sync(path, grow))
			.finally(() => {
				if (this.#syncing.get(path) === work) this.#syncing.delete(path);
			});
		this.#syncing.set(path, work);
		return work;
	}

	async #fetchSummaries(path: string, uidValidity: number, uids: number[]): Promise<RemoteSummary[]> {
		try {
			return await this.#call<RemoteSummary[]>("local_fetch_summaries", { path, uids, preview: true });
		} catch {
			return this.#call<RemoteSummary[]>("local_fetch_summaries", { path, uids, preview: false }).catch(async () => {
				const found: RemoteSummary[] = [];
				for (const uid of uids) {
					const one = await this.#call<RemoteSummary[]>("local_fetch_summaries", { path, uids: [uid], preview: false }).catch(() => []);
					found.push(...(one.length > 0 ? one : [{ uid, flags: [], size: 0, internalDate: null, header: "", text: "", attachments: [] }]));
				}
				return found;
			});
		}
	}

	async #sync(path: string, grow: boolean): Promise<boolean> {
		const opened = await this.#call<{ status: FolderStatus; capabilities: LocalCapabilities }>("local_folder_status", { path });
		const status = opened.status;
		this.capabilities = opened.capabilities;
		let state = this.#states.get(path);
		let changed = false;

		if (!state || state.uidValidity !== status.uidValidity) {
			if (state) this.#forgetFolder(path);
			state = freshState(status.uidValidity);
			this.#states.set(path, state);
			changed = true;
		}

		if (grow) state.window = Math.min(MAX_WINDOW, state.window + WINDOW_STEP);
		const unchanged = state.synced && state.uidNext === status.uidNext && state.exists === status.exists;

		if (!unchanged || state.uids.length === 0) {
			state.uids = status.exists === 0 ? [] : await this.#call<number[]>("local_folder_uids", { path });
		}

		const wanted = state.uids.slice(-state.window);
		const keep = new Set(wanted);

		for (const uid of [...state.summaries.keys()]) {
			if (!keep.has(uid)) {
				state.summaries.delete(uid);
				state.lists.delete(uid);
				this.#locations.delete(this.messageId(path, uid));
				changed = true;
			}
		}

		const missing = wanted.filter((uid) => !state.summaries.has(uid)).reverse();
		const fresh = new Set(missing);

		for (let index = 0; index < missing.length; index += SUMMARY_BATCH) {
			const batch = missing.slice(index, index + SUMMARY_BATCH);
			const fetched = await this.#fetchSummaries(path, status.uidValidity, batch);
			const summaries = await Promise.all(fetched.map((item) => describeRemote(path, status.uidValidity, item)));

			for (const [position, { summary, list }] of summaries.entries()) {
				const uid = fetched[position]!.uid;
				state.summaries.set(uid, summary);
				if (list) state.lists.set(uid, list);
				this.#locations.set(this.messageId(path, uid), { path, uid });
			}

			changed ||= summaries.length > 0;
		}

		const condstore = opened.capabilities.condstore && status.highestModseq !== null;
		const known = wanted.filter((uid) => !fresh.has(uid));
		const needFlags = known.length > 0 && (!condstore || state.modseq === null || state.modseq !== status.highestModseq);

		if (needFlags) {
			const since = condstore && state.modseq !== null ? state.modseq : null;

			for (let index = 0; index < known.length; index += FLAG_BATCH) {
				const flags = await this.#call<FlagState[]>("local_fetch_flags", {
					path,
					uids: known.slice(index, index + FLAG_BATCH),
					changedSince: since,
				});

				for (const item of flags) {
					const summary = state.summaries.get(item.uid);
					if (summary && summary.flags.join(" ") !== item.flags.join(" ")) {
						state.summaries.set(item.uid, { ...summary, flags: item.flags });
						changed = true;
					}
				}
			}
		}

		state.uidNext = status.uidNext;
		state.exists = status.exists;
		state.modseq = status.highestModseq;
		state.synced = true;
		const unseen = [...state.summaries.values()].filter((summary) => !summary.flags.includes("\\Seen")).length;
		const count = this.counts.get(path);

		if (!count || count.messages !== status.exists || (state.uids.length <= state.window && count.unseen !== unseen)) {
			this.counts.set(path, { messages: status.exists, unseen: state.uids.length <= state.window ? unseen : (count?.unseen ?? unseen) });
			changed = true;
		}

		if (changed) this.#schedule(path);
		return changed;
	}

	#group(ids: string[]): Map<string, number[]> {
		const groups = new Map<string, number[]>();

		for (const id of ids) {
			const location = this.#locations.get(id);
			if (!location) continue;
			groups.set(location.path, [...(groups.get(location.path) ?? []), location.uid]);
		}

		return groups;
	}

	async raw(id: string): Promise<Uint8Array<ArrayBuffer>> {
		const location = this.#locations.get(id);
		if (!location) throw new Error(t("The message is no longer in this folder"));
		const bytes = await this.#call<ArrayBuffer>("local_fetch_message", { path: location.path, uid: location.uid });
		return new Uint8Array(bytes);
	}

	async setFlag(ids: string[], flag: string, on: boolean): Promise<void> {
		for (const [path, uids] of this.#group(ids)) {
			const state = this.#states.get(path);
			let delta = 0;

			for (const uid of uids) {
				const summary = state?.summaries.get(uid);
				if (!summary || summary.flags.includes(flag) === on) continue;
				if (flag === "\\Seen") delta += on ? -1 : 1;
				state!.summaries.set(uid, { ...summary, flags: on ? [...summary.flags, flag] : summary.flags.filter((item) => item !== flag) });
			}

			this.#adjustCount(path, 0, delta);
			this.#schedule(path);

			try {
				await this.#call("local_store_flags", { path, uids, add: on ? [flag] : [], remove: on ? [] : [flag] });
			} catch (error) {
				if (state) {
					state.modseq = null;
					state.synced = false;
				}
				this.#adjustCount(path, 0, -delta);
				void this.sync(this.folderId(path)).catch(() => undefined);
				throw error;
			}
		}
	}

	#drop(path: string, uids: number[]): void {
		const state = this.#states.get(path);
		if (!state) return;
		const removed = new Set(uids);
		const unseen = uids.filter((uid) => state.summaries.get(uid)?.flags.includes("\\Seen") === false).length;

		for (const uid of uids) {
			state.summaries.delete(uid);
			state.lists.delete(uid);
			this.#locations.delete(this.messageId(path, uid));
		}

		state.uids = state.uids.filter((uid) => !removed.has(uid));
		state.exists = Math.max(0, state.exists - uids.length);
		this.#adjustCount(path, -uids.length, -unseen);
		this.#schedule(path);
	}

	async move(ids: string[], folder: string): Promise<void> {
		const target = this.pathOf(folder);
		if (!target) throw new Error(t("This folder does not exist on the mail server"));

		for (const [path, uids] of this.#group(ids)) {
			if (path === target) continue;
			const unseen = uids.filter((uid) => this.#states.get(path)?.summaries.get(uid)?.flags.includes("\\Seen") === false).length;
			await this.#call("local_move", { path, uids, target });
			this.#drop(path, uids);
			this.#adjustCount(target, uids.length, unseen);
		}
	}

	async remove(ids: string[]): Promise<void> {
		for (const [path, uids] of this.#group(ids)) {
			await this.#call("local_delete", { path, uids });
			this.#drop(path, uids);
		}
	}

	async empty(folder: string): Promise<void> {
		const path = this.pathOf(folder);
		if (!path) return;
		const uids = await this.#call<number[]>("local_folder_uids", { path });

		for (let index = 0; index < uids.length; index += 5000) {
			const batch = uids.slice(index, index + 5000);
			await this.#call("local_delete", { path, uids: batch });
			this.#drop(path, batch);
		}
	}

	async append(folder: string, raw: Uint8Array, flags: string[]): Promise<boolean> {
		const path = this.pathOf(folder);
		if (!path) return false;
		await this.#call("local_append", { path, raw: toBase64(raw), flags });
		return true;
	}

	sentIsAutomatic(): boolean {
		return !this.#jmap && AUTO_SAVED_SENT.has(this.account.smtp.host.toLowerCase());
	}

	send(from: string, recipients: string[], raw: Uint8Array): Promise<LocalSendResult> {
		return this.#call("local_send", { from, recipients, raw: toBase64(raw) });
	}

	async findByMessageId(folder: string, messageId: string, deep = false): Promise<string[]> {
		await this.sync(folder);
		const path = this.pathOf(folder);
		const state = path ? this.#states.get(path) : undefined;
		if (!path || !state) return [];
		const found = () => [...state.summaries].filter(([, summary]) => summary.messageId === messageId).map(([uid]) => this.messageId(path, uid));
		let ids = found();

		while (deep && ids.length === 0 && this.hasOlder(folder)) {
			await this.sync(folder, true);
			ids = found();
		}

		return ids;
	}

	async search(text: string, limit = 200): Promise<string[]> {
		const found: string[] = [];

		for (const path of this.#paths()) {
			if (found.length >= limit) break;
			const uids = (await this.#call<number[]>("local_search", { path, text }).catch(() => [])).slice(-(limit - found.length));
			let state = this.#states.get(path);

			if (uids.length === 0) continue;

			if (!state) {
				const opened = await this.#call<{ status: FolderStatus }>("local_folder_status", { path });
				state = freshState(opened.status.uidValidity);
				this.#states.set(path, state);
			}

			const missing = uids.filter((uid) => !state.summaries.has(uid));

			for (let index = 0; index < missing.length; index += SUMMARY_BATCH) {
				const fetched = await this.#fetchSummaries(path, state.uidValidity, missing.slice(index, index + SUMMARY_BATCH));
				for (const item of fetched) {
					state.summaries.set(item.uid, await summaryFrom(path, state.uidValidity, item));
					this.#locations.set(this.messageId(path, item.uid), { path, uid: item.uid });
				}
			}

			found.push(...uids.map((uid) => this.messageId(path, uid)));
		}

		return found;
	}

	inWindow(id: string): boolean {
		const location = this.#locations.get(id);
		const state = location ? this.#states.get(location.path) : undefined;
		return state ? state.uids.slice(-state.window).includes(location!.uid) : false;
	}

	async createFolder(name: string): Promise<string> {
		const nested = this.#folders.find((folder) => folder.delimiter && folder.path.toUpperCase().startsWith(`INBOX${folder.delimiter}`));
		let path: string;

		try {
			path = await this.#call<string>("local_create_folder", { name });
		} catch (error) {
			if (!nested) throw error;
			path = await this.#call<string>("local_create_folder", { name: `INBOX${nested.delimiter}${name}` });
		}

		await this.refreshFolders();
		return this.folderId(path);
	}

	watch(listener: (event: WatchEvent) => void): void {
		if (this.#watching) return;
		const channel = new Channel<WatchEvent>();
		channel.onmessage = (event) => {
			if (event.kind === "changed") this.#jmap?.changed();
			listener(event);
		};
		this.#watching = true;
		void invoke("local_watch", { id: this.account.id, channel }).catch(() => {
			this.#watching = false;
		});
	}

	unwatch(): void {
		if (!this.#watching) return;
		this.#watching = false;
		void invoke("local_unwatch", { id: this.account.id }).catch(() => undefined);
	}
}
