import { t } from "./i18n.ts";
import { invoke } from "@tauri-apps/api/core";
import { buildVCard, calendarEventUids, calendarObjectData, calendarOccurrences, parseVCard } from "@rabbitmail/protocol";
import type { CalendarEntry, CalendarSource, ContactInput, FoundCalendarEntry, ServerContact, StoredCalendarEntry } from "./api.ts";
import type { CalendarBackend, ContactBackend } from "./backends.ts";
import { components, escapeXml, has, hrefIn, responses, text } from "./dav-xml.ts";
import { groupedFingerprint, LocalCache, type LocalAccount } from "./local-mail.ts";
import type { DialogOptions } from "./dialog.ts";

export interface DavConfig {
	username: string;
	hosts: string[];
	calendarHome?: string;
	contactHome?: string;
	ownPassword: boolean;
	pinnedCertificate?: string;
}

interface DavAnswer {
	status: number;
	body: string;
	etag: string | null;
	location: string | null;
}

interface DavSetup {
	username: string;
	password?: string;
	pinnedCertificate?: string;
}

interface DavInput {
	method: "PROPFIND" | "REPORT" | "GET" | "PUT" | "DELETE";
	url: string;
	body?: string;
	depth?: "0" | "1";
	ifMatch?: string;
	ifNoneMatch?: string;
	contentType?: string;
}

type Kind = "calendar" | "contacts";

interface Item {
	etag: string | null;
	data: string;
}

interface Collection {
	id: string;
	kind: Kind;
	url: string;
	name: string;
	tag: string;
	syncedAt: string | null;
	error: string | null;
	items: Record<string, Item>;
}

interface Stored {
	version: 1;
	collections: Collection[];
	removed: string[];
	listedAt: number;
}

const XML = "application/xml; charset=utf-8";
const DAY = 86_400_000;
const SYNC_EVERY = 2 * 60_000;
const MAX_ITEMS = 5000;
const UNTRUSTED = /untrusted-certificate:(?:\w+:)?([0-9a-f]{64})/u;

const PRINCIPAL = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/><d:resourcetype/></d:prop></d:propfind>`;
const HOMES = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="urn:ietf:params:xml:ns:carddav"><d:prop><c:calendar-home-set/><a:addressbook-home-set/><d:resourcetype/></d:prop></d:propfind>`;
const LIST = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/"><d:prop><d:resourcetype/><d:displayname/><cs:getctag/><d:sync-token/><c:supported-calendar-component-set/></d:prop></d:propfind>`;
const ETAGS = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:resourcetype/></d:prop></d:propfind>`;

function multiget(kind: Kind, hrefs: string[]): string {
	const list = hrefs.map((href) => `<d:href>${escapeXml(href)}</d:href>`).join("");
	return kind === "calendar"
		? `<?xml version="1.0" encoding="utf-8"?><c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop>${list}</c:calendar-multiget>`
		: `<?xml version="1.0" encoding="utf-8"?><a:addressbook-multiget xmlns:d="DAV:" xmlns:a="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><a:address-data/></d:prop>${list}</a:addressbook-multiget>`;
}

function identifier(value: string): string {
	let first = 0xdeadbeef;
	let second = 0x41c6ce57;
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		first = Math.imul(first ^ code, 2654435761);
		second = Math.imul(second ^ code, 1597334677);
	}
	first = Math.imul(first ^ (first >>> 16), 2246822507) ^ Math.imul(second ^ (second >>> 13), 3266489909);
	second = Math.imul(second ^ (second >>> 16), 2246822507) ^ Math.imul(first ^ (first >>> 13), 3266489909);
	return (4294967296 * (2097151 & second) + (first >>> 0)).toString(36);
}

function withSlash(url: string): string {
	return url.endsWith("/") ? url : `${url}/`;
}

function sameUrl(left: string, right: string): boolean {
	return withSlash(left) === withSlash(right);
}

function absolute(href: string, base: string): string {
	return new URL(href, base).href;
}

function hostOf(url: string): string {
	return new URL(url).hostname.toLowerCase();
}

export function davErrorText(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (UNTRUSTED.test(message)) return t("The calendar server uses a certificate this device does not trust");
	return message || t("The calendar server could not be reached");
}

function statusError(status: number): Error {
	if (status === 401 || status === 403) return new Error(t("The calendar server refused the user name or password"));
	if (status === 404) return new Error(t("The calendar server could not find this address"));
	if (status === 412) return new Error(t("This item changed on the server. It was reloaded, so try again"));
	if (status === 507) return new Error(t("The calendar server is out of space"));
	return new Error(t("The calendar server answered with status {status}", { status }));
}

export function localDavConfig(id: string): Promise<DavConfig | null> {
	return invoke<DavConfig | null>("local_dav_config", { id });
}

export function removeLocalDav(id: string): Promise<void> {
	return invoke("local_dav_remove", { id });
}

class Transport {
	constructor(
		readonly id: string,
		readonly setup?: DavSetup,
	) {}

	async send(input: DavInput): Promise<DavAnswer> {
		return invoke<DavAnswer>("local_dav_request", { id: this.id, request: input, setup: this.setup ?? null });
	}

	async follow(input: DavInput): Promise<{ answer: DavAnswer; url: string }> {
		let url = input.url;
		for (let hop = 0; hop < 5; hop += 1) {
			const answer = await this.send({ ...input, url });
			if (![301, 302, 307, 308].includes(answer.status) || !answer.location) return { answer, url };
			const next = new URL(answer.location);
			if (next.protocol !== "https:") throw new Error(t("The calendar server redirected to an insecure address"));
			url = next.href;
		}
		throw new Error(t("The calendar server redirected too many times"));
	}

	async multistatus(input: DavInput): Promise<{ list: ReturnType<typeof responses>; url: string }> {
		const { answer, url } = await this.follow(input);
		if (answer.status !== 207) throw statusError(answer.status);
		return { list: responses(answer.body), url };
	}
}

interface Found {
	calendarHome?: string;
	contactHome?: string;
}

async function homesAt(transport: Transport, start: string): Promise<Found> {
	const found: Found = {};
	const first = await transport.multistatus({ method: "PROPFIND", url: start, depth: "0", body: PRINCIPAL, contentType: XML });
	const own = first.list[0];
	const principalHref = own ? hrefIn(own.props, "current-user-principal") : undefined;
	const target = principalHref ? absolute(principalHref, first.url) : first.url;
	const second = await transport.multistatus({ method: "PROPFIND", url: target, depth: "0", body: HOMES, contentType: XML });
	const props = second.list[0]?.props ?? "";
	const calendarHome = hrefIn(props, "calendar-home-set");
	const contactHome = hrefIn(props, "addressbook-home-set");
	if (calendarHome) found.calendarHome = absolute(calendarHome, second.url);
	if (contactHome) found.contactHome = absolute(contactHome, second.url);
	const type = (own?.props ?? "") + props;
	const resourceType = type.match(/<(?:[\w.-]+:)?resourcetype\b[\s\S]*?(?:<\/(?:[\w.-]+:)?resourcetype>|\/>)/iu)?.[0] ?? "";
	if (!found.calendarHome && has(resourceType, "calendar")) found.calendarHome = first.url;
	if (!found.contactHome && has(resourceType, "addressbook")) found.contactHome = first.url;
	return found;
}

function candidates(account: LocalAccount, address: string): string[] {
	if (address) return [address];
	const imap = account.imap.host.toLowerCase();
	const within = (base: string) => imap === base || imap.endsWith(`.${base}`);
	const list: string[] = [];
	if (within("fastmail.com")) list.push("https://caldav.fastmail.com/", "https://carddav.fastmail.com/");
	if (within("mail.me.com")) list.push("https://caldav.icloud.com/", "https://contacts.icloud.com/");
	if (within("mailbox.org")) list.push("https://dav.mailbox.org/");
	if (imap && !/:/u.test(imap)) {
		list.push(`https://${imap}/.well-known/caldav`, `https://${imap}/.well-known/carddav`, `https://${imap}/webdav/`, `https://${imap}/dav/`);
	}
	return [...new Set(list)];
}

export interface DavConnectInput {
	address: string;
	username: string;
	password: string;
	pinnedCertificate?: string;
}

export async function connectDav(account: LocalAccount, input: DavConnectInput): Promise<DavConfig> {
	const address = input.address.trim();
	if (address) {
		let parsed: URL;
		try {
			parsed = new URL(/^https?:\/\//iu.test(address) ? address : `https://${address}`);
		} catch {
			throw new Error(t("Enter a valid server address"));
		}
		if (parsed.protocol !== "https:") throw new Error(t("The calendar server must use HTTPS"));
		input = { ...input, address: parsed.href };
	}
	const setup: DavSetup = { username: input.username.trim() || account.imap.username || account.email };
	if (input.password) setup.password = input.password;
	if (input.pinnedCertificate) setup.pinnedCertificate = input.pinnedCertificate;
	const transport = new Transport(account.id, setup);
	const found: Found = {};
	let lastError: unknown = null;
	for (const start of candidates(account, input.address)) {
		if (found.calendarHome && found.contactHome) break;
		try {
			const result = await homesAt(transport, start);
			if (!found.calendarHome && result.calendarHome) found.calendarHome = result.calendarHome;
			if (!found.contactHome && result.contactHome) found.contactHome = result.contactHome;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (UNTRUSTED.test(message) || /refused the user name/u.test(message)) throw error;
			lastError ??= error;
		}
	}
	if (!found.calendarHome && !found.contactHome) {
		throw lastError && input.address
			? lastError
			: new Error(t("No calendars or address books were found. Enter the server address from your provider's settings"));
	}
	const hosts = [...new Set([found.calendarHome, found.contactHome].filter((url): url is string => Boolean(url)).map(hostOf))];
	const config: DavConfig = { username: setup.username, hosts, ownPassword: Boolean(input.password) };
	if (found.calendarHome) config.calendarHome = found.calendarHome;
	if (found.contactHome) config.contactHome = found.contactHome;
	if (setup.pinnedCertificate) config.pinnedCertificate = setup.pinnedCertificate;
	return invoke<DavConfig>("local_dav_save", { id: account.id, config, password: input.password || null });
}

export function untrustedDav(error: unknown): string | null {
	return UNTRUSTED.exec(error instanceof Error ? error.message : String(error))?.[1] ?? null;
}

export function trustQuestion(host: string, fingerprint: string): DialogOptions {
	return {
		title: t("Trust this certificate for calendars and contacts?"),
		message: t(
			"The certificate of {host} is not signed by an authority this device trusts. Only continue if you run this server or your provider gave you this fingerprint.",
			{ host },
		),
		code: `SHA-256 ${groupedFingerprint(fingerprint)}`,
		confirm: t("Trust certificate"),
	};
}

export class LocalDav implements CalendarBackend, ContactBackend {
	readonly local = true;
	#account: LocalAccount;
	#config: DavConfig | null;
	#cache: LocalCache | undefined;
	#state: Stored = { version: 1, collections: [], removed: [], listedAt: 0 };
	#loaded = false;
	#syncing: Promise<boolean> | null = null;
	#syncedAt = 0;
	#changed: () => void;
	#autoTried = false;

	private constructor(account: LocalAccount, config: DavConfig | null, cache: LocalCache | undefined, changed: () => void) {
		this.#account = account;
		this.#config = config;
		this.#cache = cache;
		this.#changed = changed;
	}

	static async open(account: LocalAccount, changed: () => void): Promise<LocalDav> {
		const [config, cache] = await Promise.all([localDavConfig(account.id).catch(() => null), LocalCache.open(account.id)]);
		return new LocalDav(account, config, cache, changed);
	}

	get configured(): boolean {
		return Boolean(this.#config);
	}

	get config(): DavConfig | null {
		return this.#config;
	}

	get account(): LocalAccount {
		return this.#account;
	}

	close(): void {
		this.#cache?.close();
	}

	async #load(): Promise<void> {
		if (this.#loaded) return;
		this.#loaded = true;
		const stored = (await this.#cache?.get("dav")) as Stored | undefined;
		if (stored?.version === 1 && Array.isArray(stored.collections)) this.#state = stored;
	}

	async #save(): Promise<void> {
		await this.#cache?.put("dav", this.#state).catch(() => undefined);
	}

	#transport(): Transport {
		return new Transport(this.#account.id);
	}

	async #autoConnect(): Promise<void> {
		if (this.#config || this.#autoTried || this.#account.auth !== "password") return;
		this.#autoTried = true;
		const key = `rabbitmail.dav.tried.${this.#account.id}`;
		try {
			if (localStorage.getItem(key)) return;
			localStorage.setItem(key, "1");
		} catch {
			return;
		}
		try {
			this.#config = await connectDav(this.#account, { address: "", username: "", password: "" });
		} catch {
			return;
		}
	}

	async connect(input: DavConnectInput): Promise<void> {
		this.#config = await connectDav(this.#account, input);
		await this.#load();
		this.#state = { version: 1, collections: [], removed: [], listedAt: 0 };
		await this.#save();
		await this.sync(true);
	}

	async disconnect(): Promise<void> {
		await removeLocalDav(this.#account.id);
		this.#config = null;
		this.#state = { version: 1, collections: [], removed: [], listedAt: 0 };
		await this.#save();
		this.#changed();
	}

	async #list(kind: Kind, home: string): Promise<Array<{ url: string; name: string; tag: string }>> {
		const { list, url } = await this.#transport().multistatus({ method: "PROPFIND", url: home, depth: "1", body: LIST, contentType: XML });
		return list.flatMap((response) => {
			const resourceType = response.props.match(/<(?:[\w.-]+:)?resourcetype\b[\s\S]*?(?:<\/(?:[\w.-]+:)?resourcetype>|\/>)/iu)?.[0] ?? "";
			if (!has(resourceType, kind === "calendar" ? "calendar" : "addressbook")) return [];
			if (kind === "calendar") {
				const supported = components(response.props);
				if (supported.length > 0 && !supported.includes("VEVENT")) return [];
			}
			const collection = withSlash(absolute(response.href, url));
			const segment = decodeURIComponent(new URL(collection).pathname.split("/").filter(Boolean).at(-1) ?? "");
			return [
				{
					url: collection,
					name: text(response.props, "displayname") || segment || (kind === "calendar" ? t("Calendar") : t("Contacts")),
					tag: text(response.props, "getctag") || text(response.props, "sync-token"),
				},
			];
		});
	}

	async #refreshCollection(collection: Collection, force: boolean, tag: string): Promise<boolean> {
		if (!force && tag && tag === collection.tag) return false;
		const transport = this.#transport();
		const { list } = await transport.multistatus({ method: "PROPFIND", url: collection.url, depth: "1", body: ETAGS, contentType: XML });
		const listed = new Map<string, string | null>();
		for (const response of list) {
			const resourceType = response.props.match(/<(?:[\w.-]+:)?resourcetype\b[\s\S]*?(?:<\/(?:[\w.-]+:)?resourcetype>|\/>)/iu)?.[0] ?? "";
			if (has(resourceType, "collection") || sameUrl(absolute(response.href, collection.url), collection.url)) continue;
			listed.set(new URL(absolute(response.href, collection.url)).pathname, text(response.props, "getetag") || null);
			if (listed.size >= MAX_ITEMS) break;
		}
		const items: Record<string, Item> = {};
		const wanted: string[] = [];
		for (const [href, etag] of listed) {
			const known = collection.items[href];
			if (known && etag && known.etag === etag) items[href] = known;
			else wanted.push(href);
		}
		for (let index = 0; index < wanted.length; index += 50) {
			const batch = wanted.slice(index, index + 50);
			const fetched = await transport.multistatus({
				method: "REPORT",
				url: collection.url,
				depth: "1",
				body: multiget(collection.kind, batch),
				contentType: XML,
			});
			for (const response of fetched.list) {
				const data = text(response.props, collection.kind === "calendar" ? "calendar-data" : "address-data");
				if (!data) continue;
				items[new URL(absolute(response.href, collection.url)).pathname] = { etag: text(response.props, "getetag") || null, data };
			}
		}
		const changed = JSON.stringify(Object.keys(items).sort()) !== JSON.stringify(Object.keys(collection.items).sort()) || wanted.length > 0;
		collection.items = items;
		collection.tag = tag;
		return changed;
	}

	async #syncNow(force: boolean): Promise<boolean> {
		await this.#load();
		const config = this.#config;
		if (!config) return false;
		let changed = false;
		const listings: Array<{ kind: Kind; home: string }> = [];
		if (config.calendarHome) listings.push({ kind: "calendar", home: config.calendarHome });
		if (config.contactHome) listings.push({ kind: "contacts", home: config.contactHome });
		const tags = new Map<string, string>();
		const next: Collection[] = [];
		for (const { kind, home } of listings) {
			for (const entry of await this.#list(kind, home)) {
				const id = `dav-${identifier(entry.url)}`;
				if (this.#state.removed.includes(id) || next.some((collection) => collection.id === id)) continue;
				const existing = this.#state.collections.find((collection) => collection.id === id);
				next.push(
					existing ? { ...existing, name: entry.name } : { id, kind, url: entry.url, name: entry.name, tag: "", syncedAt: null, error: null, items: {} },
				);
				tags.set(id, entry.tag);
			}
		}
		changed =
			JSON.stringify(next.map((collection) => [collection.id, collection.name])) !==
			JSON.stringify(this.#state.collections.map((collection) => [collection.id, collection.name]));
		this.#state.collections = next;
		this.#state.listedAt = Date.now();
		for (const collection of this.#state.collections) {
			try {
				if (await this.#refreshCollection(collection, force, tags.get(collection.id) ?? "")) changed = true;
				collection.syncedAt = new Date().toISOString();
				if (collection.error) changed = true;
				collection.error = null;
			} catch (error) {
				if (collection.error !== davErrorText(error)) changed = true;
				collection.error = davErrorText(error);
			}
		}
		this.#syncedAt = Date.now();
		await this.#save();
		return changed;
	}

	sync(force = false): Promise<boolean> {
		if (!this.#syncing) {
			this.#syncing = this.#syncNow(force).finally(() => {
				this.#syncing = null;
			});
		}
		return this.#syncing;
	}

	async #ready(): Promise<void> {
		await this.#load();
		await this.#autoConnect();
		if (!this.#config) return;
		if (this.#state.listedAt === 0) {
			await this.sync();
			return;
		}
		if (Date.now() - this.#syncedAt > SYNC_EVERY) {
			void this.sync()
				.then((changed) => changed && this.#changed())
				.catch(() => undefined);
		}
	}

	#collection(id: string, kind: Kind): Collection {
		const collection = this.#state.collections.find((item) => item.id === id && item.kind === kind);
		if (!collection) throw new Error(kind === "calendar" ? t("Calendar not found") : t("Address book not found"));
		return collection;
	}

	async #put(collection: Collection, href: string, data: string, etag: string | null, create: boolean): Promise<void> {
		const url = absolute(href, collection.url);
		const input: DavInput = {
			method: "PUT",
			url,
			body: data,
			contentType: collection.kind === "calendar" ? "text/calendar; charset=utf-8" : "text/vcard; charset=utf-8",
		};
		if (create) input.ifNoneMatch = "*";
		else if (etag) input.ifMatch = etag;
		const answer = await this.#transport().send(input);
		if (answer.status === 412) {
			void this.sync(true).then(() => this.#changed());
			throw statusError(412);
		}
		if (answer.status < 200 || answer.status >= 300) throw statusError(answer.status);
		collection.items[new URL(url).pathname] = { etag: answer.etag, data };
		if (!answer.etag) collection.tag = "";
		await this.#save();
	}

	async #delete(collection: Collection, href: string): Promise<void> {
		const known = collection.items[href];
		const input: DavInput = { method: "DELETE", url: absolute(href, collection.url) };
		if (known?.etag) input.ifMatch = known.etag;
		const answer = await this.#transport().send(input);
		if (answer.status === 412) {
			void this.sync(true).then(() => this.#changed());
			throw statusError(412);
		}
		if (answer.status !== 404 && (answer.status < 200 || answer.status >= 300)) throw statusError(answer.status);
		delete collection.items[href];
		await this.#save();
	}

	async listCalendars(): Promise<CalendarSource[]> {
		await this.#ready();
		return this.#state.collections
			.filter((collection) => collection.kind === "calendar")
			.map((collection) => ({
				id: collection.id,
				name: collection.name,
				kind: "external" as const,
				url: collection.url,
				username: this.#config?.username ?? null,
				lastSyncedAt: collection.syncedAt,
				syncError: collection.error,
			}));
	}

	async listCalendarEvents(from: string, to: string): Promise<CalendarEntry[]> {
		await this.#ready();
		const first = Date.parse(from) - DAY;
		const last = Date.parse(to) + DAY;
		const events: CalendarEntry[] = [];
		for (const collection of this.#state.collections) {
			if (collection.kind !== "calendar") continue;
			for (const [href, item] of Object.entries(collection.items)) {
				let occurrences: ReturnType<typeof calendarOccurrences>;
				try {
					occurrences = calendarOccurrences(item.data, first, last);
				} catch {
					continue;
				}
				const id = identifier(`${collection.id}${href}`);
				for (const occurrence of occurrences) {
					events.push({ ...occurrence, id, calendarId: collection.id, resourceName: href, etag: item.etag ?? "", updatedAt: "" });
				}
			}
		}
		return events.sort((left, right) => left.start.localeCompare(right.start)).slice(0, MAX_ITEMS);
	}

	async getCalendarData(calendarId: string, resourceName: string): Promise<string> {
		await this.#load();
		const item = this.#collection(calendarId, "calendar").items[resourceName];
		if (!item) throw new Error(t("Event not found"));
		return item.data;
	}

	async findCalendarEvent(uid: string): Promise<FoundCalendarEntry | null> {
		await this.#ready();
		for (const collection of this.#state.collections) {
			if (collection.kind !== "calendar") continue;
			for (const [href, item] of Object.entries(collection.items)) {
				if (calendarEventUids(item.data).includes(uid)) return { calendarId: collection.id, resourceName: href, ical: item.data };
			}
		}
		return null;
	}

	async connectCalendar(input: { name: string; url: string; username: string; password: string }): Promise<CalendarSource> {
		await this.connect({ address: input.url, username: input.username, password: input.password });
		const calendars = await this.listCalendars();
		const first = calendars[0];
		if (!first)
			throw new Error(this.#state.collections.length ? t("Your address books were connected, but no calendars were found") : t("No calendars were found"));
		return first;
	}

	async removeCalendar(calendarId: string): Promise<void> {
		await this.#load();
		this.#state.removed.push(calendarId);
		this.#state.collections = this.#state.collections.filter((collection) => collection.id !== calendarId);
		await this.#save();
		if (this.#state.collections.length === 0) await this.disconnect();
	}

	async syncCalendar(calendarId: string): Promise<{ count: number; skipped: number }> {
		await this.sync(true);
		const collection = this.#collection(calendarId, "calendar");
		if (collection.error) throw new Error(collection.error);
		return { count: Object.keys(collection.items).length, skipped: 0 };
	}

	async addCalendarEvent(calendarId: string, ical: string): Promise<{ event: StoredCalendarEntry; alreadyAdded?: boolean }> {
		await this.#load();
		const collection = this.#collection(calendarId, "calendar");
		const uids = calendarEventUids(ical);
		for (const [href, item] of Object.entries(collection.items)) {
			if (calendarEventUids(item.data).some((uid) => uids.includes(uid))) return { event: { resourceName: href, ical: item.data }, alreadyAdded: true };
		}
		const data = calendarObjectData(ical);
		const href = new URL(`${crypto.randomUUID()}.ics`, collection.url).pathname;
		await this.#put(collection, href, data, null, true);
		return { event: { resourceName: href, ical: data } };
	}

	async updateCalendarEvent(calendarId: string, resourceName: string, ical: string): Promise<void> {
		await this.#load();
		const collection = this.#collection(calendarId, "calendar");
		const known = collection.items[resourceName];
		if (!known) throw new Error(t("Event not found"));
		await this.#put(collection, resourceName, calendarObjectData(ical), known.etag, false);
	}

	async removeCalendarEvent(calendarId: string, resourceName: string): Promise<void> {
		await this.#load();
		await this.#delete(this.#collection(calendarId, "calendar"), resourceName);
	}

	#contacts(): Array<{ contact: ServerContact; collection: Collection; href: string; item: Item }> {
		const list: Array<{ contact: ServerContact; collection: Collection; href: string; item: Item }> = [];
		for (const collection of this.#state.collections) {
			if (collection.kind !== "contacts") continue;
			for (const [href, item] of Object.entries(collection.items)) {
				const card = parseVCard(item.data);
				if (!card) continue;
				list.push({
					contact: {
						id: identifier(`${collection.id}${href}`),
						name: card.name,
						emails: card.emails,
						phones: card.phones,
						organization: card.organization,
						note: card.note,
						updatedAt: "",
					},
					collection,
					href,
					item,
				});
			}
		}
		return list;
	}

	async listContacts(): Promise<ServerContact[]> {
		await this.#ready();
		if (!this.#config?.contactHome) throw new Error(t("Connect a contacts server in Settings to see your address book here"));
		return this.#contacts()
			.map((entry) => entry.contact)
			.sort((left, right) => left.name.localeCompare(right.name));
	}

	async saveContact(id: string, input: ContactInput): Promise<ServerContact> {
		await this.#load();
		if (id) {
			const entry = this.#contacts().find((item) => item.contact.id === id);
			if (!entry) throw new Error(t("Contact not found"));
			const uid = parseVCard(entry.item.data)?.uid || crypto.randomUUID();
			await this.#put(entry.collection, entry.href, buildVCard(uid, input, entry.item.data), entry.item.etag, false);
			return { ...input, id, updatedAt: "" };
		}
		const collection = this.#state.collections.find((item) => item.kind === "contacts");
		if (!collection) throw new Error(t("No address book was found on your contacts server"));
		const uid = crypto.randomUUID();
		const href = new URL(`${uid}.vcf`, collection.url).pathname;
		await this.#put(collection, href, buildVCard(uid, input), null, true);
		return { ...input, id: identifier(`${collection.id}${href}`), updatedAt: "" };
	}

	async deleteContact(id: string): Promise<void> {
		await this.#load();
		const entry = this.#contacts().find((item) => item.contact.id === id);
		if (!entry) return;
		await this.#delete(entry.collection, entry.href);
	}
}
