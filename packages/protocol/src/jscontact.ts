import { cardLines, escapeValue, fold, unescapeValue, type VCardLine } from "./vcard.ts";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsObject = { [key: string]: JsonValue };

interface Prop {
	group: string;
	name: string;
	params: Map<string, string[]>;
	value: string;
}

interface Structure {
	kinds: string[];
	shadows: Array<[number, number]>;
}

const ID = /^[A-Za-z0-9_-]{1,255}$/u;
const GROUP = /^[A-Za-z0-9-]{1,64}$/u;
const PARAM_NAME = /^[A-Za-z0-9-]{1,64}$/u;
const PLAIN_PARAM = /^[A-Za-z0-9_.+@/-]*$/u;
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;
const OMITTED_YEAR = "1604";

const NAME: Structure = {
	kinds: ["surname", "given", "given2", "title", "credential", "surname2", "generation"],
	shadows: [
		[0, 5],
		[4, 6],
	],
};
const ADDRESS_KINDS = [
	"postOfficeBox",
	"apartment",
	"name",
	"locality",
	"region",
	"postcode",
	"country",
	"room",
	"apartment",
	"floor",
	"number",
	"name",
	"building",
	"block",
	"subdistrict",
	"district",
	"landmark",
	"direction",
];
const EXTENDED_KINDS = ["room", "floor", "apartment", "building"];
const STREET_KINDS = ["number", "name", "block", "direction", "landmark", "subdistrict", "district"];
const FEATURES: Record<string, string> = {
	cell: "mobile",
	fax: "fax",
	"main-number": "main-number",
	pager: "pager",
	text: "text",
	textphone: "textphone",
	video: "video",
	voice: "voice",
};
const FEATURE_TYPES: Record<string, string> = Object.fromEntries(Object.entries(FEATURES).map(([type, feature]) => [feature, type]));
const MAPS: Record<string, [string, string]> = {
	NICKNAME: ["nicknames", "k"],
	ORG: ["organizations", "o"],
	TITLE: ["titles", "t"],
	ROLE: ["titles", "t"],
	EMAIL: ["emails", "e"],
	TEL: ["phones", "p"],
	ADR: ["addresses", "a"],
	IMPP: ["onlineServices", "s"],
	SOCIALPROFILE: ["onlineServices", "s"],
	LANG: ["preferredLanguages", "g"],
	URL: ["links", "l"],
	"CONTACT-URI": ["links", "l"],
	PHOTO: ["media", "m"],
	LOGO: ["media", "m"],
	SOUND: ["media", "m"],
	BDAY: ["anniversaries", "d"],
	ANNIVERSARY: ["anniversaries", "d"],
	DEATHDATE: ["anniversaries", "d"],
	NOTE: ["notes", "n"],
	KEY: ["cryptoKeys", "y"],
	CALURI: ["calendars", "c"],
	FBURL: ["calendars", "c"],
	CALADRURI: ["schedulingAddresses", "h"],
	SOURCE: ["directories", "r"],
	"ORG-DIRECTORY": ["directories", "r"],
	PRONOUNS: ["pronouns", "q"],
};
const PREFIXES: Record<string, string> = Object.fromEntries(Object.values(MAPS));
const MEDIA: Record<string, [string, string]> = { PHOTO: ["photo", "image"], LOGO: ["logo", "image"], SOUND: ["sound", "audio"] };
const ANNIVERSARIES: Record<string, string> = { BDAY: "birth", ANNIVERSARY: "wedding", DEATHDATE: "death" };

export function isObject(value: JsonValue | undefined): value is JsObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function same(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
	if (left === right) {
		return true;
	}

	if (Array.isArray(left) && Array.isArray(right)) {
		return left.length === right.length && left.every((item, index) => same(item, right[index]));
	}

	if (isObject(left) && isObject(right)) {
		const keys = Object.keys(left);
		return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && same(left[key], right[key]));
	}

	return false;
}

export function splitQuoted(text: string, separator: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quoted = false;

	for (const character of text) {
		if (character === '"') {
			quoted = !quoted;
			current += character;
		} else if (character === separator && !quoted) {
			parts.push(current);
			current = "";
		} else {
			current += character;
		}
	}

	return [...parts, current];
}

function splitRaw(value: string, separator: string): string[] {
	const parts: string[] = [];
	let current = "";

	for (let index = 0; index < value.length; index += 1) {
		const character = value[index]!;

		if (character === "\\" && index + 1 < value.length) {
			current += character + value[index + 1];
			index += 1;
		} else if (character === separator) {
			parts.push(current);
			current = "";
		} else {
			current += character;
		}
	}

	return [...parts, current];
}

export function caretDecode(value: string): string {
	return value.replace(/\^([n^'])/gu, (_match, character: string) => (character === "n" ? "\n" : character === "'" ? '"' : "^"));
}

export function caretEncode(value: string): string {
	return value.replace(/\^/gu, "^^").replace(/\r?\n/gu, "^n").replace(/"/gu, "^'");
}

function parseParams(raw: string): Map<string, string[]> {
	const params = new Map<string, string[]>();

	for (const part of raw ? splitQuoted(raw, ";") : []) {
		if (!part.trim()) {
			continue;
		}

		const equals = part.indexOf("=");
		const name = (equals === -1 ? "type" : part.slice(0, equals)).trim().toLowerCase();
		const values = splitQuoted(equals === -1 ? part : part.slice(equals + 1), ",")
			.map((value) => caretDecode(value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value))
			.flatMap((value) => (name === "type" ? value.split(",") : [value]));
		params.set(name, [...(params.get(name) ?? []), ...values]);
	}

	return params;
}

function paramText(value: string): string {
	return PLAIN_PARAM.test(value) ? value : `"${caretEncode(value)}"`;
}

function uriValue(value: string): string {
	return value.replace(/\\([:,;\\])/gu, "$1").trim();
}

function lists(value: string): string[][] {
	return splitRaw(value, ";").map((component) => splitRaw(component, ",").map(unescapeValue));
}

function utcFrom(value: string): string | null {
	const basic = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z|[+-]\d{2}(?::?\d{2})?)?$/u.exec(value.trim());
	const text = basic
		? `${basic[1]}-${basic[2]}-${basic[3]}T${basic[4]}:${basic[5]}:${basic[6]}${(basic[7] ?? "Z").replace(/^([+-]\d{2})(\d{2})$/u, "$1:$2").replace(/^([+-]\d{2})$/u, "$1:00")}`
		: value.trim();

	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(text)) {
		return null;
	}

	const time = Date.parse(text);
	return Number.isNaN(time) ? null : new Date(time).toISOString().replace(/\.000Z$/u, "Z");
}

function stamp(utc: string): string | null {
	return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(utc) ? utc.replace(/[-:]/gu, "") : null;
}

function dateFrom(value: string, omitted: string | undefined): JsObject | null {
	const text = value.trim();
	const utc = text.includes("T") ? utcFrom(text) : null;

	if (utc) {
		return { "@type": "Timestamp", utc };
	}

	const full = /^(\d{4})-?(\d{2})-?(\d{2})$/u.exec(text);

	if (full) {
		return full[1] === omitted ? { month: Number(full[2]), day: Number(full[3]) } : { year: Number(full[1]), month: Number(full[2]), day: Number(full[3]) };
	}

	const partial = /^--(\d{2})-?(\d{2})$/u.exec(text);

	if (partial) {
		return { month: Number(partial[1]), day: Number(partial[2]) };
	}

	const month = /^(\d{4})-(\d{2})$/u.exec(text);

	if (month) {
		return { year: Number(month[1]), month: Number(month[2]) };
	}

	return /^\d{4}$/u.test(text) ? { year: Number(text) } : null;
}

function dateText(date: JsonValue | undefined): { value: string; omitted: boolean } | null {
	if (!isObject(date)) {
		return null;
	}

	if (date["@type"] === "Timestamp") {
		const value = typeof date.utc === "string" ? stamp(date.utc) : null;
		return value ? { value, omitted: false } : null;
	}

	const whole = (value: JsonValue | undefined, max: number) => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;
	const pad = (value: JsonValue | undefined, width: number) => String(value).padStart(width, "0");
	const year = date.year === undefined ? null : whole(date.year, 9999) ? pad(date.year, 4) : undefined;
	const month = date.month === undefined ? null : whole(date.month, 12) ? pad(date.month, 2) : undefined;
	const day = date.day === undefined ? null : whole(date.day, 31) ? pad(date.day, 2) : undefined;

	if (year === undefined || month === undefined || day === undefined || year === OMITTED_YEAR) {
		return null;
	}

	if (year && month && day) {
		return { value: `${year}${month}${day}`, omitted: false };
	}

	if (!year && month && day) {
		return { value: `${OMITTED_YEAR}-${month}-${day}`, omitted: true };
	}

	if (year && month && !day) {
		return { value: `${year}-${month}`, omitted: false };
	}

	return year && !month && !day ? { value: year, omitted: false } : null;
}

function mediaFrom(prop: Prop, family: string): { uri: string; mediaType?: string; used: string[] } {
	const encoding = (prop.params.get("encoding")?.[0] ?? "").toLowerCase();

	if (encoding === "b" || encoding === "base64") {
		const type = (prop.params.get("type") ?? []).find((value) => value.toLowerCase() !== "pref") ?? "";
		const mediaType = type.includes("/") ? type.toLowerCase() : `${family}/${(type || (family === "image" ? "jpeg" : "basic")).toLowerCase()}`;
		return { uri: `data:${mediaType};base64,${prop.value.replace(/\s+/gu, "")}`, mediaType, used: ["encoding", "type"] };
	}

	const uri = uriValue(prop.value);
	const declared = prop.params.get("mediatype")?.[0];
	const embedded = /^data:([^;,]+)[;,]/iu.exec(uri)?.[1];
	const mediaType = declared ?? embedded;
	return { uri, ...(mediaType && { mediaType }), used: ["mediatype", "value"] };
}

function structured(
	values: string[][],
	structure: Structure,
	ignored: Set<number>,
	jscomps: string | undefined,
): { components: JsObject[]; ordered?: { separator: string | null } } {
	const dropped = (slot: number, value: string) =>
		ignored.has(slot) || structure.shadows.some(([old, modern]) => slot === old && (values[modern] ?? []).includes(value));
	const plain: JsObject[] = [];

	for (const [slot, list] of values.entries()) {
		const kind = structure.kinds[slot];

		for (const value of list) {
			if (kind && value && !dropped(slot, value)) {
				plain.push({ kind, value });
			}
		}
	}

	if (jscomps === undefined) {
		return { components: plain };
	}

	const entries = splitRaw(jscomps, ";");
	const first = entries.shift() ?? "";
	const ordered: JsObject[] = [];
	let positional = 0;

	if (first !== "" && !first.startsWith("s,")) {
		return { components: plain };
	}

	for (const entry of entries) {
		if (entry.startsWith("s,")) {
			ordered.push({ kind: "separator", value: unescapeValue(entry.slice(2)) });
			continue;
		}

		const match = /^(\d{1,3})(?:,(\d{1,3}))?$/u.exec(entry);
		const slot = match ? Number(match[1]) : -1;
		const value = match ? values[slot]?.[Number(match[2] ?? 0)] : undefined;
		const kind = structure.kinds[slot];

		if (!value || !kind) {
			return { components: plain };
		}

		ordered.push({ kind, value });
		positional += 1;
	}

	return positional === plain.length
		? { components: ordered, ordered: { separator: first === "" ? null : unescapeValue(first.slice(2)) } }
		: { components: plain };
}

function single(values: string[]): JsonValue {
	return values.length === 1 ? values[0]! : values;
}

const BUILT_IN_LABEL = "rabbit-company.com:builtInLabel";

function stripLabel(label: string): { text: string; builtIn: boolean } {
	const inner = /^_\$!<(.*)>!\$_$/u.exec(label)?.[1];
	return { text: inner ?? label, builtIn: inner !== undefined };
}

export function vcardToJsContact(text: string, fallbackUid = ""): JsObject | null {
	const lines = cardLines(text);

	if (!lines) {
		return null;
	}

	const props: Prop[] = lines
		.filter((line) => line.name !== "BEGIN" && line.name !== "END" && line.name !== "VERSION")
		.map((line: VCardLine) => ({ group: line.group, name: line.name, params: parseParams(line.params), value: line.value }));
	const card: JsObject = { "@type": "Card", version: "1.0" };
	const unconverted: JsonValue[] = [];
	const patches: Array<[string, JsonValue]> = [];
	const counters = new Map<string, number>();
	const reserved = new Map<string, Set<string>>();
	const labels = new Map<string, { text: string; builtIn: boolean }>();
	const labelled = new Set<string>();
	const shared = new Map<string, number>();
	const speakToAs: JsObject = {};
	let fullName = false;

	for (const prop of props) {
		const map = MAPS[prop.name]?.[0];
		const id = prop.params.get("prop-id")?.[0];

		if (map && id && ID.test(id)) {
			reserved.set(map, (reserved.get(map) ?? new Set()).add(id));
		}

		if (prop.name === "X-ABLABEL" && prop.group && !labels.has(prop.group.toLowerCase())) {
			labels.set(prop.group.toLowerCase(), stripLabel(unescapeValue(prop.value)));
		} else if (prop.group && prop.name !== "X-ABLABEL") {
			shared.set(prop.group.toLowerCase(), (shared.get(prop.group.toLowerCase()) ?? 0) + 1);
		}
	}

	const taken = new Map<string, Set<string>>();
	const idFor = (prop: Prop): string => {
		const [map, prefix] = MAPS[prop.name]!;
		const used = taken.get(map) ?? new Set<string>();
		const wanted = prop.params.get("prop-id")?.[0];
		taken.set(map, used);

		if (wanted && ID.test(wanted) && !used.has(wanted)) {
			used.add(wanted);
			return wanted;
		}

		let count = counters.get(map) ?? 0;
		let candidate: string;

		do {
			count += 1;
			candidate = `${prefix}${count}`;
		} while (used.has(candidate) || reserved.get(map)?.has(candidate));

		counters.set(map, count);
		used.add(candidate);
		return candidate;
	};
	const raw = (prop: Prop) => {
		const params: JsObject = {};
		const type = (prop.params.get("value")?.[0] ?? "unknown").toLowerCase();

		for (const [name, values] of prop.params) {
			if (name !== "value") {
				params[name] = single(values);
			}
		}

		if (prop.group) {
			params.group = prop.group;
		}

		unconverted.push([prop.name.toLowerCase(), params, type, type === "text" ? unescapeValue(prop.value) : prop.value]);
	};
	const common = (prop: Prop, entry: JsObject, used: string[], options: { contexts?: string[]; features?: boolean; skipTypes?: boolean } = {}): JsObject => {
		const contexts: JsObject = {};
		const features: JsObject = {};
		const left: string[] = [];
		const extra: JsObject = {};

		for (const value of options.skipTypes ? [] : (prop.params.get("type") ?? [])) {
			const type = value.toLowerCase();

			if (type === "home") {
				contexts.private = true;
			} else if (type === "work" || options.contexts?.includes(type)) {
				contexts[type] = true;
			} else if (type === "pref") {
				entry.pref = 1;
			} else if (options.features && FEATURES[type]) {
				features[FEATURES[type]] = true;
			} else if (!(prop.name === "EMAIL" && type === "internet") && type) {
				left.push(value);
			}
		}

		const pref = prop.params.get("pref")?.[0];

		if (pref && /^(?:[1-9]\d?|100)$/u.test(pref)) {
			entry.pref = Number(pref);
		}

		if (Object.keys(contexts).length > 0) {
			entry.contexts = contexts;
		}

		if (Object.keys(features).length > 0) {
			entry.features = features;
		}

		if (left.length > 0) {
			extra.type = single(left);
		}

		for (const [name, values] of prop.params) {
			if (!["type", "pref", "prop-id", ...used].includes(name)) {
				extra[name] = single(values);
			}
		}

		if (prop.group) {
			const label = labels.get(prop.group.toLowerCase());

			if ((shared.get(prop.group.toLowerCase()) ?? 0) > 1) {
				extra.group = prop.group;
			}

			if (label !== undefined) {
				entry.label = label.text;
				labelled.add(prop.group.toLowerCase());

				if (label.builtIn) {
					entry[BUILT_IN_LABEL] = true;
				}
			}
		}

		if (Object.keys(extra).length > 0) {
			entry.vCardParams = extra;
		}

		return entry;
	};
	const add = (prop: Prop, entry: JsObject) => {
		const map = MAPS[prop.name]![0];
		const target = map === "pronouns" ? speakToAs : card;
		const entries = isObject(target[map]) ? (target[map] as JsObject) : {};
		entries[idFor(prop)] = entry;
		target[map] = entries;
	};
	const name = (): JsObject => {
		const current = isObject(card.name) ? card.name : {};
		card.name = current;
		return current;
	};

	for (const prop of props) {
		const derived = (prop.params.get("derived")?.[0] ?? "").toLowerCase() === "true";

		switch (prop.name) {
			case "UID":
				card.uid = unescapeValue(prop.value);
				break;
			case "KIND":
			case "X-ADDRESSBOOKSERVER-KIND":
				card.kind = unescapeValue(prop.value).trim().toLowerCase();
				break;
			case "MEMBER":
			case "X-ADDRESSBOOKSERVER-MEMBER": {
				const members = isObject(card.members) ? card.members : {};
				members[uriValue(prop.value)] = true;
				card.members = members;
				break;
			}
			case "PRODID":
				card.prodId = unescapeValue(prop.value);
				break;
			case "LANGUAGE":
				card.language = unescapeValue(prop.value);
				break;
			case "REV":
			case "CREATED": {
				const utc = utcFrom(prop.value);

				if (utc) {
					card[prop.name === "REV" ? "updated" : "created"] = utc;
				} else {
					raw(prop);
				}

				break;
			}
			case "FN":
				if (derived) {
					break;
				}

				if (fullName) {
					raw(prop);
				} else {
					name().full = unescapeValue(prop.value);
					fullName = true;
				}

				break;
			case "N": {
				if (derived || (isObject(card.name) && card.name.components !== undefined)) {
					if (!derived) {
						raw(prop);
					}

					break;
				}

				const parsed = structured(lists(prop.value), NAME, new Set(), prop.params.get("jscomps")?.[0]);
				const target = name();
				const extra: JsObject = {};

				if (parsed.components.length > 0) {
					target.components = parsed.components;
				}

				if (parsed.ordered) {
					target.isOrdered = true;

					if (parsed.ordered.separator !== null) {
						target.defaultSeparator = parsed.ordered.separator;
					}
				}

				for (const [param, values] of prop.params) {
					if (param !== "jscomps") {
						extra[param] = single(values);
					}
				}

				if (Object.keys(extra).length > 0) {
					target.vCardParams = extra;
				}

				break;
			}
			case "NICKNAME": {
				const names = splitRaw(prop.value, ",").map(unescapeValue).filter(Boolean);

				for (const [index, value] of names.entries()) {
					const part = index === 0 ? prop : { ...prop, params: new Map([...prop.params].filter(([param]) => param !== "prop-id")) };
					add(part, common(part, { name: value }, []));
				}

				break;
			}
			case "ORG": {
				const [first = "", ...units] = splitRaw(prop.value, ";").map(unescapeValue);
				const entry: JsObject = {};

				if (first) {
					entry.name = first;
				}

				if (units.some(Boolean)) {
					entry.units = units.filter(Boolean).map((unit) => ({ name: unit }));
				}

				add(prop, common(prop, entry, []));
				break;
			}
			case "TITLE":
			case "ROLE":
				add(prop, common(prop, { name: unescapeValue(prop.value), kind: prop.name.toLowerCase() }, []));
				break;
			case "EMAIL":
				add(prop, common(prop, { address: unescapeValue(prop.value).trim() }, []));
				break;
			case "TEL": {
				const number = unescapeValue(prop.value).trim();
				add(prop, common(prop, { number }, SCHEME.test(number) ? ["value"] : [], { features: true }));
				break;
			}
			case "ADR": {
				const values = lists(prop.value);
				const modern = values.slice(7).some((list) => list.some(Boolean));
				const parsed = structured(values, { kinds: ADDRESS_KINDS, shadows: [] }, new Set(modern ? [1, 2] : []), prop.params.get("jscomps")?.[0]);
				const entry: JsObject = {};
				const param = (key: string) => prop.params.get(key)?.[0];

				if (parsed.components.length > 0) {
					entry.components = parsed.components;
				}

				if (parsed.ordered) {
					entry.isOrdered = true;

					if (parsed.ordered.separator !== null) {
						entry.defaultSeparator = parsed.ordered.separator;
					}
				}

				for (const [key, property] of [
					["label", "full"],
					["cc", "countryCode"],
					["geo", "coordinates"],
					["tz", "timeZone"],
				] as const) {
					if (param(key) !== undefined) {
						entry[property] = param(key)!;
					}
				}

				add(prop, common(prop, entry, ["jscomps", "label", "cc", "geo", "tz"], { contexts: ["billing", "delivery"] }));
				break;
			}
			case "IMPP":
			case "SOCIALPROFILE": {
				const text = (prop.params.get("value")?.[0] ?? "").toLowerCase() === "text";
				const entry: JsObject = text ? { user: unescapeValue(prop.value) } : { uri: uriValue(prop.value) };
				const service = prop.params.get("service-type")?.[0];
				const user = prop.params.get("username")?.[0];

				if (service !== undefined) {
					entry.service = service;
				}

				if (user !== undefined && !text) {
					entry.user = user;
				}

				if (prop.name === "IMPP") {
					entry.vCardName = "impp";
				}

				add(prop, common(prop, entry, ["service-type", "value", ...(text ? [] : ["username"])]));
				break;
			}
			case "LANG":
				add(prop, common(prop, { language: unescapeValue(prop.value).trim() }, []));
				break;
			case "URL":
			case "CONTACT-URI":
				add(prop, common(prop, { ...(prop.name === "CONTACT-URI" && { kind: "contact" }), uri: uriValue(prop.value) }, ["value"]));
				break;
			case "PHOTO":
			case "LOGO":
			case "SOUND": {
				const [kind, family] = MEDIA[prop.name]!;
				const media = mediaFrom(prop, family);
				const inline = media.used.includes("encoding");
				const entry = common(prop, { kind, uri: media.uri, ...(media.mediaType && { mediaType: media.mediaType }) }, media.used, { skipTypes: inline });

				if (inline && (prop.params.get("type") ?? []).some((value) => value.toLowerCase() === "pref")) {
					entry.pref = 1;
				}

				add(prop, entry);
				break;
			}
			case "BDAY":
			case "ANNIVERSARY":
			case "DEATHDATE": {
				const date = dateFrom(prop.value, prop.params.get("x-apple-omit-year")?.[0]);

				if (date) {
					add(prop, common(prop, { kind: ANNIVERSARIES[prop.name]!, date }, ["value", "x-apple-omit-year"]));
				} else {
					raw(prop);
				}

				break;
			}
			case "NOTE":
				add(prop, common(prop, { note: unescapeValue(prop.value) }, []));
				break;
			case "CATEGORIES": {
				const keywords = isObject(card.keywords) ? card.keywords : {};

				for (const value of splitRaw(prop.value, ",").map(unescapeValue)) {
					if (value) {
						keywords[value] = true;
					}
				}

				card.keywords = keywords;
				break;
			}
			case "KEY":
				if (prop.params.has("encoding")) {
					raw(prop);
				} else {
					const mediaType = prop.params.get("mediatype")?.[0];
					add(prop, common(prop, { uri: uriValue(prop.value), ...(mediaType && { mediaType }) }, ["value", "mediatype"]));
				}

				break;
			case "CALURI":
			case "FBURL":
				add(prop, common(prop, { kind: prop.name === "CALURI" ? "calendar" : "freeBusy", uri: uriValue(prop.value) }, ["value"]));
				break;
			case "CALADRURI":
				add(prop, common(prop, { uri: uriValue(prop.value) }, ["value"]));
				break;
			case "SOURCE":
			case "ORG-DIRECTORY":
				add(prop, common(prop, { kind: prop.name === "SOURCE" ? "entry" : "directory", uri: uriValue(prop.value) }, ["value"]));
				break;
			case "RELATED": {
				const text = (prop.params.get("value")?.[0] ?? "").toLowerCase() === "text";
				const related = isObject(card.relatedTo) ? card.relatedTo : {};
				const relation: JsObject = {};

				for (const type of prop.params.get("type") ?? []) {
					if (type) {
						relation[type.toLowerCase()] = true;
					}
				}

				related[text ? unescapeValue(prop.value) : uriValue(prop.value)] = { relation };
				card.relatedTo = related;
				break;
			}
			case "GRAMGENDER":
				speakToAs.grammaticalGender = unescapeValue(prop.value).trim().toLowerCase();
				break;
			case "PRONOUNS":
				add(prop, common(prop, { pronouns: unescapeValue(prop.value) }, []));
				break;
			case "JSPROP": {
				const pointer = prop.params.get("jsptr")?.[0];

				try {
					if (pointer === undefined) {
						throw new Error("pointer");
					}

					patches.push([pointer, JSON.parse(unescapeValue(prop.value)) as JsonValue]);
				} catch {
					raw(prop);
				}

				break;
			}
			case "X-ABLABEL":
				break;
			default:
				raw(prop);
		}
	}

	for (const prop of props) {
		if (prop.name === "X-ABLABEL" && !(prop.group && labelled.has(prop.group.toLowerCase()))) {
			raw(prop);
		}
	}

	if (Object.keys(speakToAs).length > 0) {
		card.speakToAs = speakToAs;
	}

	if (typeof card.uid !== "string" || card.uid === "") {
		card.uid = fallbackUid;
	}

	if (unconverted.length > 0) {
		card.vCardProps = unconverted;
	}

	for (const [pointer, value] of patches) {
		patchValue(card, pointer, value);
	}

	return card;
}

function tokens(pointer: string): string[] {
	return (pointer.startsWith("/") ? pointer.slice(1) : pointer).split("/").map((token) => token.replace(/~1/gu, "/").replace(/~0/gu, "~"));
}

function patchValue(card: JsObject, pointer: string, value: JsonValue): boolean {
	const path = tokens(pointer);
	const last = path.pop();
	let target: JsObject = card;

	if (last === undefined || last === "") {
		return false;
	}

	for (const token of path) {
		const next = Object.hasOwn(target, token) ? target[token] : undefined;

		if (!isObject(next)) {
			return false;
		}

		target = next;
	}

	if (value === null) {
		delete target[last];
	} else {
		target[last] = value;
	}

	return true;
}

export function patchJsContact(card: JsObject, patch: JsObject): JsObject | string {
	const copy = structuredClone(card);
	const paths = Object.keys(patch);

	for (const path of paths) {
		if (paths.some((other) => other !== path && path.startsWith(`${other}/`))) {
			return path;
		}

		if (!patchValue(copy, path, patch[path]!)) {
			return path;
		}
	}

	return copy;
}

function difference(target: JsonValue | undefined, back: JsonValue | undefined, path: string, patch: Array<[string, JsonValue]>): void {
	if (same(target, back)) {
		return;
	}

	if (isObject(target) && isObject(back)) {
		for (const key of new Set([...Object.keys(target), ...Object.keys(back)])) {
			difference(target[key], back[key], `${path}/${key.replace(/~/gu, "~0").replace(/\//gu, "~1")}`, patch);
		}

		return;
	}

	patch.push([path.slice(1), target === undefined ? null : target]);
}

function text(value: JsonValue | undefined): string | null {
	return typeof value === "string" && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(value) ? value : null;
}

function uri(value: JsonValue | undefined): string | null {
	return typeof value === "string" && value !== "" && !/[\u0000-\u0020]/u.test(value) ? value : null;
}

function derivedName(card: JsObject): string {
	const name = isObject(card.name) ? card.name : {};
	const components = Array.isArray(name.components) ? name.components.filter(isObject) : [];
	const value = (kind: string) =>
		components.filter((component) => component.kind === kind && typeof component.value === "string").map((component) => component.value as string);
	const ordered =
		name.isOrdered === true
			? components
					.map((component, index) => {
						const separator = typeof name.defaultSeparator === "string" ? name.defaultSeparator : " ";
						const next = components[index + 1];
						const plain = component.kind !== "separator" && next && next.kind !== "separator";
						return `${typeof component.value === "string" ? component.value : ""}${plain ? separator : ""}`;
					})
					.join("")
			: [
					...value("title"),
					...value("given"),
					...value("given2"),
					...value("surname"),
					...value("surname2"),
					...value("generation"),
					...value("credential"),
				].join(" ");
	const first = (map: JsonValue | undefined, key: string) =>
		isObject(map)
			? (Object.values(map)
					.map((entry) => (isObject(entry) && typeof entry[key] === "string" ? entry[key] : ""))
					.find(Boolean) ?? "")
			: "";
	return ordered.trim() || first(card.organizations, "name") || first(card.emails, "address") || first(card.phones, "number");
}

export function jsContactToVCard(card: JsObject): string {
	const body: string[] = [];
	const groups = new Set<string>();
	let generated = 0;
	const collect = (value: JsonValue | undefined) => {
		if (Array.isArray(value)) {
			value.forEach(collect);
		} else if (isObject(value)) {
			if (typeof value.group === "string") {
				groups.add(value.group.toLowerCase());
			}

			Object.values(value).forEach(collect);
		}
	};
	collect(card);
	const freshGroup = (): string => {
		let group: string;

		do {
			generated += 1;
			group = `item${generated}`;
		} while (groups.has(group));

		groups.add(group);
		return group;
	};
	const line = (group: string, name: string, params: Array<[string, string[]]>, value: string) => {
		const head = params
			.filter(([, values]) => values.length > 0)
			.map(([param, values]) => `;${param.toUpperCase()}=${values.map(paramText).join(",")}`)
			.join("");
		body.push(`${group ? `${group}.` : ""}${name}${head}:${value.replace(/\r?\n/gu, "\\n")}`);
	};
	const entryLine = (
		name: string,
		entry: JsObject,
		value: string,
		options: { id?: string; types?: string[]; params?: Array<[string, string[]]>; contexts?: string[]; rawPref?: boolean } = {},
	) => {
		const extra = isObject(entry.vCardParams) ? entry.vCardParams : {};
		const label = text(entry.label);
		const group = typeof extra.group === "string" && GROUP.test(extra.group) ? extra.group : label !== null ? freshGroup() : "";
		const types: string[] = [];
		const params: Array<[string, string[]]> = [...(options.params ?? [])];

		for (const [context, on] of Object.entries(isObject(entry.contexts) ? entry.contexts : {})) {
			if (on === true && (context === "private" || context === "work" || options.contexts?.includes(context))) {
				types.push(context === "private" ? "home" : context);
			}
		}

		types.push(...(options.types ?? []));

		if (typeof extra.type === "string") {
			types.push(extra.type);
		} else if (Array.isArray(extra.type)) {
			types.push(...extra.type.filter((value): value is string => typeof value === "string"));
		}

		if (entry.pref === 1 && !options.rawPref) {
			types.push("pref");
		} else if (typeof entry.pref === "number" && Number.isInteger(entry.pref) && entry.pref >= 1 && entry.pref <= 100) {
			params.push(["PREF", [String(entry.pref)]]);
		}

		for (const [param, values] of Object.entries(extra)) {
			const list =
				typeof values === "string" ? [values] : Array.isArray(values) && values.every((item) => typeof item === "string") ? (values as string[]) : null;

			if (list && PARAM_NAME.test(param) && !["group", "type", "pref", "prop-id"].includes(param.toLowerCase())) {
				params.push([param, list]);
			}
		}

		if (options.id !== undefined) {
			params.push(["PROP-ID", [options.id]]);
		}

		line(group, name, [["TYPE", types], ...params], value);

		if (label !== null && group) {
			line(group, "X-ABLabel", [], escapeValue(entry[BUILT_IN_LABEL] === true ? `_$!<${label}>!$_` : label));
		}
	};
	const each = (map: string, source: JsonValue | undefined, emit: (entry: JsObject, id: string | undefined) => void) => {
		const prefix = PREFIXES[map]!;
		let count = 0;

		for (const [id, entry] of Object.entries(isObject(source) ? source : {})) {
			if (!isObject(entry) || !ID.test(id)) {
				continue;
			}

			const implicit = id === `${prefix}${count + 1}`;
			const before = body.length;
			emit(entry, implicit ? undefined : id);

			if (implicit && body.length > before) {
				count += 1;
			}
		}
	};
	const layout = (
		components: JsonValue | undefined,
		ordered: boolean,
		separator: JsonValue | undefined,
		slotOf: (kind: string) => number,
		size: number,
	): { slots: string[][]; jscomps: string | null } | null => {
		const list = Array.isArray(components) ? components : [];
		const slots: string[][] = Array.from({ length: size }, () => []);
		const entries: string[] = [];

		for (const component of list) {
			if (
				!isObject(component) ||
				typeof component.kind !== "string" ||
				text(component.value) === null ||
				Object.keys(component).some((key) => !["@type", "kind", "value"].includes(key))
			) {
				return null;
			}

			if (component.kind === "separator") {
				if (!ordered) {
					return null;
				}

				entries.push(`s,${escapeValue(component.value as string)}`);
				continue;
			}

			const slot = slotOf(component.kind);

			if (slot < 0 || component.value === "") {
				return null;
			}

			slots[slot]!.push(component.value as string);
			entries.push(slots[slot]!.length > 1 ? `${slot},${slots[slot]!.length - 1}` : String(slot));
		}

		const first = typeof separator === "string" ? `s,${escapeValue(separator)}` : "";
		return { slots, jscomps: ordered ? [first, ...entries].join(";") : null };
	};
	const joined = (slots: string[][]) => slots.map((values) => values.map(escapeValue).join(",")).join(";");
	const uid = text(card.uid) ?? "";
	const name = isObject(card.name) ? card.name : {};
	const full = text(name.full);
	const nameLayout = layout(name.components, name.isOrdered === true, name.defaultSeparator, (kind) => NAME.kinds.indexOf(kind), 7);
	const nameParams: Array<[string, string[]]> = [];

	for (const [param, values] of Object.entries(isObject(name.vCardParams) ? name.vCardParams : {})) {
		const list =
			typeof values === "string" ? [values] : Array.isArray(values) && values.every((item) => typeof item === "string") ? (values as string[]) : null;

		if (list && PARAM_NAME.test(param) && !["jscomps", "derived"].includes(param.toLowerCase())) {
			nameParams.push([param, list]);
		}
	}

	if (typeof card.prodId === "string") {
		line("", "PRODID", [], escapeValue(card.prodId));
	}

	line("", "UID", [], escapeValue(uid));

	if (card.kind === "group") {
		line("", "X-ADDRESSBOOKSERVER-KIND", [], "group");
	} else if (typeof card.kind === "string" && /^[a-z0-9-]+$/u.test(card.kind)) {
		line("", "KIND", [], card.kind);
	}

	if (full !== null) {
		line("", "FN", [], escapeValue(full));
	} else {
		line("", "FN", [["DERIVED", ["TRUE"]]], escapeValue(derivedName(card)));
	}

	if (nameLayout && nameLayout.slots.some((values) => values.length > 0)) {
		const slots = nameLayout.slots.map((values) => [...values]);
		slots[0]!.push(...slots[5]!);
		slots[4]!.push(...slots[6]!);
		const modern = slots[5]!.length > 0 || slots[6]!.length > 0;
		line(
			"",
			"N",
			[...(nameLayout.jscomps === null ? [] : ([["JSCOMPS", [nameLayout.jscomps]]] as Array<[string, string[]]>)), ...nameParams],
			joined(modern ? slots : slots.slice(0, 5)),
		);
	} else {
		const words = (full ?? derivedName(card)).trim().split(/\s+/u).filter(Boolean);
		const family = words.length > 1 ? words.at(-1)! : "";
		const given = words.length > 1 ? words.slice(0, -1).join(" ") : (words[0] ?? "");
		line("", "N", [["DERIVED", ["TRUE"]]], `${escapeValue(family)};${escapeValue(given)};;;`);
	}

	each("nicknames", card.nicknames, (entry, id) => {
		const value = text(entry.name);

		if (value) {
			entryLine("NICKNAME", entry, escapeValue(value), { ...(id !== undefined && { id }) });
		}
	});
	each("organizations", card.organizations, (entry, id) => {
		const value = entry.name === undefined ? "" : text(entry.name);
		const units = entry.units === undefined ? [] : Array.isArray(entry.units) ? entry.units.map((unit) => (isObject(unit) ? text(unit.name) : null)) : [null];

		if (value !== null && units.every((unit) => unit)) {
			entryLine("ORG", entry, [value, ...(units as string[])].map(escapeValue).join(";"), { ...(id !== undefined && { id }) });
		}
	});
	each("titles", card.titles, (entry, id) => {
		const value = text(entry.name);

		if (value !== null && (entry.kind === "title" || entry.kind === "role")) {
			entryLine(entry.kind.toUpperCase(), entry, escapeValue(value), { ...(id !== undefined && { id }) });
		}
	});
	each("emails", card.emails, (entry, id) => {
		const value = text(entry.address);

		if (value) {
			entryLine("EMAIL", entry, escapeValue(value), { ...(id !== undefined && { id }) });
		}
	});
	each("phones", card.phones, (entry, id) => {
		const value = text(entry.number);
		const features = Object.entries(isObject(entry.features) ? entry.features : {})
			.filter(([feature, on]) => on === true && FEATURE_TYPES[feature])
			.map(([feature]) => FEATURE_TYPES[feature]!);

		if (value) {
			entryLine("TEL", entry, escapeValue(value), {
				...(id !== undefined && { id }),
				types: features,
				...(SCHEME.test(value) && { params: [["VALUE", ["uri"]]] }),
			});
		}
	});
	each("addresses", card.addresses, (entry, id) => {
		const kinds = Array.isArray(entry.components) ? entry.components.map((component) => (isObject(component) ? component.kind : null)) : [];
		const modern = kinds.some(
			(kind) => typeof kind === "string" && !["postOfficeBox", "apartment", "name", "locality", "region", "postcode", "country", "separator"].includes(kind),
		);
		const slotOf = (kind: string) => (modern ? ADDRESS_KINDS.lastIndexOf(kind) : ADDRESS_KINDS.indexOf(kind));
		const made = layout(entry.components, entry.isOrdered === true, entry.defaultSeparator, slotOf, modern ? 18 : 7);
		const params: Array<[string, string[]]> = [];

		if (!made) {
			return;
		}

		if (modern) {
			const list = (entry.components as JsObject[]).filter((component) => component.kind !== "separator");
			const combined = (wanted: string[]) =>
				list
					.filter((component) => wanted.includes(component.kind as string))
					.map((component) => component.value as string)
					.join(" ");
			made.slots[1] = [combined(EXTENDED_KINDS)].filter(Boolean);
			made.slots[2] = [combined(STREET_KINDS)].filter(Boolean);
		}

		if (made.jscomps !== null) {
			params.push(["JSCOMPS", [made.jscomps]]);
		}

		for (const [param, property] of [
			["LABEL", "full"],
			["CC", "countryCode"],
			["GEO", "coordinates"],
			["TZ", "timeZone"],
		] as const) {
			const value = text(entry[property]);

			if (value !== null) {
				params.push([param, [value]]);
			}
		}

		entryLine("ADR", entry, joined(made.slots), { ...(id !== undefined && { id }), params, contexts: ["billing", "delivery"] });
	});
	each("onlineServices", card.onlineServices, (entry, id) => {
		const impp = typeof entry.vCardName === "string" && entry.vCardName.toLowerCase() === "impp";
		const address = uri(entry.uri);
		const user = text(entry.user);
		const service = text(entry.service);
		const params: Array<[string, string[]]> = service === null ? [] : [["SERVICE-TYPE", [service]]];

		if (entry.vCardName !== undefined && !impp) {
			return;
		}

		if (address !== null) {
			entryLine(impp ? "IMPP" : "SOCIALPROFILE", entry, address, {
				...(id !== undefined && { id }),
				params: user === null ? params : [...params, ["USERNAME", [user]]],
			});
		} else if (user !== null && !impp) {
			entryLine("SOCIALPROFILE", entry, escapeValue(user), { ...(id !== undefined && { id }), params: [...params, ["VALUE", ["text"]]] });
		}
	});
	each("preferredLanguages", card.preferredLanguages, (entry, id) => {
		const value = text(entry.language);

		if (value) {
			entryLine("LANG", entry, escapeValue(value), { ...(id !== undefined && { id }) });
		}
	});
	each("links", card.links, (entry, id) => {
		const address = uri(entry.uri);

		if (address !== null && (entry.kind === undefined || entry.kind === "contact")) {
			entryLine(entry.kind === "contact" ? "CONTACT-URI" : "URL", entry, address, { ...(id !== undefined && { id }) });
		}
	});
	each("media", card.media, (entry, id) => {
		const property = Object.entries(MEDIA).find(([, [kind]]) => kind === entry.kind);
		const address = uri(entry.uri);
		const mediaType = text(entry.mediaType);
		const inline = address === null ? null : /^data:([a-z]+)\/([A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/u.exec(address);

		if (!property || address === null) {
			return;
		}

		if (
			inline &&
			inline[1] === property[1][1] &&
			(mediaType === null || mediaType === `${inline[1]}/${inline[2]!.toLowerCase()}`) &&
			inline[2] === inline[2]!.toLowerCase()
		) {
			entryLine(property[0], entry, inline[3]!, {
				...(id !== undefined && { id }),
				params: [
					["ENCODING", ["b"]],
					["TYPE", [inline[2]!.toUpperCase()]],
				],
				rawPref: true,
			});
		} else {
			entryLine(property[0], entry, address, {
				...(id !== undefined && { id }),
				params: [["VALUE", ["uri"]], ...(mediaType === null ? [] : ([["MEDIATYPE", [mediaType]]] as Array<[string, string[]]>))],
			});
		}
	});
	each("anniversaries", card.anniversaries, (entry, id) => {
		const property = Object.entries(ANNIVERSARIES).find(([, kind]) => kind === entry.kind)?.[0];
		const date = dateText(entry.date);

		if (property && date) {
			entryLine(property, entry, date.value, { ...(id !== undefined && { id }), ...(date.omitted && { params: [["X-APPLE-OMIT-YEAR", [OMITTED_YEAR]]] }) });
		}
	});
	each("notes", card.notes, (entry, id) => {
		const value = text(entry.note);

		if (value !== null) {
			entryLine("NOTE", entry, escapeValue(value), { ...(id !== undefined && { id }) });
		}
	});
	each("cryptoKeys", card.cryptoKeys, (entry, id) => {
		const address = uri(entry.uri);
		const mediaType = text(entry.mediaType);

		if (address !== null) {
			entryLine("KEY", entry, address, {
				...(id !== undefined && { id }),
				params: [["VALUE", ["uri"]], ...(mediaType === null ? [] : ([["MEDIATYPE", [mediaType]]] as Array<[string, string[]]>))],
			});
		}
	});
	each("calendars", card.calendars, (entry, id) => {
		const address = uri(entry.uri);

		if (address !== null && (entry.kind === "calendar" || entry.kind === "freeBusy")) {
			entryLine(entry.kind === "calendar" ? "CALURI" : "FBURL", entry, address, { ...(id !== undefined && { id }) });
		}
	});
	each("schedulingAddresses", card.schedulingAddresses, (entry, id) => {
		const address = uri(entry.uri);

		if (address !== null) {
			entryLine("CALADRURI", entry, address, { ...(id !== undefined && { id }) });
		}
	});
	each("directories", card.directories, (entry, id) => {
		const address = uri(entry.uri);

		if (address !== null && (entry.kind === "entry" || entry.kind === "directory")) {
			entryLine(entry.kind === "entry" ? "SOURCE" : "ORG-DIRECTORY", entry, address, { ...(id !== undefined && { id }) });
		}
	});

	const speakToAs = isObject(card.speakToAs) ? card.speakToAs : {};

	if (typeof speakToAs.grammaticalGender === "string" && /^[a-z]+$/u.test(speakToAs.grammaticalGender)) {
		line("", "GRAMGENDER", [], speakToAs.grammaticalGender.toUpperCase());
	}

	each("pronouns", speakToAs.pronouns, (entry, id) => {
		const value = text(entry.pronouns);

		if (value) {
			entryLine("PRONOUNS", entry, escapeValue(value), { ...(id !== undefined && { id }) });
		}
	});

	for (const [target, relation] of Object.entries(isObject(card.relatedTo) ? card.relatedTo : {})) {
		const types =
			isObject(relation) && isObject(relation.relation)
				? Object.entries(relation.relation)
						.filter(([type, on]) => on === true && /^[a-z0-9-]+$/u.test(type))
						.map(([type]) => type)
				: null;
		const address = uri(target);

		if (types && text(target) !== null && target !== "") {
			line(
				"",
				"RELATED",
				[["TYPE", types], ...(address !== null && SCHEME.test(address) ? [] : ([["VALUE", ["text"]]] as Array<[string, string[]]>))],
				address !== null && SCHEME.test(address) ? address : escapeValue(target),
			);
		}
	}

	for (const [member, on] of Object.entries(isObject(card.members) ? card.members : {})) {
		if (on === true && uri(member) !== null) {
			line("", "X-ADDRESSBOOKSERVER-MEMBER", [], member);
		}
	}

	const keywords = Object.entries(isObject(card.keywords) ? card.keywords : {})
		.filter(([keyword, on]) => on === true && text(keyword) !== null && keyword !== "")
		.map(([keyword]) => escapeValue(keyword));

	if (keywords.length > 0) {
		line("", "CATEGORIES", [], keywords.join(","));
	}

	for (const prop of Array.isArray(card.vCardProps) ? card.vCardProps : []) {
		if (
			!Array.isArray(prop) ||
			prop.length < 4 ||
			typeof prop[0] !== "string" ||
			!PARAM_NAME.test(prop[0]) ||
			!isObject(prop[1]) ||
			typeof prop[2] !== "string"
		) {
			continue;
		}

		const [name, given, type, ...values] = prop as [string, JsObject, string, ...JsonValue[]];
		const upper = name.toUpperCase();
		const flat = (value: JsonValue, separator: string): string | null =>
			typeof value === "string"
				? type === "text"
					? escapeValue(value)
					: value
				: Array.isArray(value)
					? ((parts) => (parts.every((part) => part !== null) ? parts.join(separator) : null))(value.map((part) => flat(part, ",")))
					: typeof value === "number" || typeof value === "boolean"
						? String(value)
						: null;
		const parts = values.map((value) => flat(value, ";"));
		const params: Array<[string, string[]]> = [];
		const group = typeof given.group === "string" && GROUP.test(given.group) ? given.group : "";

		if (["BEGIN", "END", "VERSION", "UID", "JSPROP"].includes(upper) || parts.some((part) => part === null) || !PARAM_NAME.test(type)) {
			continue;
		}

		for (const [param, value] of Object.entries(given)) {
			const list = typeof value === "string" ? [value] : Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : null;

			if (list && PARAM_NAME.test(param) && param.toLowerCase() !== "group" && param.toLowerCase() !== "value") {
				params.push([param, list]);
			}
		}

		line(group, upper, [...params, ...(type === "unknown" ? [] : ([["VALUE", [type]]] as Array<[string, string[]]>))], parts.join(","));
	}

	const created = typeof card.created === "string" ? stamp(card.created) : null;
	const updated = typeof card.updated === "string" ? stamp(card.updated) : null;

	if (typeof card.language === "string" && /^[A-Za-z0-9-]+$/u.test(card.language)) {
		line("", "LANGUAGE", [], card.language);
	}

	if (created) {
		line("", "CREATED", [], created);
	}

	if (updated) {
		line("", "REV", [], updated);
	}

	const assemble = (extra: string[]) => `${["BEGIN:VCARD", "VERSION:3.0", ...body, ...extra, "END:VCARD"].map(fold).join("\r\n")}\r\n`;
	const back = vcardToJsContact(assemble([]), uid) ?? {};
	const patch: Array<[string, JsonValue]> = [];

	for (const key of new Set([...Object.keys(card), ...Object.keys(back)])) {
		if (key !== "@type" && key !== "version") {
			difference(card[key], back[key], `/${key.replace(/~/gu, "~0").replace(/\//gu, "~1")}`, patch);
		}
	}

	return assemble(patch.map(([pointer, value]) => `JSPROP;JSPTR="${caretEncode(pointer)}":${escapeValue(JSON.stringify(value))}`));
}

type Shape =
	| "string"
	| "text"
	| "boolean"
	| "uint"
	| "utc"
	| "any"
	| "set"
	| { map: Shape; ids?: boolean }
	| { list: Shape }
	| { fields: Record<string, Shape>; required?: string[] };

const COMMON: Record<string, Shape> = { "@type": "string", contexts: "set", pref: "uint", label: "string", vCardParams: "any", vCardName: "string" };
const COMPONENT: Shape = { fields: { "@type": "string", kind: "string", value: "string", phonetic: "string" }, required: ["kind", "value"] };
const ADDRESS: Shape = {
	fields: {
		...COMMON,
		components: { list: COMPONENT },
		isOrdered: "boolean",
		defaultSeparator: "string",
		full: "string",
		countryCode: "string",
		coordinates: "string",
		timeZone: "string",
		phoneticSystem: "string",
		phoneticScript: "string",
	},
};
const RESOURCE: Record<string, Shape> = { ...COMMON, kind: "string", uri: "string", mediaType: "string", listAs: "uint", blobId: "string" };
const entries = (fields: Record<string, Shape>, required: string[] = []): Shape => ({ map: { fields: { ...COMMON, ...fields }, required }, ids: true });
const CARD: Record<string, Shape> = {
	"@type": "string",
	version: "string",
	uid: "text",
	kind: "string",
	language: "string",
	prodId: "string",
	created: "utc",
	updated: "utc",
	members: "set",
	keywords: "set",
	name: {
		fields: {
			"@type": "string",
			full: "string",
			components: { list: COMPONENT },
			isOrdered: "boolean",
			defaultSeparator: "string",
			sortAs: { map: "string" },
			phoneticSystem: "string",
			phoneticScript: "string",
			vCardParams: "any",
		},
	},
	nicknames: entries({ name: "string" }, ["name"]),
	organizations: entries({
		name: "string",
		sortAs: "string",
		units: { list: { fields: { "@type": "string", name: "string", sortAs: "string" }, required: ["name"] } },
	}),
	titles: entries({ name: "string", kind: "string", organizationId: "string" }, ["name"]),
	emails: entries({ address: "string" }, ["address"]),
	phones: entries({ number: "string", features: "set" }, ["number"]),
	onlineServices: entries({ service: "string", uri: "string", user: "string" }),
	preferredLanguages: entries({ language: "string" }, ["language"]),
	calendars: { map: { fields: RESOURCE, required: ["kind", "uri"] }, ids: true },
	schedulingAddresses: entries({ uri: "string" }, ["uri"]),
	cryptoKeys: { map: { fields: RESOURCE, required: ["uri"] }, ids: true },
	directories: { map: { fields: RESOURCE, required: ["kind", "uri"] }, ids: true },
	links: { map: { fields: RESOURCE, required: ["uri"] }, ids: true },
	media: { map: { fields: RESOURCE, required: ["kind"] }, ids: true },
	addresses: { map: ADDRESS, ids: true },
	anniversaries: entries(
		{ kind: "string", place: ADDRESS, date: { fields: { "@type": "string", year: "uint", month: "uint", day: "uint", calendarScale: "string", utc: "utc" } } },
		["kind", "date"],
	),
	notes: entries({ note: "string", created: "utc", author: { fields: { "@type": "string", name: "string", uri: "string" } } }, ["note"]),
	personalInfo: entries({ kind: "string", value: "string", level: "string", listAs: "uint" }, ["kind", "value"]),
	relatedTo: { map: { fields: { "@type": "string", relation: "set" } } },
	speakToAs: { fields: { "@type": "string", grammaticalGender: "string", pronouns: entries({ pronouns: "string" }, ["pronouns"]) } },
	localizations: { map: { map: "any" } },
	vCardProps: { list: "any" },
};

function fits(value: JsonValue | undefined, shape: Shape): boolean {
	if (shape === "any") {
		return value !== undefined;
	}

	if (shape === "string") {
		return typeof value === "string";
	}

	if (shape === "text") {
		return typeof value === "string" && value !== "" && value.length <= 250 && !/[\u0000-\u001F]/u.test(value);
	}

	if (shape === "boolean") {
		return typeof value === "boolean";
	}

	if (shape === "uint") {
		return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
	}

	if (shape === "utc") {
		return typeof value === "string" && UTC.test(value) && !Number.isNaN(Date.parse(value));
	}

	if (shape === "set") {
		return isObject(value) && Object.values(value).every((item) => item === true);
	}

	if ("list" in shape) {
		return Array.isArray(value) && value.every((item) => fits(item, shape.list));
	}

	if (!isObject(value)) {
		return false;
	}

	if ("map" in shape) {
		return Object.entries(value).every(([key, item]) => (!shape.ids || ID.test(key)) && fits(item, shape.map));
	}

	return (
		(shape.required ?? []).every((key) => value[key] !== undefined) &&
		Object.entries(value).every(([key, item]) => {
			const field = shape.fields[key];
			return field === undefined || fits(item, field);
		})
	);
}

export function invalidJsContactProperties(card: JsObject): string[] {
	const invalid = Object.keys(card).filter((key) => {
		const shape = CARD[key];
		return shape !== undefined && !fits(card[key], shape);
	});

	if (card["@type"] !== undefined && card["@type"] !== "Card") {
		invalid.push("@type");
	}

	if (card.version !== undefined && card.version !== "1.0") {
		invalid.push("version");
	}

	if (isObject(card.anniversaries)) {
		const dated = Object.values(card.anniversaries).every((entry) => {
			const date = isObject(entry) && isObject(entry.date) ? entry.date : {};
			return date["@type"] === "Timestamp" ? typeof date.utc === "string" : date.utc === undefined && (date.year ?? date.month ?? date.day) !== undefined;
		});

		if (!dated && !invalid.includes("anniversaries")) {
			invalid.push("anniversaries");
		}
	}

	return [...new Set(invalid)];
}
