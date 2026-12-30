import type { MailSummary } from "@rabbitmail/protocol";
import { ImapMailboxError, type ImapMailboxEntry } from "../imap/mailbox-store.ts";
import { StorageQuotaExceededError } from "../services/quota-service.ts";
import { emailBlobId, readBlob } from "./blobs.ts";
import { ComposeBlobError, ComposeError, composeMessage } from "./compose.ts";
import { listFolders } from "./mailboxes.ts";
import {
	CONTENT_PROPERTIES,
	bodyPropertyList,
	bodyText,
	contentProperties,
	headerRequest,
	headerText,
	parseMessage,
	rawHeaders,
	type BodyOptions,
	type RawHeader,
} from "./message.ts";
import { changesResponse, changesSince, currentState, window } from "./state.ts";
import { baseSubject, summariesOf, threadIds } from "./threads.ts";
import {
	JmapError,
	LIMITS,
	bool,
	invalid,
	isObject,
	resolveId,
	setError,
	stringList,
	unsignedInt,
	type JmapCall,
	type Json,
	type JsonObject,
	type Method,
	type SetError,
} from "./types.ts";

export interface EmailRow {
	id: string;
	entries: ImapMailboxEntry[];
	time: number;
	receivedAt: string;
	size: number;
	keywords: Set<string>;
	mailboxNames: Set<string>;
}

interface QueryRow extends EmailRow {
	summary?: MailSummary | null;
	content?: { text: string; headers: RawHeader[] } | null;
	thread?: string;
}

type Tri = boolean | null;
type Predicate = (row: QueryRow) => Tri;

interface QueryPlan {
	needsSummary: boolean;
	needsThreads: boolean;
	folderNames: Map<string, string>;
	threads: Map<string, QueryRow[]>;
}

const METADATA = new Set(["id", "blobId", "threadId", "mailboxIds", "keywords", "size", "receivedAt"]);
const DEFAULT_PROPERTIES = [
	"id",
	"blobId",
	"threadId",
	"mailboxIds",
	"keywords",
	"size",
	"receivedAt",
	"messageId",
	"inReplyTo",
	"references",
	"sender",
	"from",
	"to",
	"cc",
	"bcc",
	"replyTo",
	"subject",
	"sentAt",
	"hasAttachment",
	"preview",
	"bodyValues",
	"textBody",
	"htmlBody",
	"attachments",
];
const PARSE_PROPERTIES = DEFAULT_PROPERTIES.filter((property) => !METADATA.has(property));
const SYSTEM_KEYWORDS: Record<string, string> = { "\\seen": "$seen", "\\flagged": "$flagged", "\\answered": "$answered", "\\draft": "$draft" };
const SYSTEM_FLAGS: Record<string, string> = { $seen: "\\Seen", $flagged: "\\Flagged", $answered: "\\Answered", $draft: "\\Draft" };
const KEYWORD = /^[\x21\x23\x24\x26\x27\x2b-\x5b\x5e-\x7a\x7c-\x7e]{1,255}$/u;
const CREATE_PROPERTIES = new Set([
	"mailboxIds",
	"keywords",
	"receivedAt",
	"messageId",
	"inReplyTo",
	"references",
	"sender",
	"from",
	"to",
	"cc",
	"bcc",
	"replyTo",
	"subject",
	"sentAt",
	"bodyStructure",
	"bodyValues",
	"textBody",
	"htmlBody",
	"attachments",
]);
const FILTER_KEYS = new Set([
	"inMailbox",
	"inMailboxOtherThan",
	"before",
	"after",
	"minSize",
	"maxSize",
	"allInThreadHaveKeyword",
	"someInThreadHaveKeyword",
	"noneInThreadHaveKeyword",
	"hasKeyword",
	"notKeyword",
	"hasAttachment",
	"text",
	"from",
	"to",
	"cc",
	"bcc",
	"subject",
	"body",
	"header",
]);
const MAX_SNIPPETS = 100;

function keywordOf(flag: string): string | null {
	const lower = flag.toLowerCase();

	if (lower.startsWith("\\")) {
		return SYSTEM_KEYWORDS[lower] ?? null;
	}

	return lower;
}

function flagOf(keyword: string): string {
	return SYSTEM_FLAGS[keyword.toLowerCase()] ?? keyword;
}

export async function emailRows(call: JmapCall): Promise<Map<string, EmailRow>> {
	const rows = new Map<string, EmailRow>();

	for (const entry of await call.index()) {
		let row = rows.get(entry.recordId);
		const time = Date.parse(entry.internalDate);

		if (!row) {
			row = {
				id: entry.recordId,
				entries: [],
				time: Number.isNaN(time) ? 0 : time,
				receivedAt: entry.internalDate,
				size: entry.size,
				keywords: new Set(),
				mailboxNames: new Set(),
			};
			rows.set(entry.recordId, row);
		} else if (!Number.isNaN(time) && time < row.time) {
			row.time = time;
			row.receivedAt = entry.internalDate;
		}

		row.entries.push(entry);
		row.mailboxNames.add(entry.mailbox);

		for (const flag of entry.flags) {
			const keyword = keywordOf(flag);

			if (keyword) {
				row.keywords.add(keyword);
			}
		}
	}

	return rows;
}

function utcDate(value: string): string {
	const date = new Date(value);
	return Number.isNaN(date.valueOf()) ? "1970-01-01T00:00:00Z" : date.toISOString().replace(/\.\d{3}Z$/u, "Z");
}

function metadata(row: EmailRow, properties: string[], folderIds: Map<string, string>, threads: Map<string, string>): JsonObject {
	const email: JsonObject = { id: row.id };

	for (const property of properties) {
		switch (property) {
			case "blobId":
				email.blobId = emailBlobId(row.id);
				break;
			case "threadId":
				email.threadId = threads.get(row.id) ?? null;
				break;
			case "mailboxIds":
				email.mailboxIds = Object.fromEntries([...row.mailboxNames].flatMap((name) => (folderIds.has(name) ? [[folderIds.get(name)!, true]] : [])));
				break;
			case "keywords":
				email.keywords = Object.fromEntries([...row.keywords].map((keyword) => [keyword, true]));
				break;
			case "size":
				email.size = row.size;
				break;
			case "receivedAt":
				email.receivedAt = utcDate(row.receivedAt);
				break;
		}
	}

	return email;
}

function emailProperties(value: Json | undefined, fallback: string[]): string[] {
	const properties = stringList(value, "properties") ?? fallback;

	for (const property of properties) {
		if (!METADATA.has(property) && !CONTENT_PROPERTIES.has(property) && !headerRequest(property)) {
			throw invalid(`Unknown property ${property}`);
		}
	}

	return properties;
}

function bodyOptions(args: JsonObject): BodyOptions {
	const maxBodyValueBytes = unsignedInt(args.maxBodyValueBytes, "maxBodyValueBytes") ?? 0;
	return {
		bodyProperties: bodyPropertyList(stringList(args.bodyProperties, "bodyProperties")),
		fetchTextBodyValues: bool(args.fetchTextBodyValues, "fetchTextBodyValues", false),
		fetchHTMLBodyValues: bool(args.fetchHTMLBodyValues, "fetchHTMLBodyValues", false),
		fetchAllBodyValues: bool(args.fetchAllBodyValues, "fetchAllBodyValues", false),
		maxBodyValueBytes: maxBodyValueBytes === 0 ? LIMITS.maxBodyValueBytes : Math.min(maxBodyValueBytes, LIMITS.maxBodyValueBytes),
	};
}

export const emailGet: Method = async (call, args) => {
	const ids = stringList(args.ids, "ids");

	if (!ids || ids.length > LIMITS.maxObjectsInGet) {
		throw new JmapError("requestTooLarge", `Between 1 and ${LIMITS.maxObjectsInGet} ids can be read at once`);
	}

	const properties = emailProperties(args.properties, DEFAULT_PROPERTIES);
	const options = bodyOptions(args);
	const rows = await emailRows(call);
	const folderIds = new Map((await listFolders(call)).map((folder) => [folder.fullName, folder.id]));
	const wanted = [...new Set(ids)];
	const found = wanted.filter((id) => rows.has(id));
	const threads = properties.includes("threadId") ? await threadIds(call, found) : new Map<string, string>();
	const content = properties.filter((property) => !METADATA.has(property));
	const list: Json[] = [];
	const notFound = wanted.filter((id) => !rows.has(id));

	for (const id of found) {
		const email = metadata(rows.get(id)!, properties, folderIds, threads);

		if (content.length > 0) {
			const raw = await call.services.mailboxStore.load(call.accountId, call.vault, id).catch(() => null);

			if (!raw) {
				notFound.push(id);
				continue;
			}

			const message = parseMessage(raw);

			try {
				Object.assign(email, contentProperties(message, emailBlobId(id), content, options));
			} finally {
				raw.fill(0);
				message.raw.fill(0);
			}
		}

		list.push(email);
	}

	return { accountId: call.accountId, state: await currentState(call, "email"), list, notFound };
};

export const emailChanges: Method = async (call, args) => (await changesResponse(call, "email", args)).response;

function keywordSet(value: Json | undefined): Set<string> | SetError {
	if (value === undefined || value === null) {
		return new Set();
	}

	if (!isObject(value)) {
		return setError("invalidProperties", "keywords must be an object", ["keywords"]);
	}

	const keywords = new Set<string>();

	for (const [keyword, on] of Object.entries(value)) {
		if (on !== true || !KEYWORD.test(keyword)) {
			return setError("invalidProperties", `${keyword} is not a valid keyword`, ["keywords"]);
		}

		keywords.add(keyword.toLowerCase());
	}

	if (keywords.size > 50) {
		return setError("invalidProperties", "A message can have at most 50 keywords", ["keywords"]);
	}

	return keywords;
}

function mailboxSet(call: JmapCall, value: Json | undefined, names: Map<string, string>): Set<string> | SetError {
	if (!isObject(value) || Object.keys(value).length === 0) {
		return setError("invalidProperties", "A message must be in at least one folder", ["mailboxIds"]);
	}

	const found = new Set<string>();

	for (const [idValue, on] of Object.entries(value)) {
		const name = names.get(resolveId(call, idValue));

		if (on !== true || name === undefined) {
			return setError("invalidProperties", "A folder in mailboxIds does not exist", ["mailboxIds"]);
		}

		found.add(name);
	}

	return found;
}

function storeFailure(error: unknown): SetError {
	if (error instanceof StorageQuotaExceededError) {
		return setError("overQuota", error.message);
	}

	if (error instanceof ImapMailboxError) {
		return setError("invalidProperties", error.message);
	}

	throw error;
}

async function store(call: JmapCall, raw: Uint8Array, names: Set<string>, keywords: Set<string>, receivedAt: Date): Promise<JsonObject | SetError> {
	if (raw.byteLength > call.services.maxMessageBytes()) {
		return setError("tooLarge", "The message is larger than this server accepts");
	}

	const [first, ...others] = [...names];
	const flags = [...keywords].map(flagOf);

	try {
		const added = await call.services.mailboxStore.append(call.accountId, await call.registration(), first!, raw, flags, receivedAt);
		call.changed();

		for (const name of others) {
			await call.services.mailboxStore.copy(call.accountId, first!, [added.uid], name);
		}

		const threads = await threadIds(call, [added.recordId]);
		return { id: added.recordId, blobId: emailBlobId(added.recordId), threadId: threads.get(added.recordId) ?? null, size: raw.byteLength };
	} catch (error) {
		return storeFailure(error);
	}
}

function receivedDate(value: Json | undefined): Date | SetError {
	if (value === undefined || value === null) {
		return new Date();
	}

	const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value) ? new Date(value) : null;
	return date && !Number.isNaN(date.valueOf()) ? date : setError("invalidProperties", "receivedAt must be a UTC date", ["receivedAt"]);
}

function isSetError(value: unknown): value is SetError {
	return (
		typeof value === "object" && value !== null && !(value instanceof Set) && !(value instanceof Date) && typeof (value as { type?: unknown }).type === "string"
	);
}

async function createEmail(call: JmapCall, value: Json, names: Map<string, string>): Promise<JsonObject | SetError> {
	if (!isObject(value)) {
		return setError("invalidProperties", "A message must be an object");
	}

	const unknown = Object.keys(value).filter((key) => !CREATE_PROPERTIES.has(key) && !key.startsWith("header:"));

	if (unknown.length > 0) {
		return setError("invalidProperties", "These properties cannot be set", unknown);
	}

	const mailboxes = mailboxSet(call, value.mailboxIds, names);
	const keywords = keywordSet(value.keywords);
	const receivedAt = receivedDate(value.receivedAt);

	for (const checked of [mailboxes, keywords, receivedAt]) {
		if (isSetError(checked)) {
			return checked;
		}
	}

	let raw: Buffer;

	try {
		raw = await composeMessage(value, {
			blob: (id) => readBlob(call, resolveId(call, id)),
			now: new Date(),
			domain: call.identity.email.slice(call.identity.email.lastIndexOf("@") + 1),
		});
	} catch (error) {
		if (error instanceof ComposeBlobError) {
			return { type: "blobNotFound", notFound: [error.blobId] };
		}

		if (error instanceof ComposeError) {
			return setError("invalidProperties", error.message, error.properties);
		}

		if (error instanceof JmapError) {
			return setError("invalidProperties", error.message);
		}

		throw error;
	}

	try {
		return await store(call, raw, mailboxes as Set<string>, keywords as Set<string>, receivedAt as Date);
	} finally {
		raw.fill(0);
	}
}

function patched(current: Set<string>, patch: JsonObject, property: string, keyOf: (key: string) => string | null): Set<string> | SetError | null {
	const whole = patch[property];
	const pieces = Object.entries(patch).filter(([key]) => key.startsWith(`${property}/`));

	if (whole === undefined && pieces.length === 0) {
		return null;
	}

	if (whole !== undefined && pieces.length > 0) {
		return setError("invalidPatch", `${property} is set both whole and in part`);
	}

	const next = new Set<string>();

	if (whole !== undefined) {
		if (!isObject(whole)) {
			return setError("invalidProperties", `${property} must be an object`, [property]);
		}

		for (const [key, on] of Object.entries(whole)) {
			const mapped = keyOf(key);

			if (on !== true || mapped === null) {
				return setError("invalidProperties", `${key} is not valid in ${property}`, [property]);
			}

			next.add(mapped);
		}

		return next;
	}

	for (const item of current) {
		next.add(item);
	}

	for (const [path, on] of pieces) {
		const mapped = keyOf(
			path
				.slice(property.length + 1)
				.replace(/~1/gu, "/")
				.replace(/~0/gu, "~"),
		);

		if (mapped === null || (on !== true && on !== null)) {
			return setError("invalidProperties", `${path} is not valid`, [path]);
		}

		if (on === true) {
			next.add(mapped);
		} else {
			next.delete(mapped);
		}
	}

	return next;
}

async function updateEmail(call: JmapCall, row: EmailRow, patch: Json, names: Map<string, string>): Promise<SetError | null> {
	if (!isObject(patch)) {
		return setError("invalidPatch");
	}

	const other = Object.keys(patch).filter(
		(key) => key !== "keywords" && key !== "mailboxIds" && !key.startsWith("keywords/") && !key.startsWith("mailboxIds/"),
	);

	if (other.length > 0) {
		return setError("invalidProperties", "Only keywords and mailboxIds can be changed", other);
	}

	const keywords = patched(row.keywords, patch, "keywords", (key) => (KEYWORD.test(key) ? key.toLowerCase() : null));
	const mailboxes = patched(row.mailboxNames, patch, "mailboxIds", (key) => names.get(resolveId(call, key)) ?? null);

	if (isSetError(keywords)) {
		return keywords;
	}

	if (isSetError(mailboxes)) {
		return mailboxes;
	}

	if (mailboxes && mailboxes.size === 0) {
		return setError("invalidProperties", "A message must be in at least one folder", ["mailboxIds"]);
	}

	if (keywords && keywords.size > 50) {
		return setError("invalidProperties", "A message can have at most 50 keywords", ["keywords"]);
	}

	const mailboxStore = call.services.mailboxStore;

	try {
		if (mailboxes) {
			const add = [...mailboxes].filter((name) => !row.mailboxNames.has(name));
			const remove = [...row.mailboxNames].filter((name) => !mailboxes.has(name));
			const uidsIn = (name: string) => row.entries.filter((entry) => entry.mailbox === name).map((entry) => entry.uid);

			if (add.length === 1 && remove.length === 1) {
				await mailboxStore.move(call.accountId, remove[0]!, uidsIn(remove[0]!), add[0]!);
			} else {
				const source = row.entries[0]!;

				for (const name of add) {
					await mailboxStore.copy(call.accountId, source.mailbox, [source.uid], name);
				}

				for (const name of remove) {
					await mailboxStore.expunge(call.accountId, name, uidsIn(name));
				}
			}

			if (add.length > 0 || remove.length > 0) {
				call.changed();
			}
		}

		if (keywords) {
			const add = [...keywords].filter((keyword) => !row.keywords.has(keyword)).map(flagOf);
			const gone = new Set([...row.keywords].filter((keyword) => !keywords.has(keyword)));
			const remove = [...new Set(row.entries.flatMap((entry) => entry.flags))].filter((flag) => gone.has(keywordOf(flag) ?? ""));

			if (add.length > 0 || remove.length > 0) {
				await mailboxStore.changeFlags(call.accountId, [row.id], add, remove);
				call.changed();
			}
		}
	} catch (error) {
		return storeFailure(error);
	}

	return null;
}

export const emailSet: Method = async (call, args) => {
	const oldState = await currentState(call, "email");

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

	const names = new Map((await listFolders(call)).map((folder) => [folder.id, folder.fullName]));
	const created: JsonObject = {};
	const notCreated: JsonObject = {};
	const updated: JsonObject = {};
	const notUpdated: JsonObject = {};
	const destroyed: string[] = [];
	const notDestroyed: JsonObject = {};

	for (const [creationId, value] of Object.entries(create)) {
		const result = await createEmail(call, value, names);

		if (isSetError(result)) {
			notCreated[creationId] = result;
		} else {
			created[creationId] = result;
			call.createdIds.set(creationId, result.id as string);
		}
	}

	for (const [idValue, patch] of Object.entries(update)) {
		const row = (await emailRows(call)).get(resolveId(call, idValue));

		if (!row) {
			notUpdated[idValue] = setError("notFound");
			continue;
		}

		const failure = await updateEmail(call, row, patch, names);

		if (failure) {
			notUpdated[idValue] = failure;
		} else {
			updated[idValue] = null;
		}
	}

	for (const idValue of destroy) {
		const id = resolveId(call, idValue);

		if (!(await emailRows(call)).has(id)) {
			notDestroyed[idValue] = setError("notFound");
			continue;
		}

		await call.services.mailboxStore.deleteRecords(call.accountId, [id]);
		call.changed();
		destroyed.push(idValue);
	}

	return {
		accountId: call.accountId,
		oldState,
		newState: await currentState(call, "email"),
		created: Object.keys(created).length > 0 ? created : null,
		updated: Object.keys(updated).length > 0 ? updated : null,
		destroyed: destroyed.length > 0 ? destroyed : null,
		notCreated: Object.keys(notCreated).length > 0 ? notCreated : null,
		notUpdated: Object.keys(notUpdated).length > 0 ? notUpdated : null,
		notDestroyed: Object.keys(notDestroyed).length > 0 ? notDestroyed : null,
	};
};

function looksLikeMessage(raw: Uint8Array): boolean {
	if (raw.byteLength === 0) {
		return false;
	}

	const message = parseMessage(raw);
	return rawHeaders(message.raw, message.root).some((header) => /^[\x21-\x39\x3b-\x7e]+$/u.test(header.name));
}

export const emailImport: Method = async (call, args) => {
	const oldState = await currentState(call, "email");

	if (typeof args.ifInState === "string" && args.ifInState !== oldState) {
		throw new JmapError("stateMismatch");
	}

	if (!isObject(args.emails)) {
		throw invalid("emails must be an object");
	}

	if (Object.keys(args.emails).length > LIMITS.maxObjectsInSet) {
		throw new JmapError("requestTooLarge");
	}

	const names = new Map((await listFolders(call)).map((folder) => [folder.id, folder.fullName]));
	const created: JsonObject = {};
	const notCreated: JsonObject = {};

	for (const [creationId, value] of Object.entries(args.emails)) {
		if (!isObject(value) || typeof value.blobId !== "string") {
			notCreated[creationId] = setError("invalidProperties", "A blobId is needed", ["blobId"]);
			continue;
		}

		const mailboxes = mailboxSet(call, value.mailboxIds, names);
		const keywords = keywordSet(value.keywords);
		const receivedAt = receivedDate(value.receivedAt);
		const failure = [mailboxes, keywords, receivedAt].find(isSetError);

		if (failure) {
			notCreated[creationId] = failure;
			continue;
		}

		const blob = await readBlob(call, resolveId(call, value.blobId));

		if (!blob) {
			notCreated[creationId] = setError("invalidProperties", "The blob does not exist", ["blobId"]);
			continue;
		}

		if (!looksLikeMessage(blob.bytes)) {
			notCreated[creationId] = setError("invalidEmail", "The blob is not an email message");
			continue;
		}

		const message = parseMessage(blob.bytes);
		const result = await store(call, message.raw, mailboxes as Set<string>, keywords as Set<string>, receivedAt as Date);

		if (isSetError(result)) {
			notCreated[creationId] = result;
		} else {
			created[creationId] = result;
			call.createdIds.set(creationId, result.id as string);
		}
	}

	return {
		accountId: call.accountId,
		oldState,
		newState: await currentState(call, "email"),
		created: Object.keys(created).length > 0 ? created : null,
		notCreated: Object.keys(notCreated).length > 0 ? notCreated : null,
	};
};

export const emailCopy: Method = async (call, args) => {
	if (typeof args.fromAccountId !== "string") {
		throw invalid("fromAccountId is needed");
	}

	if (args.fromAccountId === call.accountId) {
		throw invalid("Messages can only be copied between two different accounts");
	}

	throw new JmapError("fromAccountNotFound");
};

export const emailParse: Method = async (call, args) => {
	const blobIds = stringList(args.blobIds, "blobIds");

	if (!blobIds || blobIds.length > LIMITS.maxObjectsInGet) {
		throw new JmapError("requestTooLarge", `Between 1 and ${LIMITS.maxObjectsInGet} blobs can be read at once`);
	}

	const properties = emailProperties(args.properties, PARSE_PROPERTIES);
	const options = bodyOptions(args);
	const content = properties.filter((property) => !METADATA.has(property));
	const parsed: JsonObject = {};
	const notParsable: string[] = [];
	const notFound: string[] = [];

	for (const blobId of new Set(blobIds)) {
		const blob = await readBlob(call, blobId);

		if (!blob) {
			notFound.push(blobId);
			continue;
		}

		if (!looksLikeMessage(blob.bytes)) {
			notParsable.push(blobId);
			continue;
		}

		const message = parseMessage(blob.bytes);
		const email: JsonObject = {};

		for (const property of properties) {
			if (property === "blobId") {
				email.blobId = blobId;
			} else if (property === "size") {
				email.size = blob.bytes.byteLength;
			} else if (METADATA.has(property)) {
				email[property] = null;
			}
		}

		parsed[blobId] = { ...email, ...contentProperties(message, blobId, content, options) };
	}

	return {
		accountId: call.accountId,
		parsed: Object.keys(parsed).length > 0 ? parsed : null,
		notParsable: notParsable.length > 0 ? notParsable : null,
		notFound: notFound.length > 0 ? notFound : null,
	};
};

function words(value: Json | undefined, key: string): string[] {
	if (typeof value !== "string") {
		throw invalid(`${key} must be text`);
	}

	return value
		.toLowerCase()
		.split(/\s+/u)
		.map((word) => word.replace(/^"|"$/gu, ""))
		.filter(Boolean)
		.slice(0, 20);
}

function contains(text: string, terms: string[]): boolean {
	const lower = text.toLowerCase();
	return terms.every((term) => lower.includes(term));
}

function summaryFields(summary: MailSummary | null | undefined): Record<"from" | "to" | "cc" | "bcc" | "subject", string> {
	return {
		from: summary?.from ? `${summary.from.name} ${summary.from.address}` : "",
		to: summary?.to.join(" ") ?? "",
		cc: summary?.cc.join(" ") ?? "",
		bcc: summary?.bcc.join(" ") ?? "",
		subject: summary?.subject ?? "",
	};
}

function utcTime(value: Json | undefined, key: string): number {
	const time = typeof value === "string" ? Date.parse(value) : Number.NaN;

	if (Number.isNaN(time)) {
		throw invalid(`${key} must be a date`);
	}

	return time;
}

function condition(filter: JsonObject, plan: QueryPlan): Predicate {
	const checks: Predicate[] = [];

	for (const [key, value] of Object.entries(filter)) {
		if (!FILTER_KEYS.has(key)) {
			throw new JmapError("unsupportedFilter", `Messages cannot be filtered by ${key}`);
		}

		if (value === null) {
			continue;
		}

		switch (key) {
			case "inMailbox": {
				const name = typeof value === "string" ? plan.folderNames.get(value) : undefined;
				checks.push((row) => name !== undefined && row.mailboxNames.has(name));
				break;
			}
			case "inMailboxOtherThan": {
				const names = new Set((stringList(value, key) ?? []).map((id) => plan.folderNames.get(id)));
				checks.push((row) => [...row.mailboxNames].some((name) => !names.has(name)));
				break;
			}
			case "before": {
				const time = utcTime(value, key);
				checks.push((row) => row.time < time);
				break;
			}
			case "after": {
				const time = utcTime(value, key);
				checks.push((row) => row.time >= time);
				break;
			}
			case "minSize": {
				const size = unsignedInt(value, key) ?? 0;
				checks.push((row) => row.size >= size);
				break;
			}
			case "maxSize": {
				const size = unsignedInt(value, key) ?? 0;
				checks.push((row) => row.size < size);
				break;
			}
			case "hasKeyword":
			case "notKeyword":
			case "allInThreadHaveKeyword":
			case "someInThreadHaveKeyword":
			case "noneInThreadHaveKeyword": {
				if (typeof value !== "string") {
					throw invalid(`${key} must be a keyword`);
				}

				const keyword = value.toLowerCase();

				if (key === "hasKeyword") {
					checks.push((row) => row.keywords.has(keyword));
				} else if (key === "notKeyword") {
					checks.push((row) => !row.keywords.has(keyword));
				} else {
					plan.needsThreads = true;
					const members = (row: QueryRow) => plan.threads.get(row.thread ?? "") ?? [row];
					checks.push(
						key === "allInThreadHaveKeyword"
							? (row) => members(row).every((member) => member.keywords.has(keyword))
							: key === "someInThreadHaveKeyword"
								? (row) => members(row).some((member) => member.keywords.has(keyword))
								: (row) => !members(row).some((member) => member.keywords.has(keyword)),
					);
				}

				break;
			}
			case "hasAttachment": {
				const wanted = bool(value, key, false);
				plan.needsSummary = true;
				checks.push((row) => (row.summary === undefined ? null : (row.summary?.attachments.length ?? 0) > 0 === wanted));
				break;
			}
			case "from":
			case "to":
			case "cc":
			case "bcc":
			case "subject": {
				const terms = words(value, key);
				plan.needsSummary = true;
				checks.push((row) => (row.summary === undefined ? null : contains(summaryFields(row.summary)[key], terms)));
				break;
			}
			case "text": {
				const terms = words(value, key);
				plan.needsSummary = true;
				checks.push((row) => {
					if (row.summary === undefined) {
						return null;
					}

					if (contains(Object.values(summaryFields(row.summary)).join(" "), terms)) {
						return true;
					}

					return row.content === undefined ? null : row.content !== null && contains(row.content.text, terms);
				});
				break;
			}
			case "body": {
				const terms = words(value, key);
				checks.push((row) => (row.content === undefined ? null : row.content !== null && contains(row.content.text, terms)));
				break;
			}
			case "header": {
				const list = stringList(value, key) ?? [];

				if (list.length < 1 || list.length > 2) {
					throw invalid("header takes a name and an optional value");
				}

				const name = list[0]!.toLowerCase();
				const text = list[1]?.toLowerCase();
				checks.push((row) => {
					if (row.content === undefined) {
						return null;
					}

					return (
						row.content !== null &&
						row.content.headers.some(
							(header) => header.name.toLowerCase() === name && (text === undefined || headerText(header.value).toLowerCase().includes(text)),
						)
					);
				});
				break;
			}
		}
	}

	return (row) => {
		let unknown = false;

		for (const check of checks) {
			const result = check(row);

			if (result === false) {
				return false;
			}

			unknown ||= result === null;
		}

		return unknown ? null : true;
	};
}

function compile(filter: Json, plan: QueryPlan, depth: number): Predicate {
	if (!isObject(filter) || depth > 10) {
		throw invalid("filter is not valid");
	}

	if (!("operator" in filter)) {
		return condition(filter, plan);
	}

	if (!Array.isArray(filter.conditions) || !["AND", "OR", "NOT"].includes(filter.operator as string)) {
		throw invalid("A filter operator needs AND, OR or NOT and a list of conditions");
	}

	const parts = filter.conditions.map((item) => compile(item, plan, depth + 1));

	if (filter.operator === "AND") {
		return (row) => {
			let unknown = false;

			for (const part of parts) {
				const result = part(row);

				if (result === false) {
					return false;
				}

				unknown ||= result === null;
			}

			return unknown ? null : true;
		};
	}

	const any: Predicate = (row) => {
		let unknown = false;

		for (const part of parts) {
			const result = part(row);

			if (result === true) {
				return true;
			}

			unknown ||= result === null;
		}

		return unknown ? null : false;
	};

	if (filter.operator === "OR") {
		return any;
	}

	return (row) => {
		const result = any(row);
		return result === null ? null : !result;
	};
}

type Comparator = (left: QueryRow, right: QueryRow) => number;

function comparators(sort: Json | undefined, plan: QueryPlan): Comparator[] {
	if (sort === undefined || sort === null) {
		return [];
	}

	if (!Array.isArray(sort)) {
		throw invalid("sort must be a list");
	}

	return sort.map((item) => {
		if (!isObject(item) || typeof item.property !== "string") {
			throw invalid("A sort entry needs a property");
		}

		const direction = item.isAscending === false ? -1 : 1;
		const keyword = typeof item.keyword === "string" ? item.keyword.toLowerCase() : "";
		const text = (pickText: (summary: MailSummary | null | undefined) => string): Comparator => {
			plan.needsSummary = true;
			return (left, right) => direction * pickText(left.summary).localeCompare(pickText(right.summary), undefined, { sensitivity: "base" });
		};
		const flag = (pickFlag: (row: QueryRow) => boolean): Comparator => {
			if (!keyword) {
				throw invalid("This sort needs a keyword");
			}

			return (left, right) => direction * (Number(pickFlag(left)) - Number(pickFlag(right)));
		};
		const members = (row: QueryRow) => plan.threads.get(row.thread ?? "") ?? [row];

		switch (item.property) {
			case "receivedAt":
				return (left, right) => direction * (left.time - right.time);
			case "size":
				return (left, right) => direction * (left.size - right.size);
			case "from":
				return text((summary) => summary?.from?.name || summary?.from?.address || "");
			case "to":
				return text((summary) => summary?.to[0] ?? "");
			case "subject":
				return text((summary) => baseSubject(summary?.subject ?? ""));
			case "sentAt": {
				plan.needsSummary = true;
				const sent = (row: QueryRow) => {
					const time = row.summary?.date ? Date.parse(row.summary.date) : Number.NaN;
					return Number.isNaN(time) ? row.time : time;
				};
				return (left, right) => direction * (sent(left) - sent(right));
			}
			case "hasKeyword":
				return flag((row) => row.keywords.has(keyword));
			case "allInThreadHaveKeyword":
				plan.needsThreads = true;
				return flag((row) => members(row).every((member) => member.keywords.has(keyword)));
			case "someInThreadHaveKeyword":
				plan.needsThreads = true;
				return flag((row) => members(row).some((member) => member.keywords.has(keyword)));
			default:
				throw new JmapError("unsupportedSort", `Messages cannot be sorted by ${item.property}`);
		}
	});
}

async function loadContent(call: JmapCall, row: QueryRow): Promise<void> {
	const raw = await call.services.mailboxStore.load(call.accountId, call.vault, row.id).catch(() => null);

	if (!raw) {
		row.content = null;
		return;
	}

	const message = parseMessage(raw);

	try {
		row.content = { text: bodyText(message), headers: rawHeaders(message.raw, message.root) };
	} catch {
		row.content = null;
	} finally {
		raw.fill(0);
		message.raw.fill(0);
	}
}

interface QueryResult {
	rows: QueryRow[];
	threadBased: boolean;
}

async function runQuery(call: JmapCall, args: JsonObject): Promise<QueryResult> {
	const plan: QueryPlan = {
		needsSummary: false,
		needsThreads: false,
		folderNames: new Map((await listFolders(call)).map((folder) => [folder.id, folder.fullName])),
		threads: new Map(),
	};
	const predicate = args.filter === undefined || args.filter === null ? null : compile(args.filter, plan, 0);
	const order = comparators(args.sort, plan);
	const collapse = bool(args.collapseThreads, "collapseThreads", false);
	const all: QueryRow[] = [...(await emailRows(call)).values()];

	if (plan.needsThreads) {
		const threads = await threadIds(
			call,
			all.map((row) => row.id),
		);

		for (const row of all) {
			row.thread = threads.get(row.id) ?? `:${row.id}`;
			plan.threads.set(row.thread, [...(plan.threads.get(row.thread) ?? []), row]);
		}
	}

	let matched = predicate ? all.filter((row) => predicate(row) !== false) : all;

	if (plan.needsSummary) {
		const summaries = await summariesOf(
			call,
			matched.map((row) => row.id),
		);

		for (const row of matched) {
			row.summary = summaries.get(row.id) ?? null;
		}
	}

	if (predicate) {
		const windowDays = call.services.searchWindowDays();
		const windowStart = windowDays > 0 ? Date.now() - windowDays * 24 * 60 * 60 * 1000 : 0;
		const kept: QueryRow[] = [];

		for (const row of matched) {
			let result = predicate(row);

			if (result === null) {
				if (row.time >= windowStart) {
					await loadContent(call, row);
				} else {
					row.content = null;
				}

				result = predicate(row);
				delete row.content;
			}

			if (result === true) {
				kept.push(row);
			}
		}

		matched = kept;
	}

	matched.sort((left, right) => {
		for (const compare of order) {
			const result = compare(left, right);

			if (result !== 0) {
				return result;
			}
		}

		return right.time - left.time || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
	});

	if (collapse) {
		const threads = await threadIds(
			call,
			matched.map((row) => row.id),
		);
		const seen = new Set<string>();
		matched = matched.filter((row) => {
			const thread = threads.get(row.id) ?? `:${row.id}`;

			if (seen.has(thread)) {
				return false;
			}

			seen.add(thread);
			return true;
		});
	}

	return { rows: matched, threadBased: collapse || plan.needsThreads };
}

export const emailQuery: Method = async (call, args) => {
	const result = await runQuery(call, args);
	const page = window(result.rows, args, (row) => row.id);
	return {
		accountId: call.accountId,
		queryState: await currentState(call, "email"),
		canCalculateChanges: !result.threadBased,
		position: page.position,
		ids: page.ids,
		...(bool(args.calculateTotal, "calculateTotal", false) && { total: page.total }),
		...(page.limit !== null && { limit: page.limit }),
	};
};

export const emailQueryChanges: Method = async (call, args) => {
	if (typeof args.sinceQueryState !== "string") {
		throw invalid("sinceQueryState must be a string");
	}

	const maxChanges = unsignedInt(args.maxChanges, "maxChanges");
	const set = await changesSince(call, "email", args.sinceQueryState, null);

	if (set.hasMoreChanges) {
		throw new JmapError("cannotCalculateChanges");
	}

	const result = await runQuery(call, args);

	if (result.threadBased) {
		throw new JmapError("cannotCalculateChanges", "Changes cannot be worked out for a query that depends on conversations");
	}

	const changed = new Set([...set.created, ...set.updated, ...set.destroyed]);
	const removed = [...set.updated, ...set.destroyed];
	const added: Json[] = [];

	for (const [index, row] of result.rows.entries()) {
		if (changed.has(row.id)) {
			added.push({ id: row.id, index });
		}
	}

	if (maxChanges !== null && removed.length + added.length > maxChanges) {
		throw new JmapError("tooManyChanges");
	}

	return {
		accountId: call.accountId,
		oldQueryState: args.sinceQueryState,
		newQueryState: set.newState,
		...(bool(args.calculateTotal, "calculateTotal", false) && { total: result.rows.length }),
		removed,
		added,
	};
};

function searchTerms(filter: Json | undefined, found: { subject: Set<string>; body: Set<string> }, depth = 0): void {
	if (!isObject(filter) || depth > 10) {
		return;
	}

	if (Array.isArray(filter.conditions)) {
		if (filter.operator !== "NOT") {
			for (const item of filter.conditions) {
				searchTerms(item, found, depth + 1);
			}
		}

		return;
	}

	for (const key of ["text", "subject", "body"]) {
		if (typeof filter[key] === "string") {
			for (const term of words(filter[key], key)) {
				if (key !== "body") {
					found.subject.add(term);
				}

				if (key !== "subject") {
					found.body.add(term);
				}
			}
		}
	}
}

function escapeHtml(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

function marked(text: string, terms: string[], around: number | null): string | null {
	if (terms.length === 0) {
		return null;
	}

	const pattern = new RegExp(terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|"), "giu");
	const first = pattern.exec(text);

	if (!first) {
		return null;
	}

	const start = around === null ? 0 : Math.max(0, first.index - Math.floor(around / 4));
	const piece = around === null ? text : text.slice(start, start + around);
	let result = "";
	let last = 0;
	pattern.lastIndex = 0;

	for (const match of piece.matchAll(pattern)) {
		result += `${escapeHtml(piece.slice(last, match.index))}<mark>${escapeHtml(match[0])}</mark>`;
		last = match.index + match[0].length;
	}

	return `${start > 0 ? "..." : ""}${result}${escapeHtml(piece.slice(last))}${around !== null && start + around < text.length ? "..." : ""}`;
}

export const searchSnippetGet: Method = async (call, args) => {
	const emailIds = stringList(args.emailIds, "emailIds");

	if (!emailIds || emailIds.length > MAX_SNIPPETS) {
		throw new JmapError("requestTooLarge", `Between 1 and ${MAX_SNIPPETS} messages can be read at once`);
	}

	const found = { subject: new Set<string>(), body: new Set<string>() };
	searchTerms(args.filter, found);
	const rows = await emailRows(call);
	const list: Json[] = [];
	const notFound: string[] = [];

	for (const id of new Set(emailIds)) {
		const row: QueryRow | undefined = rows.get(id);

		if (!row) {
			notFound.push(id);
			continue;
		}

		let subject: string | null = null;
		let preview: string | null = null;

		if (found.subject.size > 0 || found.body.size > 0) {
			await loadContent(call, row);

			if (row.content) {
				const header = row.content.headers.findLast((item) => item.name.toLowerCase() === "subject");
				subject = marked(header ? headerText(header.value) : "", [...found.subject], null);
				preview = marked(row.content.text.replace(/\s+/gu, " ").trim(), [...found.body], 240);
			}

			delete row.content;
		}

		list.push({ emailId: id, subject, preview });
	}

	return { accountId: call.accountId, list, notFound: notFound.length > 0 ? notFound : null };
};
