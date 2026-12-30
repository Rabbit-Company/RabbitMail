import { MailRoutingError, type AutoReply } from "../database/mail-routing-repository.ts";
import { hashState, pick } from "./state.ts";
import { JmapError, invalid, isObject, setError, stringList, type JmapCall, type Json, type JsonObject, type Method } from "./types.ts";

const SINGLETON = "singleton";
const KEYS = ["isEnabled", "fromDate", "toDate", "subject", "textBody", "htmlBody"];

function view(reply: AutoReply | null): JsonObject {
	return {
		id: SINGLETON,
		isEnabled: reply?.enabled ?? false,
		fromDate: reply?.startsOn ? `${reply.startsOn}T00:00:00Z` : null,
		toDate: reply?.endsOn ? `${reply.endsOn}T23:59:59Z` : null,
		subject: reply?.subject ? reply.subject : null,
		textBody: reply?.body ? reply.body : null,
		htmlBody: null,
	};
}

async function current(call: JmapCall): Promise<JsonObject> {
	return view((await call.services.autoReplies?.get(call.accountId)) ?? null);
}

export const vacationGet: Method = async (call, args) => {
	const ids = stringList(args.ids, "ids");
	const properties = stringList(args.properties, "properties");
	const reply = await current(call);
	const wanted = ids ? [...new Set(ids)] : [SINGLETON];
	return {
		accountId: call.accountId,
		state: hashState(reply),
		list: wanted.includes(SINGLETON) ? [pick(reply, properties)] : [],
		notFound: wanted.filter((id) => id !== SINGLETON),
	};
};

function day(value: Json | undefined, name: string): string | null {
	if (value === null || value === undefined) {
		return null;
	}

	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value) || Number.isNaN(Date.parse(value))) {
		throw new MailRoutingError(`${name} must be a UTC date`);
	}

	return value.slice(0, 10);
}

export const vacationSet: Method = async (call, args) => {
	const before = await current(call);
	const oldState = hashState(before);

	if (typeof args.ifInState === "string" && args.ifInState !== oldState) {
		throw new JmapError("stateMismatch");
	}

	const create = args.create === undefined || args.create === null ? {} : args.create;
	const update = args.update === undefined || args.update === null ? {} : args.update;
	const destroy = stringList(args.destroy, "destroy") ?? [];

	if (!isObject(create) || !isObject(update)) {
		throw invalid("create and update must be objects");
	}

	const notCreated = Object.fromEntries(Object.keys(create).map((id) => [id, setError("singleton", "There is one vacation response and it always exists")]));
	const notDestroyed = Object.fromEntries(destroy.map((id) => [id, setError(id === SINGLETON ? "singleton" : "notFound")]));
	const updated: JsonObject = {};
	const notUpdated: JsonObject = {};
	let after = before;

	for (const [id, patch] of Object.entries(update)) {
		if (id !== SINGLETON) {
			notUpdated[id] = setError("notFound");
			continue;
		}

		if (!isObject(patch)) {
			notUpdated[id] = setError("invalidPatch");
			continue;
		}

		const unknown = Object.keys(patch).filter((key) => !KEYS.includes(key));

		if (unknown.length > 0) {
			notUpdated[id] = setError("invalidProperties", "These properties cannot be changed", unknown);
			continue;
		}

		if (patch.htmlBody !== undefined && patch.htmlBody !== null) {
			notUpdated[id] = setError("invalidProperties", "The vacation response is plain text", ["htmlBody"]);
			continue;
		}

		const merged = { ...before, ...patch };

		try {
			const saved = await call.services.autoReplies!.save(call.accountId, {
				enabled: merged.isEnabled === true,
				subject: typeof merged.subject === "string" ? merged.subject : "",
				body: typeof merged.textBody === "string" ? merged.textBody : "",
				startsOn: day(merged.fromDate, "fromDate"),
				endsOn: day(merged.toDate, "toDate"),
			});
			after = view(saved);
			const server = Object.fromEntries(
				KEYS.filter((key) => key in patch && JSON.stringify(patch[key]) !== JSON.stringify(after[key])).map((key) => [key, after[key]!]),
			);
			updated[id] = Object.keys(server).length > 0 ? server : null;
		} catch (error) {
			if (!(error instanceof MailRoutingError)) {
				throw error;
			}

			notUpdated[id] = setError("invalidProperties", error.message);
		}
	}

	return {
		accountId: call.accountId,
		oldState,
		newState: hashState(after),
		created: null,
		updated: Object.keys(updated).length > 0 ? updated : null,
		destroyed: null,
		notCreated: Object.keys(notCreated).length > 0 ? notCreated : null,
		notUpdated: Object.keys(notUpdated).length > 0 ? notUpdated : null,
		notDestroyed: Object.keys(notDestroyed).length > 0 ? notDestroyed : null,
	};
};
