import { invalidJsContactProperties, jsContactToVCard, MAX_VCARD_BYTES, patchJsContact, vcardToJsContact } from "@rabbitmail/protocol";
import { ContactError, type ContactRepository, type StoredContact } from "../database/contact-repository.ts";
import { readBlob } from "./blobs.ts";
import { inlineMedia, mediaHash } from "./contact-blobs.ts";
import { changesResponse, changesSince, currentState, pick, window } from "./state.ts";
import {
	JmapError,
	LIMITS,
	bool,
	invalid,
	isObject,
	setError,
	stringList,
	unsignedInt,
	type JmapCall,
	type Json,
	type JsonObject,
	type Method,
	type SetError,
} from "./types.ts";

const BOOK = "default";
const BOOK_STATE = "1";
const BOOK_PROPERTIES = ["id", "name", "description", "sortOrder", "isDefault", "isSubscribed", "shareWith", "myRights"];
const TEXT_FILTERS = [
	"text",
	"name",
	"name/given",
	"name/surname",
	"name/surname2",
	"nickname",
	"organization",
	"email",
	"phone",
	"onlineService",
	"address",
	"note",
];
const DATE_FILTERS = ["createdBefore", "createdAfter", "updatedBefore", "updatedAfter"];
const SORTS = ["created", "updated", "name/given", "name/surname", "name/surname2"];
const UTC_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

interface Entry {
	contact: StoredContact;
	card: JsonObject;
}

function repository(call: JmapCall): ContactRepository {
	const contacts = call.services.contacts;

	if (!contacts) {
		throw new JmapError("unknownMethod");
	}

	return contacts;
}

function book(): JsonObject {
	return {
		id: BOOK,
		name: "Contacts",
		description: null,
		sortOrder: 0,
		isDefault: true,
		isSubscribed: true,
		shareWith: null,
		myRights: { mayRead: true, mayWrite: true, mayShare: false, mayDelete: false },
	};
}

function view(contact: StoredContact): JsonObject | null {
	const card = vcardToJsContact(contact.vcard, contact.uid) as JsonObject | null;

	if (!card) {
		return null;
	}

	for (const media of Object.values(isObject(card.media) ? card.media : {})) {
		const inline = isObject(media) ? inlineMedia(media.uri) : null;

		if (inline && isObject(media)) {
			delete media.uri;
			media.blobId = `C${contact.id}${mediaHash(inline.bytes)}`;
			media.mediaType = typeof media.mediaType === "string" ? media.mediaType : inline.type;
		}
	}

	return {
		...card,
		id: contact.id,
		addressBookIds: { [BOOK]: true },
		updated: typeof card.updated === "string" ? card.updated : contact.updatedAt.replace(/\.\d+Z$/u, "Z"),
	};
}

async function entries(call: JmapCall): Promise<Entry[]> {
	const list: Entry[] = [];

	for (const contact of await repository(call).list(call.accountId)) {
		const card = view(contact);

		if (card) {
			list.push({ contact, card });
		}
	}

	return list;
}

export const addressBookGet: Method = async (call, args) => {
	repository(call);
	const ids = stringList(args.ids, "ids");
	const properties = stringList(args.properties, "properties");
	const unknown = (properties ?? []).find((property) => !BOOK_PROPERTIES.includes(property));

	if (unknown !== undefined) {
		throw invalid(`Unknown property ${unknown}`);
	}

	if (ids && ids.length > LIMITS.maxObjectsInGet) {
		throw new JmapError("requestTooLarge", `At most ${LIMITS.maxObjectsInGet} ids can be read at once`);
	}

	const wanted = ids ? [...new Set(ids)] : [BOOK];
	return {
		accountId: call.accountId,
		state: BOOK_STATE,
		list: wanted.includes(BOOK) ? [pick(book(), properties)] : [],
		notFound: wanted.filter((id) => id !== BOOK),
	};
};

export const addressBookChanges: Method = async (call, args) => {
	repository(call);

	if (typeof args.sinceState !== "string") {
		throw invalid("sinceState must be a string");
	}

	if (args.sinceState !== BOOK_STATE) {
		throw new JmapError("cannotCalculateChanges", "This state is not known. Fetch everything again");
	}

	return { accountId: call.accountId, oldState: BOOK_STATE, newState: BOOK_STATE, hasMoreChanges: false, created: [], updated: [], destroyed: [] };
};

export const addressBookSet: Method = async (call, args) => {
	repository(call);

	if (typeof args.ifInState === "string" && args.ifInState !== BOOK_STATE) {
		throw new JmapError("stateMismatch");
	}

	const create = args.create === undefined || args.create === null ? {} : args.create;
	const update = args.update === undefined || args.update === null ? {} : args.update;
	const destroy = stringList(args.destroy, "destroy") ?? [];

	if (!isObject(create) || !isObject(update)) {
		throw invalid("create and update must be objects");
	}

	const updated: JsonObject = {};
	const notUpdated: JsonObject = {};

	for (const [id, patch] of Object.entries(update)) {
		if (id !== BOOK) {
			notUpdated[id] = setError("notFound");
		} else if (isObject(patch) && Object.entries(patch).every(([key, value]) => JSON.stringify(book()[key]) === JSON.stringify(value))) {
			updated[id] = null;
		} else {
			notUpdated[id] = setError("forbidden", "The address book of a mailbox cannot be changed");
		}
	}

	return {
		accountId: call.accountId,
		oldState: BOOK_STATE,
		newState: BOOK_STATE,
		created: null,
		updated: Object.keys(updated).length > 0 ? updated : null,
		destroyed: null,
		notCreated: Object.fromEntries(Object.keys(create).map((id) => [id, setError("forbidden", "A mailbox has one address book")])),
		notUpdated,
		notDestroyed: Object.fromEntries(
			destroy.map((id) => [id, setError(id === BOOK ? "forbidden" : "notFound", id === BOOK ? "The address book of a mailbox cannot be removed" : undefined)]),
		),
	};
};

export const contactCardGet: Method = async (call, args) => {
	const ids = stringList(args.ids, "ids");
	const properties = stringList(args.properties, "properties");
	const contacts = repository(call);
	const state = await currentState(call, "contact");

	if (ids && ids.length > LIMITS.maxObjectsInGet) {
		throw new JmapError("requestTooLarge", `At most ${LIMITS.maxObjectsInGet} ids can be read at once`);
	}

	const list: Json[] = [];
	const notFound: string[] = [];

	if (!ids) {
		const all = await entries(call);

		if (all.length > LIMITS.maxObjectsInGet) {
			throw new JmapError("requestTooLarge", `There are more than ${LIMITS.maxObjectsInGet} contacts. Query for ids and read them in parts`);
		}

		list.push(...all.map((entry) => pick(entry.card, properties)));
	}

	for (const id of new Set(ids ?? [])) {
		const contact = /^[0-9a-f-]{36}$/u.test(id) ? await contacts.byId(call.accountId, id) : null;
		const card = contact ? view(contact) : null;

		if (card) {
			list.push(pick(card, properties));
		} else {
			notFound.push(id);
		}
	}

	return { accountId: call.accountId, state, list, notFound };
};

export const contactCardChanges: Method = async (call, args) => {
	repository(call);
	return (await changesResponse(call, "contact", args)).response;
};

function strings(value: Json | undefined, into: string[] = []): string[] {
	if (typeof value === "string") {
		into.push(value);
	} else if (Array.isArray(value)) {
		value.forEach((item) => strings(item, into));
	} else if (isObject(value)) {
		Object.values(value).forEach((item) => strings(item, into));
	}

	return into;
}

function fields(map: Json | undefined, keys: string[]): string[] {
	return Object.values(isObject(map) ? map : {}).flatMap((entry) =>
		isObject(entry) ? keys.map((key) => entry[key]).filter((value): value is string => typeof value === "string") : [],
	);
}

function components(holder: Json | undefined, kind?: string): string[] {
	const list = isObject(holder) && Array.isArray(holder.components) ? holder.components : [];
	return list
		.filter((component): component is JsonObject => isObject(component) && component.kind !== "separator" && (kind === undefined || component.kind === kind))
		.map((component) => component.value)
		.filter((value): value is string => typeof value === "string");
}

function haystack(card: JsonObject, filter: string): string[] {
	const name = isObject(card.name) ? card.name : {};

	switch (filter) {
		case "text":
			return strings(Object.fromEntries(Object.entries(card).filter(([key]) => !["media", "id", "addressBookIds", "@type", "version"].includes(key))));
		case "name":
			return [...components(name), ...(typeof name.full === "string" ? [name.full] : [])];
		case "name/given":
		case "name/surname":
		case "name/surname2":
			return components(name, filter.slice(5));
		case "nickname":
			return fields(card.nicknames, ["name"]);
		case "organization":
			return fields(card.organizations, ["name"]);
		case "email":
			return fields(card.emails, ["address", "label"]);
		case "phone":
			return fields(card.phones, ["number", "label"]);
		case "onlineService":
			return fields(card.onlineServices, ["service", "uri", "user", "label"]);
		case "address":
			return Object.values(isObject(card.addresses) ? card.addresses : {}).flatMap((address) => [
				...components(address),
				...(isObject(address) && typeof address.full === "string" ? [address.full] : []),
			]);
		default:
			return fields(card.notes, ["note"]);
	}
}

export function needles(query: string): string[] {
	const found: string[] = [];
	let current = "";
	let quote = "";

	for (let index = 0; index < query.length; index += 1) {
		const character = query[index]!;

		if (character === "\\" && index + 1 < query.length && ['"', "'", "\\"].includes(query[index + 1]!)) {
			current += query[index + 1];
			index += 1;
		} else if (quote) {
			if (character === quote) {
				found.push(current);
				current = "";
				quote = "";
			} else {
				current += character;
			}
		} else if ((character === '"' || character === "'") && current === "" && query.indexOf(character, index + 1) > index) {
			quote = character;
		} else if (/\s/u.test(character)) {
			found.push(current);
			current = "";
		} else {
			current += character;
		}
	}

	return [...found, current].map((needle) => needle.trim().toLowerCase()).filter(Boolean);
}

function created(entry: Entry): string {
	return typeof entry.card.created === "string" ? entry.card.created : (entry.card.updated as string);
}

function matcher(filter: Json | undefined): (entry: Entry) => boolean {
	if (filter === undefined || filter === null) {
		return () => true;
	}

	if (!isObject(filter)) {
		throw invalid("filter must be an object");
	}

	if ("operator" in filter) {
		if (!Array.isArray(filter.conditions) || !["AND", "OR", "NOT"].includes(filter.operator as string)) {
			throw invalid("A filter operator needs AND, OR or NOT and a list of conditions");
		}

		const parts = filter.conditions.map(matcher);
		return filter.operator === "AND"
			? (entry) => parts.every((part) => part(entry))
			: filter.operator === "OR"
				? (entry) => parts.some((part) => part(entry))
				: (entry) => !parts.some((part) => part(entry));
	}

	const checks: Array<(entry: Entry) => boolean> = [];

	for (const [key, value] of Object.entries(filter)) {
		if (typeof value !== "string") {
			throw invalid(`${key} must be a string`);
		}

		if (TEXT_FILTERS.includes(key)) {
			const wanted = needles(value);
			checks.push((entry) => {
				const text = haystack(entry.card, key).join("\n").toLowerCase();
				return wanted.every((needle) => text.includes(needle));
			});
		} else if (DATE_FILTERS.includes(key)) {
			if (!UTC_DATE.test(value) || Number.isNaN(Date.parse(value))) {
				throw invalid(`${key} must be a date and time in UTC`);
			}

			const limit = Date.parse(value);
			const before = key.endsWith("Before");
			checks.push((entry) => {
				const time = Date.parse(key.startsWith("created") ? created(entry) : (entry.card.updated as string));
				return before ? time < limit : time >= limit;
			});
		} else if (key === "inAddressBook") {
			checks.push(() => value === BOOK);
		} else if (key === "uid") {
			checks.push((entry) => entry.card.uid === value);
		} else if (key === "hasMember") {
			checks.push((entry) => isObject(entry.card.members) && entry.card.members[value] === true);
		} else if (key === "kind") {
			checks.push((entry) => (typeof entry.card.kind === "string" ? entry.card.kind : "individual") === value);
		} else {
			throw new JmapError("unsupportedFilter", `Contacts cannot be filtered by ${key}`);
		}
	}

	return (entry) => checks.every((check) => check(entry));
}

function queried(all: Entry[], args: JsonObject): Entry[] {
	const matches = matcher(args.filter);
	const sort = args.sort === undefined || args.sort === null ? [] : args.sort;

	if (!Array.isArray(sort)) {
		throw invalid("sort must be a list");
	}

	const comparators = sort.map((item) => {
		if (!isObject(item) || typeof item.property !== "string") {
			throw invalid("Each sort entry needs a property");
		}

		if (!SORTS.includes(item.property)) {
			throw new JmapError("unsupportedSort", `Contacts cannot be sorted by ${item.property}`);
		}

		const property = item.property;
		const direction = bool(item.isAscending, "isAscending", true) ? 1 : -1;
		const key = (entry: Entry) =>
			property === "created"
				? created(entry)
				: property === "updated"
					? (entry.card.updated as string)
					: (components(entry.card.name, property.slice(5))[0] ?? "");
		return (left: Entry, right: Entry) =>
			direction *
			(property.startsWith("name/")
				? key(left).localeCompare(key(right), undefined, { sensitivity: "base" })
				: key(left) < key(right)
					? -1
					: key(left) > key(right)
						? 1
						: 0);
	});

	return all.filter(matches).sort((left, right) => {
		for (const compare of comparators) {
			const order = compare(left, right);

			if (order !== 0) {
				return order;
			}
		}

		return left.contact.id < right.contact.id ? -1 : left.contact.id > right.contact.id ? 1 : 0;
	});
}

export const contactCardQuery: Method = async (call, args) => {
	const result = queried(await entries(call), args);
	const page = window(result, args, (entry) => entry.contact.id);
	return {
		accountId: call.accountId,
		queryState: await currentState(call, "contact"),
		canCalculateChanges: true,
		position: page.position,
		ids: page.ids,
		...(bool(args.calculateTotal, "calculateTotal", false) && { total: page.total }),
		...(page.limit !== null && { limit: page.limit }),
	};
};

export const contactCardQueryChanges: Method = async (call, args) => {
	repository(call);

	if (typeof args.sinceQueryState !== "string") {
		throw invalid("sinceQueryState must be a string");
	}

	const maxChanges = unsignedInt(args.maxChanges, "maxChanges");
	const set = await changesSince(call, "contact", args.sinceQueryState, null);

	if (set.hasMoreChanges) {
		throw new JmapError("cannotCalculateChanges");
	}

	const result = queried(await entries(call), args);
	const changed = new Set(set.changes.map((change) => change.id));
	const removed = [...changed];
	const added: Json[] = [];

	for (const [index, entry] of result.entries()) {
		if (changed.has(entry.contact.id)) {
			added.push({ id: entry.contact.id, index });
		}
	}

	if (maxChanges !== null && removed.length + added.length > maxChanges) {
		throw new JmapError("tooManyChanges");
	}

	return {
		accountId: call.accountId,
		oldQueryState: args.sinceQueryState,
		newQueryState: set.newState,
		...(bool(args.calculateTotal, "calculateTotal", false) && { total: result.length }),
		removed,
		added,
	};
};

async function prepared(call: JmapCall, input: JsonObject, uid: string | null): Promise<{ vcard: string; card: JsonObject } | SetError> {
	const card: JsonObject = { ...input };
	const books = card.addressBookIds;
	delete card.id;
	delete card.addressBookIds;

	if (books !== undefined && !(isObject(books) && Object.keys(books).length === 1 && books[BOOK] === true)) {
		return setError("invalidProperties", "A contact belongs to the one address book of the mailbox", ["addressBookIds"]);
	}

	card["@type"] = card["@type"] ?? "Card";
	card.version = card.version ?? "1.0";
	card.uid = card.uid ?? uid ?? crypto.randomUUID();
	const wrong = invalidJsContactProperties(card as never);

	if (uid !== null && card.uid !== uid) {
		wrong.push("uid");
	}

	if (wrong.length > 0) {
		return setError("invalidProperties", "These properties do not have the form JSContact gives them", wrong);
	}

	const media = isObject(card.media) ? structuredClone(card.media) : null;

	for (const [id, entry] of Object.entries(media ?? {})) {
		if (!isObject(entry)) {
			continue;
		}

		if (entry.blobId === undefined) {
			if (typeof entry.uri !== "string") {
				return setError("invalidProperties", "A media entry needs an address or an uploaded file", [`media/${id}`]);
			}

			continue;
		}

		const blobId = entry.blobId as string;
		const blob = await readBlob(call, blobId);
		const type = (blob?.type ?? "").split(";")[0]!.trim().toLowerCase();

		if (!blob) {
			return { ...setError("blobNotFound", "The uploaded file does not exist or has expired"), notFound: [blobId] };
		}

		if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u.test(type) || (entry.kind === "photo" && !/^image\/(?:jpeg|png|gif|webp|avif|heic|bmp)$/u.test(type))) {
			return setError("invalidProperties", "The picture of a contact must be an image", [`media/${id}/blobId`]);
		}

		delete entry.blobId;
		entry.uri = `data:${type};base64,${Buffer.from(blob.bytes).toString("base64")}`;
		entry.mediaType = typeof entry.mediaType === "string" ? entry.mediaType : type;
	}

	if (media) {
		card.media = media;
	}

	card.updated = new Date().toISOString().replace(/\.\d+Z$/u, "Z");

	if (uid === null) {
		card.created = card.created ?? card.updated;
	}

	const vcard = jsContactToVCard(card as never);

	if (new TextEncoder().encode(vcard).length > MAX_VCARD_BYTES) {
		return setError("tooLarge", `A contact can take up to ${Math.floor(MAX_VCARD_BYTES / 1024)} KiB with its pictures`);
	}

	return { vcard, card };
}

function changedProperties(stored: JsonObject, sent: JsonObject): JsonObject {
	return Object.fromEntries(Object.entries(stored).filter(([key, value]) => JSON.stringify(sent[key]) !== JSON.stringify(value)));
}

function storeError(error: unknown): SetError {
	if (!(error instanceof ContactError)) {
		throw error;
	}

	if (error.message.includes("UID")) {
		return setError("invalidProperties", "Another contact already has this uid", ["uid"]);
	}

	return error.message.includes("at most") ? setError("overQuota", error.message) : setError("invalidProperties", error.message);
}

export const contactCardSet: Method = async (call, args) => {
	const contacts = repository(call);
	const oldState = await currentState(call, "contact");

	if (typeof args.ifInState === "string" && args.ifInState !== oldState) {
		throw new JmapError("stateMismatch");
	}

	const create = args.create === undefined || args.create === null ? {} : args.create;
	const update = args.update === undefined || args.update === null ? {} : args.update;
	const destroy = stringList(args.destroy, "destroy") ?? [];

	if (!isObject(create) || !isObject(update)) {
		throw invalid("create and update must be objects");
	}

	if (Object.keys(create).length + Object.keys(update).length + destroy.length > LIMITS.maxObjectsInSet) {
		throw new JmapError("requestTooLarge");
	}

	const created: JsonObject = {};
	const notCreated: JsonObject = {};
	const updated: JsonObject = {};
	const notUpdated: JsonObject = {};
	const destroyed: string[] = [];
	const notDestroyed: JsonObject = {};
	const stored = async (id: string) => (/^[0-9a-f-]{36}$/u.test(id) ? contacts.byId(call.accountId, id) : null);

	for (const [creationId, value] of Object.entries(create)) {
		if (!isObject(value)) {
			notCreated[creationId] = setError("invalidProperties", "A contact must be an object");
			continue;
		}

		if (value.id !== undefined) {
			notCreated[creationId] = setError("invalidProperties", "The server chooses the id", ["id"]);
			continue;
		}

		const ready = await prepared(call, value, null);

		if ("type" in ready) {
			notCreated[creationId] = ready;
			continue;
		}

		try {
			const saved = await contacts.put(call.accountId, `${crypto.randomUUID()}.vcf`, ready.vcard);
			const card = view(saved.contact);
			call.createdIds.set(creationId, saved.contact.id);
			created[creationId] = card ? changedProperties(card, value) : { id: saved.contact.id };
		} catch (error) {
			notCreated[creationId] = storeError(error);
		}
	}

	for (const [id, patch] of Object.entries(update)) {
		const existing = await stored(id);
		const current = existing ? view(existing) : null;

		if (!existing || !current) {
			notUpdated[id] = setError("notFound");
			continue;
		}

		if (!isObject(patch)) {
			notUpdated[id] = setError("invalidPatch", "A change must be an object");
			continue;
		}

		if (Object.keys(patch).some((path) => path === "id" || path.startsWith("id/"))) {
			notUpdated[id] = setError("invalidProperties", "The id cannot be changed", ["id"]);
			continue;
		}

		const patched = patchJsContact(current as never, patch as never);

		if (typeof patched === "string") {
			notUpdated[id] = setError("invalidPatch", `${patched} cannot be changed, because the part it belongs to does not exist`);
			continue;
		}

		const ready = await prepared(call, patched as JsonObject, existing.uid);

		if ("type" in ready) {
			notUpdated[id] = ready;
			continue;
		}

		try {
			const saved = await contacts.put(call.accountId, existing.resourceName, ready.vcard);
			const card = view(saved.contact);
			const changed = card ? changedProperties(card, patched as JsonObject) : {};
			updated[id] = Object.keys(changed).length > 0 ? changed : null;
		} catch (error) {
			notUpdated[id] = storeError(error);
		}
	}

	for (const id of destroy) {
		const existing = await stored(id);

		if (existing && (await contacts.delete(call.accountId, existing.resourceName))) {
			destroyed.push(id);
		} else {
			notDestroyed[id] = setError("notFound");
		}
	}

	return {
		accountId: call.accountId,
		oldState,
		newState: await currentState(call, "contact"),
		created: Object.keys(created).length > 0 ? created : null,
		updated: Object.keys(updated).length > 0 ? updated : null,
		destroyed: destroyed.length > 0 ? destroyed : null,
		notCreated,
		notUpdated,
		notDestroyed,
	};
};

export const contactCardCopy: Method = async (call, args) => {
	repository(call);

	if (typeof args.fromAccountId !== "string") {
		throw invalid("fromAccountId is needed");
	}

	if (args.fromAccountId === call.accountId) {
		throw invalid("Contacts can only be copied between two different accounts");
	}

	throw new JmapError("fromAccountNotFound");
};
