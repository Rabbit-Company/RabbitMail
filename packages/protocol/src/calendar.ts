import { readRule, ruleWalls } from "./calendar-rule.ts";
import {
	compactTime,
	DAY_MS,
	isTimeZone,
	momentInstant,
	momentText,
	readDuration,
	readMoment,
	readProperty,
	timeZoneLines,
	wallTime,
	writeMoment,
	type CalendarMoment,
	type CalendarProperty,
} from "./calendar-time.ts";

export interface CalendarEvent {
	uid: string;
	summary: string;
	start: string;
	end: string;
	allDay: boolean;
	location: string;
	description: string;
	status: string;
	organizer: string;
}

export interface CalendarOccurrence extends CalendarEvent {
	recurrenceId: string;
	recurring: boolean;
}

export interface CalendarRepeat {
	rule: string | null;
	timeZone: string;
}

interface EventBlock {
	begin: number;
	end: number;
	properties: CalendarProperty[];
}

interface ParsedEvent {
	event: CalendarEvent;
	start: CalendarMoment;
	end: CalendarMoment;
	span: number;
}

const MAX_ICAL_BYTES = 1024 * 1024;
const MAX_OCCURRENCES = 1000;
const encoder = new TextEncoder();

export function unfold(value: string): string[] {
	return value.replace(/\r?\n[ \t]/gu, "").split(/\r\n|\n|\r/gu);
}

export function fold(lines: string[]): string {
	const folded = lines.filter(Boolean).flatMap((line) => {
		if (encoder.encode(line).length <= 75) return [line];
		const parts: string[] = [];
		let current = "";
		let size = 0;
		for (const character of line) {
			const bytes = encoder.encode(character).length;
			if (size + bytes > 74) {
				parts.push(current);
				current = "";
				size = 0;
			}
			current += character;
			size += bytes;
		}
		parts.push(current);
		return parts.map((part, index) => (index === 0 ? part : ` ${part}`));
	});
	return `${folded.join("\r\n")}\r\n`;
}

export function unescapeText(value: string): string {
	return value.replace(/\\([nN,;\\])/gu, (_, character: string) => (character.toLowerCase() === "n" ? "\n" : character));
}

export function escapeText(value: string): string {
	return value
		.replace(/\\/gu, "\\\\")
		.replace(/\r\n|\r|\n/gu, "\\n")
		.replace(/,/gu, "\\,")
		.replace(/;/gu, "\\;");
}

function eventBlocks(lines: string[]): EventBlock[] {
	const blocks: EventBlock[] = [];
	let current: EventBlock | null = null;
	let depth = 0;
	lines.forEach((line, index) => {
		const upper = line.trim().toUpperCase();
		if (!current) {
			if (upper === "BEGIN:VEVENT") {
				current = { begin: index, end: -1, properties: [] };
				depth = 0;
			}
			return;
		}
		if (upper === "END:VEVENT" && depth === 0) {
			current.end = index;
			blocks.push(current);
			current = null;
		} else if (upper.startsWith("BEGIN:")) depth += 1;
		else if (upper.startsWith("END:")) depth -= 1;
		else if (depth === 0) {
			const property = readProperty(line);
			if (property) current.properties.push(property);
		}
	});
	return blocks;
}

function find(block: EventBlock, name: string): CalendarProperty | undefined {
	return block.properties.find((property) => property.name === name);
}

function masterBlock(blocks: EventBlock[]): EventBlock | undefined {
	return blocks.find((block) => !find(block, "RECURRENCE-ID")) ?? blocks[0];
}

function readEvent(block: EventBlock, lines: string[]): ParsedEvent | null {
	const uid = find(block, "UID")?.value.trim() ?? "";
	const startProperty = find(block, "DTSTART");
	const start = startProperty && readMoment(startProperty.value, startProperty.parameters, lines);
	if (!uid || uid.length > 255 || !start) return null;
	const endProperty = find(block, "DTEND");
	const duration = readDuration(find(block, "DURATION")?.value ?? "");
	let end = endProperty ? readMoment(endProperty.value, endProperty.parameters, lines) : null;
	if (!end || end.allDay !== start.allDay) {
		const length = duration ? duration.days * DAY_MS + duration.milliseconds : 0;
		end = { ...start, wall: start.wall + length };
	}
	if (start.allDay) end = { ...end, wall: Math.max(start.wall + DAY_MS, Math.floor(end.wall / DAY_MS) * DAY_MS) };
	else if (momentInstant(end) < momentInstant(start)) end = start;
	return {
		event: {
			uid,
			summary:
				unescapeText(find(block, "SUMMARY")?.value ?? "")
					.trim()
					.slice(0, 500) || "Untitled event",
			start: momentText(start),
			end: momentText(end),
			allDay: start.allDay,
			location: unescapeText(find(block, "LOCATION")?.value ?? "").slice(0, 500),
			description: unescapeText(find(block, "DESCRIPTION")?.value ?? "").slice(0, 10_000),
			status: (find(block, "STATUS")?.value ?? "CONFIRMED").trim().toUpperCase(),
			organizer: find(block, "ORGANIZER")?.value ?? "",
		},
		start,
		end,
		span: momentInstant(end) - momentInstant(start),
	};
}

function readCalendar(ical: string): { lines: string[]; blocks: EventBlock[]; master: EventBlock; parsed: ParsedEvent } | null {
	if (encoder.encode(ical).length > MAX_ICAL_BYTES || !/BEGIN:VCALENDAR\b/iu.test(ical)) return null;
	const lines = unfold(ical);
	const blocks = eventBlocks(lines);
	const master = masterBlock(blocks);
	const parsed = master && readEvent(master, lines);
	return master && parsed ? { lines, blocks, master, parsed } : null;
}

export function parseCalendarEvent(ical: string): CalendarEvent | null {
	return readCalendar(ical)?.parsed.event ?? null;
}

export function calendarEventUids(ical: string): string[] {
	return eventBlocks(unfold(ical)).map((block) => find(block, "UID")?.value.trim() ?? "");
}

export function calendarRule(ical: string): string | null {
	const calendar = readCalendar(ical);
	return calendar ? (find(calendar.master, "RRULE")?.value.trim() ?? null) : null;
}

export function calendarRepeats(ical: string): boolean {
	const calendar = readCalendar(ical);
	return Boolean(calendar && (find(calendar.master, "RRULE") ?? find(calendar.master, "RDATE")));
}

export function calendarSequence(ical: string): number {
	const calendar = readCalendar(ical);
	const value = Number(calendar ? (find(calendar.master, "SEQUENCE")?.value ?? 0) : 0);
	return Number.isInteger(value) && value > 0 ? value : 0;
}

export function calendarOccurrences(ical: string, from: number, to: number): CalendarOccurrence[] {
	const calendar = readCalendar(ical);
	if (!calendar) return [];
	const { lines, blocks, master, parsed } = calendar;
	const { event, start, span } = parsed;
	const ruleProperty = find(master, "RRULE");
	const recurring = Boolean(ruleProperty ?? find(master, "RDATE"));
	const inRange = (first: number, last: number) => first < to && (last > from || (last === first && first >= from));
	const replaced = new Map<number, CalendarOccurrence | null>();

	for (const block of blocks) {
		const property = find(block, "RECURRENCE-ID");
		const original = property && readMoment(property.value, property.parameters, lines);
		const changed = original && block !== master && readEvent(block, lines);
		if (!original || !changed || changed.event.uid !== event.uid) continue;
		replaced.set(
			momentInstant(original),
			changed.event.status === "CANCELLED" ? null : { ...changed.event, recurring: true, recurrenceId: momentText(original) },
		);
	}

	const walls = new Set<number>([start.wall]);
	const rule = ruleProperty ? readRule(ruleProperty.value) : null;
	if (rule) {
		for (const wall of ruleWalls(rule, start, from - span - 2 * DAY_MS, to + 2 * DAY_MS)) walls.add(wall);
	}

	const listed = (name: string) =>
		master.properties
			.filter((property) => property.name === name)
			.flatMap((property) =>
				property.value.split(",").flatMap((value) => {
					const moment = readMoment(value.split("/", 1)[0] ?? "", property.parameters, lines);
					return moment ? [moment] : [];
				}),
			);
	const excluded = listed("EXDATE");
	const excludedInstants = new Set(excluded.filter((moment) => moment.allDay === start.allDay).map(momentInstant));
	const excludedDays = new Set(start.allDay ? [] : excluded.filter((moment) => moment.allDay).map((moment) => moment.wall));
	const candidates = [...[...walls].map((wall): CalendarMoment => ({ ...start, wall })), ...listed("RDATE").filter((moment) => moment.allDay === start.allDay)];
	const found = new Map<number, CalendarOccurrence>();

	for (const moment of candidates) {
		const instant = momentInstant(moment);
		if (excludedInstants.has(instant) || excludedDays.has(Math.floor(moment.wall / DAY_MS) * DAY_MS) || replaced.has(instant)) continue;
		const wallSpan = parsed.end.wall - start.wall;
		const sameZone = JSON.stringify(parsed.end.zone) === JSON.stringify(start.zone);
		const end: CalendarMoment = sameZone ? { ...moment, wall: moment.wall + wallSpan } : { wall: instant + span, allDay: false, zone: { kind: "utc" } };
		if (!inRange(instant, momentInstant(end))) continue;
		const text = momentText(moment);
		found.set(instant, { ...event, start: text, end: momentText(end), recurring, recurrenceId: text });
	}

	for (const [instant, occurrence] of replaced) {
		if (!occurrence) continue;
		const utc = (value: string) => Date.parse(/(?:Z|^\d{4}-\d{2}-\d{2})$/u.test(value) ? value : `${value}Z`);
		if (inRange(utc(occurrence.start), utc(occurrence.end))) found.set(instant, occurrence);
	}

	return [...found.values()].sort((left, right) => left.start.localeCompare(right.start)).slice(0, MAX_OCCURRENCES);
}

function eventMoment(value: string, allDay: boolean, timeZone: string | null): CalendarMoment {
	if (allDay) return { wall: Date.parse(`${value.slice(0, 10)}T00:00:00Z`), allDay: true, zone: { kind: "floating" } };
	const instant = new Date(value).valueOf();
	if (!Number.isFinite(instant)) throw new TypeError("Calendar event has an invalid date");
	return timeZone && timeZone !== "UTC"
		? { wall: wallTime(instant, timeZone), allDay: false, zone: { kind: "named", id: timeZone } }
		: { wall: instant, allDay: false, zone: { kind: "utc" } };
}

function detailLines(event: CalendarEvent, timeZone: string | null): string[] {
	return [
		`DTSTAMP:${compactTime(Date.now())}Z`,
		writeMoment("DTSTART", eventMoment(event.start, event.allDay, timeZone)),
		writeMoment("DTEND", eventMoment(event.end, event.allDay, timeZone)),
		`SUMMARY:${escapeText(event.summary)}`,
		...(event.location ? [`LOCATION:${escapeText(event.location)}`] : []),
		...(event.description ? [`DESCRIPTION:${escapeText(event.description)}`] : []),
	];
}

function checkedZone(event: CalendarEvent, repeat: CalendarRepeat | undefined): string | null {
	if (repeat?.rule && (/[\r\n]/u.test(repeat.rule) || !repeat.rule.toUpperCase().startsWith("FREQ="))) throw new TypeError("Repeat rule is invalid");
	return repeat?.rule && !event.allDay && isTimeZone(repeat.timeZone) ? repeat.timeZone : null;
}

function zoneLines(lines: string[], zone: string | null, start: string): string[] {
	if (!zone || zone === "UTC" || lines.some((line) => line.toUpperCase().startsWith("TZID") && line.endsWith(`:${zone}`))) return [];
	return timeZoneLines(zone, new Date(start).getUTCFullYear());
}

export function createCalendarData(event: CalendarEvent, repeat?: CalendarRepeat): string {
	const zone = checkedZone(event, repeat);
	return fold([
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//RabbitMail//Calendar//EN",
		...zoneLines([], zone, event.start),
		"BEGIN:VEVENT",
		`UID:${event.uid}`,
		...detailLines(event, zone),
		...(repeat?.rule ? [`RRULE:${repeat.rule}`] : []),
		"END:VEVENT",
		"END:VCALENDAR",
	]);
}

function keptLines(lines: string[], block: EventBlock, dropped: Set<string>): string[] {
	let depth = 0;
	return lines.slice(block.begin + 1, block.end).filter((line) => {
		const upper = line.trim().toUpperCase();
		if (upper.startsWith("BEGIN:")) {
			depth += 1;
			return true;
		}
		if (upper.startsWith("END:")) {
			depth -= 1;
			return true;
		}
		return depth > 0 || !dropped.has(readProperty(line)?.name ?? "");
	});
}

const REPLACED = ["DTSTART", "DTEND", "DURATION", "SUMMARY", "LOCATION", "DESCRIPTION", "DTSTAMP", "SEQUENCE"];

export function updateCalendarData(original: string, event: CalendarEvent, repeat?: CalendarRepeat): string {
	const calendar = readCalendar(original);
	if (!calendar || calendar.parsed.event.uid !== event.uid) throw new TypeError("Calendar event cannot be updated");
	const { lines, blocks, master, parsed } = calendar;
	const currentRule = find(master, "RRULE")?.value.trim() ?? null;
	const rule = repeat === undefined ? currentRule : repeat.rule;
	const kept = parsed.start.zone.kind === "named" && !event.allDay ? parsed.start.zone.id : null;
	const zone = checkedZone(event, { rule, timeZone: kept ?? repeat?.timeZone ?? "UTC" }) ?? kept;
	const moved = parsed.event.allDay !== event.allDay || Date.parse(parsed.event.start) !== Date.parse(event.start) || rule !== currentRule;
	const dropped = new Set([...REPLACED, "RRULE", ...(moved ? ["EXDATE", "RDATE"] : [])]);
	const removed = moved ? blocks.filter((block) => block !== master) : [];
	const updated: string[] = [];
	const addZone = zoneLines(lines, zone, event.start);
	const firstBlock = Math.min(...blocks.map((block) => block.begin));

	for (let index = 0; index < lines.length; index += 1) {
		if (index === firstBlock) updated.push(...addZone);
		const gone = removed.find((block) => index >= block.begin && index <= block.end);
		if (gone) {
			index = gone.end;
		} else if (index === master.begin) {
			updated.push(
				lines[index]!,
				...detailLines(event, zone),
				`SEQUENCE:${calendarSequence(original) + 1}`,
				...(rule ? [`RRULE:${rule}`] : []),
				...keptLines(lines, master, dropped),
				lines[master.end]!,
			);
			index = master.end;
		} else {
			updated.push(lines[index]!);
		}
	}

	const result = fold(updated);
	if (!parseCalendarEvent(result)) throw new TypeError("Calendar event cannot be updated");
	return result;
}

function occurrenceMoment(parsed: ParsedEvent, recurrenceId: string): CalendarMoment {
	const { start } = parsed;
	const text = start.zone.kind === "floating" && !start.allDay ? `${recurrenceId}Z` : start.allDay ? `${recurrenceId}T00:00:00Z` : recurrenceId;
	const instant = Date.parse(text);
	if (!Number.isFinite(instant)) throw new TypeError("Calendar occurrence is invalid");
	if (start.zone.kind === "named" && !start.allDay) return { ...start, wall: wallTime(instant, start.zone.id) };
	if (start.zone.kind === "offset" && !start.allDay) return { ...start, wall: instant + start.zone.minutes * 60_000 };
	return { ...start, wall: instant };
}

function withoutOccurrence(calendar: NonNullable<ReturnType<typeof readCalendar>>, instant: number): string[] {
	const gone = calendar.blocks.filter((block) => {
		const property = find(block, "RECURRENCE-ID");
		const moment = property && readMoment(property.value, property.parameters, calendar.lines);
		return block !== calendar.master && moment && momentInstant(moment) === instant;
	});
	return calendar.lines.map((line, index) => (gone.some((block) => index >= block.begin && index <= block.end) ? "" : line));
}

export function removeCalendarOccurrence(original: string, recurrenceId: string): string {
	const calendar = readCalendar(original);
	if (!calendar) throw new TypeError("Calendar event cannot be updated");
	const moment = occurrenceMoment(calendar.parsed, recurrenceId);
	const lines = withoutOccurrence(calendar, momentInstant(moment));
	lines.splice(calendar.master.begin + 1, 0, writeMoment("EXDATE", moment));
	return fold(lines);
}

export function changeCalendarOccurrence(original: string, recurrenceId: string, event: CalendarEvent): string {
	const calendar = readCalendar(original);
	if (!calendar || calendar.parsed.event.uid !== event.uid) throw new TypeError("Calendar event cannot be updated");
	const moment = occurrenceMoment(calendar.parsed, recurrenceId);
	const lines = withoutOccurrence(calendar, momentInstant(moment));
	const dropped = new Set([...REPLACED, "RRULE", "RDATE", "EXDATE", "RECURRENCE-ID", "UID"]);
	const zone = moment.zone.kind === "named" ? moment.zone.id : null;
	const block = [
		"BEGIN:VEVENT",
		`UID:${event.uid}`,
		writeMoment("RECURRENCE-ID", moment),
		...detailLines(event, zone),
		`SEQUENCE:${calendarSequence(original) + 1}`,
		...keptLines(calendar.lines, calendar.master, dropped),
		"END:VEVENT",
	];
	lines.splice(calendar.master.end + 1, 0, ...block);
	return fold(lines);
}

export function calendarObjectData(ical: string): string {
	if (!parseCalendarEvent(ical)) throw new TypeError("Calendar event is invalid");
	return fold(unfold(ical).filter((line) => !/^METHOD(?:;[^:]*)?:/iu.test(line)));
}
