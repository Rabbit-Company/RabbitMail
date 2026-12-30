import type { IndexChange, IndexChangeKind } from "../imap/mailbox-store.ts";
import { JmapError, LIMITS, invalid, unsignedInt, type JmapCall, type Json, type JsonObject } from "./types.ts";

export type StateKind = "email" | "mailbox" | "thread" | "submission" | "contact" | "calendar" | "calendarEvent";

export interface ChangeSet {
	created: string[];
	updated: string[];
	destroyed: string[];
	newState: string;
	hasMoreChanges: boolean;
	changes: IndexChange[];
}

const KINDS: Record<StateKind, IndexChangeKind[]> = {
	email: ["e"],
	mailbox: ["m", "e"],
	thread: ["t"],
	submission: ["s"],
	contact: ["c"],
	calendar: ["k"],
	calendarEvent: ["v"],
};

export async function currentState(call: JmapCall, kind: StateKind): Promise<string> {
	return String((await call.services.mailboxStore.states(call.accountId))[kind]);
}

export function sinceState(args: JsonObject): string {
	if (typeof args.sinceState !== "string") {
		throw invalid("sinceState must be a string");
	}

	return args.sinceState;
}

export async function changesSince(call: JmapCall, kind: StateKind, since: string, maxChanges: number | null): Promise<ChangeSet> {
	const states = await call.services.mailboxStore.states(call.accountId);
	const current = states[kind];
	const from = /^\d{1,15}$/u.test(since) ? Number(since) : -1;

	if (from < states.floor || from > current) {
		throw new JmapError("cannotCalculateChanges", "This state is too old or not known. Fetch everything again");
	}

	const rows = from === current ? [] : await call.services.mailboxStore.changesSince(call.accountId, KINDS[kind], from);
	const limit = Math.min(maxChanges ?? LIMITS.maxChanges, LIMITS.maxChanges);
	const first = new Map<string, string>();
	const last = new Map<string, string>();
	const used: IndexChange[] = [];
	let newState = current;
	let hasMoreChanges = false;

	for (const row of rows) {
		const mailboxSide = kind === "mailbox" && row.kind === "e";
		const id = mailboxSide ? row.mailboxId : row.id;

		if (!id) {
			continue;
		}

		if (!first.has(id) && first.size >= limit) {
			hasMoreChanges = true;
			newState = used.at(-1)?.seq ?? from;
			break;
		}

		const action = mailboxSide ? "u" : row.action;

		if (!first.has(id)) {
			first.set(id, action);
		}

		last.set(id, action);
		used.push(row);
	}

	const created: string[] = [];
	const updated: string[] = [];
	const destroyed: string[] = [];

	for (const [id, action] of first) {
		const existed = action !== "c";
		const exists = last.get(id) !== "d";

		if (existed && exists) {
			updated.push(id);
		} else if (existed) {
			destroyed.push(id);
		} else if (exists) {
			created.push(id);
		}
	}

	return { created, updated, destroyed, newState: String(newState), hasMoreChanges, changes: used };
}

export async function changesResponse(call: JmapCall, kind: StateKind, args: JsonObject): Promise<{ response: JsonObject; set: ChangeSet }> {
	const maxChanges = unsignedInt(args.maxChanges, "maxChanges");

	if (maxChanges === 0) {
		throw invalid("maxChanges must be greater than 0");
	}

	const since = sinceState(args);
	const set = await changesSince(call, kind, since, maxChanges);
	return {
		set,
		response: {
			accountId: call.accountId,
			oldState: since,
			newState: set.newState,
			hasMoreChanges: set.hasMoreChanges,
			created: set.created,
			updated: set.updated,
			destroyed: set.destroyed,
		},
	};
}

export function hashState(value: Json): string {
	return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 16);
}

export function pick(source: JsonObject, properties: string[] | null): JsonObject {
	if (!properties) {
		return source;
	}

	const picked: JsonObject = { id: source.id ?? null };

	for (const property of properties) {
		if (property in source) {
			picked[property] = source[property]!;
		}
	}

	return picked;
}

export function window<T>(items: T[], args: JsonObject, idOf: (item: T) => string): { position: number; ids: string[]; total: number; limit: number | null } {
	const limitValue = unsignedInt(args.limit, "limit");
	const limit = Math.min(limitValue ?? LIMITS.maxQueryLimit, LIMITS.maxQueryLimit);
	const total = items.length;
	let position: number;

	if (args.anchor !== undefined && args.anchor !== null) {
		if (typeof args.anchor !== "string") {
			throw invalid("anchor must be an id");
		}

		const at = items.findIndex((item) => idOf(item) === args.anchor);

		if (at < 0) {
			throw new JmapError("anchorNotFound");
		}

		const offset = args.anchorOffset === undefined || args.anchorOffset === null ? 0 : args.anchorOffset;

		if (typeof offset !== "number" || !Number.isSafeInteger(offset)) {
			throw invalid("anchorOffset must be a whole number");
		}

		position = Math.max(0, at + offset);
	} else {
		const start = args.position === undefined || args.position === null ? 0 : args.position;

		if (typeof start !== "number" || !Number.isSafeInteger(start)) {
			throw invalid("position must be a whole number");
		}

		position = start < 0 ? Math.max(0, total + start) : start;
	}

	position = Math.min(position, total);
	return {
		position,
		ids: items.slice(position, position + limit).map(idOf),
		total,
		limit: limitValue !== null && limitValue > LIMITS.maxQueryLimit ? LIMITS.maxQueryLimit : null,
	};
}
