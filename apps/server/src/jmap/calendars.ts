import {
	forbiddenOverride,
	icalendarToJsEvents,
	invalidJsEventProperties,
	isTimeZone,
	jsDuration,
	jsEventInstance,
	jsEventOccurrences,
	jsEventOverride,
	jsEventRepeats,
	jsEventSpan,
	jsEventsToICalendar,
	localDateTime,
	patchJsContact,
	utcInstant,
	withoutICalendar,
} from "@rabbitmail/protocol";
import type { CalendarRepository, HostedCalendar, StoredCalendarEvent } from "../database/calendar-repository.ts";
import { readBlob } from "./blobs.ts";
import { calendarBlobId } from "./calendar-blobs.ts";
import { isOrigin, mailboxOf, schedulingMessages, sendSchedulingMessages, type SchedulingMessage } from "./calendar-scheduling.ts";
import { inlineMedia } from "./contact-blobs.ts";
import { needles } from "./contacts.ts";
import { changesResponse, changesSince, currentState, hashState, pick, window } from "./state.ts";
import { identities } from "./submission.ts";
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

interface Loaded {
	row: StoredCalendarEvent;
	event: JsonObject;
	rest: JsonObject[];
}

interface Context {
	calendars: HostedCalendar[];
	defaultId: string;
	addresses: Set<string>;
}

interface Target {
	loaded: Loaded;
	recurrenceId: string | null;
}

interface Item {
	id: string;
	row: StoredCalendarEvent;
	event: JsonObject;
	start: number;
	variants: () => JsonObject[];
	within: (after: number | null, before: number | null) => boolean;
}

const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SYNTHETIC = /^([0-9a-f-]{36})_(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/u;
const UTC_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;
const MAX_EVENT_BYTES = 1024 * 1024;
const MAX_PARSE_BYTES = 5 * 1024 * 1024;
const MAX_PARTICIPANTS = 500;
const MAX_EXPANDED_DAYS = 366;
const MAX_EXPANDED = 10_000;
const FAR = 10 * 366 * DAY;
const NOTIFICATION_STATE = "0";
const CALENDAR_PROPERTIES = [
	"id",
	"name",
	"description",
	"color",
	"sortOrder",
	"isSubscribed",
	"isVisible",
	"isDefault",
	"includeInAvailability",
	"defaultAlertsWithTime",
	"defaultAlertsWithoutTime",
	"timeZone",
	"shareWith",
	"myRights",
];
const CALENDAR_SETTINGS = [
	"description",
	"color",
	"sortOrder",
	"isSubscribed",
	"isVisible",
	"includeInAvailability",
	"defaultAlertsWithTime",
	"defaultAlertsWithoutTime",
	"timeZone",
];
const QUIET = new Set(["calendarIds", "isDraft", "updated", "sequence", "keywords", "color", "freeBusyStatus", "useDefaultAlerts", "alerts", "iCalendar"]);
const OVERRIDE_BANNED = ["id", "baseEventId", "calendarIds", "isOrigin", "isDraft", "utcStart", "utcEnd", "mayInviteSelf", "mayInviteOthers", "hideAttendees"];
const TEXT_FILTERS = ["text", "title", "description", "location", "owner", "participant"];
const SORTS = ["id", "uid", "start", "created", "updated"];

export const CALENDAR_LIMITS: JsonObject = {
	maxCalendarsPerEvent: 1,
	minDateTime: "0001-01-01T00:00:00Z",
	maxDateTime: "9999-12-31T23:59:59Z",
	maxExpandedQueryDuration: `P${MAX_EXPANDED_DAYS}D`,
	maxParticipantsPerEvent: MAX_PARTICIPANTS,
	mayCreateCalendar: true,
};

function repository(call: JmapCall): CalendarRepository {
	const calendars = call.services.calendars;

	if (!calendars) {
		throw new JmapError("unknownMethod");
	}

	return calendars;
}

function iso(instant: number): string {
	return new Date(instant).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

function equal(left: Json | undefined, right: Json | undefined): boolean {
	if (left === right) {
		return true;
	}

	if (Array.isArray(left) && Array.isArray(right)) {
		return left.length === right.length && left.every((item, index) => equal(item, right[index]));
	}

	if (isObject(left) && isObject(right)) {
		const keys = Object.keys(left);
		return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key]));
	}

	return false;
}

function zoneOf(value: Json | undefined): string {
	if (value === undefined || value === null) {
		return "Etc/UTC";
	}

	if (typeof value !== "string" || !isTimeZone(value)) {
		throw invalid("timeZone must be the name of a time zone");
	}

	return value;
}

function defaultCalendar(list: HostedCalendar[], accountId: string): string {
	return list.find((calendar) => calendar.settings.isDefault === true)?.id ?? accountId;
}

function calendarView(calendar: HostedCalendar, accountId: string, defaultId: string): JsonObject {
	const settings = calendar.settings as JsonObject;
	return {
		id: calendar.id,
		name: calendar.name,
		description: typeof settings.description === "string" ? settings.description : null,
		color: typeof settings.color === "string" ? settings.color : null,
		sortOrder: typeof settings.sortOrder === "number" ? settings.sortOrder : 0,
		isSubscribed: settings.isSubscribed !== false,
		isVisible: settings.isVisible !== false,
		isDefault: calendar.id === defaultId,
		includeInAvailability: typeof settings.includeInAvailability === "string" ? settings.includeInAvailability : "all",
		defaultAlertsWithTime: isObject(settings.defaultAlertsWithTime) ? settings.defaultAlertsWithTime : null,
		defaultAlertsWithoutTime: isObject(settings.defaultAlertsWithoutTime) ? settings.defaultAlertsWithoutTime : null,
		timeZone: typeof settings.timeZone === "string" ? settings.timeZone : null,
		shareWith: null,
		myRights: {
			mayReadFreeBusy: true,
			mayReadItems: true,
			mayWriteAll: true,
			mayWriteOwn: true,
			mayUpdatePrivate: true,
			mayRSVP: true,
			mayShare: false,
			mayDelete: calendar.id !== accountId,
		},
	};
}

function calendarProblems(view: JsonObject): string[] {
	const wrong = Object.keys(view).filter((key) => !CALENDAR_PROPERTIES.includes(key));
	const name = view.name;

	if (typeof name !== "string" || !name.trim() || name.length > 100 || /[\u0000-\u001F]/u.test(name)) {
		wrong.push("name");
	}

	if (view.description !== null && (typeof view.description !== "string" || view.description.length > 2000)) {
		wrong.push("description");
	}

	if (view.color !== null && (typeof view.color !== "string" || !/^[#A-Za-z0-9]{1,32}$/u.test(view.color))) {
		wrong.push("color");
	}

	if (typeof view.sortOrder !== "number" || !Number.isInteger(view.sortOrder) || view.sortOrder < 0 || view.sortOrder > 2 ** 31 - 1) {
		wrong.push("sortOrder");
	}

	for (const key of ["isSubscribed", "isVisible"]) {
		if (typeof view[key] !== "boolean") {
			wrong.push(key);
		}
	}

	if (!["all", "attending", "none"].includes(view.includeInAvailability as string)) {
		wrong.push("includeInAvailability");
	}

	if (view.timeZone !== null && (typeof view.timeZone !== "string" || !isTimeZone(view.timeZone))) {
		wrong.push("timeZone");
	}

	if (view.shareWith !== null) {
		wrong.push("shareWith");
	}

	for (const key of ["defaultAlertsWithTime", "defaultAlertsWithoutTime"]) {
		const alerts = view[key];
		const relative =
			isObject(alerts) && Object.values(alerts).every((alert) => isObject(alert) && isObject(alert.trigger) && alert.trigger["@type"] === "OffsetTrigger");

		if (alerts !== null && (!relative || invalidJsEventProperties({ start: "2000-01-01T00:00:00", alerts }).length > 0)) {
			wrong.push(key);
		}
	}

	return wrong;
}

function calendarSettings(view: JsonObject, isDefault: boolean): Record<string, unknown> {
	return { ...Object.fromEntries(CALENDAR_SETTINGS.map((key) => [key, view[key]])), isDefault };
}

export const calendarGet: Method = async (call, args) => {
	const ids = stringList(args.ids, "ids");
	const properties = stringList(args.properties, "properties");
	const unknown = (properties ?? []).find((property) => !CALENDAR_PROPERTIES.includes(property));

	if (unknown !== undefined) {
		throw invalid(`Unknown property ${unknown}`);
	}

	if (ids && ids.length > LIMITS.maxObjectsInGet) {
		throw new JmapError("requestTooLarge", `At most ${LIMITS.maxObjectsInGet} ids can be read at once`);
	}

	const all = await repository(call).hosted(call.accountId);
	const state = await currentState(call, "calendar");
	const defaultId = defaultCalendar(all, call.accountId);
	const wanted = ids ? [...new Set(ids)] : all.map((calendar) => calendar.id);
	const found = wanted.map((id) => all.find((calendar) => calendar.id === id)).filter((calendar) => calendar !== undefined);
	return {
		accountId: call.accountId,
		state,
		list: found.map((calendar) => pick(calendarView(calendar, call.accountId, defaultId), properties)),
		notFound: wanted.filter((id) => !all.some((calendar) => calendar.id === id)),
	};
};

export const calendarChanges: Method = async (call, args) => {
	repository(call);
	return (await changesResponse(call, "calendar", args)).response;
};

export const calendarSet: Method = async (call, args) => {
	const calendars = repository(call);
	const before = await calendars.hosted(call.accountId);
	const oldState = await currentState(call, "calendar");

	if (typeof args.ifInState === "string" && args.ifInState !== oldState) {
		throw new JmapError("stateMismatch");
	}

	const create = args.create === undefined || args.create === null ? {} : args.create;
	const update = args.update === undefined || args.update === null ? {} : args.update;
	const destroy = stringList(args.destroy, "destroy") ?? [];
	const removeEvents = bool(args.onDestroyRemoveEvents, "onDestroyRemoveEvents", false);
	const makeDefault = args.onSuccessSetIsDefault;

	if (!isObject(create) || !isObject(update)) {
		throw invalid("create and update must be objects");
	}

	if (makeDefault !== undefined && makeDefault !== null && typeof makeDefault !== "string") {
		throw invalid("onSuccessSetIsDefault must be the id of a calendar");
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
	const defaultId = defaultCalendar(before, call.accountId);
	const blank = calendarView({ id: "", name: "", kind: "hosted", url: null, username: null, lastSyncedAt: null, syncError: null, settings: {} }, "", "-");
	const refused = "These properties are not valid for a calendar. Sharing is not available and the server sets id, isDefault and myRights";

	for (const [creationId, value] of Object.entries(create)) {
		if (!isObject(value)) {
			notCreated[creationId] = setError("invalidProperties", "A calendar must be an object");
			continue;
		}

		const view: JsonObject = { ...blank, ...value };
		const wrong = [...calendarProblems(view), ...["id", "isDefault", "myRights"].filter((key) => value[key] !== undefined)];

		if (wrong.length > 0) {
			notCreated[creationId] = setError("invalidProperties", refused, [...new Set(wrong)]);
			continue;
		}

		if (before.length + Object.keys(created).length >= 100) {
			notCreated[creationId] = setError("overQuota", "A mailbox can have up to 100 calendars");
			continue;
		}

		const saved = await calendars.addHosted(call.accountId, (view.name as string).trim(), calendarSettings(view, false));
		const stored = calendarView(saved, call.accountId, defaultId);
		call.createdIds.set(creationId, saved.id);
		created[creationId] = Object.fromEntries(Object.entries(stored).filter(([key, item]) => !equal(value[key], item)));
	}

	for (const [id, patch] of Object.entries(update)) {
		const existing = before.find((calendar) => calendar.id === id);

		if (!existing) {
			notUpdated[id] = setError("notFound");
			continue;
		}

		if (!isObject(patch)) {
			notUpdated[id] = setError("invalidPatch", "A change must be an object");
			continue;
		}

		const current = calendarView(existing, call.accountId, defaultId);
		const view = patchJsContact(current, patch);

		if (typeof view === "string") {
			notUpdated[id] = setError("invalidPatch", `${view} cannot be changed, because the part it belongs to does not exist`);
			continue;
		}

		const wrong = [...calendarProblems(view), ...["id", "isDefault", "myRights"].filter((key) => !equal(view[key], current[key]))];

		if (wrong.length > 0) {
			notUpdated[id] = setError("invalidProperties", refused, [...new Set(wrong)]);
			continue;
		}

		await calendars.updateHosted(call.accountId, id, (view.name as string).trim(), calendarSettings(view, existing.settings.isDefault === true));
		updated[id] = view.name === (view.name as string).trim() ? null : { name: (view.name as string).trim() };
	}

	for (const id of destroy) {
		const existing = (await calendars.hosted(call.accountId)).find((calendar) => calendar.id === id);

		if (!existing) {
			notDestroyed[id] = setError("notFound");
		} else if (id === call.accountId) {
			notDestroyed[id] = setError("forbidden", "The calendar that comes with the mailbox cannot be removed");
		} else if (!removeEvents && (await calendars.events(call.accountId, id)).length > 0) {
			notDestroyed[id] = setError("calendarHasEvent", "This calendar still has events");
		} else {
			await calendars.remove(call.accountId, id);
			destroyed.push(id);
		}
	}

	const failed = Object.keys(notCreated).length + Object.keys(notUpdated).length + Object.keys(notDestroyed).length > 0;
	const chosen = typeof makeDefault === "string" ? (makeDefault.startsWith("#") ? call.createdIds.get(makeDefault.slice(1)) : makeDefault) : undefined;

	if (chosen !== undefined && !failed) {
		const after = await calendars.hosted(call.accountId);
		const previous = defaultCalendar(after, call.accountId);

		if (after.some((calendar) => calendar.id === chosen) && previous !== chosen) {
			for (const calendar of after) {
				const isDefault = calendar.id === chosen;

				if (isDefault === (calendar.settings.isDefault === true) && !(calendar.id === previous && !isDefault)) {
					continue;
				}

				await calendars.updateHosted(call.accountId, calendar.id, calendar.name, { ...calendar.settings, isDefault });
				const creation = Object.entries(created).find(([, value]) => isObject(value) && value.id === calendar.id);

				if (creation && isObject(creation[1])) {
					creation[1].isDefault = isDefault;
				} else {
					updated[calendar.id] = { ...(isObject(updated[calendar.id]) ? (updated[calendar.id] as JsonObject) : {}), isDefault };
				}
			}
		}
	}

	return {
		accountId: call.accountId,
		oldState,
		newState: await currentState(call, "calendar"),
		created: Object.keys(created).length > 0 ? created : null,
		updated: Object.keys(updated).length > 0 ? updated : null,
		destroyed: destroyed.length > 0 ? destroyed : null,
		notCreated,
		notUpdated,
		notDestroyed,
	};
};

async function participantIdentities(call: JmapCall): Promise<JsonObject[]> {
	repository(call);
	return (await identities(call)).map((identity, index) => ({
		id: identity.id,
		name: identity.name,
		calendarAddress: `mailto:${identity.email}`,
		isDefault: index === 0,
	}));
}

export const participantIdentityGet: Method = async (call, args) => {
	const ids = stringList(args.ids, "ids");
	const properties = stringList(args.properties, "properties");
	const all = await participantIdentities(call);
	const wanted = ids ? [...new Set(ids)] : all.map((identity) => identity.id as string);
	return {
		accountId: call.accountId,
		state: hashState(all),
		list: all.filter((identity) => wanted.includes(identity.id as string)).map((identity) => pick(identity, properties)),
		notFound: wanted.filter((id) => !all.some((identity) => identity.id === id)),
	};
};

export const participantIdentityChanges: Method = async (call, args) => {
	const state = hashState(await participantIdentities(call));

	if (typeof args.sinceState !== "string") {
		throw invalid("sinceState must be a string");
	}

	if (args.sinceState !== state) {
		throw new JmapError("cannotCalculateChanges", "Fetch the participant identities again");
	}

	return { accountId: call.accountId, oldState: state, newState: state, hasMoreChanges: false, created: [], updated: [], destroyed: [] };
};

function refusedSet(args: JsonObject, description: string, known: (id: string) => boolean): JsonObject {
	const refuse = (source: Json | undefined, missing: boolean): JsonObject => {
		const keys = Array.isArray(source) ? (source as string[]) : isObject(source) ? Object.keys(source) : [];
		return Object.fromEntries(keys.map((key) => [key, missing && !known(key) ? setError("notFound") : setError("forbidden", description)]));
	};
	return {
		created: null,
		updated: null,
		destroyed: null,
		notCreated: refuse(args.create, false),
		notUpdated: refuse(args.update, true),
		notDestroyed: refuse(args.destroy, true),
	};
}

export const participantIdentitySet: Method = async (call, args) => {
	const all = await participantIdentities(call);
	const state = hashState(all);

	if (typeof args.ifInState === "string" && args.ifInState !== state) {
		throw new JmapError("stateMismatch");
	}

	return {
		accountId: call.accountId,
		oldState: state,
		newState: state,
		...refusedSet(args, "The addresses of a mailbox are managed in RabbitMail, under its aliases", (id) => all.some((identity) => identity.id === id)),
	};
};

async function context(call: JmapCall): Promise<Context> {
	const calendars = await repository(call).hosted(call.accountId);
	const aliases = (await call.services.aliases?.list(call.accountId)) ?? [];
	const addresses = new Set([call.identity.email, ...aliases.map((alias) => alias.address)].map((address) => address.toLowerCase()));
	return { calendars, defaultId: defaultCalendar(calendars, call.accountId), addresses };
}

function load(row: StoredCalendarEvent): Loaded | null {
	const [event, ...rest] = icalendarToJsEvents(row.ical)?.events ?? [];
	return event ? { row, event, rest } : null;
}

function origin(event: JsonObject, known: Context): boolean {
	return isOrigin(event, known.addresses);
}

function shown(event: JsonObject, row: StoredCalendarEvent, known: Context, id = row.id, baseEventId: string | null = null): JsonObject {
	const view: JsonObject = {
		...event,
		id,
		baseEventId,
		calendarIds: { [row.calendarId]: true },
		isDraft: event.isDraft === true,
		isOrigin: origin(event, known),
		useDefaultAlerts: event.useDefaultAlerts === true,
		mayInviteSelf: event.mayInviteSelf === true,
		mayInviteOthers: event.mayInviteOthers === true,
		hideAttendees: event.hideAttendees === true,
	};

	if (isObject(event.links)) {
		view.links = Object.fromEntries(
			Object.entries(event.links).map(([key, link]) => {
				const inline = isObject(link) ? inlineMedia(link.href) : null;

				if (!inline || !isObject(link)) {
					return [key, link];
				}

				const attachment: JsonObject = { ...link, blobId: calendarBlobId(row.id, inline.bytes), size: inline.bytes.byteLength };
				delete attachment.href;
				return [key, attachment];
			}),
		);
	}

	return view;
}

function syntheticId(rowId: string, recurrenceId: string): string {
	return `${rowId}_${recurrenceId.replace(/[-:]/gu, "")}`;
}

async function target(call: JmapCall, id: string): Promise<Target | null> {
	const synthetic = SYNTHETIC.exec(id);
	const rowId = synthetic ? synthetic[1]! : id;

	if (!UUID.test(rowId)) {
		return null;
	}

	const [row] = await repository(call).hostedEventsById(call.accountId, [rowId]);
	const loaded = row ? load(row) : null;

	if (!loaded) {
		return null;
	}

	const recurrenceId = synthetic ? `${synthetic[2]}-${synthetic[3]}-${synthetic[4]}T${synthetic[5]}:${synthetic[6]}:${synthetic[7]}` : null;
	return { loaded, recurrenceId };
}

function instanceView(found: Target, known: Context): JsonObject | null {
	const { loaded, recurrenceId } = found;
	const instance = recurrenceId ? jsEventInstance(loaded.event, recurrenceId) : null;

	if (!recurrenceId || !instance) {
		return null;
	}

	return {
		...shown(instance, loaded.row, known, syntheticId(loaded.row.id, recurrenceId), loaded.row.id),
		recurrenceId,
		...(typeof loaded.event.timeZone === "string" && { recurrenceIdTimeZone: loaded.event.timeZone }),
		recurrenceRule: null,
		recurrenceOverrides: null,
	};
}

function reduced(view: JsonObject, known: Context): JsonObject {
	const kept = (participant: Json | undefined) =>
		isObject(participant) && (participant.isOwner === true || known.addresses.has(mailboxOf(participant.calendarAddress)));
	const filter = (participants: Json | undefined): Json | undefined =>
		isObject(participants) ? Object.fromEntries(Object.entries(participants).filter(([, participant]) => kept(participant))) : participants;
	const all = isObject(view.participants) ? view.participants : {};
	const result: JsonObject = { ...view };

	if (view.participants !== undefined) {
		result.participants = filter(view.participants)!;
	}

	if (isObject(view.recurrenceOverrides)) {
		result.recurrenceOverrides = Object.fromEntries(
			Object.entries(view.recurrenceOverrides).map(([key, patch]) => {
				if (!isObject(patch)) {
					return [key, patch];
				}

				const entries = Object.entries(patch).flatMap(([path, value]): Array<[string, Json]> => {
					const parts = path.split("/");

					if (parts[0] !== "participants") {
						return [[path, value]];
					}

					if (parts.length === 1) {
						return [[path, filter(value) ?? null]];
					}

					const before = all[parts[1]!];
					return (parts.length === 2 ? value === null || kept(value) : kept(before)) ? [[path, value]] : [];
				});
				return [key, Object.fromEntries(entries)];
			}),
		);
	}

	return result;
}

export const calendarEventGet: Method = async (call, args) => {
	const calendars = repository(call);
	const ids = stringList(args.ids, "ids");
	const properties = stringList(args.properties, "properties");
	const utc = (name: string): number | null => {
		const value = args[name];

		if (value === undefined || value === null) {
			return null;
		}

		if (typeof value !== "string" || !UTC_DATE.test(value) || Number.isNaN(Date.parse(value))) {
			throw invalid(`${name} must be a date and time in UTC`);
		}

		return Date.parse(value);
	};
	const overridesBefore = utc("recurrenceOverridesBefore");
	const overridesAfter = utc("recurrenceOverridesAfter");
	const reduce = bool(args.reduceParticipants, "reduceParticipants", false);
	const zone = zoneOf(args.timeZone);
	const times = (properties ?? []).filter((property) => property === "utcStart" || property === "utcEnd");

	if (times.length > 0 && properties!.includes("recurrenceOverrides")) {
		throw invalid("utcStart and utcEnd cannot be read together with recurrenceOverrides");
	}

	if (ids && ids.length > LIMITS.maxObjectsInGet) {
		throw new JmapError("requestTooLarge", `At most ${LIMITS.maxObjectsInGet} ids can be read at once`);
	}

	const known = await context(call);
	const state = await currentState(call, "calendarEvent");
	const list: Json[] = [];
	const notFound: string[] = [];
	const output = (source: JsonObject): JsonObject => {
		let view = properties?.includes("iCalendar") ? source : (withoutICalendar(source) as JsonObject);

		if (reduce) {
			view = reduced(view, known);
		}

		if (isObject(view.recurrenceOverrides) && (overridesBefore !== null || overridesAfter !== null)) {
			const eventZone = typeof view.timeZone === "string" ? view.timeZone : zone;
			view = {
				...view,
				recurrenceOverrides: Object.fromEntries(
					Object.entries(view.recurrenceOverrides).filter(([key]) => {
						const instant = utcInstant(key, eventZone);
						return instant !== null && (overridesBefore === null || instant < overridesBefore) && (overridesAfter === null || instant >= overridesAfter);
					}),
				),
			};
		}

		if (times.length > 0) {
			const span = jsEventSpan(view, zone);
			view = { ...view, utcStart: span ? iso(span.start) : null, utcEnd: span ? iso(span.end) : null };
		}

		return pick(view, properties);
	};

	if (!ids) {
		const all = await calendars.hostedEvents(call.accountId);

		if (all.length > LIMITS.maxObjectsInGet) {
			throw new JmapError("requestTooLarge", `There are more than ${LIMITS.maxObjectsInGet} events. Query for ids and read them in parts`);
		}

		for (const row of all) {
			const loaded = load(row);

			if (loaded) {
				list.push(output(shown(loaded.event, row, known)));
			}
		}
	}

	for (const id of new Set(ids ?? [])) {
		const found = await target(call, id);
		const view = found ? (found.recurrenceId ? instanceView(found, known) : shown(found.loaded.event, found.loaded.row, known)) : null;

		if (view) {
			list.push(output(view));
		} else {
			notFound.push(id);
		}
	}

	return { accountId: call.accountId, state, list, notFound };
};

export const calendarEventChanges: Method = async (call, args) => {
	repository(call);
	return (await changesResponse(call, "calendarEvent", args)).response;
};

async function ready(
	call: JmapCall,
	known: Context,
	input: JsonObject,
	existing: Loaded | null,
	sent: Set<string>,
): Promise<{ event: JsonObject; calendarId: string } | SetError> {
	const event: JsonObject = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null));
	const wrong: string[] = [];
	const calendarIds = event.calendarIds;
	const claimed = event.isOrigin;
	let calendarId = existing?.row.calendarId ?? known.defaultId;
	delete event.id;
	delete event.calendarIds;
	delete event.isOrigin;

	if (calendarIds !== undefined) {
		const keys = isObject(calendarIds) ? Object.keys(calendarIds) : [];

		if (!isObject(calendarIds) || keys.length !== 1 || calendarIds[keys[0]!] !== true || !known.calendars.some((calendar) => calendar.id === keys[0])) {
			return setError("invalidProperties", "An event belongs to exactly one calendar of the mailbox", ["calendarIds"]);
		}

		calendarId = keys[0]!;
	}

	for (const key of ["method", "baseEventId"]) {
		if (event[key] !== undefined) {
			wrong.push(key);
		}
	}

	if (event.utcStart !== undefined) {
		const zone = known.calendars.find((calendar) => calendar.id === calendarId)?.settings.timeZone;

		if (sent.has("start") || typeof event.utcStart !== "string" || !UTC_DATE.test(event.utcStart) || Number.isNaN(Date.parse(event.utcStart))) {
			wrong.push("utcStart");
		} else {
			event.timeZone = typeof event.timeZone === "string" ? event.timeZone : typeof zone === "string" && isTimeZone(zone) ? zone : "Etc/UTC";
			event.start = isTimeZone(event.timeZone) ? localDateTime(Date.parse(event.utcStart), event.timeZone) : "";
		}

		delete event.utcStart;
	}

	if (event.utcEnd !== undefined) {
		const span = jsEventSpan(event, "Etc/UTC");
		const end = typeof event.utcEnd === "string" && UTC_DATE.test(event.utcEnd) ? Date.parse(event.utcEnd) : Number.NaN;

		if (sent.has("duration") || !span || Number.isNaN(end) || end < span.start) {
			wrong.push("utcEnd");
		} else {
			event.duration = jsDuration(end - span.start);
		}

		delete event.utcEnd;
	}

	for (const key of ["isDraft", "useDefaultAlerts", "mayInviteSelf", "mayInviteOthers", "hideAttendees"]) {
		if (event[key] !== undefined && typeof event[key] !== "boolean") {
			wrong.push(key);
		}
	}

	if (existing && event.isDraft === true && existing.event.isDraft !== true) {
		wrong.push("isDraft");
	}

	for (const key of ["isDraft", "useDefaultAlerts"]) {
		if (event[key] !== true) {
			delete event[key];
		}
	}

	event["@type"] = event["@type"] ?? "Event";
	event.version = event.version ?? "2.0";
	event.uid = event.uid ?? existing?.event.uid ?? crypto.randomUUID();
	const uid = event.uid;

	if (typeof uid !== "string" || !uid || uid !== uid.trim() || uid.length > 255 || /[\u0000-\u001F]/u.test(uid) || (existing && uid !== existing.event.uid)) {
		wrong.push("uid");
	}

	for (const patch of Object.values(isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {})) {
		if (isObject(patch) && Object.keys(patch).some((path) => OVERRIDE_BANNED.includes(path.split("/")[0]!))) {
			wrong.push("recurrenceOverrides");
		}
	}

	wrong.push(...invalidJsEventProperties(event));

	if (isObject(event.participants) && Object.keys(event.participants).length > MAX_PARTICIPANTS) {
		wrong.push("participants");
	}

	if (isObject(event.links) && !wrong.includes("links")) {
		const links = structuredClone(event.links);

		for (const [id, link] of Object.entries(links)) {
			if (!isObject(link) || (link.blobId === undefined && typeof link.href !== "string")) {
				wrong.push(`links/${id}`);
				continue;
			}

			if (link.blobId === undefined) {
				continue;
			}

			const blobId = link.blobId as string;
			const blob = await readBlob(call, blobId);
			const type = (blob?.type ?? "").split(";")[0]!.trim().toLowerCase();

			if (!blob) {
				return { ...setError("blobNotFound", "The uploaded file does not exist or has expired"), notFound: [blobId] };
			}

			const media = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/u.test(type) ? type : "application/octet-stream";
			delete link.blobId;
			link.href = `data:${media};base64,${Buffer.from(blob.bytes).toString("base64")}`;
			link.contentType = typeof link.contentType === "string" ? link.contentType : media;
			link.size = blob.bytes.byteLength;
		}

		event.links = links;
	}

	if (isObject(event.participants) && Object.keys(event.participants).length > 0 && typeof event.organizerCalendarAddress !== "string") {
		event.organizerCalendarAddress = `mailto:${call.identity.email}`;
	}

	const mine = origin(event, known);

	if (claimed !== undefined && claimed !== mine) {
		wrong.push("isOrigin");
	}

	if (wrong.length > 0) {
		return setError("invalidProperties", "These properties do not have the form a calendar event needs", [...new Set(wrong)]);
	}

	const now = iso(Date.now());

	if (!existing) {
		event.created = event.created ?? now;
	}

	if (mine) {
		event.updated = now;

		if (!existing && (event.created as string) > now) {
			event.created = now;
		}

		if (existing) {
			const current = typeof existing.event.sequence === "number" ? existing.event.sequence : 0;
			const keys = new Set([...Object.keys(event), ...Object.keys(existing.event)]);
			const changed = [...keys].some((key) => !QUIET.has(key) && !equal(event[key], existing.event[key]));

			if (changed && (!sent.has("sequence") || typeof event.sequence !== "number" || event.sequence <= current)) {
				event.sequence = current + 1;
			}
		}
	}

	return { event, calendarId };
}

async function store(call: JmapCall, prepared: { event: JsonObject; calendarId: string }, existing: Loaded | null): Promise<StoredCalendarEvent | SetError> {
	const calendars = repository(call);
	const ical = jsEventsToICalendar([prepared.event, ...(existing?.rest ?? [])]);

	if (new TextEncoder().encode(ical).length > MAX_EVENT_BYTES) {
		return setError("tooLarge", `An event can take up to ${Math.floor(MAX_EVENT_BYTES / 1024)} KiB with its attachments`);
	}

	const duplicate = existing ? null : await calendars.hostedByUid(call.accountId, prepared.event.uid as string);

	if (duplicate) {
		return { ...setError("alreadyExists", "An event with this uid is already in the mailbox"), existingId: duplicate.id };
	}

	try {
		const calendarId = existing?.row.calendarId ?? prepared.calendarId;
		const saved = await calendars.put(call.accountId, calendarId, existing?.row.resourceName ?? `${crypto.randomUUID()}.ics`, ical);

		if (prepared.calendarId !== calendarId) {
			await calendars.moveEvent(call.accountId, saved.id, prepared.calendarId);
		}

		return (await calendars.hostedEventsById(call.accountId, [saved.id]))[0] ?? saved;
	} catch (error) {
		if (!(error instanceof TypeError)) {
			throw error;
		}

		return setError("invalidProperties", error.message);
	}
}

function serverSet(saved: StoredCalendarEvent, known: Context, sent: JsonObject): JsonObject {
	const loaded = load(saved);
	const view = loaded ? (withoutICalendar(shown(loaded.event, saved, known)) as JsonObject) : { id: saved.id };
	return Object.fromEntries(Object.entries(view).filter(([key, value]) => !equal(sent[key], value)));
}

export const calendarEventSet: Method = async (call, args) => {
	const calendars = repository(call);
	const oldState = await currentState(call, "calendarEvent");

	if (typeof args.ifInState === "string" && args.ifInState !== oldState) {
		throw new JmapError("stateMismatch");
	}

	const create = args.create === undefined || args.create === null ? {} : args.create;
	const update = args.update === undefined || args.update === null ? {} : args.update;
	const destroy = stringList(args.destroy, "destroy") ?? [];
	const notify = bool(args.sendSchedulingMessages, "sendSchedulingMessages", false);

	if (!isObject(create) || !isObject(update)) {
		throw invalid("create and update must be objects");
	}

	if (Object.keys(create).length + Object.keys(update).length + destroy.length > LIMITS.maxObjectsInSet) {
		throw new JmapError("requestTooLarge");
	}

	const known = await context(call);
	const created: JsonObject = {};
	const notCreated: JsonObject = {};
	const updated: JsonObject = {};
	const notUpdated: JsonObject = {};
	const destroyed: string[] = [];
	const notDestroyed: JsonObject = {};
	const overridden = (loaded: Loaded, recurrenceId: string, patch: JsonObject): JsonObject => ({
		...loaded.event,
		recurrenceOverrides: { ...(isObject(loaded.event.recurrenceOverrides) ? loaded.event.recurrenceOverrides : {}), [recurrenceId]: patch },
	});
	const mailbox = { addresses: known.addresses, primary: call.identity.email.toLowerCase() };
	const planned = (before: JsonObject | null, after: JsonObject | null): SchedulingMessage[] | SetError => {
		if (!notify) {
			return [];
		}

		const messages = schedulingMessages(before, after, mailbox);

		if (!messages || (messages.length > 0 && !call.services.mailSubmission)) {
			return setError(
				"noSupportedScheduleMethods",
				"Invitations and replies are sent by mail, and one of the people has no mail address this server can send to",
			);
		}

		return messages;
	};
	const deliver = async (messages: SchedulingMessage[]): Promise<SetError | null> => {
		const refused = await sendSchedulingMessages(call, messages);
		return refused === null ? null : setError("forbidden", `The invitation could not be sent. ${refused}`);
	};
	const saveAndSend = async (prepared: { event: JsonObject; calendarId: string }, loaded: Loaded | null): Promise<StoredCalendarEvent | SetError> => {
		const messages = planned(loaded?.event ?? null, prepared.event);

		if (!Array.isArray(messages)) {
			return messages;
		}

		const saved = await store(call, prepared, loaded);

		if ("type" in saved) {
			return saved;
		}

		const refused = await deliver(messages);

		if (!refused) {
			return saved;
		}

		if (loaded) {
			await calendars.put(call.accountId, loaded.row.calendarId, loaded.row.resourceName, loaded.row.ical);

			if (saved.calendarId !== loaded.row.calendarId) {
				await calendars.moveEvent(call.accountId, saved.id, loaded.row.calendarId);
			}
		} else {
			await calendars.deleteEvent(call.accountId, saved.calendarId, saved.resourceName);
		}

		return refused;
	};

	for (const [creationId, value] of Object.entries(create)) {
		if (!isObject(value)) {
			notCreated[creationId] = setError("invalidProperties", "An event must be an object");
			continue;
		}

		if (value.id !== undefined && value.id !== null) {
			notCreated[creationId] = setError("invalidProperties", "The server chooses the id", ["id"]);
			continue;
		}

		const prepared = await ready(call, known, value, null, new Set(Object.keys(value).filter((key) => value[key] !== null)));
		const saved = "type" in prepared ? prepared : await saveAndSend(prepared, null);

		if ("type" in saved) {
			notCreated[creationId] = saved;
			continue;
		}

		call.createdIds.set(creationId, saved.id);
		created[creationId] = serverSet(saved, known, value);
	}

	for (const [id, patch] of Object.entries(update)) {
		const found = await target(call, id);

		if (!found) {
			notUpdated[id] = setError("notFound");
			continue;
		}

		if (!isObject(patch)) {
			notUpdated[id] = setError("invalidPatch", "A change must be an object");
			continue;
		}

		const paths = Object.keys(patch);
		const sent = new Set(paths.map((path) => path.split("/")[0]!));
		const { loaded, recurrenceId } = found;

		if (sent.has("id")) {
			notUpdated[id] = setError("invalidProperties", "The id cannot be changed", ["id"]);
			continue;
		}

		let wanted: JsonObject;

		if (recurrenceId) {
			const instance = jsEventInstance(loaded.event, recurrenceId);
			const banned = paths.filter((path) => OVERRIDE_BANNED.includes(path.split("/")[0]!) || forbiddenOverride(path));

			if (!instance) {
				notUpdated[id] = setError("notFound");
				continue;
			}

			if (banned.length > 0) {
				notUpdated[id] = setError("invalidProperties", "This cannot be changed for one occurrence of a repeating event", banned);
				continue;
			}

			const changed = patchJsContact({ ...instance, useDefaultAlerts: instance.useDefaultAlerts === true }, patch);

			if (typeof changed === "string") {
				notUpdated[id] = setError("invalidPatch", `${changed} cannot be changed, because the part it belongs to does not exist`);
				continue;
			}

			if (changed.useDefaultAlerts !== true) {
				delete changed.useDefaultAlerts;
			}

			wanted = overridden(loaded, recurrenceId, jsEventOverride(loaded.event, recurrenceId, changed));
		} else {
			const current: JsonObject = {
				...loaded.event,
				calendarIds: { [loaded.row.calendarId]: true },
				isDraft: loaded.event.isDraft === true,
				useDefaultAlerts: loaded.event.useDefaultAlerts === true,
			};
			const changed = patchJsContact(current, patch);

			if (typeof changed === "string") {
				notUpdated[id] = setError("invalidPatch", `${changed} cannot be changed, because the part it belongs to does not exist`);
				continue;
			}

			wanted = changed;
		}

		const prepared = await ready(call, known, wanted, loaded, recurrenceId ? new Set(["recurrenceOverrides"]) : sent);
		const saved = "type" in prepared ? prepared : await saveAndSend(prepared, loaded);

		if ("type" in saved) {
			notUpdated[id] = saved;
			continue;
		}

		const changed = recurrenceId ? {} : serverSet(saved, known, { ...wanted, id });
		updated[id] = Object.keys(changed).length > 0 ? changed : null;
	}

	for (const id of destroy) {
		const found = await target(call, id);

		if (!found) {
			notDestroyed[id] = setError("notFound");
			continue;
		}

		const { loaded, recurrenceId } = found;

		if (!recurrenceId) {
			const messages = planned(loaded.event, null);
			const refused = Array.isArray(messages) ? await deliver(messages) : messages;

			if (refused) {
				notDestroyed[id] = refused;
				continue;
			}

			await calendars.deleteEvent(call.accountId, loaded.row.calendarId, loaded.row.resourceName);
			destroyed.push(id);
			continue;
		}

		if (!jsEventInstance(loaded.event, recurrenceId)) {
			notDestroyed[id] = setError("notFound");
			continue;
		}

		const prepared = await ready(call, known, overridden(loaded, recurrenceId, { excluded: true }), loaded, new Set(["recurrenceOverrides"]));
		const saved = "type" in prepared ? prepared : await saveAndSend(prepared, loaded);

		if ("type" in saved) {
			notDestroyed[id] = saved;
		} else {
			destroyed.push(id);
		}
	}

	return {
		accountId: call.accountId,
		oldState,
		newState: await currentState(call, "calendarEvent"),
		created: Object.keys(created).length > 0 ? created : null,
		updated: Object.keys(updated).length > 0 ? updated : null,
		destroyed: destroyed.length > 0 ? destroyed : null,
		notCreated,
		notUpdated,
		notDestroyed,
	};
};

export const calendarEventCopy: Method = async (call, args) => {
	repository(call);

	if (typeof args.fromAccountId !== "string") {
		throw invalid("fromAccountId is needed");
	}

	if (args.fromAccountId === call.accountId) {
		throw invalid("Events can only be copied between two different accounts");
	}

	throw new JmapError("fromAccountNotFound");
};

function texts(event: JsonObject, key: string): string[] {
	const strings = (values: Array<Json | undefined>) => values.filter((value): value is string => typeof value === "string");
	const names = (map: Json | undefined) => strings(Object.values(isObject(map) ? map : {}).map((item) => (isObject(item) ? item.name : undefined)));
	const people = (owners: boolean) =>
		Object.values(isObject(event.participants) ? event.participants : {}).flatMap((person) =>
			isObject(person) && (!owners || person.isOwner === true) ? strings([person.name, person.email, mailboxOf(person.calendarAddress)]) : [],
		);

	if (key === "title" || key === "description") {
		return strings([event[key]]);
	}

	if (key === "location") {
		return names(event.locations);
	}

	if (key === "owner" || key === "participant") {
		return people(key === "owner");
	}

	return [
		...strings([event.title, event.description]),
		...names(event.locations),
		...names(event.virtualLocations),
		...people(false),
		...Object.keys(isObject(event.keywords) ? event.keywords : {}),
	];
}

function localInstant(value: Json | undefined, name: string, zone: string): number {
	const instant = typeof value === "string" ? utcInstant(value, zone) : null;

	if (instant === null) {
		throw invalid(`${name} must be a local date and time, for example 2027-03-22T09:00:00`);
	}

	return instant;
}

function matcher(filter: Json | undefined, zone: string): (item: Item) => boolean {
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

		const parts = filter.conditions.map((condition) => matcher(condition, zone));
		return filter.operator === "AND"
			? (item) => parts.every((part) => part(item))
			: filter.operator === "OR"
				? (item) => parts.some((part) => part(item))
				: (item) => !parts.some((part) => part(item));
	}

	const checks: Array<(item: Item) => boolean> = [];
	const after = filter.after === undefined ? null : localInstant(filter.after, "after", zone);
	const before = filter.before === undefined ? null : localInstant(filter.before, "before", zone);

	if (after !== null || before !== null) {
		checks.push((item) => item.within(after, before));
	}

	for (const [key, value] of Object.entries(filter)) {
		if (key === "after" || key === "before") {
			continue;
		}

		if (typeof value !== "string") {
			throw invalid(`${key} must be a string`);
		}

		if (TEXT_FILTERS.includes(key)) {
			const wanted = needles(value);
			checks.push((item) =>
				item.variants().some((variant) => {
					const text = texts(variant, key).join("\n").toLowerCase();
					return wanted.every((needle) => text.includes(needle));
				}),
			);
		} else if (key === "inCalendar") {
			checks.push((item) => item.row.calendarId === value);
		} else if (key === "uid") {
			checks.push((item) => item.event.uid === value);
		} else {
			throw new JmapError("unsupportedFilter", `Events cannot be filtered by ${key}`);
		}
	}

	return (item) => checks.every((check) => check(item));
}

function unknownRule(): JmapError {
	return new JmapError("cannotCalculateOccurrences", "An event repeats in a way this server cannot calculate");
}

function whole(loaded: Loaded, zone: string): Item {
	const { row, event } = loaded;
	const span = jsEventSpan(event, zone) ?? { start: 0, end: 0 };
	return {
		id: row.id,
		row,
		event,
		start: span.start,
		variants: () => {
			const overrides = isObject(event.recurrenceOverrides) ? Object.keys(event.recurrenceOverrides) : [];
			return [event, ...overrides.map((key) => jsEventInstance(event, key)).filter((instance) => instance !== null)];
		},
		within: (after, before) => {
			if (!jsEventRepeats(event)) {
				return (after === null || span.end > after) && (before === null || span.start < before);
			}

			const from = after ?? Math.min(span.start, before ?? span.start) - MAX_EXPANDED_DAYS * DAY;
			const found = jsEventOccurrences(event, from, before ?? Math.max(from, span.start) + FAR, zone, 50);

			if (found === null) {
				throw unknownRule();
			}

			return found.some((occurrence) => (after === null || occurrence.end > after) && (before === null || occurrence.start < before));
		},
	};
}

async function queried(call: JmapCall, args: JsonObject): Promise<Item[]> {
	const zone = zoneOf(args.timeZone);
	const expand = bool(args.expandRecurrences, "expandRecurrences", false);
	const filter = args.filter;
	const sort = args.sort === undefined || args.sort === null ? [] : args.sort;
	const matches = matcher(filter, zone);

	if (!Array.isArray(sort)) {
		throw invalid("sort must be a list");
	}

	const comparators = sort.map((entry) => {
		if (!isObject(entry) || typeof entry.property !== "string") {
			throw invalid("Each sort entry needs a property");
		}

		if (!SORTS.includes(entry.property)) {
			throw new JmapError("unsupportedSort", `Events cannot be sorted by ${entry.property}`);
		}

		const property = entry.property;
		const direction = bool(entry.isAscending, "isAscending", true) ? 1 : -1;
		const key = (item: Item): string | number =>
			property === "start" ? item.start : property === "id" ? item.id : typeof item.event[property] === "string" ? (item.event[property] as string) : "";
		return (left: Item, right: Item) => direction * (key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0);
	});

	const items: Item[] = [];
	const loaded = (await repository(call).hostedEvents(call.accountId)).map(load).filter((entry) => entry !== null);

	if (expand) {
		if (!isObject(filter) || "operator" in filter || filter.after === undefined || filter.before === undefined) {
			throw invalid("To expand repeating events the filter must be one condition with both after and before");
		}

		const after = localInstant(filter.after, "after", zone);
		const before = localInstant(filter.before, "before", zone);

		if (before - after > MAX_EXPANDED_DAYS * DAY) {
			throw new JmapError("expandDurationTooLarge", `Repeating events can be expanded for up to ${MAX_EXPANDED_DAYS} days at once`);
		}

		for (const entry of loaded) {
			if (!jsEventRepeats(entry.event)) {
				items.push(whole(entry, zone));
				continue;
			}

			const found = jsEventOccurrences(entry.event, after, before, zone, MAX_EXPANDED);

			if (found === null) {
				throw unknownRule();
			}

			for (const occurrence of found) {
				items.push({
					id: syntheticId(entry.row.id, occurrence.recurrenceId!),
					row: entry.row,
					event: occurrence.instance,
					start: occurrence.start,
					variants: () => [occurrence.instance],
					within: (from, to) => (from === null || occurrence.end > from) && (to === null || occurrence.start < to),
				});
			}
		}
	} else {
		items.push(...loaded.map((entry) => whole(entry, zone)));
	}

	return items.filter(matches).sort((left, right) => {
		for (const compare of comparators) {
			const order = compare(left, right);

			if (order !== 0) {
				return order;
			}
		}

		return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
	});
}

export const calendarEventQuery: Method = async (call, args) => {
	const result = await queried(call, args);
	const page = window(result, args, (item) => item.id);
	return {
		accountId: call.accountId,
		queryState: await currentState(call, "calendarEvent"),
		canCalculateChanges: !bool(args.expandRecurrences, "expandRecurrences", false),
		position: page.position,
		ids: page.ids,
		...(bool(args.calculateTotal, "calculateTotal", false) && { total: page.total }),
		...(page.limit !== null && { limit: page.limit }),
	};
};

export const calendarEventQueryChanges: Method = async (call, args) => {
	repository(call);

	if (typeof args.sinceQueryState !== "string") {
		throw invalid("sinceQueryState must be a string");
	}

	if (bool(args.expandRecurrences, "expandRecurrences", false)) {
		throw new JmapError("cannotCalculateChanges", "Changes cannot be calculated for expanded repeating events. Run the query again");
	}

	const maxChanges = unsignedInt(args.maxChanges, "maxChanges");
	const set = await changesSince(call, "calendarEvent", args.sinceQueryState, null);

	if (set.hasMoreChanges) {
		throw new JmapError("cannotCalculateChanges");
	}

	const result = await queried(call, args);
	const changed = new Set(set.changes.map((change) => change.id));
	const removed = [...changed];
	const added: Json[] = [];

	for (const [index, item] of result.entries()) {
		if (changed.has(item.id)) {
			added.push({ id: item.id, index });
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

export const calendarEventParse: Method = async (call, args) => {
	repository(call);
	const blobIds = stringList(args.blobIds, "blobIds");
	const properties = stringList(args.properties, "properties");

	if (!blobIds) {
		throw invalid("blobIds is needed");
	}

	if (blobIds.length > LIMITS.maxObjectsInGet) {
		throw new JmapError("requestTooLarge", `At most ${LIMITS.maxObjectsInGet} files can be read at once`);
	}

	const parsed: JsonObject = {};
	const notFound: string[] = [];
	const notParsable: string[] = [];

	for (const blobId of new Set(blobIds)) {
		const blob = await readBlob(call, blobId);

		if (!blob) {
			notFound.push(blobId);
			continue;
		}

		const result = blob.bytes.byteLength <= MAX_PARSE_BYTES ? icalendarToJsEvents(new TextDecoder().decode(blob.bytes)) : null;

		if (!result || result.events.length === 0) {
			notParsable.push(blobId);
			continue;
		}

		parsed[blobId] = result.events.map((event) => {
			const view: JsonObject = {
				...(properties?.includes("iCalendar") ? event : (withoutICalendar(event) as JsonObject)),
				...(result.method && { method: result.method }),
				baseEventId: null,
				calendarIds: null,
				isDraft: null,
				isOrigin: null,
			};
			return properties ? { ...pick(view, properties), id: null } : { ...view, id: null };
		});
	}

	return {
		accountId: call.accountId,
		parsed: Object.keys(parsed).length > 0 ? parsed : null,
		notFound: notFound.length > 0 ? notFound : null,
		notParsable: notParsable.length > 0 ? notParsable : null,
	};
};

export const notificationGet: Method = async (call, args) => {
	repository(call);
	return { accountId: call.accountId, state: NOTIFICATION_STATE, list: [], notFound: [...new Set(stringList(args.ids, "ids") ?? [])] };
};

export const notificationChanges: Method = async (call, args) => {
	repository(call);

	if (args.sinceState !== NOTIFICATION_STATE) {
		throw new JmapError("cannotCalculateChanges", "Fetch the notifications again");
	}

	return {
		accountId: call.accountId,
		oldState: NOTIFICATION_STATE,
		newState: NOTIFICATION_STATE,
		hasMoreChanges: false,
		created: [],
		updated: [],
		destroyed: [],
	};
};

export const notificationSet: Method = async (call, args) => {
	repository(call);

	if (typeof args.ifInState === "string" && args.ifInState !== NOTIFICATION_STATE) {
		throw new JmapError("stateMismatch");
	}

	return {
		accountId: call.accountId,
		oldState: NOTIFICATION_STATE,
		newState: NOTIFICATION_STATE,
		...refusedSet(args, "Notifications are written by the server", () => false),
	};
};

export const notificationQuery: Method = async (call, args) => {
	repository(call);
	return {
		accountId: call.accountId,
		queryState: NOTIFICATION_STATE,
		canCalculateChanges: true,
		position: 0,
		ids: [],
		...(bool(args.calculateTotal, "calculateTotal", false) && { total: 0 }),
	};
};

export const notificationQueryChanges: Method = async (call, args) => {
	repository(call);

	if (args.sinceQueryState !== NOTIFICATION_STATE) {
		throw new JmapError("cannotCalculateChanges", "Run the query again");
	}

	return {
		accountId: call.accountId,
		oldQueryState: NOTIFICATION_STATE,
		newQueryState: NOTIFICATION_STATE,
		...(bool(args.calculateTotal, "calculateTotal", false) && { total: 0 }),
		removed: [],
		added: [],
	};
};
