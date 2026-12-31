import { t } from "./i18n.ts";
import type { ContactInput, ServerContact } from "./api.ts";
import type { ContactBackend } from "./backends.ts";
import { JmapFailure, pick, type Fields, type Invocation, type JmapContactLink, type JmapStore } from "./local-jmap.ts";

const PROPERTIES = ["id", "kind", "name", "nicknames", "emails", "phones", "organizations", "notes", "updated"];
const NAME_ORDER = ["title", "given", "given2", "surname", "surname2", "generation", "credential"];
const MAX_CONTACTS = 5000;
const QUERY_PAGE = 1000;
const CHANGES_PAGE = 500;
const STORE_KEY = "jmap-contacts";
const UNAVAILABLE = t("Connect a contacts server in Settings to see your address book here");
const REFUSALS: Record<string, string> = {
	overQuota: t("The address book on the server is full"),
	tooLarge: t("This contact is too large for the server"),
	invalidProperties: t("The server could not read this contact"),
	forbidden: t("The server does not allow changes to this contact"),
	notFound: t("Contact not found"),
	stateMismatch: t("This contact changed on the server. It was reloaded, so try again"),
};

interface Account {
	id: string;
	maxGet: number;
}

interface Entry {
	id: string;
	value: string;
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

function chunks<T>(items: T[], size: number): T[][] {
	const found: T[][] = [];
	for (let index = 0; index < items.length; index += size) found.push(items.slice(index, index + size));
	return found;
}

function pointer(value: string): string {
	return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function entries(map: unknown, field: string): Entry[] {
	const found: Array<Entry & { pref: number; position: number }> = [];

	for (const [id, entry] of Object.entries(isFields(map) ? map : {})) {
		const value = isFields(entry) ? text(entry[field]).trim() : "";

		if (value && isFields(entry)) {
			found.push({ id, value, pref: typeof entry.pref === "number" && entry.pref > 0 ? entry.pref : Number.MAX_SAFE_INTEGER, position: found.length });
		}
	}

	return found.sort((left, right) => left.pref - right.pref || left.position - right.position).map(({ id, value }) => ({ id, value }));
}

function ownName(card: Fields): string {
	const name = isFields(card.name) ? card.name : {};
	const full = text(name.full).trim();

	if (full) {
		return full;
	}

	const components = (Array.isArray(name.components) ? name.components : []).filter(isFields).filter((component) => text(component.value));

	if (name.isOrdered === true) {
		const separator = typeof name.defaultSeparator === "string" ? name.defaultSeparator : " ";
		let built = "";
		let joined = true;

		for (const component of components) {
			if (component.kind === "separator") {
				built += text(component.value);
				joined = true;
			} else {
				built += `${joined ? "" : separator}${text(component.value)}`;
				joined = false;
			}
		}

		return built.trim();
	}

	return NAME_ORDER.flatMap((kind) => components.filter((component) => component.kind === kind).map((component) => text(component.value)))
		.join(" ")
		.trim();
}

function view(card: Fields): ServerContact {
	const emails = entries(card.emails, "address").map((entry) => entry.value.toLowerCase());
	const phones = entries(card.phones, "number").map((entry) => entry.value);
	const organization = entries(card.organizations, "name")[0]?.value ?? "";
	return {
		id: text(card.id),
		name: ownName(card) || organization || entries(card.nicknames, "name")[0]?.value || emails[0] || phones[0] || t("Contact"),
		emails: [...new Set(emails)],
		phones: [...new Set(phones)],
		organization,
		note: entries(card.notes, "note")
			.map((entry) => entry.value)
			.join("\n"),
		updatedAt: text(card.updated),
	};
}

function nameFor(full: string): Fields {
	const parts = full.split(/\s+/u).filter(Boolean);

	if (parts.length < 2) {
		return { full, components: [{ kind: "given", value: full }] };
	}

	return {
		full,
		components: [
			{ kind: "given", value: parts.slice(0, -1).join(" ") },
			{ kind: "surname", value: parts.at(-1)! },
		],
	};
}

function freshId(taken: Set<string>, prefix: string): string {
	let number = 1;
	while (taken.has(`${prefix}${number}`)) number += 1;
	taken.add(`${prefix}${number}`);
	return `${prefix}${number}`;
}

function listPatch(
	patch: Fields,
	card: Fields,
	property: string,
	field: string,
	prefix: string,
	wanted: string[],
	same: (left: string, right: string) => boolean,
): void {
	const existing = entries(card[property], field);
	const values = [...new Set(wanted.map((value) => value.trim()).filter(Boolean))];
	const kept = new Set<string>();
	const open: string[] = [];

	for (const value of values) {
		const match = existing.find((entry) => !kept.has(entry.id) && same(entry.value, value));

		if (match) {
			kept.add(match.id);
		} else {
			open.push(value);
		}
	}

	const spare = existing.filter((entry) => !kept.has(entry.id));

	if (open.length === 0 && spare.length === 0) {
		return;
	}

	if (!isFields(card[property])) {
		const taken = new Set<string>();
		patch[property] = Object.fromEntries(open.map((value) => [freshId(taken, prefix), { [field]: value }]));
		return;
	}

	if (values.length === 0 && Object.keys(card[property]).length === existing.length) {
		patch[property] = null;
		return;
	}

	const taken = new Set(Object.keys(card[property]));

	for (const [index, value] of open.entries()) {
		const reused = spare[index];

		if (reused) {
			patch[`${property}/${pointer(reused.id)}/${field}`] = value;
		} else {
			patch[`${property}/${freshId(taken, prefix)}`] = { [field]: value };
		}
	}

	for (const entry of spare.slice(open.length)) {
		patch[`${property}/${pointer(entry.id)}`] = null;
	}
}

export function contactPatch(card: Fields, input: ContactInput): Fields {
	const patch: Fields = {};
	const shown = view(card);
	const name = input.name.trim();
	const organization = input.organization.trim();
	const note = input.note.trim();

	if (name !== shown.name) {
		if (name) {
			patch.name = nameFor(name);
		} else if (ownName(card)) {
			patch.name = null;
		}
	}

	listPatch(patch, card, "emails", "address", "e", input.emails, (left, right) => left.toLowerCase() === right.toLowerCase());
	listPatch(patch, card, "phones", "number", "p", input.phones, (left, right) => left === right);

	if (organization !== shown.organization) {
		const first = entries(card.organizations, "name")[0];
		const map = isFields(card.organizations) ? card.organizations : null;
		const entry = first && map && isFields(map[first.id]) ? map[first.id] : null;

		if (first && isFields(entry)) {
			const others = Object.keys(entry).some((key) => !["@type", "name", "sortAs"].includes(key));
			const path = `organizations/${pointer(first.id)}`;

			if (organization) {
				patch[`${path}/name`] = organization;
			} else if (others) {
				patch[`${path}/name`] = null;
			} else if (Object.keys(map!).length === 1) {
				patch.organizations = null;
			} else {
				patch[path] = null;
			}
		} else if (organization && map) {
			patch[`organizations/${freshId(new Set(Object.keys(map)), "o")}`] = { name: organization };
		} else if (organization) {
			patch.organizations = { o1: { name: organization } };
		}
	}

	if (note !== shown.note.trim()) {
		const notes = entries(card.notes, "note");
		const map = isFields(card.notes) ? card.notes : null;

		if (notes.length === 1 && map && Object.keys(map).length === 1 && note) {
			patch[`notes/${pointer(notes[0]!.id)}/note`] = note;
		} else {
			patch.notes = note ? { n1: { note } } : null;
		}
	}

	return patch;
}

export function newContactCard(book: string, input: ContactInput): Fields {
	const name = input.name.trim();
	const organization = input.organization.trim();
	const note = input.note.trim();
	const emails = [...new Set(input.emails.map((value) => value.trim()).filter(Boolean))];
	const phones = [...new Set(input.phones.map((value) => value.trim()).filter(Boolean))];
	return {
		"@type": "Card",
		version: "1.0",
		addressBookIds: { [book]: true },
		...(name && { name: nameFor(name) }),
		...(!name && organization && { kind: "org" }),
		...(emails.length > 0 && { emails: Object.fromEntries(emails.map((address, index) => [`e${index + 1}`, { address }])) }),
		...(phones.length > 0 && { phones: Object.fromEntries(phones.map((number, index) => [`p${index + 1}`, { number }])) }),
		...(organization && { organizations: { o1: { name: organization } } }),
		...(note && { notes: { n1: { note } } }),
	};
}

function refusal(result: Fields, key: string, id: string): void {
	const failed = isFields(result[key]) ? result[key][id] : undefined;

	if (isFields(failed)) {
		const type = text(failed.type) || "serverFail";
		throw new JmapFailure(type, REFUSALS[type] ?? (text(failed.description) || t("The server refused this contact")));
	}
}

export class JmapContacts implements ContactBackend {
	readonly #link: JmapContactLink;
	readonly #store: JmapStore | undefined;
	readonly #cards = new Map<string, Fields>();
	#state = "";
	#owner = "";
	#book = "";
	#restored = false;
	#offered: boolean | null = null;
	#queue: Promise<unknown> = Promise.resolve();

	constructor(link: JmapContactLink, store?: JmapStore) {
		this.#link = link;
		this.#store = store;
	}

	get offered(): boolean | null {
		return this.#offered;
	}

	#serial<T>(task: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(task, task);
		this.#queue = run.catch(() => undefined);
		return run;
	}

	listContacts(): Promise<ServerContact[]> {
		return this.#serial(async () => {
			await this.#restore();

			try {
				await this.#sync(await this.#account());
			} catch (error) {
				if (error instanceof JmapFailure || this.#offered === false || !this.#state) {
					throw error;
				}
			}

			return [...this.#cards.values()]
				.filter((card) => card.kind !== "group")
				.map(view)
				.sort((left, right) => left.name.localeCompare(right.name));
		});
	}

	saveContact(id: string, input: ContactInput): Promise<ServerContact> {
		return this.#serial(async () => {
			await this.#restore();
			const account = await this.#account();

			if (!id) {
				const card = newContactCard(await this.#addressBook(account), input);
				const result = pick(await this.#link.call([["ContactCard/set", { accountId: account.id, create: { c: card } }, "s"]]), "s", "ContactCard/set");
				refusal(result, "notCreated", "c");
				this.#moved(result);
				const created = isFields(result.created) && isFields(result.created.c) ? text(result.created.c.id) : "";

				if (!created) {
					throw new Error(t("The server did not confirm the new contact"));
				}

				return view(await this.#refresh(account, created, { ...card, id: created }));
			}

			const [current] = await this.#fetch(account, [id]);

			if (!current) {
				this.#cards.delete(id);
				await this.#persist();
				throw new Error(t("Contact not found"));
			}

			const patch = contactPatch(current, input);

			if (Object.keys(patch).length === 0) {
				this.#cards.set(id, current);
				return view(current);
			}

			const result = pick(await this.#link.call([["ContactCard/set", { accountId: account.id, update: { [id]: patch } }, "s"]]), "s", "ContactCard/set");
			refusal(result, "notUpdated", id);
			this.#moved(result);
			return view(await this.#refresh(account, id, current));
		});
	}

	deleteContact(id: string): Promise<void> {
		return this.#serial(async () => {
			await this.#restore();
			const account = await this.#account();
			const result = pick(await this.#link.call([["ContactCard/set", { accountId: account.id, destroy: [id] }, "s"]]), "s", "ContactCard/set");
			const failed = isFields(result.notDestroyed) ? result.notDestroyed[id] : undefined;

			if (isFields(failed) && failed.type !== "notFound") {
				refusal(result, "notDestroyed", id);
			}

			this.#moved(result);
			this.#cards.delete(id);
			await this.#persist();
		});
	}

	#moved(result: Fields): void {
		if (this.#state && text(result.oldState) === this.#state && text(result.newState)) {
			this.#state = text(result.newState);
		}
	}

	async #account(): Promise<Account> {
		const account = await this.#link.account();
		this.#offered = account !== null;

		if (!account) {
			throw new Error(UNAVAILABLE);
		}

		if (this.#owner && this.#owner !== account.id) {
			this.#cards.clear();
			this.#state = "";
			this.#book = "";
		}

		this.#owner = account.id;
		return account;
	}

	async #restore(): Promise<void> {
		if (this.#restored) {
			return;
		}

		this.#restored = true;
		const saved = await this.#store?.get(STORE_KEY).catch(() => undefined);

		if (!isFields(saved) || saved.version !== 1 || typeof saved.account !== "string" || typeof saved.state !== "string" || !Array.isArray(saved.cards)) {
			return;
		}

		this.#owner = saved.account;
		this.#state = saved.state;

		for (const card of saved.cards.filter(isFields).slice(0, MAX_CONTACTS)) {
			if (text(card.id)) this.#cards.set(text(card.id), card);
		}
	}

	async #persist(): Promise<void> {
		await this.#store?.put(STORE_KEY, { version: 1, account: this.#owner, state: this.#state, cards: [...this.#cards.values()] }).catch(() => undefined);
	}

	async #fetch(account: Account, ids: string[]): Promise<Fields[]> {
		const found: Fields[] = [];

		for (const batch of chunks(ids, account.maxGet)) {
			const result = pick(
				await this.#link.call([["ContactCard/get", { accountId: account.id, ids: batch, properties: PROPERTIES }, "g"]]),
				"g",
				"ContactCard/get",
			);
			found.push(...(Array.isArray(result.list) ? result.list : []).filter(isFields).filter((card) => text(card.id)));
		}

		return found;
	}

	async #refresh(account: Account, id: string, fallback: Fields): Promise<Fields> {
		const card = (await this.#fetch(account, [id]).catch(() => []))[0] ?? fallback;
		this.#cards.set(id, card);
		await this.#persist();
		return card;
	}

	async #addressBook(account: Account): Promise<string> {
		if (this.#book) {
			return this.#book;
		}

		const result = pick(await this.#link.call([["AddressBook/get", { accountId: account.id, ids: null }, "b"]]), "b", "AddressBook/get");
		const books = (Array.isArray(result.list) ? result.list : []).filter(isFields).filter((book) => text(book.id));
		const writable = books.filter((book) => !isFields(book.myRights) || book.myRights.mayWrite !== false);
		const chosen = writable.find((book) => book.isDefault === true) ?? writable[0];

		if (!chosen) {
			throw new Error(t("No address book was found on your contacts server"));
		}

		this.#book = text(chosen.id);
		return this.#book;
	}

	async #sync(account: Account): Promise<void> {
		if (this.#state) {
			try {
				await this.#advance(account);
				return;
			} catch (error) {
				if (!(error instanceof JmapFailure) || error.type !== "cannotCalculateChanges") {
					throw error;
				}
			}
		}

		await this.#reload(account);
	}

	async #advance(account: Account): Promise<void> {
		let changed = false;

		for (let round = 0; round < 200; round += 1) {
			const result = pick(
				await this.#link.call([["ContactCard/changes", { accountId: account.id, sinceState: this.#state, maxChanges: CHANGES_PAGE }, "c"]]),
				"c",
				"ContactCard/changes",
			);
			const wanted = [...new Set([...texts(result.created), ...texts(result.updated)])];
			const removed = texts(result.destroyed);
			const cards = wanted.length > 0 ? await this.#fetch(account, wanted) : [];

			for (const id of [...removed, ...wanted]) this.#cards.delete(id);
			for (const card of cards) this.#cards.set(text(card.id), card);

			changed ||= wanted.length > 0 || removed.length > 0 || text(result.newState) !== this.#state;
			this.#state = text(result.newState) || this.#state;

			if (result.hasMoreChanges !== true) {
				break;
			}
		}

		if (changed) {
			await this.#persist();
		}
	}

	async #reload(account: Account): Promise<void> {
		const query = (position: number): Invocation => ["ContactCard/query", { accountId: account.id, position, limit: QUERY_PAGE }, "q"];
		const first = await this.#link.call([["ContactCard/get", { accountId: account.id, ids: [], properties: ["id"] }, "s"], query(0)]);
		const state = text(pick(first, "s", "ContactCard/get").state);
		const ids: string[] = [];
		let page = texts(pick(first, "q", "ContactCard/query").ids);

		while (page.length > 0 && ids.length < MAX_CONTACTS) {
			const known = new Set(ids);
			const added = page.filter((id) => !known.has(id));

			if (added.length === 0) {
				break;
			}

			ids.push(...added);
			page = texts(pick(await this.#link.call([query(ids.length)]), "q", "ContactCard/query").ids);
		}

		const cards = await this.#fetch(account, ids.slice(0, MAX_CONTACTS));
		this.#cards.clear();
		for (const card of cards) this.#cards.set(text(card.id), card);
		this.#state = state;
		await this.#persist();
	}
}
