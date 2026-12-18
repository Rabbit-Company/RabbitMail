import { describe, expect, test } from "bun:test";
import {
	calendarOccurrences,
	calendarRule,
	changeCalendarOccurrence,
	createCalendarData,
	parseCalendarEvent,
	removeCalendarOccurrence,
	updateCalendarData,
	type CalendarEvent,
} from "../src/index.ts";

const base: CalendarEvent = {
	uid: "series@example.org",
	summary: "Standup",
	start: "2027-03-22T08:00:00.000Z",
	end: "2027-03-22T08:30:00.000Z",
	allDay: false,
	location: "",
	description: "",
	status: "CONFIRMED",
	organizer: "",
};
const zone = "Europe/Ljubljana";
const event = (...lines: string[]) => ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:one", ...lines, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
const starts = (ical: string, from: string, to: string) => calendarOccurrences(ical, Date.parse(from), Date.parse(to)).map((item) => item.start);

describe("reading events", () => {
	test("accepts events without a title, with a duration and with an alarm", () => {
		const parsed = parseCalendarEvent(
			event("DTSTART:20270112T100000Z", "DURATION:PT1H30M", "BEGIN:VALARM", "UID:alarm", "DESCRIPTION:Reminder", "TRIGGER:-PT15M", "END:VALARM"),
		);
		expect(parsed).toMatchObject({ uid: "one", summary: "Untitled event", end: "2027-01-12T11:30:00.000Z", description: "" });
	});

	test("understands Windows, prefixed and custom time zones", () => {
		expect(parseCalendarEvent(event("DTSTART;TZID=W. Europe Standard Time:20270112T100000"))?.start).toBe("2027-01-12T09:00:00.000Z");
		expect(parseCalendarEvent(event("DTSTART;TZID=/example.org/2020/Europe/Berlin:20270712T100000"))?.start).toBe("2027-07-12T08:00:00.000Z");
		const custom = ["BEGIN:VTIMEZONE", "TZID:Office", "BEGIN:STANDARD", "TZOFFSETTO:+0300", "END:STANDARD", "END:VTIMEZONE"].join("\r\n");
		const ical = event('DTSTART;TZID="Office":20270112T100000').replace("BEGIN:VEVENT", `${custom}\r\nBEGIN:VEVENT`);
		expect(parseCalendarEvent(ical)?.start).toBe("2027-01-12T07:00:00.000Z");
	});

	test("keeps quoted colons out of values", () => {
		expect(parseCalendarEvent(event("DTSTART:20270112T100000Z", 'SUMMARY;ALTREP="https://example.org/a":Review'))?.summary).toBe("Review");
	});

	test("folds long lines without breaking characters", () => {
		const summary = "Načrtovanje 🐇 ".repeat(20).trim();
		const ical = createCalendarData({ ...base, summary });
		expect(ical.split("\r\n").every((line) => new TextEncoder().encode(line).length <= 75)).toBe(true);
		expect(parseCalendarEvent(ical)?.summary).toBe(summary);
	});
});

describe("repeating events", () => {
	test("keeps the local time across a daylight saving change", () => {
		const ical = createCalendarData(base, { rule: "FREQ=WEEKLY", timeZone: zone });
		expect(ical).toContain("BEGIN:VTIMEZONE");
		expect(ical).toContain("RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU");
		expect(starts(ical, "2027-03-20", "2027-04-06")).toEqual(["2027-03-22T08:00:00.000Z", "2027-03-29T07:00:00.000Z", "2027-04-05T07:00:00.000Z"]);
	});

	test("follows common rules", () => {
		const timed = (rule: string) => event("DTSTART:20270105T100000Z", `RRULE:${rule}`);
		const days = (rule: string, to = "2028-01-01") => starts(timed(rule), "2027-01-01", to).map((item) => item.slice(5, 10));
		expect(days("FREQ=DAILY;COUNT=3")).toEqual(["01-05", "01-06", "01-07"]);
		expect(days("FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20270114T235959Z")).toEqual(["01-05", "01-07", "01-12", "01-14"]);
		expect(days("FREQ=WEEKLY;INTERVAL=2;COUNT=3")).toEqual(["01-05", "01-19", "02-02"]);
		expect(days("FREQ=MONTHLY;BYDAY=1TU;COUNT=3")).toEqual(["01-05", "02-02", "03-02"]);
		expect(days("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3")).toEqual(["01-05", "01-29", "02-26"]);
		expect(days("FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3")).toEqual(["01-05", "01-31", "02-28"]);
		expect(starts(timed("FREQ=YEARLY"), "2030-01-01", "2031-01-01")).toEqual(["2030-01-05T10:00:00.000Z"]);
	});

	test("skips months without the day and unsupported rules", () => {
		expect(starts(event("DTSTART;VALUE=DATE:20270131", "RRULE:FREQ=MONTHLY"), "2027-01-01", "2027-06-01")).toEqual(["2027-01-31", "2027-03-31", "2027-05-31"]);
		expect(starts(event("DTSTART:20270105T100000Z", "RRULE:FREQ=YEARLY;BYWEEKNO=20"), "2027-01-01", "2029-01-01")).toEqual(["2027-01-05T10:00:00.000Z"]);
	});

	test("reaches far dates of long series quickly", () => {
		const ical = event("DTSTART:19900101T100000Z", "RRULE:FREQ=DAILY");
		const started = performance.now();
		expect(starts(ical, "2090-01-01", "2090-01-03")).toEqual(["2090-01-01T10:00:00.000Z", "2090-01-02T10:00:00.000Z"]);
		expect(performance.now() - started).toBeLessThan(200);
	});

	test("removes and moves single occurrences", () => {
		const series = createCalendarData(base, { rule: "FREQ=DAILY;COUNT=4", timeZone: zone });
		const removed = removeCalendarOccurrence(series, "2027-03-23T08:00:00.000Z");
		expect(starts(removed, "2027-03-01", "2027-04-01").map((item) => item.slice(8, 10))).toEqual(["22", "24", "25"]);
		const moved = changeCalendarOccurrence(removed, "2027-03-24T08:00:00.000Z", {
			...base,
			summary: "Late standup",
			start: "2027-03-24T12:00:00.000Z",
			end: "2027-03-24T12:30:00.000Z",
		});
		const items = calendarOccurrences(moved, Date.parse("2027-03-01"), Date.parse("2027-04-01"));
		expect(items.map((item) => [item.start, item.summary])).toEqual([
			["2027-03-22T08:00:00.000Z", "Standup"],
			["2027-03-24T12:00:00.000Z", "Late standup"],
			["2027-03-25T08:00:00.000Z", "Standup"],
		]);
		expect(items[1]?.recurrenceId).toBe("2027-03-24T08:00:00.000Z");
		expect(parseCalendarEvent(moved)?.summary).toBe("Standup");
		expect(starts(removeCalendarOccurrence(moved, "2027-03-24T08:00:00.000Z"), "2027-03-01", "2027-04-01")).toHaveLength(2);
	});

	test("keeps exceptions when only the text changes and resets them when the series moves", () => {
		const series = removeCalendarOccurrence(createCalendarData(base, { rule: "FREQ=DAILY;COUNT=3", timeZone: zone }), "2027-03-23T08:00:00.000Z");
		const renamed = updateCalendarData(series, { ...base, summary: "Daily" });
		expect(starts(renamed, "2027-03-01", "2027-04-01")).toHaveLength(2);
		const moved = updateCalendarData(series, { ...base, start: "2027-03-22T09:00:00.000Z", end: "2027-03-22T09:30:00.000Z" });
		expect(starts(moved, "2027-03-01", "2027-04-01")).toHaveLength(3);
		expect(calendarRule(updateCalendarData(series, base, { rule: null, timeZone: zone }))).toBeNull();
	});

	test("keeps alarms while editing", () => {
		const alarm = event("DTSTART:20270112T100000Z", "SUMMARY:Call", "BEGIN:VALARM", "DESCRIPTION:Reminder", "TRIGGER:-PT15M", "END:VALARM");
		const updated = updateCalendarData(alarm, { ...base, uid: "one", description: "Notes" });
		expect(updated).toContain("DESCRIPTION:Reminder");
		expect(parseCalendarEvent(updated)?.description).toBe("Notes");
	});
});
