import { emailSet, emailRows } from "./emails.ts";
import { addresses, headerValues, parseMessage } from "./message.ts";
import { changesResponse, changesSince, currentState, hashState, pick, window } from "./state.ts";
import type { StoredSubmission } from "./submission-repository.ts";
import { summariesOf, threadIds } from "./threads.ts";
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
	type Invocation,
	type JmapCall,
	type Json,
	type JsonObject,
	type Method,
	type SetError,
} from "./types.ts";

interface Identity {
	id: string;
	name: string;
	email: string;
}

const MAX_RECIPIENTS = 500;
const ADDRESS = /^[^\s<>()\[\],;:"\x00-\x1f\x7f]+@[^\s<>()\[\],;:"@\x00-\x1f\x7f]+$/u;

export async function identities(call: JmapCall): Promise<Identity[]> {
	const account = await call.services.accounts.findById(call.accountId);
	const name = account?.displayName ?? "";
	const emails = [call.identity.email, ...((await call.services.aliases?.sendingAddresses(call.accountId)) ?? [])];
	return [...new Set(emails.map((email) => email.toLowerCase()))].map((email) => ({ id: Buffer.from(email, "utf8").toString("base64url"), name, email }));
}

function identityView(identity: Identity): JsonObject {
	return { id: identity.id, name: identity.name, email: identity.email, replyTo: null, bcc: null, textSignature: "", htmlSignature: "", mayDelete: false };
}

function identityState(list: Identity[]): string {
	return hashState(list.map((identity) => [identity.id, identity.name]));
}

export const identityGet: Method = async (call, args) => {
	const ids = stringList(args.ids, "ids");
	const properties = stringList(args.properties, "properties");
	const all = await identities(call);
	const byId = new Map(all.map((identity) => [identity.id, identity]));
	const list: Json[] = [];
	const notFound: string[] = [];

	for (const id of ids ? new Set(ids) : byId.keys()) {
		const identity = byId.get(id);

		if (identity) {
			list.push(pick(identityView(identity), properties));
		} else {
			notFound.push(id);
		}
	}

	return { accountId: call.accountId, state: identityState(all), list, notFound };
};

export const identityChanges: Method = async (call, args) => {
	if (typeof args.sinceState !== "string") {
		throw invalid("sinceState must be a string");
	}

	const state = identityState(await identities(call));

	if (args.sinceState !== state) {
		throw new JmapError("cannotCalculateChanges", "Fetch the identities again");
	}

	return { accountId: call.accountId, oldState: state, newState: state, hasMoreChanges: false, created: [], updated: [], destroyed: [] };
};

export const identitySet: Method = async (call, args) => {
	const state = identityState(await identities(call));

	if (typeof args.ifInState === "string" && args.ifInState !== state) {
		throw new JmapError("stateMismatch");
	}

	const refuse = (source: Json | undefined): JsonObject | null => {
		const keys = Array.isArray(source) ? (source as string[]) : isObject(source) ? Object.keys(source) : [];
		return keys.length > 0
			? Object.fromEntries(keys.map((key) => [key, setError("forbidden", "Sending addresses are managed in RabbitMail, under the aliases of the mailbox")]))
			: null;
	};

	return {
		accountId: call.accountId,
		oldState: state,
		newState: state,
		created: null,
		updated: null,
		destroyed: null,
		notCreated: refuse(args.create),
		notUpdated: refuse(args.update),
		notDestroyed: refuse(args.destroy),
	};
};

function submissionView(submission: StoredSubmission, envelope: Json): JsonObject {
	return {
		id: submission.id,
		identityId: submission.identityId,
		emailId: submission.emailId,
		threadId: submission.threadId,
		envelope,
		sendAt: submission.sendAt,
		undoStatus: "final",
		deliveryStatus: null,
		dsnBlobIds: [],
		mdnBlobIds: [],
	};
}

function envelopeOf(from: string, recipients: string[]): JsonObject {
	return { mailFrom: { email: from, parameters: null }, rcptTo: recipients.map((email) => ({ email, parameters: null })) };
}

export const submissionGet: Method = async (call, args) => {
	const ids = stringList(args.ids, "ids");
	const properties = stringList(args.properties, "properties");

	if (ids && ids.length > LIMITS.maxObjectsInGet) {
		throw new JmapError("requestTooLarge");
	}

	const all = await call.services.submissions.list(call.accountId);
	const byId = new Map(all.map((submission) => [submission.id, submission]));
	const wanted = ids ? [...new Set(ids)] : [...byId.keys()].slice(0, LIMITS.maxObjectsInGet);
	const found = wanted.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
	const wantsEnvelope = !properties || properties.includes("envelope");
	const senders = new Map((await identities(call)).map((identity) => [identity.id, identity.email]));
	const summaries = wantsEnvelope
		? await summariesOf(
				call,
				found.map((submission) => submission.emailId),
			)
		: new Map();
	const list = found.map((submission) => {
		const summary = summaries.get(submission.emailId);
		const envelope = envelopeOf(
			senders.get(submission.identityId) ?? call.identity.email,
			summary ? [...new Set([...summary.to, ...summary.cc, ...summary.bcc])] : [],
		);
		return pick(submissionView(submission, envelope), properties);
	});

	return {
		accountId: call.accountId,
		state: await currentState(call, "submission"),
		list,
		notFound: wanted.filter((id) => !byId.has(id)),
	};
};

export const submissionChanges: Method = async (call, args) => (await changesResponse(call, "submission", args)).response;

function submissionQueryRows(all: StoredSubmission[], args: JsonObject): StoredSubmission[] {
	const filter = args.filter === undefined || args.filter === null ? {} : args.filter;

	if (!isObject(filter) || "operator" in filter) {
		throw new JmapError("unsupportedFilter", "Submissions can only be filtered by one set of conditions");
	}

	for (const key of Object.keys(filter)) {
		if (!["identityIds", "emailIds", "threadIds", "undoStatus", "before", "after"].includes(key)) {
			throw new JmapError("unsupportedFilter", `Submissions cannot be filtered by ${key}`);
		}
	}

	const inList = (key: string, value: string) => {
		const list = stringList(filter[key], key);
		return !list || list.includes(value);
	};
	const time = (key: string) => (typeof filter[key] === "string" ? Date.parse(filter[key]) : Number.NaN);
	const before = time("before");
	const after = time("after");
	const sort = args.sort === undefined || args.sort === null ? [] : args.sort;

	if (!Array.isArray(sort)) {
		throw invalid("sort must be a list");
	}

	const order = sort.map((item) => {
		if (!isObject(item) || !["emailId", "threadId", "sentAt"].includes(item.property as string)) {
			throw new JmapError("unsupportedSort", "Submissions can be sorted by emailId, threadId or sentAt");
		}

		const direction = item.isAscending === false ? -1 : 1;
		const key = item.property === "emailId" ? "emailId" : item.property === "threadId" ? "threadId" : "sendAt";
		return (left: StoredSubmission, right: StoredSubmission) => direction * left[key].localeCompare(right[key]);
	});

	return all
		.filter(
			(submission) =>
				inList("identityIds", submission.identityId) &&
				inList("emailIds", submission.emailId) &&
				inList("threadIds", submission.threadId) &&
				(typeof filter.undoStatus !== "string" || filter.undoStatus === "final") &&
				(Number.isNaN(before) || Date.parse(submission.sendAt) < before) &&
				(Number.isNaN(after) || Date.parse(submission.sendAt) >= after),
		)
		.sort((left, right) => {
			for (const compare of order) {
				const result = compare(left, right);

				if (result !== 0) {
					return result;
				}
			}

			return right.sendAt.localeCompare(left.sendAt) || left.id.localeCompare(right.id);
		});
}

export const submissionQuery: Method = async (call, args) => {
	const rows = submissionQueryRows(await call.services.submissions.list(call.accountId), args);
	const page = window(rows, args, (submission) => submission.id);
	return {
		accountId: call.accountId,
		queryState: await currentState(call, "submission"),
		canCalculateChanges: true,
		position: page.position,
		ids: page.ids,
		...(bool(args.calculateTotal, "calculateTotal", false) && { total: page.total }),
		...(page.limit !== null && { limit: page.limit }),
	};
};

export const submissionQueryChanges: Method = async (call, args) => {
	if (typeof args.sinceQueryState !== "string") {
		throw invalid("sinceQueryState must be a string");
	}

	const maxChanges = unsignedInt(args.maxChanges, "maxChanges");
	const set = await changesSince(call, "submission", args.sinceQueryState, null);

	if (set.hasMoreChanges) {
		throw new JmapError("cannotCalculateChanges");
	}

	const rows = submissionQueryRows(await call.services.submissions.list(call.accountId), args);
	const changed = new Set([...set.created, ...set.updated, ...set.destroyed]);
	const added: Json[] = [];

	for (const [index, submission] of rows.entries()) {
		if (changed.has(submission.id)) {
			added.push({ id: submission.id, index });
		}
	}

	const removed = [...set.updated, ...set.destroyed];

	if (maxChanges !== null && removed.length + added.length > maxChanges) {
		throw new JmapError("tooManyChanges");
	}

	return {
		accountId: call.accountId,
		oldQueryState: args.sinceQueryState,
		newQueryState: set.newState,
		...(bool(args.calculateTotal, "calculateTotal", false) && { total: rows.length }),
		removed,
		added,
	};
};

function envelopeRecipients(value: Json, senders: Set<string>): string[] | SetError {
	if (!isObject(value) || !isObject(value.mailFrom) || typeof value.mailFrom.email !== "string" || !Array.isArray(value.rcptTo)) {
		return setError("invalidProperties", "An envelope needs mailFrom and rcptTo", ["envelope"]);
	}

	if (!senders.has(value.mailFrom.email.toLowerCase())) {
		return setError("forbiddenMailFrom", "This mailbox cannot send from that envelope address");
	}

	const recipients: string[] = [];

	for (const item of value.rcptTo) {
		if (!isObject(item) || typeof item.email !== "string") {
			return setError("invalidProperties", "Each recipient needs an email", ["envelope"]);
		}

		recipients.push(item.email);
	}

	return recipients;
}

class Sent {
	readonly stored: StoredSubmission;
	readonly view: JsonObject;

	constructor(stored: StoredSubmission, view: JsonObject) {
		this.stored = stored;
		this.view = view;
	}
}

async function createSubmission(call: JmapCall, value: Json, senders: Identity[]): Promise<Sent | SetError> {
	if (!isObject(value)) {
		return setError("invalidProperties", "A submission must be an object");
	}

	const unknown = Object.keys(value).filter((key) => !["identityId", "emailId", "envelope"].includes(key));

	if (unknown.length > 0) {
		return setError("invalidProperties", "These properties cannot be set", unknown);
	}

	const identity = senders.find((item) => item.id === value.identityId);

	if (!identity) {
		return setError("invalidProperties", "The identity does not exist", ["identityId"]);
	}

	const emailId = typeof value.emailId === "string" ? resolveId(call, value.emailId) : "";

	if (!(await emailRows(call)).has(emailId)) {
		return setError("invalidProperties", "The message does not exist", ["emailId"]);
	}

	if (!call.services.mailSubmission) {
		return setError("forbiddenToSend", "This server does not send mail");
	}

	const raw = await call.services.mailboxStore.load(call.accountId, call.vault, emailId).catch(() => null);

	if (!raw) {
		return setError("invalidProperties", "The message does not exist", ["emailId"]);
	}

	try {
		if (raw.byteLength > call.services.maxMessageBytes()) {
			return setError("tooLarge", "The message is larger than this server sends");
		}

		const message = parseMessage(raw);
		const given =
			value.envelope === undefined || value.envelope === null ? null : envelopeRecipients(value.envelope, new Set(senders.map((item) => item.email)));

		if (given && !Array.isArray(given)) {
			return given;
		}

		const listed =
			given ?? ["to", "cc", "bcc"].flatMap((name) => headerValues(message, name).flatMap((header) => addresses(header).map((address) => address.email)));
		const recipients = [...new Set(listed.map((email) => email.trim()))].filter(Boolean);
		const invalidRecipients = recipients.filter((email) => !ADDRESS.test(email));

		if (recipients.length === 0) {
			return setError("noRecipients", "The message has nobody to send to");
		}

		if (invalidRecipients.length > 0) {
			return { type: "invalidRecipients", invalidRecipients };
		}

		if (recipients.length > MAX_RECIPIENTS) {
			return { type: "tooManyRecipients", maxRecipients: MAX_RECIPIENTS };
		}

		const now = new Date();
		const result = await call.services.mailSubmission.submit(call.identity, recipients, message.raw, now);

		if (!result.accepted) {
			if (/^From header|^Sender header/u.test(result.message)) {
				return setError("forbiddenFrom", result.message);
			}

			return setError(result.permanent ? "forbiddenToSend" : "rateLimit", result.message);
		}

		const threads = await threadIds(call, [emailId]);
		const stored = await call.services.submissions.add(call.accountId, {
			emailId,
			threadId: threads.get(emailId) ?? "",
			identityId: identity.id,
			sendAt: now.toISOString().replace(/\.\d{3}Z$/u, "Z"),
		});
		await call.services.mailboxStore.noteChanges(call.accountId, [{ kind: "s", id: stored.id, action: "c" }]);
		const full = submissionView(stored, envelopeOf(identity.email, recipients));
		const view: JsonObject = {
			id: stored.id,
			threadId: full.threadId!,
			sendAt: full.sendAt!,
			undoStatus: "final",
			deliveryStatus: null,
			dsnBlobIds: [],
			mdnBlobIds: [],
		};

		if (!given) {
			view.envelope = full.envelope!;
		}

		return new Sent(stored, view);
	} finally {
		raw.fill(0);
	}
}

export const submissionSet: Method = async (call, args, name, callId) => {
	const oldState = await currentState(call, "submission");

	if (typeof args.ifInState === "string" && args.ifInState !== oldState) {
		throw new JmapError("stateMismatch");
	}

	const create = args.create === undefined || args.create === null ? {} : args.create;
	const update = args.update === undefined || args.update === null ? {} : args.update;
	const destroy = stringList(args.destroy, "destroy") ?? [];
	const onUpdate = args.onSuccessUpdateEmail === undefined || args.onSuccessUpdateEmail === null ? {} : args.onSuccessUpdateEmail;
	const onDestroy = stringList(args.onSuccessDestroyEmail, "onSuccessDestroyEmail") ?? [];

	if (!isObject(create) || !isObject(update) || !isObject(onUpdate)) {
		throw invalid("create, update and onSuccessUpdateEmail must be objects");
	}

	if (Object.keys(create).length + Object.keys(update).length + destroy.length > LIMITS.maxObjectsInSet) {
		throw new JmapError("requestTooLarge");
	}

	const senders = await identities(call);
	const existing = new Map((await call.services.submissions.list(call.accountId)).map((submission) => [submission.id, submission]));
	const created: JsonObject = {};
	const notCreated: JsonObject = {};
	const updated: JsonObject = {};
	const notUpdated: JsonObject = {};
	const destroyed: string[] = [];
	const notDestroyed: JsonObject = {};
	const sent = new Map<string, string>();

	for (const [creationId, value] of Object.entries(create)) {
		const result = await createSubmission(call, value, senders);

		if (result instanceof Sent) {
			created[creationId] = result.view;
			call.createdIds.set(creationId, result.stored.id);
			sent.set(`#${creationId}`, result.stored.emailId);
		} else {
			notCreated[creationId] = result;
		}
	}

	for (const [id, patch] of Object.entries(update)) {
		const submission = existing.get(resolveId(call, id));

		if (!submission) {
			notUpdated[id] = setError("notFound");
		} else if (isObject(patch) && Object.keys(patch).length === 1 && patch.undoStatus === "final") {
			updated[id] = null;
			sent.set(id, submission.emailId);
		} else if (isObject(patch) && patch.undoStatus === "canceled") {
			notUpdated[id] = setError("cannotUnsend", "The message has already been handed over for delivery");
		} else {
			notUpdated[id] = setError("invalidProperties", "Only undoStatus can be changed");
		}
	}

	for (const id of destroy) {
		const resolved = resolveId(call, id);
		const submission = existing.get(resolved);

		if (submission && (await call.services.submissions.remove(call.accountId, resolved))) {
			await call.services.mailboxStore.noteChanges(call.accountId, [{ kind: "s", id: resolved, action: "d" }]);
			destroyed.push(id);
			sent.set(id, submission.emailId);
		} else {
			notDestroyed[id] = setError("notFound");
		}
	}

	const response: JsonObject = {
		accountId: call.accountId,
		oldState,
		newState: await currentState(call, "submission"),
		created: Object.keys(created).length > 0 ? created : null,
		updated: Object.keys(updated).length > 0 ? updated : null,
		destroyed: destroyed.length > 0 ? destroyed : null,
		notCreated: Object.keys(notCreated).length > 0 ? notCreated : null,
		notUpdated: Object.keys(notUpdated).length > 0 ? notUpdated : null,
		notDestroyed: Object.keys(notDestroyed).length > 0 ? notDestroyed : null,
	};
	const emailUpdate: JsonObject = {};
	const emailDestroy: string[] = [];

	for (const [key, patch] of Object.entries(onUpdate)) {
		const emailId = sent.get(key);

		if (emailId) {
			emailUpdate[emailId] = patch;
		}
	}

	for (const key of onDestroy) {
		const emailId = sent.get(key);

		if (emailId) {
			emailDestroy.push(emailId);
		}
	}

	if (Object.keys(emailUpdate).length === 0 && emailDestroy.length === 0) {
		return response;
	}

	const follow = await emailSet(call, { accountId: call.accountId, update: emailUpdate, destroy: emailDestroy }, "Email/set", callId);
	const responses: Invocation[] = [[name, response, callId]];

	if (!Array.isArray(follow)) {
		responses.push(["Email/set", follow, callId]);
	}

	return responses;
};
