import { isObject, type JsObject, type JsonValue } from "./jscontact.ts";
import { jsEventInstance, jsEventSpan, jsEventsToICalendar, withoutICalendar } from "./jscalendar.ts";

export interface SchedulingMessage {
	method: "REQUEST" | "CANCEL" | "REPLY";
	from: string;
	to: string[];
	subject: string;
	text: string;
	ical: string;
}

export interface SchedulingMailbox {
	addresses: Set<string>;
	primary: string;
}

export interface SchedulingOptions {
	always?: boolean;
	timeZone?: string;
}

type Person = [string, JsObject];

const PRIVATE = ["alerts", "useDefaultAlerts", "isDraft", "keywords", "color", "freeBusyStatus"];
const QUIET = new Set(["calendarIds", "updated", "sequence", "iCalendar", ...PRIVATE]);
const REACHABLE = /^mailto:[^\s<>()[\],;:"@\x00-\x1f\x7f]+@[^\s<>()[\],;:"@\x00-\x1f\x7f]+$/iu;
const ANSWERS: Record<string, string> = { accepted: "Accepted", declined: "Declined", tentative: "Tentative", delegated: "Delegated" };

export function mailboxOf(address: JsonValue | undefined): string {
	return typeof address === "string"
		? address
				.replace(/^mailto:/iu, "")
				.trim()
				.toLowerCase()
		: "";
}

export function isOrigin(event: JsObject, addresses: Set<string>): boolean {
	return typeof event.organizerCalendarAddress !== "string" || addresses.has(mailboxOf(event.organizerCalendarAddress));
}

function same(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
	return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function stamp(): string {
	return new Date().toISOString().replace(/\.\d{3}Z$/u, "Z");
}

function people(event: JsObject | null): Person[] {
	return Object.entries(event && isObject(event.participants) ? event.participants : {}).filter(
		(entry): entry is Person => isObject(entry[1]) && typeof entry[1].calendarAddress === "string",
	);
}

function overridesOf(event: JsObject | null): JsObject {
	return event && isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {};
}

function instances(event: JsObject | null): Array<[string, JsObject]> {
	return Object.entries(overridesOf(event)).flatMap(([key, patch]): Array<[string, JsObject]> => {
		const instance = event && isObject(patch) && patch.excluded !== true ? jsEventInstance(event, key) : null;
		return instance ? [[key, instance]] : [];
	});
}

function shared(event: JsObject): JsObject {
	const copy = withoutICalendar(event) as JsObject;

	for (const key of PRIVATE) {
		delete copy[key];
	}

	if (isObject(copy.recurrenceOverrides)) {
		copy.recurrenceOverrides = Object.fromEntries(
			Object.entries(copy.recurrenceOverrides).map(([key, patch]) => [
				key,
				isObject(patch) ? Object.fromEntries(Object.entries(patch).filter(([path]) => !PRIVATE.includes(path.split("/")[0]!))) : patch,
			]),
		);
	}

	return copy;
}

function titleOf(event: JsObject): string {
	const title =
		typeof event.title === "string"
			? event.title
					.replace(/[\s\x00-\x1f\x7f]+/gu, " ")
					.trim()
					.slice(0, 200)
			: "";
	return title || "Untitled event";
}

function when(event: JsObject, zone: string | undefined): string {
	const plain = `${String(event.start ?? "").replace("T", " ")}${typeof event.timeZone === "string" ? ` (${event.timeZone})` : ""}`;

	if (!zone) {
		return plain;
	}

	if (event.showWithoutTime === true) {
		return `${String(event.start ?? "").slice(0, 10)}, all day`;
	}

	try {
		const span = jsEventSpan(event, zone);
		const day = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short", year: "numeric" });
		const time = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

		if (!span) {
			return plain;
		}

		const [first, last] = [day.format(span.start), day.format(span.end)];
		const end = span.end > span.start ? ` to ${first === last ? "" : `${last}, `}${time.format(span.end)}` : "";
		return `${first}, ${time.format(span.start)}${end} (${zone})`;
	} catch {
		return plain;
	}
}

function summary(event: JsObject, zone?: string): string {
	const where = Object.values(isObject(event.locations) ? event.locations : {})
		.map((place) => (isObject(place) && typeof place.name === "string" ? place.name : ""))
		.filter(Boolean);
	const lines = [
		titleOf(event),
		"",
		`When: ${when(event, zone)}`,
		...(where.length > 0 ? [`Where: ${where.join(", ")}`] : []),
		...(typeof event.organizerCalendarAddress === "string" ? [`Organizer: ${mailboxOf(event.organizerCalendarAddress)}`] : []),
		...(typeof event.description === "string" && event.description && event.descriptionContentType !== "text/html" ? ["", event.description] : []),
	];
	return `${lines.join("\r\n")}\r\n`;
}

function minimal(event: JsObject, sequence: number, participants: Person[], recurrenceId: string | null): JsObject {
	const instance = recurrenceId ? (jsEventInstance(event, recurrenceId) ?? { ...event, start: recurrenceId }) : event;
	const result: JsObject = {
		"@type": "Event",
		uid: event.uid ?? "",
		updated: stamp(),
		sequence,
		start: instance.start ?? "",
		participants: Object.fromEntries(participants),
	};

	for (const key of ["title", "timeZone", "duration", "showWithoutTime", "organizerCalendarAddress"]) {
		if (instance[key] !== undefined) {
			result[key] = instance[key]!;
		}
	}

	if (recurrenceId) {
		result.recurrenceId = recurrenceId;

		if (typeof event.timeZone === "string") {
			result.recurrenceIdTimeZone = event.timeZone;
		}
	}

	return result;
}

function tailored(event: JsObject, email: string): JsObject[] {
	const base = shared(event);
	const invited = (source: JsObject) => people(source).some(([, person]) => mailboxOf(person.calendarAddress) === email);
	const hidden = (source: JsObject): JsObject => {
		if (event.hideAttendees !== true) {
			return source;
		}

		const kept = people(source).filter(([, person]) => person.isOwner === true || mailboxOf(person.calendarAddress) === email);
		const overrides = Object.entries(overridesOf(source)).map(([key, patch]) => [
			key,
			isObject(patch) ? Object.fromEntries(Object.entries(patch).filter(([path]) => path.split("/")[0] !== "participants")) : patch,
		]);
		return { ...source, participants: Object.fromEntries(kept), ...(overrides.length > 0 && { recurrenceOverrides: Object.fromEntries(overrides) }) };
	};

	if (!invited(base)) {
		return instances(base)
			.filter(([, instance]) => invited(instance))
			.map(([key, instance]) => hidden({ ...instance, recurrenceId: key, ...(typeof base.timeZone === "string" && { recurrenceIdTimeZone: base.timeZone }) }));
	}

	const overrides = Object.entries(overridesOf(base)).map(([key, patch]): [string, JsonValue] => {
		const instance = isObject(patch) && patch.excluded !== true ? jsEventInstance(base, key) : null;
		return [key, instance && !invited(instance) ? { excluded: true } : patch];
	});
	return [hidden({ ...base, ...(overrides.length > 0 && { recurrenceOverrides: Object.fromEntries(overrides) }) })];
}

function fromOrganizer(before: JsObject | null, after: JsObject | null, known: SchedulingMailbox, options: SchedulingOptions): SchedulingMessage[] | null {
	const always = options.always === true;
	const reference = (after ?? before)!;
	const from = typeof reference.organizerCalendarAddress === "string" ? mailboxOf(reference.organizerCalendarAddress) : known.primary;
	const title = titleOf(reference);
	const guests = (event: JsObject | null): Map<string, Person> => {
		const found = new Map<string, Person>();

		if (!event || event.isDraft === true) {
			return found;
		}

		for (const person of [...people(event), ...instances(event).flatMap(([, instance]) => people(instance))]) {
			const email = mailboxOf(person[1].calendarAddress);

			if (!known.addresses.has(email) && !found.has(email)) {
				found.set(email, person);
			}
		}

		return found;
	};
	const was = guests(before);
	const now = guests(after);
	const messages: SchedulingMessage[] = [];
	const cancel = (recipients: Person[], recurrenceId: string | null) => {
		if (recipients.length > 0) {
			const source = before ?? reference;
			const sequence = (typeof reference.sequence === "number" ? reference.sequence : 0) + (after ? 0 : 1);
			const event = { ...minimal(source, sequence, recipients, recurrenceId), status: "cancelled" };
			messages.push({
				method: "CANCEL",
				from,
				to: recipients.map(([, person]) => mailboxOf(person.calendarAddress)),
				subject: `Cancelled: ${title}`,
				text: summary(event, options.timeZone),
				ical: jsEventsToICalendar([event], "CANCEL"),
			});
		}
	};

	if ([...was.values(), ...now.values()].some(([, person]) => !REACHABLE.test(person.calendarAddress as string))) {
		return null;
	}

	cancel(
		[...was].filter(([email]) => !now.has(email)).map(([, person]) => person),
		null,
	);

	if (!after || after.isDraft === true) {
		return messages;
	}

	const published = !before || before.isDraft === true;
	const keys = new Set([...Object.keys(after), ...Object.keys(before ?? {})]);
	const changed = [...keys].filter((key) => !QUIET.has(key) && !same(after[key], before?.[key]));
	const dropped = Object.keys({ ...overridesOf(before), ...overridesOf(after) }).filter((key) => {
		const [old, next] = [overridesOf(before)[key], overridesOf(after)[key]];
		const gone = isObject(next) && next.excluded === true && !(isObject(old) && old.excluded === true);
		return !same(old, next) && (gone || (next === undefined && isObject(old) && old.excluded !== true && !jsEventInstance(after, key)));
	});
	const different = Object.keys({ ...overridesOf(before), ...overridesOf(after) }).filter((key) => !same(overridesOf(before)[key], overridesOf(after)[key]));
	const onlyDropped = !published && changed.length === 1 && changed[0] === "recurrenceOverrides" && dropped.length === different.length;

	if (!published) {
		for (const key of dropped) {
			cancel([...now.values()], key);
		}
	}

	if ((published || (changed.length > 0 && (always || !same(after.sequence, before?.sequence)))) && !onlyDropped) {
		const groups = new Map<string, { events: JsObject[]; to: string[]; fresh: boolean }>();

		for (const email of now.keys()) {
			const events = tailored(after, email);
			const fresh = published || !was.has(email);
			const key = `${fresh}${JSON.stringify(events)}`;

			if (events.length > 0) {
				groups.set(key, { events, fresh, to: [...(groups.get(key)?.to ?? []), email] });
			}
		}

		for (const group of groups.values()) {
			messages.push({
				method: "REQUEST",
				from,
				to: group.to,
				subject: `${group.fresh ? "Invitation" : "Updated invitation"}: ${title}`,
				text: summary(group.events[0]!, options.timeZone),
				ical: jsEventsToICalendar(group.events, "REQUEST"),
			});
		}
	}

	return messages;
}

function fromAttendee(before: JsObject | null, after: JsObject | null, known: SchedulingMailbox, options: SchedulingOptions): SchedulingMessage[] | null {
	const reference = (after ?? before)!;
	const organizer = reference.organizerCalendarAddress as string;
	const title = titleOf(reference);
	const mine = (event: JsObject | null) => people(event).filter(([, person]) => known.addresses.has(mailboxOf(person.calendarAddress)));
	const answer = (event: JsObject | null, id: string): string => {
		const person = people(event).find(([key]) => key === id)?.[1];
		return typeof person?.participationStatus === "string" ? person.participationStatus : "needs-action";
	};
	const messages: SchedulingMessage[] = [];
	const reply = (person: Person, status: string, recurrenceId: string | null) => {
		const attendee: JsObject = { "@type": "Participant", calendarAddress: person[1].calendarAddress!, participationStatus: status };

		if (typeof person[1].name === "string") {
			attendee.name = person[1].name;
		}

		const event = minimal(reference, typeof reference.sequence === "number" ? reference.sequence : 0, [[person[0], attendee]], recurrenceId);
		messages.push({
			method: "REPLY",
			from: mailboxOf(person[1].calendarAddress),
			to: [mailboxOf(organizer)],
			subject: `${ANSWERS[status] ?? "Reply"}: ${title}`,
			text: summary(event, options.timeZone),
			ical: jsEventsToICalendar([event], "REPLY"),
		});
	};

	if (!after) {
		for (const person of mine(before)) {
			if (answer(before, person[0]) !== "needs-action" && answer(before, person[0]) !== "declined") {
				reply(person, "declined", null);
			}
		}
	} else {
		for (const person of mine(after)) {
			const status = answer(after, person[0]);
			const whole = status !== "needs-action" && (!before || status !== answer(before, person[0]));

			if (whole) {
				reply(person, status, null);
			}

			for (const [key, instance] of instances(after)) {
				const next = answer(instance, person[0]);
				const old = before ? answer(jsEventInstance(before, key) ?? before, person[0]) : "needs-action";

				if (next !== "needs-action" && next !== old && !(whole && next === status)) {
					reply(person, next, key);
				}
			}
		}
	}

	return messages.length > 0 && !REACHABLE.test(organizer) ? null : messages;
}

export function schedulingMessages(
	before: JsObject | null,
	after: JsObject | null,
	known: SchedulingMailbox,
	options: SchedulingOptions = {},
): SchedulingMessage[] | null {
	const reference = after ?? before;

	if (!reference) {
		return [];
	}

	return isOrigin(reference, known.addresses) ? fromOrganizer(before, after, known, options) : fromAttendee(before, after, known, options);
}
