export interface CalendarProperty {
	name: string;
	value: string;
	parameters: Map<string, string>;
}

export type CalendarZone = { kind: "utc" } | { kind: "floating" } | { kind: "named"; id: string } | { kind: "offset"; minutes: number };

export interface CalendarMoment {
	wall: number;
	allDay: boolean;
	zone: CalendarZone;
}

export const DAY_MS = 86_400_000;

const WINDOWS_ZONES: Record<string, string> = {
	"aus eastern standard time": "Australia/Sydney",
	"alaskan standard time": "America/Anchorage",
	"arabian standard time": "Asia/Dubai",
	"atlantic standard time": "America/Halifax",
	"belarus standard time": "Europe/Minsk",
	"canada central standard time": "America/Regina",
	"central america standard time": "America/Guatemala",
	"central asia standard time": "Asia/Almaty",
	"central europe standard time": "Europe/Budapest",
	"central european standard time": "Europe/Warsaw",
	"central standard time": "America/Chicago",
	"central standard time (mexico)": "America/Mexico_City",
	"china standard time": "Asia/Shanghai",
	"e. europe standard time": "Europe/Chisinau",
	"e. south america standard time": "America/Sao_Paulo",
	"eastern standard time": "America/New_York",
	"egypt standard time": "Africa/Cairo",
	"fle standard time": "Europe/Kiev",
	"gmt standard time": "Europe/London",
	"gtb standard time": "Europe/Bucharest",
	"greenwich standard time": "Atlantic/Reykjavik",
	"hawaiian standard time": "Pacific/Honolulu",
	"india standard time": "Asia/Kolkata",
	"israel standard time": "Asia/Jerusalem",
	"korea standard time": "Asia/Seoul",
	"mountain standard time": "America/Denver",
	"new zealand standard time": "Pacific/Auckland",
	"pacific standard time": "America/Los_Angeles",
	"romance standard time": "Europe/Paris",
	"russian standard time": "Europe/Moscow",
	"se asia standard time": "Asia/Bangkok",
	"singapore standard time": "Asia/Singapore",
	"south africa standard time": "Africa/Johannesburg",
	"tokyo standard time": "Asia/Tokyo",
	"turkey standard time": "Europe/Istanbul",
	"us eastern standard time": "America/Indianapolis",
	"us mountain standard time": "America/Phoenix",
	"w. australia standard time": "Australia/Perth",
	"w. europe standard time": "Europe/Berlin",
	utc: "UTC",
};

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatter(zone: string): Intl.DateTimeFormat | null {
	const known = formatters.get(zone);
	if (known !== undefined) return known;
	let created: Intl.DateTimeFormat | null = null;
	try {
		created = new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		});
	} catch {
		created = null;
	}
	if (formatters.size > 500) formatters.clear();
	formatters.set(zone, created);
	return created;
}

export function wallTime(instant: number, zone: string): number {
	const parts: Record<string, number> = {};
	for (const part of formatter(zone)!.formatToParts(new Date(instant))) {
		if (part.type !== "literal") parts[part.type] = Number(part.value);
	}
	return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
}

function zonedInstant(wall: number, zone: string): number {
	const first = wall - (wallTime(wall, zone) - wall);
	return first + (wall - wallTime(first, zone));
}

export function isTimeZone(zone: string): boolean {
	return zone.length <= 100 && formatter(zone) !== null;
}

function offsetMinutes(value: string): number | null {
	const match = /^([+-])(\d{2})(\d{2})/u.exec(value);
	return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : null;
}

export function resolveZone(id: string, lines: string[]): CalendarZone {
	if (isTimeZone(id)) return { kind: "named", id };
	const windows = WINDOWS_ZONES[id.toLowerCase()];
	if (windows) return { kind: "named", id: windows };
	const suffix = /([A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)$/u.exec(id)?.[1];
	if (suffix) {
		const candidate = suffix.split("/").slice(-3);
		for (const name of [candidate.join("/"), candidate.slice(-2).join("/")]) {
			if (isTimeZone(name)) return { kind: "named", id: name };
		}
	}
	const start = lines.findIndex((line) => line.toUpperCase().startsWith("TZID") && line.endsWith(`:${id}`));
	if (start >= 0) {
		const standard = lines.findIndex((line, index) => index > start && line.toUpperCase() === "BEGIN:STANDARD");
		const offset = lines.find((line, index) => index > standard && standard >= 0 && /^TZOFFSETTO:/iu.test(line));
		const minutes = offset ? offsetMinutes(offset.slice(11)) : null;
		if (minutes !== null) return { kind: "offset", minutes };
	}
	return { kind: "floating" };
}

export function readProperty(line: string): CalendarProperty | null {
	let quoted = false;
	let colon = -1;
	const breaks: number[] = [];
	for (let index = 0; index < line.length; index += 1) {
		const character = line[index];
		if (character === '"') quoted = !quoted;
		else if (!quoted && character === ";") breaks.push(index);
		else if (!quoted && character === ":") {
			colon = index;
			break;
		}
	}
	if (colon < 0) return null;
	const parameters = new Map<string, string>();
	breaks.forEach((start, index) => {
		const part = line.slice(start + 1, breaks[index + 1] ?? colon);
		const equals = part.indexOf("=");
		if (equals > 0) parameters.set(part.slice(0, equals).toUpperCase(), part.slice(equals + 1).replace(/^"|"$/gu, ""));
	});
	return { name: line.slice(0, breaks[0] ?? colon).toUpperCase(), value: line.slice(colon + 1), parameters };
}

export function readMoment(value: string, parameters: Map<string, string>, lines: string[]): CalendarMoment | null {
	const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/u.exec(value.trim());
	if (!match) return null;
	const [year, month, day, hour, minute, second] = [match[1], match[2], match[3], match[4] ?? 0, match[5] ?? 0, match[6] ?? 0].map(Number) as [
		number,
		number,
		number,
		number,
		number,
		number,
	];
	const wall = Date.UTC(year, month - 1, day, hour, minute, Math.min(second, 59));
	const check = new Date(wall);
	if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day || hour > 23 || minute > 59) return null;
	if (match[4] === undefined) return { wall, allDay: true, zone: { kind: "floating" } };
	if (parameters.get("VALUE")?.toUpperCase() === "DATE") return null;
	if (match[7]) return { wall, allDay: false, zone: { kind: "utc" } };
	const zone = parameters.get("TZID");
	return { wall, allDay: false, zone: zone ? resolveZone(zone, lines) : { kind: "floating" } };
}

export function momentInstant(moment: CalendarMoment): number {
	if (moment.allDay || moment.zone.kind === "floating" || moment.zone.kind === "utc") return moment.wall;
	if (moment.zone.kind === "offset") return moment.wall - moment.zone.minutes * 60_000;
	return zonedInstant(moment.wall, moment.zone.id);
}

export function momentText(moment: CalendarMoment): string {
	const iso = new Date(momentInstant(moment)).toISOString();
	if (moment.allDay) return iso.slice(0, 10);
	return moment.zone.kind === "floating" ? iso.slice(0, 19) : iso;
}

export function compactTime(value: number): string {
	return new Date(value)
		.toISOString()
		.replace(/[-:]/gu, "")
		.replace(/\.\d{3}Z$/u, "");
}

export function writeMoment(name: string, moment: CalendarMoment): string {
	if (moment.allDay) return `${name};VALUE=DATE:${compactTime(moment.wall).slice(0, 8)}`;
	if (moment.zone.kind === "floating") return `${name}:${compactTime(moment.wall)}`;
	if (moment.zone.kind === "named") return `${name};TZID=${moment.zone.id}:${compactTime(moment.wall)}`;
	return `${name}:${compactTime(momentInstant(moment))}Z`;
}

export function readDuration(value: string): { days: number; milliseconds: number } | null {
	const match = /^([+-]?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/iu.exec(value.trim());
	if (!match || match[1] === "-") return null;
	return {
		days: Number(match[2] ?? 0) * 7 + Number(match[3] ?? 0),
		milliseconds: (Number(match[4] ?? 0) * 3600 + Number(match[5] ?? 0) * 60 + Number(match[6] ?? 0)) * 1000,
	};
}

function writeOffset(minutes: number): string {
	const size = Math.abs(minutes);
	return `${minutes < 0 ? "-" : "+"}${String(Math.floor(size / 60)).padStart(2, "0")}${String(size % 60).padStart(2, "0")}`;
}

export function timeZoneLines(zone: string, year: number): string[] {
	const offsetAt = (instant: number) => Math.round((wallTime(instant, zone) - instant) / 60_000);
	const transitions: Array<{ instant: number; before: number; after: number }> = [];
	const first = Date.UTC(year, 0, 1);
	for (let day = first; day < Date.UTC(year + 1, 0, 1); day += DAY_MS) {
		const before = offsetAt(day);
		const after = offsetAt(day + DAY_MS);
		if (before === after) continue;
		let low = day;
		let high = day + DAY_MS;
		while (high - low > 60_000) {
			const middle = Math.floor((low + high) / 120_000) * 60_000;
			if (offsetAt(middle) === before) low = middle;
			else high = middle;
		}
		transitions.push({ instant: high, before, after });
	}
	const block = (kind: string, start: number, from: number, to: number, rule: string | null) => [
		`BEGIN:${kind}`,
		`DTSTART:${compactTime(start)}`,
		`TZOFFSETFROM:${writeOffset(from)}`,
		`TZOFFSETTO:${writeOffset(to)}`,
		...(rule ? [`RRULE:${rule}`] : []),
		`END:${kind}`,
	];
	const body =
		transitions.length === 2
			? transitions.flatMap(({ instant, before, after }) => {
					const wall = new Date(instant + before * 60_000);
					const lastDay = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth() + 1, 0)).getUTCDate();
					const order = wall.getUTCDate() + 7 > lastDay ? -1 : Math.ceil(wall.getUTCDate() / 7);
					const rule = `FREQ=YEARLY;BYMONTH=${wall.getUTCMonth() + 1};BYDAY=${order}${["SU", "MO", "TU", "WE", "TH", "FR", "SA"][wall.getUTCDay()]}`;
					return block(after > before ? "DAYLIGHT" : "STANDARD", wall.valueOf(), before, after, rule);
				})
			: block("STANDARD", first, offsetAt(first), offsetAt(first), null);
	return ["BEGIN:VTIMEZONE", `TZID:${zone}`, ...body, "END:VTIMEZONE"];
}
