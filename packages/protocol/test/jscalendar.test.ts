import { describe, expect, test } from "bun:test";
import {
	calendarOccurrences,
	icalendarToJsEvents,
	invalidJsEventProperties,
	jsCalendarId,
	jsAlertTime,
	jsEventInstance,
	jsEventOccurrences,
	jsEventSpan,
	jsEventsToICalendar,
	parseCalendarEvent,
	withoutICalendar,
	type JsObject,
} from "../src/index.ts";

const calendar = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...lines, "END:VCALENDAR", ""].join("\r\n");
const event = (...lines: string[]) => calendar("BEGIN:VEVENT", "UID:one", "DTSTAMP:20270101T080000Z", ...lines, "END:VEVENT");
const read = (ical: string) => icalendarToJsEvents(ical)!.events;
const stored = (value: JsObject) => read(jsEventsToICalendar([value]))[0]!;
const clean = (value: JsObject) => withoutICalendar(value) as JsObject;
const base: JsObject = {
	"@type": "Event",
	version: "2.0",
	uid: "one",
	updated: "2027-01-01T08:00:00Z",
	start: "2027-03-22T09:00:00",
	timeZone: "Europe/Ljubljana",
};

describe("ids", () => {
	test("match the examples of the conversion draft", () => {
		expect(jsCalendarId("mailto:hcabot@example.com")).toBe("0b235cc4-f04d-5fc4-98a3-c066650b3fbf");
		expect(jsCalendarId("mailto:organizer@example.com")).toBe("251d3e9f-d83f-534c-8c45-c2896c75670c");
		expect(jsCalendarId("mailto:foo@example.com")).toBe("59eb121c-e8f2-558a-9049-ef750a5976bd");
		expect(jsCalendarId("https://example.com/foo.pdf")).toBe("245708bf-8e07-5d3b-a5da-2974a63c3b91");
	});

	test("stay the same for long values", () => {
		const long = "x".repeat(200);
		expect(jsCalendarId(long)).toBe(jsCalendarId(long));
		expect(jsCalendarId(long)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
	});
});

describe("reading iCalendar", () => {
	test("converts the common properties of an event", () => {
		const [converted] = read(
			event(
				"CREATED:20261231T100000Z",
				"SEQUENCE:3",
				"DTSTART;TZID=Europe/Berlin:20241017T130000",
				"DTEND;TZID=Asia/Bangkok:20241018T040000",
				"SUMMARY;LANGUAGE=en:Lunch\\, then a walk",
				"DESCRIPTION:First line\\nSecond line",
				"STATUS:TENTATIVE",
				"TRANSP:TRANSPARENT",
				"CLASS:CONFIDENTIAL",
				"PRIORITY:2",
				"COLOR:silver",
				"CATEGORIES:work,friends\\, family",
				"LOCATION:Conference Room - F123\\, Bldg. 002",
				"GEO:46.05;14.5",
				"URL:https://example.com/event",
				"ATTACH;FMTTYPE=application/pdf;FILENAME=foo.pdf;SIZE=120:https://example.com/foo.pdf",
				"CONFERENCE;VALUE=URI;FEATURE=AUDIO,VIDEO;LABEL=Call:https://meet.example.com/abc",
				"RELATED-TO;RELTYPE=CHILD:other",
				"X-CUSTOM;X-PARAM=yes:kept",
			),
		);
		expect(clean(converted!)).toEqual({
			"@type": "Event",
			version: "2.0",
			uid: "one",
			updated: "2027-01-01T08:00:00Z",
			created: "2026-12-31T10:00:00Z",
			sequence: 3,
			start: "2024-10-17T13:00:00",
			timeZone: "Europe/Berlin",
			duration: "PT10H",
			endTimeZone: "Asia/Bangkok",
			title: "Lunch, then a walk",
			locale: "en",
			description: "First line\nSecond line",
			status: "tentative",
			freeBusyStatus: "free",
			privacy: "secret",
			priority: 2,
			color: "silver",
			keywords: { work: true, "friends, family": true },
			locations: {
				"adde7a5b-2fb5-52aa-b760-595ea9edb80a": { "@type": "Location", name: "Conference Room - F123, Bldg. 002", coordinates: "geo:46.05,14.5" },
			},
			links: {
				[jsCalendarId("https://example.com/event")]: { "@type": "Link", href: "https://example.com/event", rel: "describedby" },
				"245708bf-8e07-5d3b-a5da-2974a63c3b91": {
					"@type": "Link",
					href: "https://example.com/foo.pdf",
					contentType: "application/pdf",
					title: "foo.pdf",
					size: 120,
				},
			},
			virtualLocations: {
				[jsCalendarId("https://meet.example.com/abc")]: {
					"@type": "VirtualLocation",
					uri: "https://meet.example.com/abc",
					name: "Call",
					features: { audio: true, video: true },
				},
			},
			relatedTo: { other: { "@type": "Relation", relation: { child: true } } },
		});
		expect(converted!.iCalendar).toEqual({ "@type": "ICalComponent", name: "vevent", properties: [["x-custom", { "x-param": "yes" }, "unknown", "kept"]] });
	});

	test("reads dates, floating times, UTC times and durations", () => {
		expect(read(event("DTSTART;VALUE=DATE:20270322"))[0]).toMatchObject({ start: "2027-03-22T00:00:00", showWithoutTime: true, duration: "P1D" });
		expect(read(event("DTSTART;VALUE=DATE:20270322", "DTEND;VALUE=DATE:20270325"))[0]).toMatchObject({ duration: "P3D" });
		expect(read(event("DTSTART:20270322T090000Z", "DURATION:P1W"))[0]).toMatchObject({ start: "2027-03-22T09:00:00", timeZone: "Etc/UTC", duration: "P7D" });
		const floating = read(event("DTSTART:20270322T090000", "DTEND:20270322T103000"))[0]!;
		expect(floating).toMatchObject({ start: "2027-03-22T09:00:00", duration: "PT1H30M" });
		expect(floating.timeZone).toBeUndefined();
	});

	test("converts the organizer and attendees as the draft describes", () => {
		const [converted] = read(
			event(
				"DTSTART:20270322T090000Z",
				"ORGANIZER;CN=Jane Doe:mailto:organizer@example.com",
				"ATTENDEE;PARTSTAT=ACCEPTED;CN=Jane Doe:mailto:organizer@example.com",
				'ATTENDEE;RSVP=TRUE;PARTSTAT=TENTATIVE;ROLE=OPT-PARTICIPANT;CUTYPE=ROOM;DELEGATED-FROM="mailto:a@example.com","mailto:b@example.com":mailto:foo@example.com',
			),
		);
		expect(converted).toMatchObject({
			organizerCalendarAddress: "mailto:organizer@example.com",
			participants: {
				"251d3e9f-d83f-534c-8c45-c2896c75670c": {
					"@type": "Participant",
					calendarAddress: "mailto:organizer@example.com",
					name: "Jane Doe",
					participationStatus: "accepted",
					isOwner: true,
				},
				"59eb121c-e8f2-558a-9049-ef750a5976bd": {
					"@type": "Participant",
					calendarAddress: "mailto:foo@example.com",
					expectReply: true,
					participationStatus: "tentative",
					role: "optional",
					kind: "location",
					delegatedFrom: { "mailto:a@example.com": true, "mailto:b@example.com": true },
				},
			},
		});
	});

	test("converts alarms", () => {
		const [converted] = read(
			event(
				"DTSTART:20270322T090000Z",
				"BEGIN:VALARM",
				"UID:52DFB000-3C49-4577-8003-3086001BD26A",
				"JSID:myalert",
				"ACTION:DISPLAY",
				"DESCRIPTION:Soon",
				"TRIGGER;RELATED=END:-PT15M",
				"ACKNOWLEDGED:20270322T084600Z",
				"END:VALARM",
				"BEGIN:VALARM",
				"ACTION:AUDIO",
				"TRIGGER;VALUE=DATE-TIME:20270322T080000Z",
				"END:VALARM",
			),
		);
		const alerts = converted!.alerts as JsObject;
		expect(Object.keys(alerts)).toHaveLength(2);
		expect(alerts.myalert).toEqual({
			"@type": "Alert",
			action: "display",
			trigger: { "@type": "OffsetTrigger", offset: "-PT15M", relativeTo: "end" },
			acknowledged: "2027-03-22T08:46:00Z",
			iCalendar: {
				"@type": "ICalComponent",
				name: "valarm",
				properties: [
					["uid", {}, "unknown", "52DFB000-3C49-4577-8003-3086001BD26A"],
					["description", {}, "unknown", "Soon"],
				],
			},
		});
		const other = Object.entries(alerts).find(([id]) => id !== "myalert")![1] as JsObject;
		expect(other.trigger).toEqual({ "@type": "AbsoluteTrigger", when: "2027-03-22T08:00:00Z" });
		expect(other.action).toBeUndefined();
	});

	test("turns a recurring event with changed and removed days into one event", () => {
		const [converted, ...rest] = read(
			calendar(
				"BEGIN:VEVENT",
				"UID:series",
				"DTSTAMP:20270101T080000Z",
				"DTSTART;TZID=Europe/Ljubljana:20270322T090000",
				"DURATION:PT30M",
				"SUMMARY:Standup",
				"LOCATION:Office",
				"RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20270430T070000Z",
				"EXDATE;TZID=Europe/Ljubljana:20270324T090000",
				"RDATE;TZID=Europe/Ljubljana:20270326T090000",
				"END:VEVENT",
				"BEGIN:VEVENT",
				"UID:series",
				"DTSTAMP:20270101T080000Z",
				"RECURRENCE-ID:20270329T070000Z",
				"DTSTART;TZID=Europe/Ljubljana:20270329T100000",
				"DURATION:PT30M",
				"SUMMARY:Standup, later",
				"END:VEVENT",
			),
		);
		expect(rest).toHaveLength(0);
		expect(converted).toMatchObject({
			uid: "series",
			recurrenceRule: {
				"@type": "RecurrenceRule",
				frequency: "weekly",
				byDay: [
					{ "@type": "NDay", day: "mo" },
					{ "@type": "NDay", day: "we" },
				],
				until: "2027-04-30T09:00:00",
			},
			recurrenceOverrides: {
				"2027-03-24T09:00:00": { excluded: true },
				"2027-03-26T09:00:00": {},
				"2027-03-29T09:00:00": { start: "2027-03-29T10:00:00", title: "Standup, later", locations: null },
			},
		});
	});

	test("keeps single occurrences that arrive without their series apart", () => {
		const events = read(
			calendar(
				"BEGIN:VEVENT",
				"UID:series",
				"DTSTAMP:20270101T080000Z",
				"RECURRENCE-ID;TZID=Europe/Ljubljana:20270329T090000",
				"DTSTART;TZID=Europe/Ljubljana:20270329T100000",
				"END:VEVENT",
			),
		);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ recurrenceId: "2027-03-29T09:00:00", recurrenceIdTimeZone: "Europe/Ljubljana", start: "2027-03-29T10:00:00" });
		expect(read(jsEventsToICalendar(events))).toEqual(events);
	});

	test("reports the method and refuses broken files", () => {
		expect(icalendarToJsEvents(calendar("METHOD:REQUEST", "BEGIN:VEVENT", "UID:a", "DTSTART:20270322T090000Z", "END:VEVENT"))?.method).toBe("request");
		expect(icalendarToJsEvents("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VCALENDAR\r\n")).toBeNull();
		expect(icalendarToJsEvents("nothing")).toBeNull();
	});
});

describe("writing iCalendar", () => {
	test("gives back exactly what was stored", () => {
		const full: JsObject = {
			...base,
			created: "2026-12-31T10:00:00Z",
			sequence: 2,
			title: "Planning; with, punctuation",
			description: "Line one\nLine two",
			descriptionContentType: "text/html",
			duration: "PT1H30M",
			status: "confirmed",
			freeBusyStatus: "busy",
			privacy: "private",
			priority: 5,
			color: "#aabbcc",
			locale: "sl",
			keywords: { work: true },
			categories: { "http://example.com/concept": true },
			showWithoutTime: true,
			mainLocationId: "room",
			locations: {
				room: { "@type": "Location", name: "Room 1", coordinates: "geo:46.05,14.5", locationTypes: { office: true } },
				parking: { "@type": "Location", name: "Parking" },
			},
			virtualLocations: { call: { "@type": "VirtualLocation", uri: "https://meet.example.com/abc", name: "Call", features: { video: true } } },
			links: {
				file: { "@type": "Link", href: "https://example.com/a.pdf", rel: "enclosure", contentType: "application/pdf", title: "a.pdf", size: 10 },
				inline: { "@type": "Link", href: "data:text/plain;base64,aGVsbG8=", contentType: "text/plain" },
				page: { "@type": "Link", href: "https://example.com/page", rel: "describedby" },
				icon: { "@type": "Link", href: "https://example.com/icon.png", rel: "icon", display: { badge: true } },
			},
			relatedTo: { "parent-uid": { "@type": "Relation", relation: { parent: true } } },
			organizerCalendarAddress: "mailto:jane@example.com",
			participants: {
				jane: { "@type": "Participant", calendarAddress: "mailto:jane@example.com", name: "Jane", isOwner: true, participationStatus: "accepted" },
				tom: {
					"@type": "Participant",
					calendarAddress: "mailto:tom@example.com",
					name: 'Tom "T" Smith',
					email: "tom@example.com",
					kind: "individual",
					role: "optional",
					participationStatus: "needs-action",
					expectReply: true,
					scheduleSequence: 1,
					links: { card: { "@type": "Link", href: "https://example.com/tom.vcf" } },
				},
				guest: { "@type": "Participant", name: "No address" },
			},
			alerts: {
				early: { "@type": "Alert", trigger: { "@type": "OffsetTrigger", offset: "-PT15M" }, action: "display" },
				mail: {
					"@type": "Alert",
					trigger: { "@type": "AbsoluteTrigger", when: "2027-03-22T06:00:00Z" },
					action: "email",
					relatedTo: { early: { "@type": "Relation" } },
				},
			},
			mayInviteSelf: true,
			hideAttendees: false,
			"example.com:custom": { nested: [1, "two", null] },
		};
		expect(clean(stored(full))).toEqual(full);
	});

	test("writes text other programs can read", () => {
		const ical = jsEventsToICalendar([
			{ ...base, title: "Planning", duration: "PT1H", locations: { a: { "@type": "Location", name: "Room 1" } }, description: "Notes" },
		]);
		expect(ical).toContain("BEGIN:VTIMEZONE\r\nTZID:Europe/Ljubljana");
		expect(ical).toContain("DTSTART;TZID=Europe/Ljubljana:20270322T090000");
		expect(ical).toContain("LOCATION;JSID=a:Room 1");
		expect(parseCalendarEvent(ical)).toMatchObject({
			uid: "one",
			summary: "Planning",
			start: "2027-03-22T08:00:00.000Z",
			end: "2027-03-22T09:00:00.000Z",
			location: "Room 1",
			description: "Notes",
		});
	});

	test("uses dates for all day events and UTC for UTC events", () => {
		const day = jsEventsToICalendar([{ ...base, timeZone: undefined as never, start: "2027-03-22T00:00:00", showWithoutTime: true, duration: "P2D" }]);
		expect(day).toContain("DTSTART;VALUE=DATE:20270322");
		expect(parseCalendarEvent(day)).toMatchObject({ allDay: true, start: "2027-03-22", end: "2027-03-24" });
		const utc = jsEventsToICalendar([{ ...base, timeZone: "Etc/UTC", duration: "PT1H" }]);
		expect(utc).toContain("DTSTART:20270322T090000Z");
		expect(utc).not.toContain("VTIMEZONE");
	});

	test("keeps recurrence rules, removed days and changed occurrences", () => {
		const series: JsObject = {
			...base,
			title: "Standup",
			duration: "PT30M",
			recurrenceRule: { "@type": "RecurrenceRule", frequency: "weekly", byDay: [{ "@type": "NDay", day: "mo" }], until: "2027-06-01T09:00:00" },
			recurrenceOverrides: {
				"2027-03-29T09:00:00": { excluded: true },
				"2027-04-05T09:00:00": { title: "Standup, moved", start: "2027-04-05T11:00:00", "example.com:note": "moved" },
				"2027-04-07T09:00:00": {},
				"2027-04-08T09:00:00": { title: "Extra" },
			},
		};
		const ical = jsEventsToICalendar([series]);
		expect(ical).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270601T070000Z");
		expect(ical).toContain("EXDATE;TZID=Europe/Ljubljana:20270329T090000");
		expect(ical).toContain("RECURRENCE-ID;TZID=Europe/Ljubljana:20270405T090000");
		expect(clean(read(ical)[0]!)).toEqual(series);
		const starts = calendarOccurrences(ical, Date.parse("2027-03-20T00:00:00Z"), Date.parse("2027-04-13T00:00:00Z")).map(
			(item) => `${item.start} ${item.summary}`,
		);
		expect(starts).toEqual([
			"2027-03-22T08:00:00.000Z Standup",
			"2027-04-05T09:00:00.000Z Standup, moved",
			"2027-04-07T07:00:00.000Z Standup",
			"2027-04-08T07:00:00.000Z Extra",
			"2027-04-12T07:00:00.000Z Standup",
		]);
	});

	test("keeps what other programs wrote when an event is saved again", () => {
		const original = event(
			"DTSTART:20270322T090000Z",
			"SUMMARY:Imported",
			"X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC",
			"BEGIN:VALARM",
			"ACTION:AUDIO",
			"TRIGGER:-PT5M",
			"ATTACH;VALUE=URI:Chord",
			"END:VALARM",
			"BEGIN:X-THING",
			"X-INNER:1",
			"END:X-THING",
		);
		const [converted] = read(original);
		const again = jsEventsToICalendar([{ ...converted!, title: "Renamed" }]);
		expect(again).toContain("X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC");
		expect(again).toContain("ACTION:AUDIO");
		expect(again).toContain("ATTACH;VALUE=URI:Chord");
		expect(again).toContain("BEGIN:X-THING\r\nX-INNER:1\r\nEND:X-THING");
		expect(again).not.toContain("ACTION:DISPLAY");
		expect(read(again)[0]).toEqual({ ...converted!, title: "Renamed" });
	});

	test("never lets a value add lines or components of its own", () => {
		const hostile: JsObject = {
			...base,
			uid: "one\r\nATTENDEE:mailto:evil@example.com",
			title: "Title\r\nBEGIN:VEVENT",
			color: "red\nX-INJECTED:1",
			participants: { a: { "@type": "Participant", calendarAddress: "mailto:a@example.com\r\nX-INJECTED:2", name: 'A"\r\nX-INJECTED:3' } },
			iCalendar: {
				name: "vevent",
				properties: [
					["begin", {}, "unknown", "VEVENT"],
					["x-fine", { "x-p": "a\r\nX-INJECTED:4" }, "unknown", "b\r\nX-INJECTED:5"],
					["dtstart", {}, "unknown", "20200101T000000Z"],
					["x bad name", {}, "unknown", "1"],
				],
				components: [
					["vevent", [["uid", {}, "unknown", "two"]], []],
					["x-ok", [["end", {}, "unknown", "VCALENDAR"]], []],
				],
			},
		};
		const ical = jsEventsToICalendar([hostile]);
		const lines = ical.replace(/\r\n /gu, "").split("\r\n");
		expect(lines.filter((entry) => entry === "BEGIN:VEVENT")).toHaveLength(1);
		expect(lines.filter((entry) => entry.startsWith("DTSTART;TZID"))).toHaveLength(1);
		expect(ical).not.toContain("20200101T000000Z");
		expect(lines.some((entry) => entry.startsWith("X-INJECTED"))).toBe(false);
		expect(lines.some((entry) => entry.startsWith("ATTENDEE:mailto:evil"))).toBe(false);
		expect(lines.filter((entry) => entry.startsWith("END:VCALENDAR"))).toHaveLength(1);
		expect(read(ical)).toHaveLength(1);
	});
});

describe("occurrences", () => {
	const series: JsObject = {
		...base,
		duration: "PT1H",
		recurrenceRule: { "@type": "RecurrenceRule", frequency: "daily", count: 5 },
		recurrenceOverrides: {
			"2027-03-23T09:00:00": { excluded: true },
			"2027-03-24T09:00:00": { start: "2027-03-24T12:00:00", title: "Late" },
			"2027-03-30T09:00:00": {},
		},
	};
	const window = (from: string, to: string) => jsEventOccurrences(series, Date.parse(from), Date.parse(to), "Etc/UTC")!;

	test("expands a rule with its changes", () => {
		const found = window("2027-03-01T00:00:00Z", "2027-04-30T00:00:00Z");
		expect(found.map((item) => [item.recurrenceId, new Date(item.start).toISOString()])).toEqual([
			["2027-03-22T09:00:00", "2027-03-22T08:00:00.000Z"],
			["2027-03-24T09:00:00", "2027-03-24T11:00:00.000Z"],
			["2027-03-25T09:00:00", "2027-03-25T08:00:00.000Z"],
			["2027-03-26T09:00:00", "2027-03-26T08:00:00.000Z"],
			["2027-03-30T09:00:00", "2027-03-30T07:00:00.000Z"],
		]);
		expect(found[1]!.instance.title).toBe("Late");
		expect(found[1]!.end - found[1]!.start).toBe(3_600_000);
	});

	test("only returns what overlaps the window", () => {
		expect(window("2027-03-25T08:30:00Z", "2027-03-26T07:00:00Z").map((item) => item.recurrenceId)).toEqual(["2027-03-25T09:00:00"]);
	});

	test("finds one occurrence by its id", () => {
		expect(jsEventInstance(series, "2027-03-24T09:00:00")).toMatchObject({ start: "2027-03-24T12:00:00", title: "Late" });
		expect(jsEventInstance(series, "2027-03-25T09:00:00")).toMatchObject({ start: "2027-03-25T09:00:00" });
		expect(jsEventInstance(series, "2027-03-23T09:00:00")).toBeNull();
		expect(jsEventInstance(series, "2027-03-27T09:00:00")).toBeNull();
		expect(jsEventInstance(series, "2027-03-25T10:00:00")).toBeNull();
	});

	test("says when a rule cannot be calculated", () => {
		const hourly = { ...base, recurrenceRule: { "@type": "RecurrenceRule", frequency: "hourly" } };
		expect(jsEventOccurrences(hourly, 0, Date.parse("2028-01-01T00:00:00Z"), "Etc/UTC")).toBeNull();
	});

	test("places floating events in the zone that was asked for", () => {
		const floating = { ...base, timeZone: undefined as never, duration: "PT1H" };
		expect(jsEventSpan(floating, "America/New_York")).toEqual({ start: Date.parse("2027-03-22T13:00:00Z"), end: Date.parse("2027-03-22T14:00:00Z") });
	});
});

describe("checking events", () => {
	test("accepts a full event and unknown properties", () => {
		expect(
			invalidJsEventProperties({ ...base, "example.com:x": 1, duration: "P1DT2H", alerts: { a: { trigger: { "@type": "OffsetTrigger", offset: "-PT5M" } } } }),
		).toEqual([]);
	});

	test("names the properties that are wrong", () => {
		const invalid = invalidJsEventProperties({
			"@type": "Task",
			start: "2027-02-30T09:00:00",
			timeZone: "Mars/Olympus",
			duration: "1h",
			sequence: -1,
			priority: 12,
			keywords: { a: false },
			recurrenceRule: { frequency: "daily", count: 2, until: "2027-03-01T00:00:00" },
			mainLocationId: "missing",
			alerts: { a: { trigger: { "@type": "OffsetTrigger", offset: "soon" } } },
			participants: { "bad id!": {} },
		});
		expect(invalid.sort()).toEqual(
			["@type", "alerts", "duration", "keywords", "mainLocationId", "participants", "priority", "recurrenceRule", "sequence", "start", "timeZone"].sort(),
		);
	});

	test("checks changed occurrences", () => {
		const ok = { ...base, recurrenceOverrides: { "2027-03-23T09:00:00": { title: "x" }, "2027-03-24T09:00:00": { excluded: true } } };
		expect(invalidJsEventProperties(ok)).toEqual([]);
		for (const patch of [{ uid: "other" }, { "recurrenceRule/count": 2 }, { excluded: true, title: "x" }, { duration: "nope" }, { "locations/a/name": "x" }]) {
			expect(invalidJsEventProperties({ ...base, recurrenceOverrides: { "2027-03-23T09:00:00": patch } })).toEqual(["recurrenceOverrides"]);
		}
		expect(invalidJsEventProperties({ ...base, recurrenceOverrides: { "not a date": {} } })).toEqual(["recurrenceOverrides"]);
	});

	test("works out when an alert is due", () => {
		const start = Date.UTC(2027, 2, 22, 9);
		const end = start + 3600_000;
		const at = (trigger: Record<string, unknown>) => jsAlertTime({ trigger }, start, end);
		expect(at({ "@type": "OffsetTrigger", offset: "-PT15M" })).toBe(start - 900_000);
		expect(at({ "@type": "OffsetTrigger", offset: "P1D" })).toBe(start + 86_400_000);
		expect(at({ "@type": "OffsetTrigger", offset: "-PT5M", relativeTo: "end" })).toBe(end - 300_000);
		expect(at({ "@type": "AbsoluteTrigger", when: "2027-03-20T08:00:00Z" })).toBe(Date.UTC(2027, 2, 20, 8));
		expect(at({ "@type": "OffsetTrigger", offset: "soon" })).toBeNull();
		expect(at({ "@type": "UnknownTrigger" })).toBeNull();
		expect(jsAlertTime({}, start, end)).toBeNull();
	});
});
