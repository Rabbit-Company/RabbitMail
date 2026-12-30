import { ImapMailboxError, type ImapMailbox, type ImapMailboxEntry } from "../imap/mailbox-store.ts";
import { changesResponse, changesSince, currentState, pick, window } from "./state.ts";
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

interface Counts {
	totalEmails: number;
	unreadEmails: number;
	totalThreads: number;
	unreadThreads: number;
}

export interface Folder {
	id: string;
	fullName: string;
	name: string;
	parentId: string | null;
	role: string | null;
	sortOrder: number;
}

const ROLES: Record<string, string> = {
	INBOX: "inbox",
	Drafts: "drafts",
	Sent: "sent",
	Archive: "archive",
	Junk: "junk",
	Trash: "trash",
};
const ORDER: Record<string, number> = { inbox: 0, drafts: 1, sent: 2, archive: 3, junk: 4, trash: 5 };
const COUNT_PROPERTIES = ["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"];
const PROPERTIES = ["id", "name", "parentId", "role", "sortOrder", ...COUNT_PROPERTIES, "myRights", "isSubscribed"];

export function folders(mailboxes: ImapMailbox[]): Folder[] {
	const byName = new Map(mailboxes.map((mailbox) => [mailbox.name, mailbox]));

	return mailboxes.map((mailbox) => {
		const role = ROLES[mailbox.name] ?? null;
		let parent: ImapMailbox | undefined;
		let cut = mailbox.name.lastIndexOf("/");

		while (cut > 0 && !parent) {
			parent = byName.get(mailbox.name.slice(0, cut));

			if (!parent) {
				cut = mailbox.name.lastIndexOf("/", cut - 1);
			}
		}

		return {
			id: mailbox.id,
			fullName: mailbox.name,
			name: mailbox.name === "INBOX" ? "Inbox" : parent ? mailbox.name.slice(parent.name.length + 1) : mailbox.name,
			parentId: parent?.id ?? null,
			role,
			sortOrder: role ? ORDER[role]! : 10,
		};
	});
}

export async function listFolders(call: JmapCall): Promise<Folder[]> {
	return folders(await call.services.mailboxStore.mailboxes(call.accountId));
}

function unread(entry: ImapMailboxEntry): boolean {
	return !entry.flags.includes("\\Seen");
}

async function counts(call: JmapCall, list: Folder[], threads: boolean): Promise<Map<string, Counts>> {
	const index = await call.index();
	const byName = new Map(list.map((folder) => [folder.fullName, folder]));
	const result = new Map<string, Counts>(list.map((folder) => [folder.id, { totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0 }]));
	const threadOf = threads ? await call.services.mailboxStore.allThreads(call.accountId) : new Map<string, string>();
	const inFolder = new Map<string, Set<string>>();
	const unreadThreads = new Set<string>();
	const unreadInTrash = new Set<string>();

	for (const entry of index) {
		const folder = byName.get(entry.mailbox);

		if (!folder) {
			continue;
		}

		const count = result.get(folder.id)!;
		count.totalEmails += 1;

		if (unread(entry)) {
			count.unreadEmails += 1;
		}

		if (threads) {
			const thread = threadOf.get(entry.recordId) ?? `:${entry.recordId}`;
			const members = inFolder.get(folder.id) ?? new Set<string>();
			members.add(thread);
			inFolder.set(folder.id, members);

			if (unread(entry)) {
				(folder.role === "trash" ? unreadInTrash : unreadThreads).add(thread);
			}
		}
	}

	for (const folder of list) {
		const members = inFolder.get(folder.id);

		if (!members) {
			continue;
		}

		const count = result.get(folder.id)!;
		count.totalThreads = members.size;
		const unreadSet = folder.role === "trash" ? unreadInTrash : unreadThreads;

		for (const thread of members) {
			if (unreadSet.has(thread)) {
				count.unreadThreads += 1;
			}
		}
	}

	return result;
}

function view(folder: Folder, count: Counts | undefined): JsonObject {
	return {
		id: folder.id,
		name: folder.name,
		parentId: folder.parentId,
		role: folder.role,
		sortOrder: folder.sortOrder,
		totalEmails: count?.totalEmails ?? 0,
		unreadEmails: count?.unreadEmails ?? 0,
		totalThreads: count?.totalThreads ?? 0,
		unreadThreads: count?.unreadThreads ?? 0,
		myRights: {
			mayReadItems: true,
			mayAddItems: true,
			mayRemoveItems: true,
			maySetSeen: true,
			maySetKeywords: true,
			mayCreateChild: true,
			mayRename: folder.role === null,
			mayDelete: folder.role === null,
			maySubmit: true,
		},
		isSubscribed: true,
	};
}

function knownProperties(properties: string[] | null): string[] | null {
	for (const property of properties ?? []) {
		if (!PROPERTIES.includes(property)) {
			throw invalid(`Unknown property ${property}`);
		}
	}

	return properties;
}

export const mailboxGet: Method = async (call, args) => {
	const ids = stringList(args.ids, "ids");
	const properties = knownProperties(stringList(args.properties, "properties"));

	if (ids && ids.length > LIMITS.maxObjectsInGet) {
		throw new JmapError("requestTooLarge", `At most ${LIMITS.maxObjectsInGet} ids can be read at once`);
	}

	const all = await listFolders(call);
	const wantsCounts = !properties || properties.some((property) => COUNT_PROPERTIES.includes(property));
	const wantsThreads = !properties || properties.includes("totalThreads") || properties.includes("unreadThreads");
	const counted = wantsCounts ? await counts(call, all, wantsThreads) : new Map<string, Counts>();
	const byId = new Map(all.map((folder) => [folder.id, folder]));
	const list: Json[] = [];
	const notFound: string[] = [];

	for (const id of ids ? new Set(ids) : byId.keys()) {
		const folder = byId.get(id);

		if (folder) {
			list.push(pick(view(folder, counted.get(id)), properties));
		} else {
			notFound.push(id);
		}
	}

	return { accountId: call.accountId, state: await currentState(call, "mailbox"), list, notFound };
};

export const mailboxChanges: Method = async (call, args) => {
	const { response, set } = await changesResponse(call, "mailbox", args);
	return { ...response, updatedProperties: set.changes.every((change) => change.kind === "e") ? COUNT_PROPERTIES : null };
};

function depth(folder: Folder, byId: Map<string, Folder>): number {
	let level = 0;
	let current: Folder | undefined = folder;

	while (current?.parentId && level < 50) {
		level += 1;
		current = byId.get(current.parentId);
	}

	return level;
}

function queried(all: Folder[], args: JsonObject): Folder[] {
	const filter = args.filter === undefined || args.filter === null ? {} : args.filter;

	if (!isObject(filter)) {
		throw invalid("filter must be an object");
	}

	if ("operator" in filter) {
		throw new JmapError("unsupportedFilter", "Folders can only be filtered by one set of conditions");
	}

	for (const key of Object.keys(filter)) {
		if (!["parentId", "name", "role", "hasAnyRole", "isSubscribed"].includes(key)) {
			throw new JmapError("unsupportedFilter", `Folders cannot be filtered by ${key}`);
		}
	}

	const byId = new Map(all.map((folder) => [folder.id, folder]));
	const matches = (folder: Folder) =>
		(!("parentId" in filter) || folder.parentId === filter.parentId) &&
		(typeof filter.name !== "string" || folder.name.toLowerCase().includes(filter.name.toLowerCase())) &&
		(!("role" in filter) || folder.role === filter.role) &&
		(typeof filter.hasAnyRole !== "boolean" || (folder.role !== null) === filter.hasAnyRole) &&
		(typeof filter.isSubscribed !== "boolean" || filter.isSubscribed);
	const sort = args.sort === undefined || args.sort === null ? [] : args.sort;

	if (!Array.isArray(sort)) {
		throw invalid("sort must be a list");
	}

	const comparators = sort.map((item) => {
		if (!isObject(item) || (item.property !== "sortOrder" && item.property !== "name")) {
			throw new JmapError("unsupportedSort", "Folders can be sorted by sortOrder or name");
		}

		return { property: item.property, ascending: item.isAscending !== false };
	});
	const compare = (left: Folder, right: Folder) => {
		for (const comparator of comparators) {
			const order = comparator.property === "name" ? left.name.localeCompare(right.name, undefined, { sensitivity: "base" }) : left.sortOrder - right.sortOrder;

			if (order !== 0) {
				return comparator.ascending ? order : -order;
			}
		}

		return left.fullName.localeCompare(right.fullName);
	};
	let result = all.filter(matches);

	if (bool(args.filterAsTree, "filterAsTree", false)) {
		const kept = new Set(result.map((folder) => folder.id));
		let changed = true;

		while (changed) {
			changed = false;

			for (const folder of result) {
				if (kept.has(folder.id) && folder.parentId && !kept.has(folder.parentId)) {
					kept.delete(folder.id);
					changed = true;
				}
			}
		}

		result = result.filter((folder) => kept.has(folder.id));
	}

	if (bool(args.sortAsTree, "sortAsTree", false)) {
		const children = new Map<string | null, Folder[]>();
		const present = new Set(result.map((folder) => folder.id));

		for (const folder of result) {
			const parent = folder.parentId && present.has(folder.parentId) ? folder.parentId : null;
			children.set(parent, [...(children.get(parent) ?? []), folder]);
		}

		const ordered: Folder[] = [];
		const visit = (parent: string | null, level: number) => {
			for (const folder of (children.get(parent) ?? []).sort(compare)) {
				ordered.push(folder);

				if (level < 50) {
					visit(folder.id, level + 1);
				}
			}
		};
		visit(null, 0);
		return ordered;
	}

	return result.sort((left, right) => compare(left, right) || depth(left, byId) - depth(right, byId));
}

export const mailboxQuery: Method = async (call, args) => {
	const result = queried(await listFolders(call), args);
	const page = window(result, args, (folder) => folder.id);
	return {
		accountId: call.accountId,
		queryState: await currentState(call, "mailbox"),
		canCalculateChanges: true,
		position: page.position,
		ids: page.ids,
		...(bool(args.calculateTotal, "calculateTotal", false) && { total: page.total }),
		...(page.limit !== null && { limit: page.limit }),
	};
};

export const mailboxQueryChanges: Method = async (call, args) => {
	if (typeof args.sinceQueryState !== "string") {
		throw invalid("sinceQueryState must be a string");
	}

	const maxChanges = unsignedInt(args.maxChanges, "maxChanges");
	const set = await changesSince(call, "mailbox", args.sinceQueryState, null);

	if (set.hasMoreChanges) {
		throw new JmapError("cannotCalculateChanges");
	}

	const result = queried(await listFolders(call), args);
	const changed = new Set(set.changes.filter((change) => change.kind === "m").map((change) => change.id));
	const removed = [...changed];
	const added: Json[] = [];

	for (const [index, folder] of result.entries()) {
		if (changed.has(folder.id)) {
			added.push({ id: folder.id, index });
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

function leafName(value: Json | undefined): string | SetError {
	if (typeof value !== "string" || value.trim() === "") {
		return setError("invalidProperties", "A folder needs a name", ["name"]);
	}

	const name = value.trim().normalize("NFC");

	if (name.includes("/") || name.length > LIMITS.maxSizeMailboxName || /[\x00-\x1f\x7f%*"\\]/u.test(name)) {
		return setError("invalidProperties", 'A folder name cannot contain / % * " or \\', ["name"]);
	}

	return name;
}

function storeError(error: unknown, properties: string[]): SetError {
	if (error instanceof ImapMailboxError) {
		return setError(/limit/iu.test(error.message) ? "overQuota" : "invalidProperties", error.message, properties);
	}

	throw error;
}

export const mailboxSet: Method = async (call, args) => {
	const store = call.services.mailboxStore;
	const oldState = await currentState(call, "mailbox");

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

	const removeEmails = bool(args.onDestroyRemoveEmails, "onDestroyRemoveEmails", false);
	const created: JsonObject = {};
	const notCreated: JsonObject = {};
	const updated: JsonObject = {};
	const notUpdated: JsonObject = {};
	const destroyed: string[] = [];
	const notDestroyed: JsonObject = {};
	const current = async () => new Map((await listFolders(call)).map((folder) => [folder.id, folder]));
	const pending = Object.entries(create);
	let progress = true;

	while (pending.length > 0 && progress) {
		progress = false;

		for (const [creationId, value] of [...pending]) {
			const byId = await current();

			if (!isObject(value)) {
				notCreated[creationId] = setError("invalidProperties", "A folder must be an object");
			} else {
				const unknown = Object.keys(value).filter((key) => !["name", "parentId", "role", "sortOrder", "isSubscribed"].includes(key));
				const name = leafName(value.name);
				const parentValue = value.parentId === undefined ? null : value.parentId;
				const parentId = typeof parentValue === "string" ? resolveId(call, parentValue) : parentValue;

				if (typeof parentId === "string" && parentId.startsWith("#") && pending.some(([id]) => id === parentId.slice(1) && id !== creationId)) {
					continue;
				}

				const parent = typeof parentId === "string" ? byId.get(parentId) : undefined;

				if (unknown.length > 0) {
					notCreated[creationId] = setError("invalidProperties", "These properties cannot be set", unknown);
				} else if (typeof name !== "string") {
					notCreated[creationId] = name;
				} else if (parentId !== null && !parent) {
					notCreated[creationId] = setError("invalidProperties", "The parent folder does not exist", ["parentId"]);
				} else if (parent && parent.fullName.split("/").length >= LIMITS.maxMailboxDepth) {
					notCreated[creationId] = setError("invalidProperties", "Folders cannot be nested deeper", ["parentId"]);
				} else if (value.role !== undefined && value.role !== null) {
					notCreated[creationId] = setError("invalidProperties", "Folders with a role already exist and cannot be added", ["role"]);
				} else {
					const fullName = parent ? `${parent.fullName}/${name}` : name;

					try {
						if (fullName.toUpperCase() === "INBOX") {
							throw new ImapMailboxError("Mailbox already exists");
						}

						await store.createMailbox(call.accountId, fullName);
						call.changed();
						const made = await store.mailbox(call.accountId, fullName);
						const folder = made ? folders([...(await store.mailboxes(call.accountId))]).find((item) => item.id === made.id) : undefined;

						if (!folder) {
							throw new ImapMailboxError("Mailbox could not be created");
						}

						call.createdIds.set(creationId, folder.id);
						const full = view(folder, undefined);
						const server: JsonObject = { id: folder.id };

						for (const key of ["sortOrder", ...COUNT_PROPERTIES, "myRights", "isSubscribed"]) {
							if (JSON.stringify(value[key]) !== JSON.stringify(full[key])) {
								server[key] = full[key]!;
							}
						}

						created[creationId] = server;
					} catch (error) {
						notCreated[creationId] = storeError(error, ["name"]);
					}
				}
			}

			pending.splice(
				pending.findIndex(([id]) => id === creationId),
				1,
			);
			progress = true;
		}
	}

	for (const [creationId] of pending) {
		notCreated[creationId] = setError("invalidProperties", "The parent folder does not exist", ["parentId"]);
	}

	for (const [idValue, patch] of Object.entries(update)) {
		const id = resolveId(call, idValue);
		const byId = await current();
		const folder = byId.get(id);

		if (!folder) {
			notUpdated[idValue] = setError("notFound");
			continue;
		}

		if (!isObject(patch)) {
			notUpdated[idValue] = setError("invalidPatch");
			continue;
		}

		const unknown = Object.keys(patch).filter((key) => !["name", "parentId", "role", "sortOrder", "isSubscribed"].includes(key));

		if (unknown.length > 0) {
			notUpdated[idValue] = setError("invalidProperties", "These properties cannot be changed", unknown);
			continue;
		}

		if ("role" in patch && patch.role !== folder.role) {
			notUpdated[idValue] = setError("invalidProperties", "The role of a folder cannot be changed", ["role"]);
			continue;
		}

		const name = "name" in patch ? leafName(patch.name) : folder.name;

		if (typeof name !== "string") {
			notUpdated[idValue] = name;
			continue;
		}

		const parentValue = "parentId" in patch ? patch.parentId : folder.parentId;
		const parentId = typeof parentValue === "string" ? resolveId(call, parentValue) : parentValue;
		const parent = typeof parentId === "string" ? byId.get(parentId) : undefined;

		if (parentId !== null && !parent) {
			notUpdated[idValue] = setError("invalidProperties", "The parent folder does not exist", ["parentId"]);
			continue;
		}

		const renamed = name !== folder.name || (parent?.id ?? null) !== folder.parentId;
		const server: JsonObject = {};

		if ("sortOrder" in patch && patch.sortOrder !== folder.sortOrder) {
			server.sortOrder = folder.sortOrder;
		}

		if ("isSubscribed" in patch && patch.isSubscribed !== true) {
			server.isSubscribed = true;
		}

		if (renamed) {
			if (folder.role !== null) {
				notUpdated[idValue] = setError("forbidden", "This folder cannot be renamed or moved");
				continue;
			}

			if (parent && (parent.id === folder.id || `${parent.fullName}/`.startsWith(`${folder.fullName}/`))) {
				notUpdated[idValue] = setError("invalidProperties", "A folder cannot be moved into itself", ["parentId"]);
				continue;
			}

			if (parent && parent.fullName.split("/").length >= LIMITS.maxMailboxDepth) {
				notUpdated[idValue] = setError("invalidProperties", "Folders cannot be nested deeper", ["parentId"]);
				continue;
			}

			const fullName = parent ? `${parent.fullName}/${name}` : name;
			const below = [...byId.values()].filter((item) => item.fullName.startsWith(`${folder.fullName}/`));

			try {
				if (
					fullName.toUpperCase() === "INBOX" ||
					below.some((item) => `${fullName}${item.fullName.slice(folder.fullName.length)}`.length > LIMITS.maxSizeMailboxName)
				) {
					throw new ImapMailboxError("Mailbox name is invalid or already in use");
				}

				await store.renameMailbox(call.accountId, folder.fullName, fullName);

				for (const item of below) {
					await store.renameMailbox(call.accountId, item.fullName, `${fullName}${item.fullName.slice(folder.fullName.length)}`);
				}

				call.changed();
			} catch (error) {
				notUpdated[idValue] = storeError(error, ["name"]);
				continue;
			}
		}

		updated[idValue] = Object.keys(server).length > 0 ? server : null;
	}

	for (const idValue of destroy) {
		const id = resolveId(call, idValue);
		const byId = await current();
		const folder = byId.get(id);

		if (!folder) {
			notDestroyed[idValue] = setError("notFound");
		} else if (folder.role !== null) {
			notDestroyed[idValue] = setError("forbidden", "This folder cannot be deleted");
		} else if ([...byId.values()].some((item) => item.parentId === folder.id)) {
			notDestroyed[idValue] = setError("mailboxHasChild");
		} else if (!removeEmails && (await call.index()).some((entry) => entry.mailbox === folder.fullName)) {
			notDestroyed[idValue] = setError("mailboxHasEmail");
		} else {
			try {
				await store.deleteMailbox(call.accountId, folder.fullName);
				call.changed();
				destroyed.push(idValue);
			} catch (error) {
				notDestroyed[idValue] = storeError(error, []);
			}
		}
	}

	return {
		accountId: call.accountId,
		oldState,
		newState: await currentState(call, "mailbox"),
		created: Object.keys(created).length > 0 ? created : null,
		updated: Object.keys(updated).length > 0 ? updated : null,
		destroyed: destroyed.length > 0 ? destroyed : null,
		notCreated: Object.keys(notCreated).length > 0 ? notCreated : null,
		notUpdated: Object.keys(notUpdated).length > 0 ? notUpdated : null,
		notDestroyed: Object.keys(notDestroyed).length > 0 ? notDestroyed : null,
	};
};
