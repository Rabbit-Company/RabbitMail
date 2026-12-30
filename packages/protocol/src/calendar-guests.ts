import { fold, unfold } from "./calendar.ts";
import { isObject, type JsObject, type JsonValue } from "./jscontact.ts";
import {
	icalendarToJsEvents,
	jsCalendarId,
	jsEventInstance,
	jsEventOccurrences,
	jsEventSpan,
	jsEventsToICalendar,
	jsEventRepeats,
	localDateTime,
	utcInstant,
} from "./jscalendar.ts";
import { isOrigin, mailboxOf, schedulingMessages, type SchedulingMailbox, type SchedulingMessage } from "./scheduling.ts";

export type GuestStatus = "needs-action" | "accepted" | "declined" | "tentative" | "delegated";
export type GuestAnswer = "accepted" | "declined" | "tentative";

export interface CalendarPerson {
	email: string;
	name: string;
}

export interface CalendarGuest extends CalendarPerson {
	status: GuestStatus;
}

export interface CalendarPeople {
	organizer: CalendarPerson | null;
	guests: CalendarGuest[];
}

export interface CalendarIdentity {
	addresses: string[];
	primary: string;
	name: string;
	timeZone?: string;
}

export interface CalendarInvitationView {
	method: string;
	uid: string;
	sequence: number;
	updated: number;
	organizer: CalendarPerson | null;
	mine: CalendarGuest | null;
	answer: CalendarGuest | null;
	dates: boolean;
}

export type CalendarReplyOutcome =
	{ kind: "applied"; ical: string; guest: CalendarGuest } | { kind: "current" | "outdated" | "stranger" | "sender"; guest: CalendarGuest };

export type CalendarCancelOutcome = { kind: "remove" } | { kind: "update"; ical: string } | { kind: "refused" | "outdated" | "gone" };

type Person = [string, JsObject];

export const MAX_GUESTS = 100;
const ADDRESS = /^[^\s<>()[\],;:"@\x00-\x1f\x7f]+@[^\s<>()[\],;:"@\x00-\x1f\x7f]+$/u;
const STATUSES = new Set<string>(["needs-action", "accepted", "declined", "tentative", "delegated"]);
const TIMED = new Set(["start", "duration", "timeZone", "showWithoutTime", "excluded"]);
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/u;
const DAY_MS = 24 * 60 * 60 * 1000;

export function validGuestAddress(value: string): boolean {
	return value.length <= 320 && ADDRESS.test(value);
}

function text(value: JsonValue | undefined): string {
	return typeof value === "string" ? value : "";
}

function count(value: JsonValue | undefined): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

function instant(value: JsonValue | undefined): number {
	const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : 0;
}

function stamp(at = Date.now()): string {
	return new Date(at).toISOString().replace(/\.\d{3}Z$/u, "Z");
}

function eventsOf(ical: string): { method: string; events: JsObject[] } {
	const parsed = icalendarToJsEvents(ical);
	return { method: parsed?.method ?? "", events: parsed?.events ?? [] };
}

function people(event: JsObject | null): Person[] {
	return Object.entries(event && isObject(event.participants) ? event.participants : {}).filter(
		(entry): entry is Person => isObject(entry[1]) && typeof entry[1].calendarAddress === "string",
	);
}

function overridesOf(event: JsObject): Array<[string, JsObject]> {
	return Object.entries(isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {}).filter((entry): entry is [string, JsObject] =>
		isObject(entry[1]),
	);
}

function withoutReminders(event: JsObject): void {
	delete event.alerts;
	delete event.useDefaultAlerts;

	for (const [, patch] of overridesOf(event)) {
		for (const path of Object.keys(patch)) {
			if (path === "alerts" || path === "useDefaultAlerts" || path.startsWith("alerts/")) {
				delete patch[path];
			}
		}
	}
}

function statusOf(person: JsObject): GuestStatus {
	const status = text(person.participationStatus);
	return STATUSES.has(status) ? (status as GuestStatus) : "needs-action";
}

function guestOf(person: JsObject): CalendarGuest {
	return { email: mailboxOf(person.calendarAddress), name: text(person.name).slice(0, 200), status: statusOf(person) };
}

function knownOf(identity: CalendarIdentity): SchedulingMailbox {
	return { addresses: new Set(identity.addresses.map((address) => address.toLowerCase())), primary: identity.primary.toLowerCase() };
}

function organizerOf(event: JsObject): CalendarPerson | null {
	const email = mailboxOf(event.organizerCalendarAddress);
	const entry = people(event).find(([, person]) => mailboxOf(person.calendarAddress) === email)?.[1];
	return email ? { email, name: text(entry?.name).slice(0, 200) } : null;
}

function selfScheduled(ical: string): string {
	return fold(
		unfold(ical).map((line) => (/^ATTENDEE[;:]/iu.test(line) && !/;SCHEDULE-AGENT=/iu.test(line) ? `ATTENDEE;SCHEDULE-AGENT=CLIENT${line.slice(8)}` : line)),
	);
}

export function calendarPeople(ical: string): CalendarPeople {
	const event = eventsOf(ical).events[0];

	if (!event) {
		return { organizer: null, guests: [] };
	}

	const organizer = organizerOf(event);
	const guests = new Map<string, CalendarGuest>();

	for (const [, person] of people(event)) {
		const guest = guestOf(person);

		if (guest.email && guest.email !== organizer?.email && !guests.has(guest.email)) {
			guests.set(guest.email, guest);
		}
	}

	return { organizer, guests: [...guests.values()] };
}

function timing(event: JsObject): string {
	const overrides = overridesOf(event)
		.filter(([, patch]) => patch.excluded !== true)
		.map(([key, patch]) => [key, Object.fromEntries(Object.entries(patch).filter(([path]) => TIMED.has(path)))] as const)
		.filter(([, patch]) => Object.keys(patch).length > 0)
		.map((entry) => JSON.stringify(entry))
		.sort();
	return JSON.stringify([
		event.start ?? null,
		event.duration ?? null,
		event.timeZone ?? null,
		event.showWithoutTime ?? null,
		event.recurrenceRule ?? null,
		overrides,
	]);
}

function upcoming(event: JsObject | null, now: number, zone: string): boolean {
	if (!event) {
		return false;
	}

	if (!jsEventRepeats(event)) {
		const span = jsEventSpan(event, zone);
		return !span || span.end >= now;
	}

	const found = jsEventOccurrences(event, now, now + 800 * DAY_MS, zone, 1);
	return found === null || found.length > 0;
}

function withoutPatches(event: JsObject, drop: (id: string, property: string) => boolean): void {
	const overrides = overridesOf(event);

	if (overrides.length === 0) {
		return;
	}

	event.recurrenceOverrides = {
		...(event.recurrenceOverrides as JsObject),
		...Object.fromEntries(
			overrides.map(([key, patch]) => [
				key,
				Object.fromEntries(
					Object.entries(patch).filter(([path]) => {
						const [first, id, property] = path.split("/");
						return first !== "participants" || !drop(id ?? "", property ?? "");
					}),
				),
			]),
		),
	};
}

function withGuests(event: JsObject, identity: CalendarIdentity, known: SchedulingMailbox, guests: CalendarPerson[]): void {
	const current = new Map(people(event).map((entry) => [mailboxOf(entry[1].calendarAddress), entry]));

	if (guests.length === 0) {
		delete event.participants;
		delete event.organizerCalendarAddress;
		delete event.sentBy;
		withoutPatches(event, () => true);
		return;
	}

	const organizer = text(event.organizerCalendarAddress) || `mailto:${known.primary}`;
	const owner = current.get(mailboxOf(organizer));
	const participants: JsObject = {
		[owner?.[0] ?? jsCalendarId(organizer)]: {
			role: "chair",
			participationStatus: "accepted",
			...(identity.name && { name: identity.name }),
			...owner?.[1],
			"@type": "Participant",
			calendarAddress: organizer,
			isOwner: true,
		},
	};

	for (const guest of guests.slice(0, MAX_GUESTS)) {
		const email = guest.email.trim().toLowerCase();
		const held = current.get(email);

		if (!validGuestAddress(email) || known.addresses.has(email) || email === mailboxOf(organizer)) {
			continue;
		}

		const address = held ? text(held[1].calendarAddress) : `mailto:${email}`;
		const entry: JsObject = held?.[1] ?? {
			"@type": "Participant",
			calendarAddress: address,
			role: "required",
			participationStatus: "needs-action",
			expectReply: true,
		};
		participants[held?.[0] ?? jsCalendarId(address)] = guest.name && !text(entry.name) ? { ...entry, name: guest.name.slice(0, 200) } : entry;
	}

	event.participants = participants;
	event.organizerCalendarAddress = organizer;
	withoutPatches(event, (id) => !Object.hasOwn(participants, id));
}

function askAgain(event: JsObject, known: SchedulingMailbox): void {
	for (const [, person] of people(event)) {
		if (person.isOwner !== true && !known.addresses.has(mailboxOf(person.calendarAddress))) {
			person.participationStatus = "needs-action";
			person.expectReply = true;
			delete person.scheduleUpdated;
			delete person.scheduleSequence;
		}
	}

	withoutPatches(event, (_, property) => property === "participationStatus");
}

export function planCalendarChange(
	before: string | null,
	after: string | null,
	identity: CalendarIdentity,
	guests: CalendarPerson[] | null,
	now = Date.now(),
): { ical: string | null; messages: SchedulingMessage[] } {
	const known = knownOf(identity);
	const zone = identity.timeZone ?? "Etc/UTC";
	const old = before ? (eventsOf(before).events[0] ?? null) : null;
	const next = after ? (eventsOf(after).events[0] ?? null) : null;
	const reference = next ?? old;

	if (!reference || (guests === null && people(old).length === 0 && people(next).length === 0)) {
		return { ical: after, messages: [] };
	}

	const mine = isOrigin(reference, known.addresses);

	if (next && mine) {
		if (guests !== null && (guests.length > 0 || people(next).length > 0)) {
			withGuests(next, identity, known, guests);
		}

		if (people(old).length === 0 && people(next).length === 0) {
			return { ical: after, messages: [] };
		}

		const moved = old !== null && timing(old) !== timing(next);
		next.sequence = old ? count(old.sequence) + (moved ? 1 : 0) : 0;
		next.updated = stamp(now);

		if (moved) {
			askAgain(next, known);
		}
	}

	const messages = upcoming(old, now, zone) || upcoming(next, now, zone) ? schedulingMessages(old, next, known, { always: true, timeZone: zone }) : [];

	if (!messages) {
		throw new Error(
			mine ? "One of the guests has no email address an invitation can be sent to" : "The organizer has no email address an answer can be sent to",
		);
	}

	return { ical: next && mine ? selfScheduled(jsEventsToICalendar([next])) : after, messages };
}

export function answerCalendarInvitation(
	stored: string | null,
	invitation: string,
	identity: CalendarIdentity,
	answer: GuestAnswer,
): { ical: string; messages: SchedulingMessage[] } | null {
	const known = knownOf(identity);
	const { events } = eventsOf(invitation);
	const held = stored ? eventsOf(stored).events : [];
	const messages: SchedulingMessage[] = [];
	let invited = false;

	for (const event of events) {
		const mine = people(event).filter(([, person]) => known.addresses.has(mailboxOf(person.calendarAddress)));

		if (isOrigin(event, known.addresses) || mine.length === 0) {
			continue;
		}

		invited = true;
		const before =
			held.find((item) => item.uid === event.uid && text(item.recurrenceId) === text(event.recurrenceId) && count(item.sequence) === count(event.sequence)) ??
			null;

		for (const [, person] of mine) {
			person.participationStatus = answer;
		}

		const ids = new Set(mine.map(([id]) => id));
		withoutPatches(event, (id, property) => ids.has(id) && property === "participationStatus");
		withoutReminders(event);
		const current = new Set(overridesOf(event).map(([key]) => key));
		const gone = before ? overridesOf(before).filter(([key, patch]) => patch.excluded === true && !current.has(key)) : [];

		if (gone.length > 0) {
			event.recurrenceOverrides = { ...(isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {}), ...Object.fromEntries(gone) };
		}

		const planned = schedulingMessages(before, event, known, { ...(identity.timeZone && { timeZone: identity.timeZone }) });

		if (!planned) {
			throw new Error("The organizer has no email address an answer can be sent to");
		}

		messages.push(...planned);
	}

	return invited ? { ical: jsEventsToICalendar(events), messages } : null;
}

export function calendarInvitationView(ical: string, addresses: string[]): CalendarInvitationView | null {
	const { method, events } = eventsOf(ical);
	const event = events[0];

	if (!event) {
		return null;
	}

	const known = new Set(addresses.map((address) => address.toLowerCase()));
	const organizer = organizerOf(event);
	const listed = people(event).map(([, person]) => guestOf(person));
	const mine = organizer && known.has(organizer.email) ? null : (listed.find((guest) => known.has(guest.email)) ?? null);
	const answer = method === "reply" ? (listed.find((guest) => guest.email !== organizer?.email) ?? null) : null;
	return {
		method,
		uid: text(event.uid),
		sequence: count(event.sequence),
		updated: instant(event.updated),
		organizer,
		mine,
		answer,
		dates: events.every((item) => typeof item.recurrenceId === "string"),
	};
}

function occurrenceKey(stored: JsObject, event: JsObject): string | null {
	const id = text(event.recurrenceId);

	if (!LOCAL.test(id)) {
		return null;
	}

	const from = text(event.recurrenceIdTimeZone) || text(event.timeZone);
	const to = text(stored.timeZone);
	const moment = from && to && from !== to ? utcInstant(id, from) : null;
	const key = moment === null ? id : localDateTime(moment, to);
	return jsEventInstance(stored, key) ? key : null;
}

export function applyCalendarReply(stored: string, reply: string, sender: string | null): CalendarReplyOutcome | null {
	const event = eventsOf(stored).events[0];
	const answers = eventsOf(reply);

	if (!event || answers.method !== "reply") {
		return null;
	}

	let outcome: CalendarReplyOutcome | null = null;
	let changed = false;

	for (const answer of answers.events) {
		const from = people(answer).find(
			([, person]) => person.isOwner !== true && mailboxOf(person.calendarAddress) !== mailboxOf(answer.organizerCalendarAddress),
		);

		if (!from || answer.uid !== event.uid) {
			continue;
		}

		const guest = guestOf(from[1]);
		const held = people(event).find(([, person]) => mailboxOf(person.calendarAddress) === guest.email);
		const key = answer.recurrenceId === undefined ? "" : occurrenceKey(event, answer);

		if (guest.status === "needs-action") {
			continue;
		}

		if (!held || held[1].isOwner === true || key === null) {
			outcome ??= { kind: "stranger", guest };
		} else if (sender !== null && sender.toLowerCase() !== guest.email) {
			outcome ??= { kind: "sender", guest };
		} else if (count(answer.sequence) < count(event.sequence)) {
			outcome ??= { kind: "outdated", guest };
		} else if (key) {
			const overrides = isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {};
			const patch = isObject(overrides[key]) ? overrides[key] : {};
			const path = `participants/${held[0]}/participationStatus`;

			if (patch[path] !== guest.status) {
				event.recurrenceOverrides = { ...overrides, [key]: { ...patch, [path]: guest.status } };
				changed = true;
			}

			outcome = { kind: "applied", ical: "", guest };
		} else if (text(held[1].scheduleUpdated) !== "" && instant(held[1].scheduleUpdated) >= instant(answer.updated)) {
			outcome ??= { kind: "current", guest: { ...guest, status: statusOf(held[1]) } };
		} else {
			held[1].participationStatus = guest.status;
			held[1].scheduleSequence = count(answer.sequence);
			held[1].scheduleUpdated = text(answer.updated) || stamp();
			delete held[1].expectReply;
			withoutPatches(event, (id, property) => id === held[0] && property === "participationStatus");
			changed = true;
			outcome = { kind: "applied", ical: "", guest };
		}
	}

	if (outcome?.kind !== "applied") {
		return outcome;
	}

	return changed ? { ...outcome, ical: selfScheduled(jsEventsToICalendar([event])) } : { kind: "current", guest: outcome.guest };
}

export function applyCalendarCancel(stored: string, cancel: string): CalendarCancelOutcome {
	const event = eventsOf(stored).events[0];
	const notice = eventsOf(cancel);
	const called = notice.events.filter((item) => item.uid === event?.uid);

	if (!event || notice.method !== "cancel" || called.length === 0) {
		return { kind: "refused" };
	}

	const organizer = mailboxOf(event.organizerCalendarAddress);

	if (!organizer || called.some((item) => mailboxOf(item.organizerCalendarAddress) !== organizer)) {
		return { kind: "refused" };
	}

	if (called.some((item) => count(item.sequence) < count(event.sequence))) {
		return { kind: "outdated" };
	}

	if (called.some((item) => item.recurrenceId === undefined)) {
		return { kind: "remove" };
	}

	const keys = called.map((item) => occurrenceKey(event, item)).filter((key): key is string => key !== null);

	if (keys.length === 0) {
		return { kind: "gone" };
	}

	event.recurrenceOverrides = {
		...(isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {}),
		...Object.fromEntries(keys.map((key) => [key, { excluded: true }])),
	};
	return { kind: "update", ical: jsEventsToICalendar([event]) };
}
