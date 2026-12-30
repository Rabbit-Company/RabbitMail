import { describe, expect, test } from "bun:test";
import {
	answerCalendarInvitation,
	applyCalendarReply,
	calendarPeople,
	createCalendarData,
	parseCalendarEvent,
	patchJsContact,
	planCalendarChange,
	updateCalendarData,
} from "@rabbitmail/protocol";
import type { Fields, Invocation, JmapContactLink } from "../src/local-jmap.ts";
import { eventData, eventPatch, JmapCalendars, newEvent } from "../src/local-jmap-calendars.ts";
import { MemoryStore } from "./jmap-fake.ts";

class FakeCalendars implements JmapContactLink {
	readonly events = new Map<string, Fields>();
	readonly calls: Array<[string, Fields]> = [];
	offered = true;
	offline = false;
	maxGet = 2;
	refuse: Fields | null = null;
	calendars: Fields[] = [
		{ id: "work", name: "Work", sortOrder: 2, isDefault: false, myRights: { mayReadItems: true } },
		{ id: "hidden", name: "Secret", sortOrder: 0, isDefault: false, myRights: { mayReadItems: false } },
		{ id: "home", name: "Home", sortOrder: 5, isDefault: true, myRights: { mayReadItems: true } },
	];
	#state = 1;
	#floor = 0;
	#next = 0;
	#log: Array<{ state: number; id: string; kind: "created" | "updated" | "destroyed" }> = [];

	put(event: Fields): string {
		const id = typeof event.id === "string" ? event.id : `e${(this.#next += 1)}`;
		const kind = this.events.has(id) ? "updated" : "created";
		this.events.set(id, { "@type": "Event", calendarIds: { home: true }, isDraft: false, isOrigin: true, ...event, id });
		this.#note(id, kind);
		return id;
	}

	remove(id: string): void {
		if (this.events.delete(id)) this.#note(id, "destroyed");
	}

	forgetHistory(): void {
		this.#floor = this.#state;
	}

	names(): string[] {
		return this.calls.map(([name]) => name);
	}

	last(name: string): Fields {
		return this.calls.findLast(([called]) => called === name)![1];
	}

	#note(id: string, kind: "created" | "updated" | "destroyed"): void {
		this.#state += 1;
		this.#log.push({ state: this.#state, id, kind });
	}

	account(): Promise<{ id: string; maxGet: number } | null> {
		if (this.offline) return Promise.reject(new Error("The mail server could not be reached"));
		return Promise.resolve(this.offered ? { id: "acc", maxGet: this.maxGet } : null);
	}

	call(calls: Invocation[]): Promise<Invocation[]> {
		if (this.offline) return Promise.reject(new Error("The mail server could not be reached"));
		return Promise.resolve(calls.map(([name, input, tag]) => this.#run(name, input, tag)));
	}

	#run(name: string, input: Fields, tag: string): Invocation {
		this.calls.push([name, input]);

		switch (name) {
			case "Calendar/get":
				return [name, { state: "1", list: this.calendars, notFound: [] }, tag];
			case "CalendarEvent/get": {
				const ids = input.ids as string[];

				if (ids.length > this.maxGet) {
					return ["error", { type: "requestTooLarge" }, tag];
				}

				const list = ids.map((id) => this.events.get(id)).filter((event): event is Fields => event !== undefined);
				return [name, { state: String(this.#state), list: structuredClone(list), notFound: ids.filter((id) => !this.events.has(id)) }, tag];
			}
			case "CalendarEvent/query": {
				const position = (input.position as number) ?? 0;
				const ids = [...this.events.keys()].sort().slice(position, position + Math.min((input.limit as number) ?? 3, 3));
				return [name, { queryState: String(this.#state), position, ids }, tag];
			}
			case "CalendarEvent/changes": {
				const since = Number(input.sinceState);

				if (!Number.isInteger(since) || since < this.#floor || since > this.#state) {
					return ["error", { type: "cannotCalculateChanges" }, tag];
				}

				const latest = new Map<string, string[]>();

				for (const entry of this.#log.filter((item) => item.state > since)) {
					latest.set(entry.id, [...(latest.get(entry.id) ?? []), entry.kind]);
				}

				const created: string[] = [];
				const updated: string[] = [];
				const destroyed: string[] = [];

				for (const [id, kinds] of latest) {
					const born = kinds[0] === "created";
					const gone = kinds.at(-1) === "destroyed";
					if (born && gone) continue;
					(gone ? destroyed : born ? created : updated).push(id);
				}

				return [name, { oldState: String(since), newState: String(this.#state), hasMoreChanges: false, created, updated, destroyed }, tag];
			}
			case "CalendarEvent/set": {
				const oldState = String(this.#state);
				const created: Fields = {};
				const notCreated: Fields = {};
				const updated: Fields = {};
				const notUpdated: Fields = {};
				const destroyed: string[] = [];
				const notDestroyed: Fields = {};

				for (const [key, event] of Object.entries((input.create as Fields) ?? {})) {
					const twin = [...this.events.values()].find((known) => known.uid === (event as Fields).uid);

					if (this.refuse) {
						notCreated[key] = this.refuse;
					} else if (twin) {
						notCreated[key] = { type: "alreadyExists", existingId: twin.id };
					} else {
						created[key] = { id: this.put(event as Fields) };
					}
				}

				for (const [id, patch] of Object.entries((input.update as Fields) ?? {})) {
					const event = this.events.get(id);
					const patched = event ? patchJsContact(event as never, patch as never) : null;

					if (this.refuse) {
						notUpdated[id] = this.refuse;
					} else if (!event || patched === null) {
						notUpdated[id] = { type: "notFound" };
					} else if (typeof patched === "string") {
						notUpdated[id] = { type: "invalidPatch", description: patched };
					} else {
						this.put({ ...(patched as Fields), id });
						updated[id] = null;
					}
				}

				for (const id of (input.destroy as string[]) ?? []) {
					if (this.events.has(id)) {
						this.remove(id);
						destroyed.push(id);
					} else {
						notDestroyed[id] = { type: "notFound" };
					}
				}

				return [name, { oldState, newState: String(this.#state), created, notCreated, updated, notUpdated, destroyed, notDestroyed }, tag];
			}
			default:
				return ["error", { type: "unknownMethod" }, tag];
		}
	}
}

const zone = "Europe/Ljubljana";

function seeded(): FakeCalendars {
	const server = new FakeCalendars();
	server.put({
		id: "plan",
		uid: "plan@example.com",
		title: "Planning",
		start: "2027-03-22T09:00:00",
		timeZone: zone,
		duration: "PT1H",
		updated: "2027-03-01T10:00:00Z",
		sequence: 2,
		locations: { l1: { "@type": "Location", name: "Room 4" } },
		participants: {
			me: { "@type": "Participant", calendarAddress: "mailto:me@example.com", isOwner: true },
			ana: { "@type": "Participant", calendarAddress: "mailto:ana@example.org", name: "Ana Novak", participationStatus: "accepted" },
		},
		organizerCalendarAddress: "mailto:me@example.com",
		alerts: { a1: { "@type": "Alert", trigger: { "@type": "OffsetTrigger", offset: "-PT15M" } } },
		color: "tomato",
		useDefaultAlerts: false,
		calendarIds: { work: true },
	});
	server.put({
		id: "weekly",
		uid: "weekly@example.com",
		title: "Weekly",
		start: "2027-03-01T10:00:00",
		timeZone: zone,
		duration: "PT30M",
		recurrenceRule: { "@type": "RecurrenceRule", frequency: "weekly", count: 5 },
		recurrenceOverrides: { "2027-03-15T10:00:00": { excluded: true } },
	});
	server.put({ id: "trip", uid: "trip@example.com", title: "Trip", start: "2027-03-24T00:00:00", duration: "P2D", showWithoutTime: true });
	server.put({ id: "lost", uid: "lost@example.com", title: "Unreadable", start: "2027-03-23T09:00:00", calendarIds: { hidden: true } });
	return server;
}

const march = ["2027-03-01T00:00:00.000Z", "2027-03-31T23:59:59.000Z"] as const;

describe("JMAP calendars in the apps", () => {
	test("lists the calendars that can be read with the default one first", async () => {
		const server = seeded();
		const calendars = new JmapCalendars(server);
		const listed = await calendars.listCalendars();
		expect(listed.map((calendar) => [calendar.id, calendar.name, calendar.kind])).toEqual([
			["home", "Home", "hosted"],
			["work", "Work", "hosted"],
		]);
		expect(listed[0]!.lastSyncedAt).not.toBeNull();
		expect(calendars.offered).toBe(true);
		expect(calendars.local).toBe(true);
	});

	test("shows events as occurrences and hides those in calendars that cannot be read", async () => {
		const server = seeded();
		const calendars = new JmapCalendars(server);
		const entries = await calendars.listCalendarEvents(...march);
		expect(entries.map((entry) => [entry.summary, entry.start.slice(0, 10), entry.calendarId, entry.resourceName])).toEqual([
			["Weekly", "2027-03-01", "home", "weekly"],
			["Weekly", "2027-03-08", "home", "weekly"],
			["Planning", "2027-03-22", "work", "plan"],
			["Weekly", "2027-03-22", "home", "weekly"],
			["Trip", "2027-03-24", "home", "trip"],
			["Weekly", "2027-03-29", "home", "weekly"],
		]);
		const planning = entries.find((entry) => entry.id === "plan")!;
		expect(planning).toMatchObject({ location: "Room 4", allDay: false, recurring: false, updatedAt: "2027-03-01T10:00:00Z" });
		expect(new Date(planning.start).toISOString()).toBe("2027-03-22T08:00:00.000Z");
		expect(entries.find((entry) => entry.id === "trip")).toMatchObject({ allDay: true });
		expect(parseCalendarEvent(await calendars.getCalendarData("work", "plan"))).toMatchObject({ uid: "plan@example.com", summary: "Planning" });
		await expect(calendars.getCalendarData("home", "missing")).rejects.toThrow("Event not found");
	});

	test("adds an event written by the calendar view and notices one that is already there", async () => {
		const server = seeded();
		const calendars = new JmapCalendars(server);
		await calendars.listCalendars();
		const ical = createCalendarData({
			uid: "new@example.com",
			summary: "Dentist",
			start: "2027-03-25T13:00:00.000Z",
			end: "2027-03-25T13:45:00.000Z",
			allDay: false,
			location: "Clinic",
			description: "Bring the card",
			status: "",
			organizer: "",
		});
		const added = await calendars.addCalendarEvent("work", ical);
		expect(added.alreadyAdded).toBeUndefined();
		const stored = server.events.get(added.event.resourceName)!;
		expect(stored).toMatchObject({ uid: "new@example.com", title: "Dentist", calendarIds: { work: true }, description: "Bring the card" });
		expect(stored.method).toBeUndefined();
		expect(stored.iCalendar).toBeUndefined();
		expect(parseCalendarEvent(added.event.ical)).toMatchObject({ summary: "Dentist", location: "Clinic" });
		expect((await calendars.listCalendarEvents(...march)).some((entry) => entry.summary === "Dentist")).toBe(true);

		const again = await calendars.addCalendarEvent("home", ical);
		expect(again).toMatchObject({ alreadyAdded: true, event: { resourceName: added.event.resourceName } });

		const other = new JmapCalendars(server);
		server.put({ id: "late", uid: "late@example.com", title: "Added elsewhere", start: "2027-03-26T09:00:00" });
		const twin = await other.addCalendarEvent("home", createCalendarData({ ...parseCalendarEvent(ical)!, uid: "late@example.com" }));
		expect(twin).toMatchObject({ alreadyAdded: true, event: { resourceName: "late" } });
		await expect(calendars.addCalendarEvent("home", "not a calendar")).rejects.toThrow("Calendar event is invalid");
	});

	test("an edit sends only what changed and leaves the rest of the event alone", async () => {
		const server = seeded();
		const calendars = new JmapCalendars(server);
		await calendars.listCalendars();
		const original = await calendars.getCalendarData("work", "plan");
		const shown = parseCalendarEvent(original)!;
		await calendars.updateCalendarEvent("work", "plan", updateCalendarData(original, { ...shown, summary: "Planning, moved", location: "" }));
		const sent = server.last("CalendarEvent/set").update as Record<string, Fields>;
		expect(Object.keys(sent.plan!).sort()).toEqual(["locations", "sequence", "title"]);
		expect(sent.plan).toMatchObject({ title: "Planning, moved", locations: null });
		const stored = server.events.get("plan")!;
		expect(stored).toMatchObject({ title: "Planning, moved", color: "tomato", calendarIds: { work: true }, start: "2027-03-22T09:00:00", timeZone: zone });
		expect(stored.locations).toBeUndefined();
		expect(Object.keys(stored.participants as Fields)).toEqual(["me", "ana"]);
		expect(stored.alerts).toEqual({ a1: { "@type": "Alert", trigger: { "@type": "OffsetTrigger", offset: "-PT15M" } } });
		expect((await calendars.listCalendarEvents(...march)).find((entry) => entry.id === "plan")!.summary).toBe("Planning, moved");

		const before = server.names().filter((name) => name === "CalendarEvent/set").length;
		await calendars.updateCalendarEvent("work", "plan", await calendars.getCalendarData("work", "plan"));
		expect(server.names().filter((name) => name === "CalendarEvent/set").length).toBe(before);
		await expect(calendars.updateCalendarEvent("work", "missing", original)).rejects.toThrow("Event not found");
	});

	test("guests and their answers reach the server and an event is found by its id", async () => {
		const server = seeded();
		const calendars = new JmapCalendars(server);
		await calendars.listCalendars();
		const ana = { addresses: ["ana@example.com"], primary: "ana@example.com", name: "Ana" };
		const bor = { addresses: ["bor@example.org"], primary: "bor@example.org", name: "Bor" };
		const base = createCalendarData({
			uid: "party@example.com",
			summary: "Party",
			start: "2027-03-27T18:00:00.000Z",
			end: "2027-03-27T21:00:00.000Z",
			allDay: false,
			location: "",
			description: "",
			status: "",
			organizer: "",
		});
		const plan = planCalendarChange(null, base, ana, [{ email: "bor@example.org", name: "Bor" }], Date.parse("2027-01-01T00:00:00Z"));
		const added = await calendars.addCalendarEvent("home", plan.ical!);
		const stored = server.events.get(added.event.resourceName)!;
		expect(stored.organizerCalendarAddress).toBe("mailto:ana@example.com");
		expect(Object.values(stored.participants as Record<string, Fields>).map((person) => [person.calendarAddress, person.participationStatus])).toEqual([
			["mailto:ana@example.com", "accepted"],
			["mailto:bor@example.org", "needs-action"],
		]);
		expect(await calendars.findCalendarEvent("missing@example.com")).toBeNull();
		const found = (await calendars.findCalendarEvent("party@example.com"))!;
		expect(found).toMatchObject({ calendarId: "home", resourceName: added.event.resourceName });
		expect(calendarPeople(found.ical).guests).toEqual([{ email: "bor@example.org", name: "Bor", status: "needs-action" }]);

		const reply = answerCalendarInvitation(null, plan.messages[0]!.ical, bor, "accepted")!.messages[0]!.ical;
		const outcome = applyCalendarReply(found.ical, reply, "bor@example.org");
		expect(outcome?.kind).toBe("applied");
		await calendars.updateCalendarEvent(found.calendarId, found.resourceName, (outcome as { ical: string }).ical);
		const guest = Object.values(server.events.get(found.resourceName)!.participants as Record<string, Fields>)[1]!;
		expect(guest).toMatchObject({ participationStatus: "accepted", scheduleSequence: 0 });
		expect(typeof guest.scheduleUpdated).toBe("string");
		const again = (await calendars.findCalendarEvent("party@example.com"))!;
		expect(calendarPeople(again.ical).guests[0]!.status).toBe("accepted");
		expect(applyCalendarReply(again.ical, reply, "bor@example.org")?.kind).toBe("current");
	});

	test("the helpers turn events into calendar data and back", () => {
		const event = seeded().events.get("plan")!;
		const data = eventData(event)!;
		expect(data).toContain("SUMMARY:Planning");
		expect(data).not.toContain("calendarIds");
		expect(data).not.toContain("isOrigin");
		expect(eventPatch(event, data)).toEqual({});
		expect(eventPatch(event, "broken")).toBeNull();
		expect(newEvent("home", data)).toMatchObject({ uid: "plan@example.com", calendarIds: { home: true } });
		expect(newEvent("home", "broken")).toBeNull();
	});

	test("removes events and explains what the server refuses", async () => {
		const server = seeded();
		const calendars = new JmapCalendars(server);
		await calendars.listCalendars();
		await calendars.removeCalendarEvent("home", "trip");
		expect(server.events.has("trip")).toBe(false);
		await calendars.removeCalendarEvent("home", "trip");
		expect((await calendars.listCalendarEvents(...march)).some((entry) => entry.id === "trip")).toBe(false);

		server.refuse = { type: "forbidden" };
		const original = await calendars.getCalendarData("work", "plan");
		await expect(
			calendars.updateCalendarEvent("work", "plan", updateCalendarData(original, { ...parseCalendarEvent(original)!, summary: "No" })),
		).rejects.toThrow("The server does not allow changes to this event");
		server.refuse = { type: "somethingNew", description: "Not today" };
		await expect(calendars.addCalendarEvent("home", createCalendarData({ ...parseCalendarEvent(original)!, uid: "refused@example.com" }))).rejects.toThrow(
			"Not today",
		);
		await expect(calendars.removeCalendar()).rejects.toThrow("managed on its mail server");
	});

	test("picks up changes made elsewhere and reloads when the history is gone", async () => {
		const server = seeded();
		const calendars = new JmapCalendars(server);
		await calendars.listCalendarEvents(...march);
		server.put({ id: "plan", ...server.events.get("plan")!, title: "Renamed elsewhere" });
		server.remove("trip");
		server.put({ id: "fresh", uid: "fresh@example.com", title: "Fresh", start: "2027-03-30T12:00:00" });
		expect((await calendars.listCalendarEvents(...march)).some((entry) => entry.summary === "Fresh")).toBe(false);

		calendars.changed();
		const summaries = (await calendars.listCalendarEvents(...march)).map((entry) => entry.summary);
		expect(summaries).toContain("Renamed elsewhere");
		expect(summaries).toContain("Fresh");
		expect(summaries).not.toContain("Trip");
		expect(server.names()).toContain("CalendarEvent/changes");

		server.forgetHistory();
		server.put({ id: "after", uid: "after@example.com", title: "After the gap", start: "2027-03-31T12:00:00" });
		server.forgetHistory();
		const queries = server.names().filter((name) => name === "CalendarEvent/query").length;
		expect((await calendars.syncCalendar()).count).toBe(5);
		expect(server.names().filter((name) => name === "CalendarEvent/query").length).toBeGreaterThan(queries);
		expect((await calendars.listCalendarEvents(...march)).map((entry) => entry.summary)).toContain("After the gap");
	});

	test("keeps a copy for when the server cannot be reached", async () => {
		const server = seeded();
		const store = new MemoryStore();
		await new JmapCalendars(server, store).listCalendarEvents(...march);
		server.offline = true;
		const offline = new JmapCalendars(server, store);
		expect(await offline.restore()).toBe(true);
		expect(await offline.probe()).toBe(true);
		expect((await offline.listCalendars()).map((calendar) => calendar.name)).toEqual(["Home", "Work"]);
		expect((await offline.listCalendarEvents(...march)).length).toBe(6);
		await expect(offline.removeCalendarEvent("home", "trip")).rejects.toThrow("could not be reached");

		const empty = new JmapCalendars(server, new MemoryStore());
		expect(await empty.restore()).toBe(false);
		await expect(empty.listCalendars()).rejects.toThrow("could not be reached");
	});

	test("says when the server has no calendars and hands a connection to the device calendars", async () => {
		const server = seeded();
		server.offered = false;
		const calendars = new JmapCalendars(server);
		expect(await calendars.probe()).toBe(false);
		expect(calendars.offered).toBe(false);
		await expect(calendars.listCalendars()).rejects.toThrow("Connect a calendar server in Settings");
		const input = { name: "Work", url: "https://dav.example.com/", username: "me", password: "secret" };
		await expect(calendars.connectCalendar(input)).rejects.toThrow("come from its mail server");
		const source = { id: "dav", name: "Work", kind: "external" as const, url: input.url, username: "me", lastSyncedAt: null, syncError: null };
		const seen: unknown[] = [];
		calendars.connector = async (given) => {
			seen.push(given);
			return source;
		};
		expect(await calendars.connectCalendar(input)).toBe(source);
		expect(seen).toEqual([input]);
	});
});
