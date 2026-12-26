import { calendarObjectData, calendarOccurrences, createCalendarData, parseCalendarEvent, type CalendarEvent } from "@rabbitmail/protocol";
import type { ServerContact } from "./api.ts";
import { body, failure, json, on, strings, type Context, type DemoAccount } from "./demo-http.ts";

export interface DemoEvent {
	id: string;
	resourceName: string;
	ical: string;
	etag: string;
	updatedAt: string;
}

const DAY = 86_400_000;

function contact(name: string, emails: string[], organization = "", phones: string[] = [], note = ""): ServerContact {
	return { id: crypto.randomUUID(), name, emails, phones, organization, note, updatedAt: new Date(Date.now() - 30 * DAY).toISOString() };
}

function localDay(offset: number): string {
	const date = new Date(Date.now() + offset * DAY);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function weekday(day: number, next: boolean): number {
	const today = new Date().getDay();
	return next ? (day - today + 7) % 7 || 7 : -((today - day + 7) % 7);
}

function workday(count: number): number {
	let offset = 0;
	for (let found = 0; found < count;) {
		offset += 1;
		const day = new Date(Date.now() + offset * DAY).getDay();
		if (day !== 0 && day !== 6) found += 1;
	}
	return offset;
}

function event(fields: Partial<CalendarEvent>, rule: string | null = null): DemoEvent {
	const id = crypto.randomUUID();
	const base: CalendarEvent = {
		uid: `${id}@demo.rabbitmail.invalid`,
		summary: "",
		start: "",
		end: "",
		allDay: false,
		location: "",
		description: "",
		status: "CONFIRMED",
		organizer: "",
	};
	return {
		id,
		resourceName: `${id}.ics`,
		ical: calendarObjectData(createCalendarData({ ...base, ...fields }, { rule, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone })),
		etag: crypto.randomUUID(),
		updatedAt: new Date().toISOString(),
	};
}

function at(offset: number, time: string): string {
	return new Date(`${localDay(offset)}T${time}:00`).toISOString();
}

export function seedContacts(account: DemoAccount): ServerContact[] {
	if (account.slot === "demomila01") {
		return [
			contact("Luka Vidmar", ["luka@vidmar.example"], "", ["+386 40 123 456"], "Hiking on Saturdays"),
			contact("Ana Novak", ["ana@novak.example"], "Novak Photo", ["+386 41 987 654"]),
			contact("Mila Kranjc", ["mila@copperlane.example"], "Copperlane", [], "My work address"),
		];
	}

	if (account.slot === "demomila02") {
		return [
			contact("Maja Kovač", ["maja@northstar.example"], "Northstar"),
			contact("Jon Bell", ["jon@copperlane.example"], "Copperlane", ["+44 20 7946 0102"]),
			contact("Elena Rossi", ["elena@formandfield.example"], "Form and Field", [], "Art direction for the autumn issue"),
		];
	}

	return [contact("Nina Hart", ["nina@hart.example"]), contact("Tomás Ortega", ["tomas@ortega.example"], "Ortega Office")];
}

export function seedEvents(account: DemoAccount): DemoEvent[] {
	if (account.slot === "demomila01") {
		return [
			event(
				{ summary: "Yoga", start: at(weekday(2, false) - 56, "18:30"), end: at(weekday(2, false) - 56, "19:30"), location: "Studio Lipa" },
				"FREQ=WEEKLY;BYDAY=TU",
			),
			event({ summary: "Call with mum", start: at(weekday(0, false) - 56, "17:00"), end: at(weekday(0, false) - 56, "17:30") }, "FREQ=WEEKLY;BYDAY=SU"),
			event({ summary: "Dentist", start: at(workday(1), "08:30"), end: at(workday(1), "09:00"), location: "Zobna ambulanta Center" }),
			event({ summary: "Pick up the new bike", start: at(workday(3), "17:30"), end: at(workday(3), "18:00"), location: "Kolesarna Tivoli" }),
			event({
				summary: "Hike to Vogel",
				start: at(weekday(6, true), "09:40"),
				end: at(weekday(6, true), "16:00"),
				location: "Bohinjska Bistrica station",
				description: "Bring the smaller pack",
			}),
			event({ summary: "Lisbon", start: localDay(17), end: localDay(21), allDay: true, location: "Lisbon" }),
		];
	}

	if (account.slot === "demomila02") {
		const monday = weekday(1, false) - 56;
		return [
			event({ summary: "Team standup", start: at(monday, "09:00"), end: at(monday, "09:15"), location: "Video call" }, "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"),
			event({ summary: "Lunch with Maja", start: at(workday(1), "12:30"), end: at(workday(1), "13:30"), location: "Riverside Café" }),
			event({ summary: "Design review with Elena", start: at(workday(2), "15:30"), end: at(workday(2), "16:30"), location: "Meeting room 2" }),
			event({ summary: "One to one with Jon", start: at(workday(3), "11:00"), end: at(workday(3), "11:30") }),
			event({ summary: "Product conference", start: localDay(workday(6)), end: localDay(workday(6) + 3), allDay: true, location: "Vienna" }),
		];
	}

	return [event({ summary: "Support handover", start: at(weekday(5, false) - 56, "16:00"), end: at(weekday(5, false) - 56, "16:30") }, "FREQ=WEEKLY;BYDAY=FR")];
}

function calendars(context: Context) {
	return [{ id: context.account.id, name: "Calendar", kind: "hosted", url: null, username: null, lastSyncedAt: null, syncError: null }];
}

function found(context: Context): DemoEvent | undefined {
	return context.params.calendar === context.account.id ? context.account.events.find((item) => item.resourceName === context.params.name) : undefined;
}

function contactInput(value: Record<string, unknown> | null): Omit<ServerContact, "id" | "updatedAt"> | string {
	const emails = strings(value?.emails, 20);
	const phones = strings(value?.phones, 20);

	if (!value || typeof value.name !== "string" || !emails || !phones || typeof value.organization !== "string" || typeof value.note !== "string") {
		return "Request body is invalid";
	}

	if (!value.name.trim() && emails.length === 0) {
		return "Give the contact a name or an email address";
	}

	return {
		name: value.name.trim().slice(0, 200),
		emails: emails.map((email) => email.trim()).filter(Boolean),
		phones: phones.map((phone) => phone.trim()).filter(Boolean),
		organization: value.organization.slice(0, 200),
		note: value.note.slice(0, 2000),
	};
}

on("GET", "/api/v1/calendars", (context) => json({ calendars: calendars(context) }));
on("POST", "/api/v1/calendars", () => failure(400, "The demo does not contact other servers. Sign in to a RabbitMail Server to connect a calendar."));
on("POST", "/api/v1/calendars/:calendar/sync", () => json({ count: 0, skipped: 0 }));

on("GET", "/api/v1/calendars/events", (context) => {
	const from = context.url.searchParams.get("from") ?? "";
	const to = context.url.searchParams.get("to") ?? "";
	if (!/^\d{4}-\d{2}-\d{2}$/u.test(from) || !/^\d{4}-\d{2}-\d{2}$/u.test(to) || to <= from) return failure(400, "Date range is invalid");
	const first = Date.parse(from) - DAY;
	const last = Date.parse(to) + DAY;
	return json({
		events: context.account.events
			.flatMap((item) =>
				calendarOccurrences(item.ical, first, last).map((occurrence) => ({
					...occurrence,
					id: item.id,
					calendarId: context.account.id,
					resourceName: item.resourceName,
					etag: item.etag,
					updatedAt: item.updatedAt,
				})),
			)
			.sort((left, right) => left.start.localeCompare(right.start)),
	});
});

on("GET", "/api/v1/calendars/:calendar/events/:name", (context) => {
	const item = found(context);
	return item ? json({ event: item }) : failure(404, "Event not found");
});

on("POST", "/api/v1/calendars/:calendar/events", async (context) => {
	const ical = (await body(context))?.ical;
	const parsed = typeof ical === "string" ? parseCalendarEvent(ical) : null;
	if (!parsed || typeof ical !== "string") return failure(400, "Calendar event is invalid");
	if (context.params.calendar !== context.account.id) return failure(404, "Calendar not found");
	const duplicate = context.account.events.find((item) => parseCalendarEvent(item.ical)?.uid === parsed.uid);
	if (duplicate) return json({ event: duplicate, alreadyAdded: true });
	const id = crypto.randomUUID();
	const created: DemoEvent = { id, resourceName: `${id}.ics`, ical: calendarObjectData(ical), etag: crypto.randomUUID(), updatedAt: new Date().toISOString() };
	context.account.events.push(created);
	return json({ event: created }, 201);
});

on("PUT", "/api/v1/calendars/:calendar/events/:name", async (context) => {
	const ical = (await body(context))?.ical;
	const parsed = typeof ical === "string" ? parseCalendarEvent(ical) : null;
	const item = found(context);
	if (!parsed || typeof ical !== "string") return failure(400, "Calendar event is invalid");
	if (!item) return failure(404, "Event not found");
	if (parseCalendarEvent(item.ical)?.uid !== parsed.uid) return failure(400, "Event UID cannot change");
	item.ical = calendarObjectData(ical);
	item.etag = crypto.randomUUID();
	item.updatedAt = new Date().toISOString();
	return json({ event: item });
});

on("DELETE", "/api/v1/calendars/:calendar/events/:name", (context) => {
	const item = found(context);
	if (!item) return failure(404, "Event not found");
	context.account.events = context.account.events.filter((entry) => entry !== item);
	return json({ success: true });
});

on("GET", "/api/v1/contacts", (context) => json({ contacts: context.account.contacts }));

on("POST", "/api/v1/contacts", async (context) => {
	const input = contactInput(await body(context));
	if (typeof input === "string") return failure(400, input);
	const created = { ...input, id: crypto.randomUUID(), updatedAt: new Date().toISOString() };
	context.account.contacts.push(created);
	return json({ contact: created }, 201);
});

on("PUT", "/api/v1/contacts/:id", async (context) => {
	const input = contactInput(await body(context));
	const index = context.account.contacts.findIndex((item) => item.id === context.params.id);
	if (typeof input === "string") return failure(400, input);
	if (index === -1) return failure(404, "Contact not found");
	const updated = { ...input, id: context.params.id ?? "", updatedAt: new Date().toISOString() };
	context.account.contacts[index] = updated;
	return json({ contact: updated });
});

on("DELETE", "/api/v1/contacts/:id", (context) => {
	if (!context.account.contacts.some((item) => item.id === context.params.id)) return failure(404, "Contact not found");
	context.account.contacts = context.account.contacts.filter((item) => item.id !== context.params.id);
	return json({ success: true });
});
