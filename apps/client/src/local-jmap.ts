import { t } from "./i18n.ts";
import type { FlagState, FolderCount, FolderStatus, LocalCapabilities, LocalFolder, LocalSendResult, RemoteSummary } from "./local-mail.ts";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const CONTACTS = "urn:ietf:params:jmap:contacts";
const CALENDARS = "urn:ietf:params:jmap:calendars";
const CAPABILITIES: LocalCapabilities = { idle: true, move: true, uidplus: true, condstore: true, specialUse: true };
const FRESH_FOR = 1500;
const PREVIEW_BYTES = 3072;
const QUERY_PAGE = 5000;
const MAX_INDEX = 1_000_000;
const SEARCH_LIMIT = 200;
const SPECIAL = new Set(["sent", "drafts", "archive", "junk", "trash", "all", "flagged"]);
const SORT_OLDEST = [{ property: "receivedAt", isAscending: true }];
const SORT_NEWEST = [{ property: "receivedAt", isAscending: false }];
const SIGNATURE = /^application\/(?:pgp-(?:signature|encrypted)|(?:x-)?pkcs7-signature)$/iu;
const SEALED = /^\s*(?:multipart\/encrypted|application\/(?:x-)?pkcs7-mime)/iu;
const FLAG_OF: Record<string, string> = { $seen: "\\Seen", $flagged: "\\Flagged", $answered: "\\Answered", $draft: "\\Draft", $forwarded: "$Forwarded" };
const KEYWORD_OF: Record<string, string> = { "\\seen": "$seen", "\\flagged": "$flagged", "\\answered": "$answered", "\\draft": "$draft" };
const SEND_ERRORS: Record<string, string> = {
	forbiddenFrom: t("The server does not let this account send from that address"),
	forbiddenMailFrom: t("The server does not let this account send from that address"),
	forbiddenToSend: t("The server does not let this account send mail"),
	invalidRecipients: t("The server refused one of the recipients"),
	noRecipients: t("The message has no recipients"),
	tooManyRecipients: t("The message has too many recipients for this server"),
	tooLarge: t("The message is too large for this server"),
	invalidEmail: t("The server could not read the message"),
	overQuota: t("The account has no room left for this message"),
};

export type Fields = Record<string, unknown>;
export type Invocation = [string, Fields, string];

export interface JmapContactLink {
	account(): Promise<{ id: string; maxGet: number } | null>;
	call(calls: Invocation[]): Promise<Invocation[]>;
}

export interface JmapRequest {
	method: "GET" | "POST";
	url: string;
	body?: string;
	binary?: boolean;
	contentType?: string;
}

export interface JmapTransport {
	session(): Promise<{ url: string; body: string }>;
	request(request: JmapRequest): Promise<{ status: number; body: string }>;
	download(url: string): Promise<ArrayBuffer>;
}

export interface JmapStore {
	get(name: string): Promise<unknown>;
	put(name: string, value: unknown): Promise<void>;
	remove(name: string): Promise<void>;
}

export class JmapFailure extends Error {
	readonly type: string;

	constructor(type: string, description: string) {
		super(description);
		this.type = type;
	}
}

interface Session {
	url: string;
	api: string;
	download: string;
	upload: string;
	account: string;
	state: string;
	submission: boolean;
	contacts: string;
	calendars: string;
	maxGet: number;
	maxSet: number;
}

interface Box {
	id: string;
	path: string;
	name: string;
	display: string;
	role: string | null;
	parent: string | null;
	total: number;
	unread: number;
	readable: boolean;
}

interface Index {
	box: string;
	validity: number;
	next: number;
	uids: number[];
	ids: string[];
	state: string;
	modseq: number;
	byId: Map<string, number>;
	floor: number;
	touched: Map<number, { modseq: number; flags: string[] }>;
	checked: number;
	signal: number;
}

function isFields(value: unknown): value is Fields {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function texts(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function records(value: unknown): Fields[] {
	return Array.isArray(value) ? value.filter(isFields) : [];
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function limit(value: unknown, fallback: number): number {
	const found = count(value);
	return found > 0 ? Math.min(found, fallback) : fallback;
}

function pointer(value: string): string {
	return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function expand(template: string, values: Record<string, string>): string {
	return template.replace(/\{([A-Za-z]+)\}/gu, (match, key: string) => (key in values ? encodeURIComponent(values[key]!) : match));
}

function chunks<T>(items: T[], size: number): T[][] {
	const found: T[][] = [];
	for (let index = 0; index < items.length; index += size) found.push(items.slice(index, index + size));
	return found;
}

function base64(value: string): string {
	const bytes = new TextEncoder().encode(value);
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary);
}

export function keywordOf(flag: string): string | null {
	const lower = flag.toLowerCase();
	if (lower in KEYWORD_OF) return KEYWORD_OF[lower]!;
	return lower.startsWith("\\") || lower === "" ? null : lower;
}

export function flagsOf(keywords: unknown): string[] {
	if (!isFields(keywords)) return [];
	return Object.entries(keywords)
		.filter(([, on]) => on === true)
		.map(([keyword]) => FLAG_OF[keyword.toLowerCase()] ?? keyword)
		.sort();
}

function problem(body: string): string {
	try {
		const parsed: unknown = JSON.parse(body);
		return isFields(parsed) ? text(parsed.detail).slice(0, 300) : "";
	} catch {
		return "";
	}
}

function readSession(url: string, body: string): Session {
	let parsed: unknown;

	try {
		parsed = JSON.parse(body);
	} catch {
		parsed = null;
	}

	const session = isFields(parsed) ? parsed : {};
	const primary = isFields(session.primaryAccounts) ? session.primaryAccounts : {};
	const account = text(primary[MAIL]);
	const api = text(session.apiUrl);
	const download = text(session.downloadUrl);
	const upload = text(session.uploadUrl);

	if (!account || !api || !download || !upload) {
		throw new Error(t("The server sent an incomplete JMAP session"));
	}

	const capabilities = isFields(session.capabilities) ? session.capabilities : {};
	const core = isFields(capabilities[CORE]) ? capabilities[CORE] : {};
	const accounts = isFields(session.accounts) ? session.accounts : {};
	const own = isFields(accounts[account]) ? accounts[account] : {};
	const owned = isFields(own.accountCapabilities) ? own.accountCapabilities : {};
	return {
		url,
		api: new URL(api, url).toString(),
		download,
		upload,
		account,
		state: text(session.state),
		submission: SUBMISSION in capabilities && (SUBMISSION in owned || primary[SUBMISSION] === account),
		contacts: CONTACTS in capabilities ? text(primary[CONTACTS]) || (CONTACTS in owned ? account : "") : "",
		calendars: CALENDARS in capabilities ? text(primary[CALENDARS]) || (CALENDARS in owned ? account : "") : "",
		maxGet: limit(core.maxObjectsInGet, 500),
		maxSet: limit(core.maxObjectsInSet, 500),
	};
}

export function pick(responses: Invocation[], tag: string, name: string): Fields {
	const found = responses.find((response) => response[2] === tag);

	if (found?.[0] === name) {
		return found[1];
	}

	if (found?.[0] === "error") {
		const type = text(found[1].type) || "serverFail";
		throw new JmapFailure(type, text(found[1].description) || t("The mail server refused the request ({type})", { type }));
	}

	throw new Error(t("The mail server did not answer the request"));
}

function refused(result: Fields, key: string, fallback: string): void {
	const failed = isFields(result[key]) ? Object.values(result[key]).filter(isFields) : [];
	const first = failed[0];

	if (first) {
		throw new JmapFailure(text(first.type) || "serverFail", text(first.description) || fallback);
	}
}

function validIndex(value: unknown): value is { validity: number; next: number; uids: number[]; ids: string[]; state: string; modseq: number } {
	if (!isFields(value)) return false;
	const { validity, next, uids, ids, state, modseq } = value;
	return (
		Number.isSafeInteger(validity) &&
		Number.isSafeInteger(next) &&
		Number.isSafeInteger(modseq) &&
		typeof state === "string" &&
		Array.isArray(uids) &&
		Array.isArray(ids) &&
		uids.length === ids.length &&
		ids.every((id) => typeof id === "string") &&
		uids.every((uid, position) => Number.isSafeInteger(uid) && uid > 0 && (position === 0 || uid > (uids[position - 1] as number))) &&
		(uids.length === 0 || (uids.at(-1) as number) < (next as number))
	);
}

export class JmapBridge {
	readonly #transport: JmapTransport;
	readonly #store: JmapStore | undefined;
	readonly #now: () => number;
	readonly #indexes = new Map<string, Index>();
	readonly #locks = new Map<string, Promise<unknown>>();
	readonly #blobs = new Map<string, string>();
	#session: Promise<Session> | undefined;
	#boxes: Promise<Map<string, Box>> | undefined;
	#boxesAt = 0;
	#identities: Promise<Fields[]> | undefined;
	#clock = 0;
	#signal = 0;

	constructor(transport: JmapTransport, store?: JmapStore, now: () => number = Date.now) {
		this.#transport = transport;
		this.#store = store;
		this.#now = now;
	}

	async run(command: string, input: Fields): Promise<unknown> {
		const path = text(input.path);
		const uids = Array.isArray(input.uids) ? input.uids.filter((uid): uid is number => typeof uid === "number") : [];

		switch (command) {
			case "local_folders":
				return this.#folders();
			case "local_folder_counts":
				return this.#counts(texts(input.paths));
			case "local_folder_status":
				return this.#status(path);
			case "local_folder_uids":
				return [...(await this.#index(path)).uids];
			case "local_fetch_summaries":
				return this.#summaries(path, uids, input.preview === true);
			case "local_fetch_flags":
				return this.#flags(path, uids, typeof input.changedSince === "number" ? input.changedSince : null);
			case "local_fetch_message":
				return this.#message(path, typeof input.uid === "number" ? input.uid : 0);
			case "local_store_flags":
				return this.#storeFlags(path, uids, texts(input.add), texts(input.remove));
			case "local_move":
				return this.#move(path, uids, text(input.target));
			case "local_delete":
				return this.#delete(path, uids);
			case "local_append":
				return this.#append(path, text(input.raw), texts(input.flags));
			case "local_send":
				return this.#send(text(input.from), texts(input.recipients), text(input.raw));
			case "local_search":
				return this.#search(path, text(input.text));
			case "local_create_folder":
				return this.#createFolder(text(input.name));
			default:
				throw new Error(t("This is not available for a JMAP account"));
		}
	}

	changed(): void {
		this.#signal += 1;
		this.#boxesAt = 0;
	}

	#stamp(): number {
		this.#clock = Math.max(this.#clock + 1, this.#now());
		return this.#clock;
	}

	#open(): Promise<Session> {
		this.#session ??= this.#transport
			.session()
			.then((opened) => readSession(opened.url, opened.body))
			.catch((error: unknown) => {
				this.#session = undefined;
				throw error;
			});
		return this.#session;
	}

	contactLink(): JmapContactLink {
		return {
			account: async () => {
				const session = await this.#open();
				return session.contacts ? { id: session.contacts, maxGet: session.maxGet } : null;
			},
			call: (calls) => this.#call(calls, false, [CORE, CONTACTS]),
		};
	}

	calendarLink(): JmapContactLink {
		return {
			account: async () => {
				const session = await this.#open();
				return session.calendars ? { id: session.calendars, maxGet: session.maxGet } : null;
			},
			call: (calls) => this.#call(calls, false, [CORE, CALENDARS]),
		};
	}

	async #call(calls: Invocation[], submission = false, using = submission ? [CORE, MAIL, SUBMISSION] : [CORE, MAIL]): Promise<Invocation[]> {
		const session = await this.#open();
		const answer = await this.#transport.request({
			method: "POST",
			url: session.api,
			body: JSON.stringify({ using, methodCalls: calls }),
			contentType: "application/json",
		});

		if (answer.status === 401 || answer.status === 403) {
			throw new Error(t("The server refused the user name or password"));
		}

		if (answer.status !== 200) {
			this.#session = undefined;
			throw new Error(problem(answer.body) || t("The mail server answered {status}", { status: answer.status }));
		}

		let parsed: unknown;

		try {
			parsed = JSON.parse(answer.body);
		} catch {
			parsed = null;
		}

		if (!isFields(parsed) || !Array.isArray(parsed.methodResponses)) {
			throw new Error(t("The mail server sent an answer that cannot be read"));
		}

		if (typeof parsed.sessionState === "string" && parsed.sessionState !== session.state) {
			this.#session = undefined;
		}

		return parsed.methodResponses.filter(
			(response): response is Invocation =>
				Array.isArray(response) && typeof response[0] === "string" && isFields(response[1]) && typeof response[2] === "string",
		);
	}

	#loadBoxes(force = false): Promise<Map<string, Box>> {
		if (this.#boxes && !force && this.#now() - this.#boxesAt < FRESH_FOR) {
			return this.#boxes;
		}

		this.#boxesAt = this.#now();
		const loading = this.#fetchBoxes().catch((error: unknown) => {
			if (this.#boxes === loading) this.#boxes = undefined;
			throw error;
		});
		this.#boxes = loading;
		return loading;
	}

	async #fetchBoxes(): Promise<Map<string, Box>> {
		const session = await this.#open();
		const responses = await this.#call([
			["Mailbox/get", { accountId: session.account, ids: null, properties: ["name", "parentId", "role", "totalEmails", "unreadEmails", "myRights"] }, "m"],
		]);
		const list = records(pick(responses, "m", "Mailbox/get").list).filter((item) => typeof item.id === "string");
		const byId = new Map(list.map((item) => [item.id as string, item]));
		const top = (item: Fields) => typeof item.parentId !== "string";
		const inbox = list.find((item) => item.role === "inbox") ?? list.find((item) => top(item) && text(item.name).toLowerCase() === "inbox");
		const display = (item: Fields): string => {
			const parts: string[] = [];
			let current: Fields | undefined = item;

			for (let depth = 0; current && depth < 20; depth += 1) {
				parts.unshift(text(current.name).replaceAll("/", "_") || "Folder");
				current = typeof current.parentId === "string" ? byId.get(current.parentId) : undefined;
			}

			return parts.join("/");
		};
		const boxes = new Map<string, Box>();

		for (const item of list) {
			const id = item.id as string;
			const path = item === inbox ? "INBOX" : id.toUpperCase() === "INBOX" ? `mailbox:${id}` : id;
			const rights = isFields(item.myRights) ? item.myRights : {};
			boxes.set(path, {
				id,
				path,
				name: text(item.name),
				display: display(item),
				role: typeof item.role === "string" ? item.role : null,
				parent: typeof item.parentId === "string" ? item.parentId : null,
				total: count(item.totalEmails),
				unread: count(item.unreadEmails),
				readable: rights.mayReadItems !== false,
			});
		}

		return boxes;
	}

	async #box(path: string): Promise<Box> {
		const box = (await (this.#boxes ?? this.#loadBoxes())).get(path) ?? (await this.#loadBoxes(true)).get(path);

		if (!box) {
			throw new Error(t("This folder does not exist on the mail server"));
		}

		return box;
	}

	async #folders(): Promise<LocalFolder[]> {
		const boxes = await this.#loadBoxes(true);
		return [...boxes.values()]
			.map((box) => ({
				path: box.path,
				name: box.display,
				delimiter: "/",
				special: box.role && SPECIAL.has(box.role) ? box.role : null,
				selectable: box.readable,
			}))
			.sort((left, right) => left.name.localeCompare(right.name));
	}

	async #counts(paths: string[]): Promise<FolderCount[]> {
		const boxes = await this.#loadBoxes();
		return paths.flatMap((path) => {
			const box = boxes.get(path);
			return box ? [{ path, messages: box.total, unseen: box.unread }] : [];
		});
	}

	#locked<T>(key: string, work: () => Promise<T>): Promise<T> {
		const next = (this.#locks.get(key) ?? Promise.resolve()).then(work, work);
		this.#locks.set(
			key,
			next.catch(() => undefined),
		);
		return next;
	}

	async #index(path: string, force = false): Promise<Index> {
		const box = await this.#box(path);
		return this.#locked(box.id, async () => {
			let index = this.#indexes.get(box.id) ?? (await this.#restore(box.id));

			if (!index) {
				index = await this.#rebuild(box.id);
			} else if (force || index.signal !== this.#signal || this.#now() - index.checked >= FRESH_FOR) {
				await this.#advance(index);
			}

			this.#indexes.set(box.id, index);
			return index;
		});
	}

	async #restore(box: string): Promise<Index | undefined> {
		const stored = await this.#store?.get(`jmap:index:${box}`).catch(() => undefined);

		if (!validIndex(stored)) {
			return undefined;
		}

		return {
			box,
			validity: stored.validity,
			next: stored.next,
			uids: [...stored.uids],
			ids: [...stored.ids],
			state: stored.state,
			modseq: stored.modseq,
			byId: new Map(stored.ids.map((id, position) => [id, stored.uids[position]!])),
			floor: stored.modseq,
			touched: new Map(),
			checked: 0,
			signal: -1,
		};
	}

	async #persist(index: Index): Promise<void> {
		if (!this.#store) return;
		const name = `jmap:index:${index.box}`;

		try {
			await this.#store.put(name, {
				validity: index.validity,
				next: index.next,
				uids: index.uids,
				ids: index.ids,
				state: index.state,
				modseq: index.modseq,
			});
		} catch {
			await this.#store.remove(name).catch(() => undefined);
		}
	}

	async #rebuild(box: string, old?: Index): Promise<Index> {
		const session = await this.#open();
		const signal = this.#signal;
		const query = (position: number): Invocation => [
			"Email/query",
			{ accountId: session.account, filter: { inMailbox: box }, sort: SORT_OLDEST, position, limit: QUERY_PAGE, calculateTotal: true },
			"q",
		];
		const first = await this.#call([["Email/get", { accountId: session.account, ids: [], properties: ["id"] }, "s"], query(0)]);
		const state = text(pick(first, "s", "Email/get").state);
		const found: string[] = [];
		const seen = new Set<string>();
		let result = pick(first, "q", "Email/query");

		for (;;) {
			const page = texts(result.ids);
			for (const id of page) {
				if (!seen.has(id)) {
					seen.add(id);
					found.push(id);
				}
			}

			const total = typeof result.total === "number" ? result.total : null;
			if (page.length === 0 || found.length >= MAX_INDEX || (total !== null && count(result.position) + page.length >= total)) break;
			result = pick(await this.#call([query(count(result.position) + page.length)]), "q", "Email/query");
		}

		const modseq = this.#stamp();
		const index: Index = {
			box,
			validity: old?.validity ?? Math.max(1, Math.floor(this.#now() / 1000)),
			next: old?.next ?? 1,
			uids: [],
			ids: [],
			state,
			modseq,
			byId: new Map(),
			floor: modseq,
			touched: new Map(),
			checked: this.#now(),
			signal,
		};

		if (old) {
			for (const [position, id] of old.ids.entries()) {
				if (seen.has(id)) {
					index.ids.push(id);
					index.uids.push(old.uids[position]!);
					index.byId.set(id, old.uids[position]!);
				}
			}
		}

		for (const id of found) {
			if (!index.byId.has(id)) {
				index.ids.push(id);
				index.uids.push(index.next);
				index.byId.set(id, index.next);
				index.next += 1;
			}
		}

		await this.#persist(index);
		return index;
	}

	async #advance(index: Index): Promise<void> {
		const session = await this.#open();
		const properties = ["mailboxIds", "keywords", "receivedAt"];
		const reference = (path: string) => ({ resultOf: "c", name: "Email/changes", path });
		const signal = this.#signal;
		let since = index.state;
		let changed = false;

		for (let round = 0; round < 200; round += 1) {
			const responses = await this.#call([
				["Email/changes", { accountId: session.account, sinceState: since, maxChanges: session.maxGet }, "c"],
				["Email/get", { accountId: session.account, "#ids": reference("/created"), properties }, "n"],
				["Email/get", { accountId: session.account, "#ids": reference("/updated"), properties }, "u"],
			]);
			let changes: Fields;

			try {
				changes = pick(responses, "c", "Email/changes");
			} catch (error) {
				if (error instanceof JmapFailure && error.type === "cannotCalculateChanges") {
					Object.assign(index, await this.#rebuild(index.box, index));
					return;
				}

				throw error;
			}

			const created = pick(responses, "n", "Email/get");
			const updated = pick(responses, "u", "Email/get");
			const gone = new Set([...texts(changes.destroyed), ...texts(created.notFound), ...texts(updated.notFound)]);
			const incoming = new Map<string, string>();
			const flagged = new Map<number, string[]>();

			for (const email of [...records(created.list), ...records(updated.list)]) {
				const id = text(email.id);
				const inside = isFields(email.mailboxIds) && email.mailboxIds[index.box] === true;
				const uid = index.byId.get(id);

				if (!id) continue;
				if (inside && uid === undefined) incoming.set(id, text(email.receivedAt));
				else if (inside && uid !== undefined) flagged.set(uid, flagsOf(email.keywords));
				else if (uid !== undefined) gone.add(id);
			}

			const removed = [...gone].filter((id) => index.byId.has(id) && !incoming.has(id));

			if (removed.length > 0) {
				const drop = new Set(removed);
				const uids: number[] = [];
				const ids: string[] = [];

				for (const [position, id] of index.ids.entries()) {
					if (drop.has(id)) {
						const uid = index.uids[position]!;
						index.byId.delete(id);
						index.touched.delete(uid);
						flagged.delete(uid);
						this.#blobs.delete(id);
					} else {
						ids.push(id);
						uids.push(index.uids[position]!);
					}
				}

				index.ids = ids;
				index.uids = uids;
				changed = true;
			}

			for (const [id] of [...incoming].sort((left, right) => (left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0))) {
				index.ids.push(id);
				index.uids.push(index.next);
				index.byId.set(id, index.next);
				index.next += 1;
				changed = true;
			}

			if (flagged.size > 0) {
				index.modseq = this.#stamp();
				for (const [uid, flags] of flagged) index.touched.set(uid, { modseq: index.modseq, flags });
				changed = true;
			}

			const next = text(changes.newState);
			changed ||= next !== index.state;
			since = next || since;
			if (changes.hasMoreChanges !== true || !next) break;
		}

		index.state = since;
		index.checked = this.#now();
		index.signal = signal;
		if (changed) await this.#persist(index);
	}

	async #status(path: string): Promise<{ status: FolderStatus; capabilities: LocalCapabilities }> {
		const index = await this.#index(path);
		return {
			status: { uidValidity: index.validity, uidNext: index.next, exists: index.uids.length, highestModseq: index.modseq },
			capabilities: CAPABILITIES,
		};
	}

	#ids(index: Index, uids: number[]): Array<[number, string]> {
		const wanted = new Set(uids);
		const found: Array<[number, string]> = [];

		for (const [position, uid] of index.uids.entries()) {
			if (wanted.has(uid)) found.push([uid, index.ids[position]!]);
		}

		return found;
	}

	async #get(ids: string[], argumentsFor: Fields): Promise<Fields[]> {
		const session = await this.#open();
		const found: Fields[] = [];

		for (const batch of chunks(ids, session.maxGet)) {
			const responses = await this.#call([["Email/get", { accountId: session.account, ids: batch, ...argumentsFor }, "g"]]);
			found.push(...records(pick(responses, "g", "Email/get").list));
		}

		return found;
	}

	async #summaries(path: string, uids: number[], preview: boolean): Promise<RemoteSummary[]> {
		const index = await this.#index(path);
		const pairs = this.#ids(index, uids);
		const uidOf = new Map(pairs.map(([uid, id]) => [id, uid]));
		const emails = await this.#get(
			pairs.map(([, id]) => id),
			{
				properties: ["blobId", "keywords", "size", "receivedAt", "headers", "attachments", ...(preview ? ["textBody", "bodyValues"] : [])],
				bodyProperties: ["partId", "type", "name", "size", "disposition", "cid"],
				...(preview && { fetchTextBodyValues: true, maxBodyValueBytes: PREVIEW_BYTES }),
			},
		);
		const found: RemoteSummary[] = [];

		for (const email of emails) {
			const id = text(email.id);
			const uid = uidOf.get(id);
			if (uid === undefined) continue;
			if (typeof email.blobId === "string") this.#blobs.set(id, email.blobId);
			const headers = records(email.headers).filter((header) => typeof header.name === "string" && typeof header.value === "string");
			const kind = headers.find((header) => (header.name as string).toLowerCase() === "content-type");
			const sealed = SEALED.test(text(kind?.value));
			const block = `${headers.map((header) => `${header.name as string}:${header.value as string}`).join("\r\n")}\r\n\r\n`;
			const part = records(email.textBody)[0];
			const values = isFields(email.bodyValues) ? email.bodyValues : {};
			const value = part && isFields(values[text(part.partId)]) ? text((values[text(part.partId)] as Fields).value) : "";
			const html = text(part?.type).toLowerCase() === "text/html";
			found.push({
				uid,
				flags: flagsOf(email.keywords),
				size: count(email.size),
				internalDate: typeof email.receivedAt === "string" ? email.receivedAt : null,
				header: base64(block),
				text: "",
				...(preview && { preview: html ? { html: value } : { text: value } }),
				attachments: sealed
					? []
					: records(email.attachments)
							.filter((item) => !(item.disposition === "inline" && typeof item.cid === "string" && item.cid) && !SIGNATURE.test(text(item.type)))
							.map((item) => ({ name: text(item.name), size: count(item.size) })),
			});
		}

		return found;
	}

	async #flags(path: string, uids: number[], changedSince: number | null): Promise<FlagState[]> {
		const index = await this.#index(path);

		if (changedSince !== null && changedSince >= index.floor) {
			const wanted = new Set(uids);
			return [...index.touched]
				.filter(([uid, change]) => wanted.has(uid) && change.modseq > changedSince)
				.map(([uid, change]) => ({ uid, flags: change.flags, modseq: change.modseq }));
		}

		const pairs = this.#ids(index, uids);
		const uidOf = new Map(pairs.map(([uid, id]) => [id, uid]));
		const emails = await this.#get(
			pairs.map(([, id]) => id),
			{ properties: ["keywords"] },
		);
		return emails.flatMap((email) => {
			const uid = uidOf.get(text(email.id));
			return uid === undefined ? [] : [{ uid, flags: flagsOf(email.keywords), modseq: index.modseq }];
		});
	}

	async #message(path: string, uid: number): Promise<ArrayBuffer> {
		const index = await this.#index(path);
		const id = this.#ids(index, [uid])[0]?.[1];

		if (!id) {
			throw new Error(t("The message is no longer in this folder"));
		}

		const session = await this.#open();
		const blob = this.#blobs.get(id) ?? text((await this.#get([id], { properties: ["blobId"] }))[0]?.blobId);

		if (!blob) {
			throw new Error(t("The message is no longer on the server"));
		}

		this.#blobs.set(id, blob);
		const address = expand(session.download, { accountId: session.account, blobId: blob, name: "message.eml", type: "message/rfc822" });
		return this.#transport.download(new URL(address, session.url).toString());
	}

	async #update(changes: Record<string, Fields>, destroy: string[] = []): Promise<void> {
		const session = await this.#open();
		const entries = Object.entries(changes);
		const batches = Math.max(Math.ceil(entries.length / session.maxSet), Math.ceil(destroy.length / session.maxSet));

		for (let batch = 0; batch < batches; batch += 1) {
			const update = Object.fromEntries(entries.slice(batch * session.maxSet, (batch + 1) * session.maxSet));
			const removing = destroy.slice(batch * session.maxSet, (batch + 1) * session.maxSet);
			const responses = await this.#call([
				[
					"Email/set",
					{
						accountId: session.account,
						...(Object.keys(update).length > 0 && { update }),
						...(removing.length > 0 && { destroy: removing }),
					},
					"e",
				],
			]);
			const result = pick(responses, "e", "Email/set");
			refused(result, "notUpdated", t("The mail server refused the change"));
			refused(result, "notDestroyed", t("The mail server refused to delete the message"));
		}
	}

	async #storeFlags(path: string, uids: number[], add: string[], remove: string[]): Promise<void> {
		const index = await this.#index(path);
		const patch: Fields = {};

		for (const flag of add) {
			const keyword = keywordOf(flag);
			if (keyword) patch[`keywords/${pointer(keyword)}`] = true;
		}

		for (const flag of remove) {
			const keyword = keywordOf(flag);
			if (keyword) patch[`keywords/${pointer(keyword)}`] = null;
		}

		if (Object.keys(patch).length === 0) return;

		try {
			await this.#update(Object.fromEntries(this.#ids(index, uids).map(([, id]) => [id, patch])));
		} finally {
			this.changed();
		}
	}

	async #move(path: string, uids: number[], target: string): Promise<void> {
		const index = await this.#index(path);
		const to = await this.#box(target);

		if (to.id === index.box) return;
		const patch = { [`mailboxIds/${pointer(index.box)}`]: null, [`mailboxIds/${pointer(to.id)}`]: true };

		try {
			await this.#update(Object.fromEntries(this.#ids(index, uids).map(([, id]) => [id, patch])));
		} finally {
			this.changed();
		}
	}

	async #delete(path: string, uids: number[]): Promise<void> {
		const index = await this.#index(path);
		const ids = this.#ids(index, uids).map(([, id]) => id);
		const emails = await this.#get(ids, { properties: ["mailboxIds"] });
		const update: Record<string, Fields> = {};
		const destroy: string[] = [];

		for (const email of emails) {
			const id = text(email.id);
			const boxes = isFields(email.mailboxIds) ? Object.keys(email.mailboxIds).filter((box) => (email.mailboxIds as Fields)[box] === true) : [];
			if (boxes.some((box) => box !== index.box)) update[id] = { [`mailboxIds/${pointer(index.box)}`]: null };
			else destroy.push(id);
		}

		try {
			await this.#update(update, destroy);
		} finally {
			this.changed();
		}
	}

	async #upload(raw: string): Promise<string> {
		const session = await this.#open();
		const address = expand(session.upload, { accountId: session.account });
		const answer = await this.#transport.request({
			method: "POST",
			url: new URL(address, session.url).toString(),
			body: raw,
			binary: true,
			contentType: "message/rfc822",
		});

		if (answer.status === 413) {
			throw new Error(t("The message is too large for this server"));
		}

		if (answer.status !== 200 && answer.status !== 201) {
			throw new Error(problem(answer.body) || t("The mail server answered {status}", { status: answer.status }));
		}

		let parsed: unknown;

		try {
			parsed = JSON.parse(answer.body);
		} catch {
			parsed = null;
		}

		const blob = isFields(parsed) ? text(parsed.blobId) : "";

		if (!blob) {
			throw new Error(t("The mail server did not keep the message"));
		}

		return blob;
	}

	async #import(blob: string, box: string, keywords: string[]): Promise<string> {
		const session = await this.#open();
		const responses = await this.#call([
			[
				"Email/import",
				{
					accountId: session.account,
					emails: { m: { blobId: blob, mailboxIds: { [box]: true }, keywords: Object.fromEntries(keywords.map((keyword) => [keyword, true])) } },
				},
				"i",
			],
		]);
		const result = pick(responses, "i", "Email/import");
		refused(result, "notCreated", t("The mail server refused the message"));
		const created = isFields(result.created) && isFields(result.created.m) ? text(result.created.m.id) : "";

		if (!created) {
			throw new Error(t("The mail server did not keep the message"));
		}

		return created;
	}

	async #append(path: string, raw: string, flags: string[]): Promise<void> {
		const box = await this.#box(path);
		const keywords = flags.map(keywordOf).filter((keyword): keyword is string => keyword !== null);

		try {
			await this.#import(await this.#upload(raw), box.id, keywords);
		} finally {
			this.changed();
		}
	}

	async #identity(from: string): Promise<string> {
		const session = await this.#open();
		this.#identities ??= this.#call([["Identity/get", { accountId: session.account, ids: null }, "i"]], true)
			.then((responses) => records(pick(responses, "i", "Identity/get").list))
			.catch((error: unknown) => {
				this.#identities = undefined;
				throw error;
			});
		const identities = await this.#identities;
		const address = from.trim().toLowerCase();
		const domain = address.slice(address.lastIndexOf("@"));
		const found =
			identities.find((identity) => text(identity.email).toLowerCase() === address) ??
			identities.find((identity) => text(identity.email).toLowerCase() === `*${domain}`) ??
			identities[0];
		const id = text(found?.id);

		if (!id) {
			throw new Error(t("This mail server has no identity to send from"));
		}

		return id;
	}

	async #send(from: string, recipients: string[], raw: string): Promise<LocalSendResult> {
		const session = await this.#open();

		if (!session.submission) {
			throw new Error(t("This mail server does not send mail over JMAP"));
		}

		const boxes = [...(await this.#loadBoxes()).values()];
		const holder = ["drafts", "sent", "trash", "inbox"].map((role) => boxes.find((box) => box.role === role)).find(Boolean) ?? boxes[0];

		if (!holder) {
			throw new Error(t("This account has no folder to keep the message in while it is sent"));
		}

		const identity = await this.#identity(from);
		const email = await this.#import(await this.#upload(raw), holder.id, ["$draft", "$seen"]);
		let sent = false;

		try {
			const responses = await this.#call(
				[
					[
						"EmailSubmission/set",
						{
							accountId: session.account,
							create: {
								s: {
									identityId: identity,
									emailId: email,
									envelope: { mailFrom: { email: from, parameters: null }, rcptTo: recipients.map((recipient) => ({ email: recipient, parameters: null })) },
								},
							},
							onSuccessDestroyEmail: ["#s"],
						},
						"s",
					],
				],
				true,
			);
			const result = pick(responses, "s", "EmailSubmission/set");
			const failed = isFields(result.notCreated) && isFields(result.notCreated.s) ? result.notCreated.s : undefined;

			if (failed) {
				const type = text(failed.type);
				throw new JmapFailure(type || "serverFail", SEND_ERRORS[type] ?? (text(failed.description) || t("The mail server refused to send the message")));
			}

			sent = isFields(result.created) && isFields(result.created.s);

			if (!sent) {
				throw new Error(t("The mail server did not confirm that the message was sent"));
			}
		} finally {
			if (!sent) await this.#update({}, [email]).catch(() => undefined);
			this.changed();
		}

		return { accepted: [...recipients], rejected: [] };
	}

	async #search(path: string, query: string): Promise<number[]> {
		const index = await this.#index(path);
		const session = await this.#open();
		const responses = await this.#call([
			["Email/query", { accountId: session.account, filter: { inMailbox: index.box, text: query }, sort: SORT_NEWEST, limit: SEARCH_LIMIT }, "q"],
		]);
		return texts(pick(responses, "q", "Email/query").ids)
			.flatMap((id) => index.byId.get(id) ?? [])
			.sort((left, right) => left - right);
	}

	async #createFolder(name: string): Promise<string> {
		const session = await this.#open();
		const parts = name
			.split("/")
			.map((part) => part.trim())
			.filter(Boolean);

		if (parts.length === 0) {
			throw new Error(t("Enter a name for the folder"));
		}

		let boxes = [...(await this.#loadBoxes(true)).values()];
		let parent: string | null = null;
		let last: Box | undefined;

		for (const [position, part] of parts.entries()) {
			const inbox = position === 0 && parts.length > 1 && part.toUpperCase() === "INBOX" ? boxes.find((box) => box.path === "INBOX") : undefined;
			let found: Box | undefined = inbox ?? boxes.find((box) => box.parent === parent && box.name === part);

			if (!found) {
				const responses = await this.#call([["Mailbox/set", { accountId: session.account, create: { f: { name: part, parentId: parent } } }, "f"]]);
				const result = pick(responses, "f", "Mailbox/set");
				refused(result, "notCreated", t("The mail server refused to create the folder"));
				const id = isFields(result.created) && isFields(result.created.f) ? text(result.created.f.id) : "";
				boxes = [...(await this.#loadBoxes(true)).values()];
				found = boxes.find((box) => box.id === id);

				if (!found) {
					throw new Error(t("The mail server did not create the folder"));
				}
			}

			parent = found.id;
			last = found;
		}

		return last!.path;
	}
}
