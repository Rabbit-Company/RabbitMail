import { readRule, ruleWalls } from "./calendar-rule.ts";
import { compactTime, DAY_MS, isTimeZone, momentInstant, readMoment, timeZoneLines, wallTime, type CalendarMoment } from "./calendar-time.ts";
import { escapeText, fold, unescapeText, unfold } from "./calendar.ts";
import { caretDecode, caretEncode, isObject, patchJsContact, same, splitQuoted, type JsObject, type JsonValue } from "./jscontact.ts";

interface Prop {
	name: string;
	params: Map<string, string[]>;
	value: string;
}

interface Component {
	name: string;
	props: Prop[];
	components: Component[];
}

interface Placed {
	wall: number;
	zone: string | null;
	date: boolean;
}

interface Form {
	kind: "date" | "utc" | "zone" | "floating";
	zone: string | null;
}

interface Span {
	days: number;
	milliseconds: number;
}

interface Converted {
	event: JsObject;
	start: Placed;
	recurrence: CalendarMoment | null;
	excluded: CalendarMoment[];
	added: Array<{ moment: CalendarMoment; duration: string | null }>;
}

export interface JsOccurrence {
	recurrenceId: string | null;
	start: number;
	end: number;
	instance: JsObject;
}

const NAMESPACE = [0x7f, 0x1e, 0x19, 0x65, 0xae, 0x73, 0x44, 0x54, 0xb0, 0x88, 0x23, 0x2c, 0x90, 0x73, 0x0c, 0xe2];
const ID = /^[A-Za-z0-9_-]{1,255}$/u;
const NAME = /^[A-Za-z0-9-]{1,64}$/u;
const PLAIN = /^[A-Za-z0-9_.+@/-]*$/u;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/u;
const SPAN = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.\d+)?S)?)?$/u;
const FREQUENCIES = ["yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"];
const WEEKDAYS = ["mo", "tu", "we", "th", "fr", "sa", "su"];
const RULE_LISTS: Array<[string, string]> = [
	["BYMONTHDAY", "byMonthDay"],
	["BYYEARDAY", "byYearDay"],
	["BYWEEKNO", "byWeekNo"],
	["BYHOUR", "byHour"],
	["BYMINUTE", "byMinute"],
	["BYSECOND", "bySecond"],
	["BYSETPOS", "bySetPosition"],
];
const KINDS: Record<string, string> = { INDIVIDUAL: "individual", GROUP: "group", RESOURCE: "resource", ROOM: "location" };
const ROLES: Record<string, string> = { CHAIR: "chair", "REQ-PARTICIPANT": "required", "OPT-PARTICIPANT": "optional", "NON-PARTICIPANT": "informational" };
const PRIVACY: Record<string, string> = { PUBLIC: "public", PRIVATE: "private", CONFIDENTIAL: "secret" };
const STATUSES = ["confirmed", "cancelled", "tentative"];
const FLOATING: Form = { kind: "floating", zone: null };
const HANDLED = new Set([
	"BEGIN",
	"END",
	"UID",
	"SUMMARY",
	"DTSTART",
	"DTEND",
	"DURATION",
	"DTSTAMP",
	"LAST-MODIFIED",
	"CREATED",
	"SEQUENCE",
	"STATUS",
	"TRANSP",
	"CLASS",
	"PRIORITY",
	"COLOR",
	"CATEGORIES",
	"CONCEPT",
	"LOCATION",
	"GEO",
	"URL",
	"ATTACH",
	"RELATED-TO",
	"RRULE",
	"EXDATE",
	"RDATE",
	"RECURRENCE-ID",
	"ORGANIZER",
	"ATTENDEE",
	"CONFERENCE",
	"SHOW-WITHOUT-TIME",
	"JSPROP",
	"METHOD",
]);
const ALARM_HANDLED = new Set(["BEGIN", "END", "JSID", "ACKNOWLEDGED", "RELATED-TO", "JSPROP"]);
const FIXED_COMPONENTS = new Set(["VCALENDAR", "VEVENT", "VTODO", "VJOURNAL", "VFREEBUSY", "VTIMEZONE", "VALARM", "STANDARD", "DAYLIGHT"]);
const FORBIDDEN = new Set([
	"@type",
	"method",
	"organizerCalendarAddress",
	"privacy",
	"prodId",
	"recurrenceId",
	"recurrenceIdTimeZone",
	"sentBy",
	"uid",
	"version",
]);

function sha1(bytes: Uint8Array): Uint8Array {
	const padded = new Uint8Array(((bytes.length + 8) >> 6) * 64 + 64);
	padded.set(bytes);
	padded[bytes.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(padded.length - 8, Math.floor(bytes.length / 0x20000000));
	view.setUint32(padded.length - 4, (bytes.length << 3) >>> 0);
	const state: [number, number, number, number, number] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
	const words = new Uint32Array(80);
	for (let offset = 0; offset < padded.length; offset += 64) {
		for (let index = 0; index < 16; index += 1) words[index] = view.getUint32(offset + index * 4);
		for (let index = 16; index < 80; index += 1) {
			const mixed = words[index - 3]! ^ words[index - 8]! ^ words[index - 14]! ^ words[index - 16]!;
			words[index] = (mixed << 1) | (mixed >>> 31);
		}
		let [a, b, c, d, e] = state;
		for (let index = 0; index < 80; index += 1) {
			const [mix, constant] =
				index < 20
					? [(b & c) | (~b & d), 0x5a827999]
					: index < 40
						? [b ^ c ^ d, 0x6ed9eba1]
						: index < 60
							? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc]
							: [b ^ c ^ d, 0xca62c1d6];
			const next = (((a << 5) | (a >>> 27)) + mix! + e + constant! + words[index]!) | 0;
			e = d;
			d = c;
			c = (b << 30) | (b >>> 2);
			b = a;
			a = next;
		}
		state[0] = (state[0] + a) | 0;
		state[1] = (state[1] + b) | 0;
		state[2] = (state[2] + c) | 0;
		state[3] = (state[3] + d) | 0;
		state[4] = (state[4] + e) | 0;
	}
	const digest = new Uint8Array(20);
	const output = new DataView(digest.buffer);
	state.forEach((value, index) => output.setUint32(index * 4, value >>> 0));
	return digest;
}

export function jsCalendarId(value: string): string {
	const name = new TextEncoder().encode(value);
	const input = new Uint8Array(16 + name.length);
	input.set(NAMESPACE);
	input.set(name, 16);
	const hash = sha1(input).slice(0, 16);
	hash[6] = (hash[6]! & 0x0f) | 0x50;
	hash[8] = (hash[8]! & 0x3f) | 0x80;
	const hex = [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validId(value: string | undefined): value is string {
	return value !== undefined && ID.test(value) && value !== "__proto__";
}

function keyOf(given: string | undefined, raw: string): string {
	return validId(given) ? given : jsCalendarId(raw);
}

function clean(value: string): string {
	return value.replace(/[\u0000-\u0008\u000A-\u001F\u007F]/gu, "");
}

function paramText(value: string): string {
	const text = clean(value);
	return PLAIN.test(text) ? text : `"${caretEncode(text)}"`;
}

function line(name: string, params: Array<[string, string | string[] | undefined]>, value: string): string {
	const parts = [name];
	for (const [key, item] of params) {
		const values = (Array.isArray(item) ? item : item === undefined ? [] : [item]).filter((entry) => entry !== "");
		if (values.length > 0) parts.push(`${key}=${values.map(paramText).join(",")}`);
	}
	return `${parts.join(";")}:${clean(value)}`;
}

function readLine(text: string): Prop | null {
	let quoted = false;
	let colon = -1;
	for (let index = 0; index < text.length; index += 1) {
		const character = text[index];
		if (character === '"') quoted = !quoted;
		else if (character === ":" && !quoted) {
			colon = index;
			break;
		}
	}
	if (colon < 1) return null;
	const [name, ...parts] = splitQuoted(text.slice(0, colon), ";");
	const params = new Map<string, string[]>();
	for (const part of parts) {
		const equals = part.indexOf("=");
		if (equals < 1) continue;
		const key = part.slice(0, equals).trim().toUpperCase();
		const values = splitQuoted(part.slice(equals + 1), ",").map((value) =>
			caretDecode(value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value),
		);
		params.set(key, [...(params.get(key) ?? []), ...values]);
	}
	return { name: name!.trim().toUpperCase(), params, value: text.slice(colon + 1) };
}

function readComponents(lines: string[]): Component | null {
	const root: Component = { name: "", props: [], components: [] };
	const stack = [root];
	for (const text of lines) {
		const prop = text.trim() ? readLine(text) : null;
		if (!prop) continue;
		const top = stack[stack.length - 1]!;
		if (prop.name === "BEGIN") {
			if (stack.length > 8) return null;
			const child: Component = { name: prop.value.trim().toUpperCase(), props: [], components: [] };
			top.components.push(child);
			stack.push(child);
		} else if (prop.name === "END") {
			if (stack.length < 2 || top.name !== prop.value.trim().toUpperCase()) return null;
			stack.pop();
		} else top.props.push(prop);
	}
	return stack.length === 1 ? (root.components.find((component) => component.name === "VCALENDAR") ?? null) : null;
}

function localWall(value: JsonValue | undefined): number | null {
	const match = typeof value === "string" ? LOCAL.exec(value) : null;
	if (!match) return null;
	const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [number, number, number, number, number, number];
	const wall = Date.UTC(year, month - 1, day, hour, minute, second);
	const date = new Date(wall);
	const real = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
	return real && hour < 24 && minute < 60 && second < 60 ? wall : null;
}

function wallLocal(wall: number): string {
	return new Date(wall).toISOString().slice(0, 19);
}

function zoneId(value: JsonValue | undefined): string | null {
	return typeof value === "string" && isTimeZone(value) ? value : null;
}

function instantOf(wall: number, zone: string | null): number {
	return zone === null || zone === "Etc/UTC" ? wall : momentInstant({ wall, allDay: false, zone: { kind: "named", id: zone } });
}

function wallOf(instant: number, zone: string | null): number {
	return zone === null || zone === "Etc/UTC" ? instant : wallTime(instant, zone);
}

function readSpan(value: JsonValue | undefined): Span | null {
	const match = typeof value === "string" && value.length > 1 && !value.endsWith("T") ? SPAN.exec(value) : null;
	if (!match) return null;
	return {
		days: Number(match[1] ?? 0) * 7 + Number(match[2] ?? 0),
		milliseconds: (Number(match[3] ?? 0) * 3600 + Number(match[4] ?? 0) * 60 + Number(match[5] ?? 0)) * 1000,
	};
}

function writeSpan(days: number, milliseconds: number): string {
	const seconds = Math.round(milliseconds / 1000);
	const [hours, minutes, rest] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
	const time = `${hours ? `${hours}H` : ""}${minutes ? `${minutes}M` : ""}${rest ? `${rest}S` : ""}`;
	const text = `P${days ? `${days}D` : ""}${time ? `T${time}` : ""}`;
	return text === "P" ? "PT0S" : text;
}

function utcFrom(value: string): string | null {
	const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/u.exec(value.trim());
	return match ? `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z` : null;
}

function utcStamp(value: JsonValue | undefined): string | null {
	return typeof value === "string" && UTC.test(value) ? value.replace(/[-:]/gu, "") : null;
}

function text(value: JsonValue | undefined): string {
	return typeof value === "string" ? value : "";
}

function splitText(value: string): string[] {
	const parts: string[] = [];
	let current = "";
	for (let index = 0; index < value.length; index += 1) {
		const character = value[index]!;
		if (character === "\\" && index + 1 < value.length) {
			current += character + value[index + 1]!;
			index += 1;
		} else if (character === ",") {
			parts.push(current);
			current = "";
		} else current += character;
	}
	return [...parts, current].map(unescapeText).filter((part) => part !== "");
}

function jsonValue(value: string): JsonValue {
	try {
		return JSON.parse(unescapeText(value)) as JsonValue;
	} catch {
		return null;
	}
}

function mailbox(value: string): string {
	return value.replace(/^mailto:/iu, "").trim();
}

function legacy(prop: Prop): Map<string, string> {
	return new Map([...prop.params].map(([key, values]) => [key, values[0] ?? ""]));
}

function placed(moment: CalendarMoment): Placed {
	if (moment.allDay) return { wall: moment.wall, zone: null, date: true };
	if (moment.zone.kind === "named") return { wall: moment.wall, zone: moment.zone.id === "UTC" ? "Etc/UTC" : moment.zone.id, date: false };
	if (moment.zone.kind === "floating") return { wall: moment.wall, zone: null, date: false };
	return { wall: momentInstant(moment), zone: "Etc/UTC", date: false };
}

function formOf(event: JsObject): Form {
	const zone = zoneId(event.timeZone);
	const wall = localWall(event.start);
	const span = readSpan(event.duration);
	const whole = wall !== null && wallLocal(wall).endsWith("T00:00:00") && span !== null && span.milliseconds === 0 && span.days > 0;
	if (!zone && event.showWithoutTime === true && whole) return { kind: "date", zone: null };
	return zone ? zoneForm(zone) : FLOATING;
}

function zoneForm(zone: string): Form {
	return zone === "Etc/UTC" || zone === "UTC" ? { kind: "utc", zone: "Etc/UTC" } : { kind: "zone", zone };
}

function stamp(name: string, wall: number, form: Form): string {
	if (form.kind === "date") return `${name};VALUE=DATE:${compactTime(wall).slice(0, 8)}`;
	if (form.kind === "utc") return `${name}:${compactTime(wall)}Z`;
	if (form.kind === "zone") return `${name};TZID=${form.zone}:${compactTime(wall)}`;
	return `${name}:${compactTime(wall)}`;
}

function jcal(prop: Prop): JsonValue {
	const params: JsObject = {};
	let type = "unknown";
	for (const [name, values] of prop.params) {
		if (name === "VALUE") type = (values[0] ?? "unknown").toLowerCase();
		else params[name.toLowerCase()] = values.length === 1 ? values[0]! : values;
	}
	return [prop.name.toLowerCase(), params, type, type === "text" ? unescapeText(prop.value) : prop.value];
}

function jcalComponent(component: Component): JsonValue {
	return [component.name.toLowerCase(), component.props.map(jcal), component.components.map(jcalComponent)];
}

function rawLine(entry: JsonValue, blocked: Set<string>): string | null {
	if (!Array.isArray(entry) || entry.length < 4) return null;
	const [name, params, type, ...values] = entry;
	if (typeof name !== "string" || !NAME.test(name) || blocked.has(name.toUpperCase()) || !isObject(params) || typeof type !== "string") return null;
	if (!values.every((value) => typeof value === "string" || typeof value === "number" || typeof value === "boolean")) return null;
	const list: Array<[string, string[]]> = [];
	for (const [key, item] of Object.entries(params)) {
		const items = (Array.isArray(item) ? item : [item]).filter((value): value is string => typeof value === "string");
		if (NAME.test(key) && key.toUpperCase() !== "VALUE") list.push([key.toUpperCase(), items]);
	}
	if (type !== "unknown" && NAME.test(type)) list.push(["VALUE", [type.toUpperCase()]]);
	const written = values.map((value) => (typeof value === "boolean" ? (value ? "TRUE" : "FALSE") : String(value)));
	return line(name.toUpperCase(), list, written.map((value) => (type === "text" ? escapeText(value) : value)).join(","));
}

function rawLines(list: JsonValue | undefined, blocked: Set<string>): string[] {
	return (Array.isArray(list) ? list : []).map((entry) => rawLine(entry, blocked)).filter((entry): entry is string => entry !== null);
}

function rawComponents(list: JsonValue | undefined, depth = 0): string[] {
	if (!Array.isArray(list) || depth > 4) return [];
	return list.flatMap((entry) => {
		if (!Array.isArray(entry) || typeof entry[0] !== "string" || !NAME.test(entry[0]) || FIXED_COMPONENTS.has(entry[0].toUpperCase())) return [];
		const name = entry[0].toUpperCase();
		return [`BEGIN:${name}`, ...rawLines(entry[1], new Set(["BEGIN", "END"])), ...rawComponents(entry[2], depth + 1), `END:${name}`];
	});
}

function named(lines: string[], name: string): boolean {
	return lines.some((entry) => entry.toUpperCase().startsWith(`${name}:`) || entry.toUpperCase().startsWith(`${name};`));
}

function differences(
	target: JsonValue | undefined,
	back: JsonValue | undefined,
	path: string,
	patch: Array<[string, JsonValue]>,
	removals: boolean,
	internal: boolean,
): void {
	if (same(target, back)) return;
	if (isObject(target) && isObject(back)) {
		for (const key of new Set([...Object.keys(target), ...Object.keys(back)])) {
			if (key === "iCalendar" && !internal) continue;
			const token = key.replace(/~/gu, "~0").replace(/\//gu, "~1");
			differences(target[key], back[key], path === "" ? token : `${path}/${token}`, patch, removals, internal);
		}
		return;
	}
	if (target !== undefined && target !== null) patch.push([path, target]);
	else if (removals) patch.push([path, null]);
}

function setAt(object: JsObject, pointer: string, value: JsonValue): void {
	const path = pointer.split("/").map((token) => token.replace(/~1/gu, "/").replace(/~0/gu, "~"));
	const last = path.pop();
	let target = object;
	if (!last || last === "__proto__") return;
	for (const token of path) {
		const next = Object.hasOwn(target, token) ? target[token] : undefined;
		if (!isObject(next)) return;
		target = next;
	}
	target[last] = value;
}

export function forbiddenOverride(path: string): boolean {
	const first = path.split("/")[0]!;
	return FORBIDDEN.has(path) || first === "recurrenceOverrides" || first === "recurrenceRule" || /^participants\/[^/]+\/calendarAddress$/u.test(path);
}

export function jsEventOverride(event: JsObject, recurrenceId: string, instance: JsObject): JsObject {
	const base: JsObject = { ...event, start: recurrenceId };
	const patch: Array<[string, JsonValue]> = [];
	delete base.recurrenceOverrides;
	delete base.recurrenceRule;
	differences(instance, base, "", patch, true, true);
	return Object.fromEntries(patch.filter(([path]) => !forbiddenOverride(path)));
}

function ruleFrom(value: string, start: Placed): JsObject | null {
	const rule: JsObject = { "@type": "RecurrenceRule" };
	for (const part of value.trim().split(";").filter(Boolean)) {
		const equals = part.indexOf("=");
		if (equals < 1) return null;
		const name = part.slice(0, equals).toUpperCase();
		const body = part.slice(equals + 1).trim();
		const list = RULE_LISTS.find(([key]) => key === name);
		if (list) {
			const numbers = body.split(",").map(Number);
			if (!numbers.every(Number.isInteger)) return null;
			rule[list[1]] = numbers;
		} else if (name === "FREQ") rule.frequency = body.toLowerCase();
		else if (name === "INTERVAL" || name === "COUNT") {
			const number = Number(body);
			if (!Number.isInteger(number) || number < 1) return null;
			rule[name.toLowerCase()] = number;
		} else if (name === "RSCALE" || name === "SKIP") rule[name.toLowerCase()] = body.toLowerCase();
		else if (name === "WKST") rule.firstDayOfWeek = body.toLowerCase();
		else if (name === "BYMONTH") rule.byMonth = body.split(",").map((month) => month.toUpperCase());
		else if (name === "BYDAY") {
			const days: JsonValue[] = [];
			for (const item of body.split(",")) {
				const match = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/iu.exec(item.trim());
				if (!match) return null;
				days.push({ "@type": "NDay", day: match[2]!.toLowerCase(), ...(match[1] ? { nthOfPeriod: Number(match[1]) } : {}) });
			}
			rule.byDay = days;
		} else if (name === "UNTIL") {
			const moment = readMoment(body, new Map(), []);
			if (!moment) return null;
			if (moment.allDay) rule.until = wallLocal(moment.wall + (start.date ? 0 : DAY_MS - 1000));
			else rule.until = wallLocal(moment.zone.kind === "utc" ? wallOf(moment.wall, start.zone) : moment.wall);
		} else return null;
	}
	return FREQUENCIES.includes(text(rule.frequency)) ? rule : null;
}

function ruleText(rule: JsObject, form: Form): string | null {
	if (!FREQUENCIES.includes(text(rule.frequency))) return null;
	const parts = [`FREQ=${text(rule.frequency).toUpperCase()}`];
	const joined = (value: JsonValue | undefined) => (Array.isArray(value) && value.length > 0 && value.every(Number.isInteger) ? value.join(",") : null);
	if (typeof rule.interval === "number" && Number.isInteger(rule.interval) && rule.interval > 1) parts.push(`INTERVAL=${rule.interval}`);
	if (typeof rule.rscale === "string" && /^[a-z0-9-]+$/iu.test(rule.rscale) && rule.rscale.toLowerCase() !== "gregorian") {
		parts.push(`RSCALE=${rule.rscale.toUpperCase()}`);
		if (rule.skip === "backward" || rule.skip === "forward") parts.push(`SKIP=${rule.skip.toUpperCase()}`);
	}
	if (WEEKDAYS.includes(text(rule.firstDayOfWeek)) && rule.firstDayOfWeek !== "mo") parts.push(`WKST=${text(rule.firstDayOfWeek).toUpperCase()}`);
	if (Array.isArray(rule.byDay) && rule.byDay.length > 0) {
		const days = rule.byDay.map((item) => {
			if (!isObject(item) || !WEEKDAYS.includes(text(item.day))) return null;
			const order = typeof item.nthOfPeriod === "number" && Number.isInteger(item.nthOfPeriod) && item.nthOfPeriod !== 0 ? String(item.nthOfPeriod) : "";
			return `${order}${text(item.day).toUpperCase()}`;
		});
		if (days.includes(null)) return null;
		parts.push(`BYDAY=${days.join(",")}`);
	}
	if (Array.isArray(rule.byMonth) && rule.byMonth.length > 0) {
		if (!rule.byMonth.every((month) => typeof month === "string" && /^\d{1,2}L?$/u.test(month))) return null;
		parts.push(`BYMONTH=${rule.byMonth.join(",")}`);
	}
	for (const [name, key] of RULE_LISTS) {
		const list = joined(rule[key]);
		if (list) parts.push(`${name}=${list}`);
	}
	if (typeof rule.count === "number" && Number.isInteger(rule.count) && rule.count > 0) parts.push(`COUNT=${rule.count}`);
	const until = localWall(rule.until);
	if (until !== null) {
		if (form.kind === "date") parts.push(`UNTIL=${compactTime(until).slice(0, 8)}`);
		else if (form.kind === "floating") parts.push(`UNTIL=${compactTime(until)}`);
		else parts.push(`UNTIL=${compactTime(instantOf(until, form.zone))}Z`);
	}
	return parts.join(";");
}

function relationOf(prop: Prop): JsObject {
	const types = prop.params.get("RELTYPE") ?? [];
	return { "@type": "Relation", ...(types.length > 0 ? { relation: Object.fromEntries(types.map((type) => [type.toLowerCase(), true])) } : {}) };
}

function alertsFrom(components: Component[]): JsObject {
	const alerts: JsObject = {};
	const uids = new Map<string, string>();
	const related: Array<[JsObject, Prop]> = [];
	for (const component of components) {
		const find = (name: string) => component.props.find((prop) => prop.name === name)?.value.trim();
		const uid = find("UID");
		const given = find("JSID");
		const id = validId(given) ? given : validId(uid) ? uid : jsCalendarId(uid ?? component.props.map((prop) => `${prop.name}:${prop.value}`).join("\n"));
		const alert: JsObject = { "@type": "Alert" };
		const unknown: JsonValue[] = [];
		const patches: Prop[] = [];
		if (uid) uids.set(uid, id);
		for (const prop of component.props) {
			const upper = prop.value.trim().toUpperCase();
			if (prop.name === "JSID" || (prop.name === "UID" && prop.value.trim() === id)) continue;
			if (prop.name === "JSPROP") {
				patches.push(prop);
				continue;
			}
			if (prop.name === "ACTION" && (upper === "DISPLAY" || upper === "EMAIL")) alert.action = upper.toLowerCase();
			else if (prop.name === "ACKNOWLEDGED" && utcFrom(prop.value)) alert.acknowledged = utcFrom(prop.value);
			else if (prop.name === "RELATED-TO") related.push([alert, prop]);
			else if (prop.name === "TRIGGER" && alert.trigger === undefined && /^[+-]?P/iu.test(upper) && readSpan(upper.replace(/^[+-]/u, ""))) {
				const end = prop.params.get("RELATED")?.[0]?.toUpperCase() === "END";
				alert.trigger = { "@type": "OffsetTrigger", offset: upper.replace(/^\+/u, ""), ...(end ? { relativeTo: "end" } : {}) };
			} else if (prop.name === "TRIGGER" && alert.trigger === undefined && utcFrom(prop.value)) {
				alert.trigger = { "@type": "AbsoluteTrigger", when: utcFrom(prop.value) };
			} else unknown.push(jcal(prop));
		}
		alert.trigger ??= { "@type": "UnknownTrigger" };
		if (unknown.length > 0 || component.components.length > 0) {
			alert.iCalendar = {
				"@type": "ICalComponent",
				name: "valarm",
				...(unknown.length > 0 ? { properties: unknown } : {}),
				...(component.components.length > 0 ? { components: component.components.map(jcalComponent) } : {}),
			};
		}
		for (const prop of patches) {
			const value = jsonValue(prop.value);
			if (prop.params.get("JSPTR")?.[0] && value !== null) setAt(alert, prop.params.get("JSPTR")![0]!, value);
		}
		alerts[id] = alert;
	}
	for (const [alert, prop] of related) {
		const target = uids.get(prop.value.trim()) ?? prop.value.trim();
		alert.relatedTo = { ...(isObject(alert.relatedTo) ? alert.relatedTo : {}), [target]: relationOf(prop) };
	}
	return alerts;
}

function participantsFrom(component: Component, event: JsObject): void {
	const participants: JsObject = {};
	const merge = (id: string, address: string, values: JsObject) => {
		const [known] = Object.entries(participants).find(([, item]) => isObject(item) && item.calendarAddress === address) ?? [id];
		participants[known] = { ...(isObject(participants[known]) ? participants[known] : {}), ...values };
	};
	const attendees = component.props.filter((prop) => prop.name === "ATTENDEE");
	const organizer = component.props.find((prop) => prop.name === "ORGANIZER");
	for (const prop of attendees) {
		const param = (name: string) => prop.params.get(name)?.[0];
		const address = prop.value.trim();
		const entry: JsObject = { "@type": "Participant", calendarAddress: address };
		const set = (name: string) => {
			const list = (prop.params.get(name) ?? []).filter(Boolean);
			return list.length > 0 ? Object.fromEntries(list.map((item) => [item, true])) : null;
		};
		const kind = KINDS[param("CUTYPE")?.toUpperCase() ?? ""];
		const role = ROLES[param("ROLE")?.toUpperCase() ?? ""];
		const [delegatedFrom, delegatedTo, memberOf] = [set("DELEGATED-FROM"), set("DELEGATED-TO"), set("MEMBER")];
		if (param("CN")) entry.name = param("CN")!;
		if (param("EMAIL")) entry.email = param("EMAIL")!;
		if (kind) entry.kind = kind;
		if (role) entry.role = role;
		if (param("PARTSTAT")) entry.participationStatus = param("PARTSTAT")!.toLowerCase();
		if (param("RSVP")) entry.expectReply = param("RSVP")!.toUpperCase() === "TRUE";
		if (param("SENT-BY")) entry.sentBy = mailbox(param("SENT-BY")!);
		if (param("OWNER")?.toUpperCase() === "TRUE") entry.isOwner = true;
		if (delegatedFrom) entry.delegatedFrom = delegatedFrom;
		if (delegatedTo) entry.delegatedTo = delegatedTo;
		if (memberOf) entry.memberOf = memberOf;
		merge(keyOf(param("JSID"), prop.value), address, entry);
	}
	if (organizer) {
		const param = (name: string) => organizer.params.get(name)?.[0];
		const address = organizer.value.trim();
		const owned = attendees.some((prop) => prop.params.get("OWNER")?.[0]?.toUpperCase() === "TRUE");
		event.organizerCalendarAddress = address;
		if (param("SENT-BY")) event.sentBy = mailbox(param("SENT-BY")!);
		if (param("CN") || param("EMAIL") || param("SENT-BY") || !owned) {
			merge(keyOf(param("JSID"), organizer.value), address, {
				"@type": "Participant",
				calendarAddress: address,
				isOwner: true,
				...(param("CN") ? { name: param("CN")! } : {}),
				...(param("EMAIL") ? { email: param("EMAIL")! } : {}),
				...(param("SENT-BY") ? { sentBy: mailbox(param("SENT-BY")!) } : {}),
			});
		}
	}
	if (Object.keys(participants).length > 0) event.participants = participants;
}

function eventFrom(component: Component, lines: string[]): Converted | null {
	const first = (name: string) => component.props.find((prop) => prop.name === name);
	const moment = (prop: Prop | undefined, value = prop?.value ?? "") => (prop ? readMoment(value.trim(), legacy(prop), lines) : null);
	const beginning = moment(first("DTSTART"));
	if (!beginning) return null;
	const start = placed(beginning);
	const event: JsObject = { "@type": "Event", version: "2.0", start: wallLocal(start.wall) };
	const unknown: JsonValue[] = [];
	const patches: Array<[string, JsonValue]> = [];
	const converted: Converted = { event, start, recurrence: moment(first("RECURRENCE-ID")), excluded: [], added: [] };
	const map = (name: string) => {
		if (!isObject(event[name])) event[name] = {};
		return event[name] as JsObject;
	};
	let place: string | null = null;
	let modified: string | null = null;
	if (start.zone) event.timeZone = start.zone;
	if (start.date) event.showWithoutTime = true;

	const ending = moment(first("DTEND"));
	const length = readSpan(first("DURATION")?.value.trim().toUpperCase().replace(/^\+/u, ""));
	if (ending) {
		const end = placed(ending);
		if (start.date || end.date) event.duration = `P${Math.max(1, Math.round((end.wall - start.wall) / DAY_MS))}D`;
		else {
			const exact = Math.max(0, instantOf(end.wall, end.zone) - instantOf(start.wall, start.zone));
			const nominal = end.wall - start.wall;
			if (end.zone === start.zone && nominal === exact) event.duration = writeSpan(Math.floor(exact / DAY_MS), exact % DAY_MS);
			else event.duration = writeSpan(0, exact);
			if (end.zone && start.zone && end.zone !== start.zone) event.endTimeZone = end.zone;
		}
	} else if (length) event.duration = writeSpan(length.days, length.milliseconds);
	else if (start.date) event.duration = "P1D";

	for (const prop of component.props) {
		const param = (name: string) => prop.params.get(name)?.[0];
		const value = prop.value.trim();
		const upper = value.toUpperCase();
		switch (prop.name) {
			case "UID":
				event.uid = value;
				break;
			case "SUMMARY":
				event.title = unescapeText(prop.value);
				if (param("LANGUAGE")) event.locale = param("LANGUAGE")!;
				break;
			case "DESCRIPTION":
				if (event.description === undefined) event.description = unescapeText(prop.value);
				else unknown.push(jcal(prop));
				break;
			case "DTSTAMP":
				if (utcFrom(value)) event.updated = utcFrom(value);
				break;
			case "LAST-MODIFIED":
				modified = utcFrom(value);
				break;
			case "CREATED":
				if (utcFrom(value)) event.created = utcFrom(value);
				break;
			case "SEQUENCE":
				if (/^\d{1,9}$/u.test(value)) event.sequence = Number(value);
				break;
			case "STATUS":
				if (STATUSES.includes(value.toLowerCase())) event.status = value.toLowerCase();
				break;
			case "TRANSP":
				event.freeBusyStatus = upper === "TRANSPARENT" ? "free" : "busy";
				break;
			case "CLASS":
				event.privacy = PRIVACY[upper] ?? "private";
				break;
			case "PRIORITY":
				if (/^\d$/u.test(value)) event.priority = Number(value);
				break;
			case "COLOR":
				event.color = value;
				break;
			case "CATEGORIES":
				for (const keyword of splitText(prop.value)) map("keywords")[keyword] = true;
				break;
			case "CONCEPT":
				if (value) map("categories")[value] = true;
				break;
			case "LOCATION":
				if (place === null && value) {
					place = keyOf(param("JSID"), prop.value);
					map("locations")[place] = { "@type": "Location", name: unescapeText(prop.value) };
				}
				break;
			case "URL":
				if (value) map("links")[keyOf(param("JSID"), prop.value)] = { "@type": "Link", href: value, rel: "describedby" };
				break;
			case "ATTACH": {
				const binary = param("VALUE")?.toUpperCase() === "BINARY";
				const type = param("FMTTYPE");
				const link: JsObject = { "@type": "Link", href: binary ? `data:${type ?? "application/octet-stream"};base64,${value}` : value };
				if (type) link.contentType = type;
				if (param("FILENAME")) link.title = param("FILENAME")!;
				if (/^\d{1,15}$/u.test(param("SIZE") ?? "")) link.size = Number(param("SIZE"));
				if (value) map("links")[keyOf(param("JSID"), prop.value)] = link;
				break;
			}
			case "CONFERENCE": {
				const features = (prop.params.get("FEATURE") ?? []).filter(Boolean);
				const location: JsObject = { "@type": "VirtualLocation", uri: value };
				if (param("LABEL")) location.name = param("LABEL")!;
				if (features.length > 0) location.features = Object.fromEntries(features.map((feature) => [feature.toLowerCase(), true]));
				if (value) map("virtualLocations")[keyOf(param("JSID"), prop.value)] = location;
				break;
			}
			case "RELATED-TO":
				if (value) map("relatedTo")[unescapeText(value)] = relationOf(prop);
				break;
			case "RRULE": {
				const rule = event.recurrenceRule === undefined ? ruleFrom(value, start) : null;
				if (rule) event.recurrenceRule = rule;
				break;
			}
			case "EXDATE":
				for (const item of value.split(",")) {
					const excluded = moment(prop, item);
					if (excluded) converted.excluded.push(excluded);
				}
				break;
			case "RDATE":
				for (const item of value.split(",")) {
					const [from, to] = item.split("/");
					const added = moment(prop, from);
					const until = to ? moment(prop, to) : null;
					const span = to && !until ? readSpan(to.trim().toUpperCase()) : null;
					if (!added) continue;
					const duration = until
						? writeSpan(0, Math.max(0, momentInstant(until) - momentInstant(added)))
						: span
							? writeSpan(span.days, span.milliseconds)
							: null;
					converted.added.push({ moment: added, duration });
				}
				break;
			case "SHOW-WITHOUT-TIME":
				if (upper === "TRUE") event.showWithoutTime = true;
				break;
			case "JSPROP":
				if (param("JSPTR")) patches.push([param("JSPTR")!, jsonValue(prop.value)]);
				break;
			default:
				if (!HANDLED.has(prop.name)) unknown.push(jcal(prop));
		}
	}

	const geo = first("GEO");
	const coordinates = geo && /^-?\d+(?:\.\d+)?;-?\d+(?:\.\d+)?$/u.test(geo.value.trim()) ? `geo:${geo.value.trim().replace(";", ",")}` : null;
	if (geo && coordinates) {
		const id = place ?? keyOf(geo.params.get("JSID")?.[0], geo.value);
		const locations = map("locations");
		locations[id] = { "@type": "Location", ...(isObject(locations[id]) ? locations[id] : {}), coordinates };
	}
	if (event.updated === undefined && modified) event.updated = modified;
	if (converted.recurrence) {
		const original = placed(converted.recurrence);
		event.recurrenceId = wallLocal(original.wall);
		if (original.zone) event.recurrenceIdTimeZone = original.zone;
	}
	participantsFrom(component, event);
	const alarms = component.components.filter((child) => child.name === "VALARM");
	const others = component.components.filter((child) => child.name !== "VALARM");
	if (alarms.length > 0) event.alerts = alertsFrom(alarms);
	if (unknown.length > 0 || others.length > 0) {
		event.iCalendar = {
			"@type": "ICalComponent",
			name: "vevent",
			...(unknown.length > 0 ? { properties: unknown } : {}),
			...(others.length > 0 ? { components: others.map(jcalComponent) } : {}),
		};
	}
	for (const [pointer, value] of patches) {
		if (value !== null) setAt(event, pointer, value);
	}
	return converted;
}

function assemble(group: Converted[]): JsObject[] {
	const main = group.find((item) => !item.recurrence);
	if (!main) return group.map((item) => item.event);
	const key = (moment: CalendarMoment) =>
		wallLocal(moment.allDay || moment.zone.kind === "floating" ? moment.wall : wallOf(momentInstant(moment), main.start.zone));
	const overrides: JsObject = {};
	const base = { ...main.event };
	delete base.recurrenceRule;
	for (const { moment, duration } of main.added) overrides[key(moment)] = duration ? { duration } : {};
	for (const item of group) {
		if (!item.recurrence) continue;
		const id = key(item.recurrence);
		const target = { ...item.event };
		const patch: Array<[string, JsonValue]> = [];
		delete target.recurrenceId;
		delete target.recurrenceIdTimeZone;
		differences(target, { ...base, start: id }, "", patch, true, true);
		overrides[id] = Object.fromEntries(patch.filter(([path]) => !forbiddenOverride(path)));
	}
	for (const moment of main.excluded) overrides[key(moment)] = { excluded: true };
	if (Object.keys(overrides).length > 0) main.event.recurrenceOverrides = overrides;
	return [main.event];
}

export function icalendarToJsEvents(ical: string): { method: string | null; events: JsObject[] } | null {
	const lines = unfold(ical);
	const calendar = readComponents(lines);
	if (!calendar) return null;
	const groups = new Map<string, Converted[]>();
	for (const component of calendar.components) {
		const converted = component.name === "VEVENT" ? eventFrom(component, lines) : null;
		if (!converted) continue;
		const uid = text(converted.event.uid);
		groups.set(uid, [...(groups.get(uid) ?? []), converted]);
	}
	const method = calendar.props
		.find((prop) => prop.name === "METHOD")
		?.value.trim()
		.toLowerCase();
	return { method: method || null, events: [...groups.values()].flatMap(assemble) };
}

function alertLines(id: string, alert: JsObject, title: string, uids: Map<string, string>): string[] {
	const component = isObject(alert.iCalendar) ? alert.iCalendar : {};
	const trigger = isObject(alert.trigger) ? alert.trigger : {};
	const lines = ["BEGIN:VALARM"];
	const offset = text(trigger.offset).toUpperCase();
	const when = utcStamp(trigger.when);
	if (trigger["@type"] === "OffsetTrigger" && readSpan(offset.replace(/^[+-]/u, ""))) {
		lines.push(line("TRIGGER", [["RELATED", trigger.relativeTo === "end" ? "END" : undefined]], offset));
	} else if (trigger["@type"] === "AbsoluteTrigger" && when) lines.push(`TRIGGER;VALUE=DATE-TIME:${when}`);
	const extra = rawLines(component.properties, ALARM_HANDLED).filter((entry) => lines.length === 1 || !named([entry], "TRIGGER"));
	lines.push(named(extra, "UID") ? `JSID:${id}` : `UID:${id}`);
	const plain = !named(extra, "ACTION");
	if (plain) lines.push(`ACTION:${alert.action === "email" ? "EMAIL" : "DISPLAY"}`);
	if (utcStamp(alert.acknowledged)) lines.push(`ACKNOWLEDGED:${utcStamp(alert.acknowledged)}`);
	for (const [target, relation] of Object.entries(isObject(alert.relatedTo) ? alert.relatedTo : {})) {
		const types = isObject(relation) && isObject(relation.relation) ? Object.keys(relation.relation).filter((type) => NAME.test(type)) : [];
		lines.push(line("RELATED-TO", [["RELTYPE", types.map((type) => type.toUpperCase())]], uids.get(target) ?? target));
	}
	if (plain && !named(extra, "DESCRIPTION")) lines.push(`DESCRIPTION:${escapeText(title || "Reminder")}`);
	if (alert.action === "email" && !named(extra, "SUMMARY")) lines.push(`SUMMARY:${escapeText(title || "Reminder")}`);
	return [...lines, ...extra, ...rawComponents(component.components), "END:VALARM"];
}

function participantLines(event: JsObject): string[] {
	const organizer = text(event.organizerCalendarAddress);
	const lines: string[] = [];
	let described = false;
	for (const [id, entry] of Object.entries(isObject(event.participants) ? event.participants : {})) {
		if (!isObject(entry) || typeof entry.calendarAddress !== "string" || !entry.calendarAddress) continue;
		const address = clean(entry.calendarAddress);
		const set = (value: JsonValue | undefined) => (isObject(value) ? Object.keys(value) : []);
		const own = address === organizer;
		const attends = ["kind", "role", "participationStatus", "expectReply", "delegatedFrom", "delegatedTo", "memberOf"].some((key) => entry[key] !== undefined);
		const sender = typeof entry.sentBy === "string" && entry.sentBy ? `mailto:${entry.sentBy}` : undefined;
		const kind = Object.entries(KINDS).find(([, value]) => value === entry.kind)?.[0];
		const role = Object.entries(ROLES).find(([, value]) => value === entry.role)?.[0];
		const status = /^[a-z-]{1,40}$/u.test(text(entry.participationStatus)) ? text(entry.participationStatus).toUpperCase() : undefined;
		const shared: Array<[string, string | string[] | undefined]> = [
			["CN", text(entry.name) || undefined],
			["EMAIL", text(entry.email) || undefined],
			["SENT-BY", sender],
		];
		if (own && !described) {
			described = true;
			const sentBy = typeof event.sentBy === "string" && event.sentBy ? `mailto:${event.sentBy}` : sender;
			lines.push(line("ORGANIZER", [...shared.slice(0, 2), ["SENT-BY", sentBy], ["JSID", !attends && id !== jsCalendarId(address) ? id : undefined]], address));
			if (!attends) continue;
		}
		lines.push(
			line(
				"ATTENDEE",
				[
					...shared,
					["CUTYPE", kind],
					["ROLE", role],
					["PARTSTAT", status],
					["RSVP", typeof entry.expectReply === "boolean" ? (entry.expectReply ? "TRUE" : "FALSE") : undefined],
					["DELEGATED-FROM", set(entry.delegatedFrom)],
					["DELEGATED-TO", set(entry.delegatedTo)],
					["MEMBER", set(entry.memberOf)],
					["OWNER", entry.isOwner === true && !own ? "TRUE" : undefined],
					["JSID", id !== jsCalendarId(address) ? id : undefined],
				],
				address,
			),
		);
	}
	if (organizer && !described) lines.unshift(line("ORGANIZER", [["SENT-BY", event.sentBy ? `mailto:${text(event.sentBy)}` : undefined]], organizer));
	return lines;
}

function eventLines(event: JsObject, extras: string[], recurrence: string | null, zones: Map<string, number>): string[] {
	const form = formOf(event);
	const wall = localWall(event.start) ?? 0;
	const year = new Date(wall).getUTCFullYear();
	const title = text(event.title);
	const component = isObject(event.iCalendar) ? event.iCalendar : {};
	const lines = ["BEGIN:VEVENT", `UID:${clean(text(event.uid))}`];
	const entries = (value: JsonValue | undefined) =>
		Object.entries(isObject(value) ? value : {}).filter((entry): entry is [string, JsObject] => isObject(entry[1]));
	const marked = (id: string, raw: string): [string, string | undefined] => ["JSID", id !== jsCalendarId(raw) ? id : undefined];
	const origin = localWall(event.recurrenceId);
	if (form.zone && form.kind === "zone") zones.set(form.zone, year);
	if (recurrence) lines.push(recurrence);
	else if (origin !== null) {
		const zone = zoneId(event.recurrenceIdTimeZone);
		const shape = zone ? zoneForm(zone) : form.kind === "date" ? form : FLOATING;
		if (shape.kind === "zone" && shape.zone) zones.set(shape.zone, new Date(origin).getUTCFullYear());
		lines.push(stamp("RECURRENCE-ID", origin, shape));
	}
	lines.push(`DTSTAMP:${utcStamp(event.updated) ?? utcStamp(event.created) ?? "19700101T000000Z"}`);
	if (utcStamp(event.created)) lines.push(`CREATED:${utcStamp(event.created)}`);
	if (typeof event.sequence === "number" && Number.isInteger(event.sequence) && event.sequence >= 0) lines.push(`SEQUENCE:${event.sequence}`);
	lines.push(stamp("DTSTART", wall, form));

	const span = readSpan(event.duration);
	const endZone = zoneId(event.endTimeZone);
	if (span && endZone && form.zone && endZone !== form.zone && form.kind !== "date") {
		const shape = zoneForm(endZone);
		const end = instantOf(wall + span.days * DAY_MS, form.zone) + span.milliseconds;
		if (shape.kind === "zone") zones.set(endZone, year);
		lines.push(stamp("DTEND", wallOf(end, endZone), shape));
	} else if (span) lines.push(`DURATION:${writeSpan(span.days, span.milliseconds)}`);

	if (typeof event.title === "string") lines.push(line("SUMMARY", [["LANGUAGE", text(event.locale) || undefined]], escapeText(title)));
	if (typeof event.description === "string") lines.push(`DESCRIPTION:${clean(escapeText(event.description))}`);
	if (STATUSES.includes(text(event.status))) lines.push(`STATUS:${text(event.status).toUpperCase()}`);
	if (event.freeBusyStatus === "free" || event.freeBusyStatus === "busy") lines.push(`TRANSP:${event.freeBusyStatus === "free" ? "TRANSPARENT" : "OPAQUE"}`);
	const privacy = Object.entries(PRIVACY).find(([, value]) => value === event.privacy)?.[0];
	if (privacy) lines.push(`CLASS:${privacy}`);
	if (typeof event.priority === "number" && Number.isInteger(event.priority) && event.priority >= 0 && event.priority <= 9) {
		lines.push(`PRIORITY:${event.priority}`);
	}
	if (typeof event.color === "string" && event.color) lines.push(`COLOR:${clean(event.color)}`);
	const keywords = Object.keys(isObject(event.keywords) ? event.keywords : {});
	if (keywords.length > 0) lines.push(`CATEGORIES:${clean(keywords.map(escapeText).join(","))}`);
	for (const category of Object.keys(isObject(event.categories) ? event.categories : {})) lines.push(`CONCEPT:${clean(category)}`);

	const places = entries(event.locations);
	const chosen = places.find(([id]) => id === event.mainLocationId) ?? places.find(([, place]) => typeof place.name === "string" && place.name);
	if (chosen && typeof chosen[1].name === "string" && chosen[1].name) {
		const name = escapeText(chosen[1].name);
		const point = /^geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/u.exec(text(chosen[1].coordinates));
		lines.push(line("LOCATION", [marked(chosen[0], clean(name))], name));
		if (point) lines.push(`GEO:${point[1]};${point[2]}`);
	}
	let described = false;
	for (const [id, link] of entries(event.links)) {
		const href = clean(text(link.href)).trim();
		const data = /^data:([^;,]*);base64,([A-Za-z0-9+/=]*)$/u.exec(href);
		const size = typeof link.size === "number" && Number.isInteger(link.size) && link.size >= 0 ? String(link.size) : undefined;
		const shared: Array<[string, string | string[] | undefined]> = [
			["FMTTYPE", text(link.contentType) || undefined],
			["FILENAME", text(link.title) || undefined],
			["SIZE", size],
		];
		if (!href) continue;
		if (link.rel === "describedby" && !described) {
			described = true;
			lines.push(line("URL", [marked(id, href)], href));
		} else if (link.rel === "enclosure" || link.rel === undefined) {
			if (data) {
				lines.push(
					line(
						"ATTACH",
						[
							["VALUE", "BINARY"],
							["ENCODING", "BASE64"],
							["FMTTYPE", text(link.contentType) || data[1] || undefined],
							...shared.slice(1),
							marked(id, data[2]!),
						],
						data[2]!,
					),
				);
			} else lines.push(line("ATTACH", [...shared, marked(id, href)], href));
		}
	}
	for (const [id, place] of entries(event.virtualLocations)) {
		const uri = clean(text(place.uri)).trim();
		const features = Object.keys(isObject(place.features) ? place.features : {}).filter((feature) => NAME.test(feature));
		if (!uri) continue;
		lines.push(
			line(
				"CONFERENCE",
				[["VALUE", "URI"], ["FEATURE", features.map((feature) => feature.toUpperCase())], ["LABEL", text(place.name) || undefined], marked(id, uri)],
				uri,
			),
		);
	}
	for (const [uid, relation] of entries(event.relatedTo)) {
		const types = Object.keys(isObject(relation.relation) ? relation.relation : {}).filter((type) => NAME.test(type));
		lines.push(line("RELATED-TO", [["RELTYPE", types.map((type) => type.toUpperCase())]], escapeText(uid)));
	}
	const rule = isObject(event.recurrenceRule) ? ruleText(event.recurrenceRule, form) : null;
	if (rule) lines.push(`RRULE:${rule}`);
	lines.push(...extras, ...participantLines(event));
	if (event.showWithoutTime === true && form.kind !== "date") lines.push("SHOW-WITHOUT-TIME;VALUE=BOOLEAN:TRUE");
	lines.push(...rawLines(component.properties, HANDLED));

	const alerts = entries(event.alerts);
	const uids = new Map(
		alerts.map(([id, alert]): [string, string] => {
			const uid = (isObject(alert.iCalendar) && Array.isArray(alert.iCalendar.properties) ? alert.iCalendar.properties : []).find(
				(entry) => Array.isArray(entry) && entry[0] === "uid" && typeof entry[3] === "string",
			);
			return [id, Array.isArray(uid) ? clean(String(uid[3])) : id];
		}),
	);
	for (const [id, alert] of alerts) lines.push(...alertLines(id, alert, title, uids));
	lines.push(...rawComponents(component.components));

	const parsed = readComponents(["BEGIN:VCALENDAR", ...lines, "END:VEVENT", "END:VCALENDAR"]);
	const back = parsed?.components[0] ? eventFrom(parsed.components[0], []) : null;
	const patch: Array<[string, JsonValue]> = [];
	differences(event, back?.event ?? {}, "", patch, false, false);
	for (const [pointer, value] of patch) lines.push(`JSPROP;JSPTR="${caretEncode(clean(pointer))}":${escapeText(JSON.stringify(value))}`);
	return [...lines, "END:VEVENT"];
}

function parsedRule(event: JsObject): ReturnType<typeof readRule> {
	const rule = isObject(event.recurrenceRule) ? ruleText(event.recurrenceRule, FLOATING) : null;
	return rule ? readRule(rule) : null;
}

function occurs(event: JsObject, wall: number): boolean {
	const first = localWall(event.start);
	const rule = parsedRule(event);
	if (first === null || !rule) return wall === first;
	return ruleWalls(rule, { wall: first, allDay: false, zone: { kind: "floating" } }, wall, wall).includes(wall);
}

function writeEvent(event: JsObject, zones: Map<string, number>, lines: string[]): void {
	const main = { ...event };
	const form = formOf(main);
	const extras: string[] = [];
	const instances: Array<[number, JsObject]> = [];
	const overrides = isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {};
	const base = { ...main };
	delete main.recurrenceOverrides;
	delete base.recurrenceOverrides;
	delete base.recurrenceRule;
	for (const key of Object.keys(overrides).sort()) {
		const wall = localWall(key);
		const patch = overrides[key];
		if (wall === null || !isObject(patch)) continue;
		if (patch.excluded === true) extras.push(stamp("EXDATE", wall, form));
		else if (Object.keys(patch).length === 0) extras.push(stamp("RDATE", wall, form));
		else {
			const instance = patchJsContact({ ...base, start: key }, patch);
			if (typeof instance === "string") continue;
			instances.push([wall, instance]);
			if (!isObject(main.recurrenceRule) || (parsedRule(main) && !occurs(main, wall))) extras.push(stamp("RDATE", wall, form));
		}
	}
	lines.push(...eventLines(main, extras, null, zones));
	for (const [wall, instance] of instances) lines.push(...eventLines(instance, [], stamp("RECURRENCE-ID", wall, form), zones));
}

export function jsEventsToICalendar(events: JsObject[], method: string | null = null): string {
	const zones = new Map<string, number>();
	const body: string[] = [];
	for (const event of events) writeEvent(event, zones, body);
	return fold([
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//RabbitMail//Calendar//EN",
		...(method && NAME.test(method) ? [`METHOD:${method.toUpperCase()}`] : []),
		...[...zones].flatMap(([zone, year]) => timeZoneLines(zone, year)),
		...body,
		"END:VCALENDAR",
	]);
}

export function withoutICalendar(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(withoutICalendar);
	if (!isObject(value)) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !key.split("/").includes("iCalendar"))
			.map(([key, item]) => [key, withoutICalendar(item)]),
	);
}

export function localDateTime(instant: number, zone: string): string {
	return wallLocal(wallOf(instant, zone));
}

export function utcInstant(local: JsonValue | undefined, zone: string): number | null {
	const wall = localWall(local);
	return wall === null ? null : instantOf(wall, zone);
}

export function jsDuration(milliseconds: number): string {
	return writeSpan(0, Math.max(0, milliseconds));
}

export function jsEventSpan(event: JsObject, floatingZone: string): { start: number; end: number } | null {
	const wall = localWall(event.start);
	if (wall === null) return null;
	const zone = zoneId(event.timeZone) ?? floatingZone;
	const span = readSpan(event.duration) ?? { days: 0, milliseconds: 0 };
	const start = instantOf(wall, zone);
	return { start, end: Math.max(start, instantOf(wall + span.days * DAY_MS, zone) + span.milliseconds) };
}

function instanceAt(base: JsObject, overrides: JsObject, key: string): JsObject | null {
	const patch = overrides[key];
	const instance = { ...base, start: key };
	if (!isObject(patch) || Object.keys(patch).length === 0) return instance;
	const patched = patchJsContact(instance, patch);
	return typeof patched === "string" ? null : patched;
}

export function jsAlertTime(alert: JsonValue | undefined, start: number, end: number): number | null {
	const trigger = isObject(alert) && isObject(alert.trigger) ? alert.trigger : null;
	if (!trigger) return null;
	if (trigger["@type"] === "AbsoluteTrigger") {
		const when = typeof trigger.when === "string" ? Date.parse(trigger.when) : Number.NaN;
		return Number.isNaN(when) ? null : when;
	}
	if (trigger["@type"] !== "OffsetTrigger" || typeof trigger.offset !== "string") return null;
	const span = readSpan(trigger.offset.replace(/^[+-]/u, ""));
	if (!span) return null;
	const length = span.days * DAY_MS + span.milliseconds;
	return (trigger.relativeTo === "end" ? end : start) + (trigger.offset.startsWith("-") ? -length : length);
}

export function jsEventRepeats(event: JsObject): boolean {
	return isObject(event.recurrenceRule) || (isObject(event.recurrenceOverrides) && Object.keys(event.recurrenceOverrides).length > 0);
}

export function jsEventInstance(event: JsObject, recurrenceId: string): JsObject | null {
	const wall = localWall(recurrenceId);
	const overrides = isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {};
	const patch = overrides[recurrenceId];
	const base = { ...event };
	delete base.recurrenceOverrides;
	delete base.recurrenceRule;
	if (wall === null || !jsEventRepeats(event) || (isObject(patch) && patch.excluded === true)) return null;
	if (!isObject(patch) && isObject(event.recurrenceRule) && !parsedRule(event)) return null;
	return isObject(patch) || occurs(event, wall) ? instanceAt(base, overrides, recurrenceId) : null;
}

export function jsEventOccurrences(event: JsObject, from: number, to: number, floatingZone: string, limit = 1000): JsOccurrence[] | null {
	const overrides = isObject(event.recurrenceOverrides) ? event.recurrenceOverrides : {};
	const whole = jsEventSpan(event, floatingZone);
	const first = localWall(event.start);
	const base = { ...event };
	delete base.recurrenceOverrides;
	if (first === null || !whole) return [];
	if (!jsEventRepeats(event)) return whole.start <= to && whole.end >= from ? [{ recurrenceId: null, ...whole, instance: base }] : [];
	delete base.recurrenceRule;
	const zone = zoneId(event.timeZone) ?? floatingZone;
	const margin = whole.end - whole.start + 2 * DAY_MS;
	const walls = new Set<number>();
	if (isObject(event.recurrenceRule)) {
		const rule = parsedRule(event);
		if (!rule) return null;
		const found = ruleWalls(rule, { wall: first, allDay: false, zone: { kind: "floating" } }, wallOf(from, zone) - margin, wallOf(to, zone) + margin);
		for (const wall of found) walls.add(wall);
	} else walls.add(first);
	for (const [key, patch] of Object.entries(overrides)) {
		const wall = localWall(key);
		if (wall === null || !isObject(patch)) continue;
		if (patch.excluded === true) walls.delete(wall);
		else walls.add(wall);
	}
	const found: JsOccurrence[] = [];
	for (const wall of [...walls].sort((left, right) => left - right)) {
		const key = wallLocal(wall);
		const instance = instanceAt(base, overrides, key);
		const span = instance ? jsEventSpan(instance, floatingZone) : null;
		if (!instance || !span || span.start > to || span.end < from) continue;
		found.push({ recurrenceId: key, ...span, instance });
		if (found.length >= limit) break;
	}
	return found;
}

type Shape =
	| "any"
	| "string"
	| "boolean"
	| "uint"
	| "int"
	| "utc"
	| "local"
	| "duration"
	| "signed"
	| "zone"
	| "set"
	| "object"
	| { is: string }
	| { one: string[] }
	| { list: Shape; least?: number; most?: number; zero?: boolean }
	| { map: Shape }
	| { fields: Record<string, Shape>; required?: string[] };

const LINK: Shape = {
	fields: { "@type": { is: "Link" }, href: "string", contentType: "string", size: "uint", rel: "string", display: "set", title: "string", blobId: "string" },
};
const RELATION: Shape = { fields: { "@type": { is: "Relation" }, relation: "set" } };
const numbers = (least: number, most: number, zero = true): Shape => ({ list: "int", least, most, zero });
const RULE: Shape = {
	fields: {
		"@type": { is: "RecurrenceRule" },
		frequency: { one: FREQUENCIES },
		interval: "uint",
		rscale: "string",
		skip: { one: ["omit", "backward", "forward"] },
		firstDayOfWeek: { one: WEEKDAYS },
		byDay: { list: { fields: { "@type": { is: "NDay" }, day: { one: WEEKDAYS }, nthOfPeriod: "int" }, required: ["day"] } },
		byMonthDay: numbers(-31, 31, false),
		byMonth: { list: "string" },
		byYearDay: numbers(-366, 366, false),
		byWeekNo: numbers(-53, 53, false),
		byHour: numbers(0, 23),
		byMinute: numbers(0, 59),
		bySecond: numbers(0, 60),
		bySetPosition: numbers(-366, 366, false),
		count: "uint",
		until: "local",
	},
	required: ["frequency"],
};
const EVENT: Record<string, Shape> = {
	"@type": { is: "Event" },
	uid: "string",
	version: { is: "2.0" },
	relatedTo: { map: RELATION },
	prodId: "string",
	created: "utc",
	updated: "utc",
	sequence: "uint",
	method: "string",
	title: "string",
	description: "string",
	descriptionContentType: "string",
	showWithoutTime: "boolean",
	locations: {
		map: { fields: { "@type": { is: "Location" }, name: "string", locationTypes: "set", coordinates: "string", links: { map: LINK } } },
	},
	mainLocationId: "string",
	virtualLocations: { map: { fields: { "@type": { is: "VirtualLocation" }, name: "string", uri: "string", features: "set" }, required: ["uri"] } },
	links: { map: LINK },
	locale: "string",
	keywords: "set",
	categories: "set",
	color: "string",
	recurrenceId: "local",
	recurrenceIdTimeZone: "zone",
	recurrenceRule: RULE,
	recurrenceOverrides: "object",
	priority: "int",
	freeBusyStatus: "string",
	privacy: "string",
	organizerCalendarAddress: "string",
	sentBy: "string",
	participants: {
		map: {
			fields: {
				"@type": { is: "Participant" },
				name: "string",
				email: "string",
				description: "string",
				descriptionContentType: "string",
				calendarAddress: "string",
				kind: "string",
				role: "string",
				isOwner: "boolean",
				participationStatus: "string",
				expectReply: "boolean",
				sentBy: "string",
				delegatedTo: "set",
				delegatedFrom: "set",
				memberOf: "set",
				links: { map: LINK },
				scheduleSequence: "uint",
				scheduleUpdated: "utc",
			},
		},
	},
	alerts: {
		map: {
			fields: { "@type": { is: "Alert" }, trigger: "object", acknowledged: "utc", relatedTo: { map: RELATION }, action: "string" },
			required: ["trigger"],
		},
	},
	start: "local",
	timeZone: "zone",
	duration: "duration",
	endTimeZone: "zone",
	status: "string",
	iCalendar: "object",
};

function fits(value: JsonValue | undefined, shape: Shape): boolean {
	if (typeof shape === "string") {
		if (shape === "any") return value !== undefined;
		if (shape === "string") return typeof value === "string";
		if (shape === "boolean") return typeof value === "boolean";
		if (shape === "uint") return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
		if (shape === "int") return typeof value === "number" && Number.isSafeInteger(value);
		if (shape === "utc") return typeof value === "string" && UTC.test(value) && !Number.isNaN(Date.parse(value));
		if (shape === "local") return localWall(value) !== null;
		if (shape === "duration") return readSpan(value) !== null;
		if (shape === "signed") return typeof value === "string" && readSpan(value.replace(/^[+-]/u, "")) !== null;
		if (shape === "zone") return value === null || zoneId(value) !== null;
		if (shape === "set") return isObject(value) && Object.values(value).every((item) => item === true);
		return isObject(value);
	}
	if ("is" in shape) return value === shape.is;
	if ("one" in shape) return typeof value === "string" && shape.one.includes(value);
	if ("list" in shape) {
		const within = (item: JsonValue) =>
			typeof item !== "number" || ((shape.least === undefined || item >= shape.least) && (shape.most === undefined || item <= shape.most));
		return Array.isArray(value) && value.every((item) => fits(item, shape.list) && within(item) && (shape.zero !== false || item !== 0));
	}
	if (!isObject(value)) return false;
	if ("map" in shape) return Object.entries(value).every(([key, item]) => validId(key) && fits(item, shape.map));
	return (
		(shape.required ?? []).every((key) => value[key] !== undefined) &&
		Object.entries(value).every(([key, item]) => {
			const field = shape.fields[key];
			return field === undefined || fits(item, field);
		})
	);
}

export function invalidJsEventProperties(event: JsObject): string[] {
	const invalid = new Set(
		Object.keys(event).filter((key) => {
			const shape = EVENT[key];
			return shape !== undefined && !fits(event[key], shape);
		}),
	);
	const rule = isObject(event.recurrenceRule) ? event.recurrenceRule : {};
	if (event.start === undefined) invalid.add("start");
	if (typeof event.priority === "number" && (event.priority < 0 || event.priority > 9)) invalid.add("priority");
	if (rule.interval === 0 || rule.count === 0 || (rule.count !== undefined && rule.until !== undefined)) invalid.add("recurrenceRule");
	if (Array.isArray(rule.byMonth) && !rule.byMonth.every((month) => typeof month === "string" && /^\d{1,2}L?$/u.test(month))) invalid.add("recurrenceRule");
	if (event.mainLocationId !== undefined && !(isObject(event.locations) && Object.hasOwn(event.locations, text(event.mainLocationId)))) {
		invalid.add("mainLocationId");
	}
	for (const alert of Object.values(isObject(event.alerts) ? event.alerts : {})) {
		const trigger = isObject(alert) && isObject(alert.trigger) ? alert.trigger : {};
		const offset = trigger["@type"] === "OffsetTrigger" && !fits(trigger.offset, "signed");
		if (offset || (trigger["@type"] === "AbsoluteTrigger" && !fits(trigger.when, "utc"))) invalid.add("alerts");
	}
	if (isObject(event.recurrenceOverrides) && !invalid.has("start")) {
		const base = { ...event };
		delete base.recurrenceOverrides;
		delete base.recurrenceRule;
		for (const [key, patch] of Object.entries(event.recurrenceOverrides)) {
			const paths = isObject(patch) ? Object.keys(patch) : [];
			const instance = isObject(patch) && localWall(key) !== null ? patchJsContact({ ...base, start: key }, patch) : "";
			const excluded = isObject(patch) && patch.excluded !== undefined && (patch.excluded !== true || paths.length > 1);
			if (typeof instance === "string" || excluded || paths.some(forbiddenOverride) || invalidJsEventProperties(instance).length > 0) {
				invalid.add("recurrenceOverrides");
			}
		}
	}
	return [...invalid];
}
