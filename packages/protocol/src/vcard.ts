export interface ContactCard {
	uid: string;
	name: string;
	emails: string[];
	phones: string[];
	organization: string;
	note: string;
}

export interface ContactCardInput {
	name: string;
	emails: string[];
	phones: string[];
	organization: string;
	note: string;
}

export interface VCardLine {
	group: string;
	name: string;
	params: string;
	value: string;
	raw: string;
}

export const MAX_VCARD_BYTES = 256 * 1024;
export const MAX_CONTACT_FIELD = 200;
export const MAX_CONTACT_NOTE = 4000;
export const MAX_CONTACT_VALUES = 20;
const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/u;
const PHONE = /^[+0-9()./\s-]{3,40}$/u;
const MANAGED = new Set(["FN", "N", "EMAIL", "TEL", "ORG", "NOTE", "UID", "VERSION", "REV", "PRODID"]);
const STALE_POINTER = /JSPTR="?\/?(?:name|emails|phones|organizations|notes|updated|prodId)(?:[\/";]|$)/iu;

function unfold(text: string): string[] {
	return text
		.replace(/\r?\n[ \t]/gu, "")
		.split(/\r?\n/u)
		.filter((line) => line.length > 0);
}

function parseLine(raw: string): VCardLine | null {
	const colon = quotedIndex(raw, ":");

	if (colon < 1) {
		return null;
	}

	const head = raw.slice(0, colon);
	const semicolon = quotedIndex(head, ";");
	const property = semicolon === -1 ? head : head.slice(0, semicolon);
	const dot = property.lastIndexOf(".");
	return {
		group: dot === -1 ? "" : property.slice(0, dot),
		name: (dot === -1 ? property : property.slice(dot + 1)).toUpperCase(),
		params: semicolon === -1 ? "" : head.slice(semicolon + 1),
		value: raw.slice(colon + 1),
		raw,
	};
}

function quotedIndex(text: string, character: string): number {
	let quoted = false;

	for (let index = 0; index < text.length; index += 1) {
		if (text[index] === '"') {
			quoted = !quoted;
		} else if (!quoted && text[index] === character) {
			return index;
		}
	}

	return -1;
}

export function unescapeValue(value: string): string {
	return value.replace(/\\([\\,;nN])/gu, (_match, character: string) => (character === "n" || character === "N" ? "\n" : character));
}

export function escapeValue(value: string): string {
	return value.replace(/\\/gu, "\\\\").replace(/;/gu, "\\;").replace(/,/gu, "\\,").replace(/\r?\n/gu, "\\n");
}

function splitComponents(value: string): string[] {
	const parts: string[] = [];
	let current = "";

	for (let index = 0; index < value.length; index += 1) {
		const character = value[index]!;

		if (character === "\\" && index + 1 < value.length) {
			current += character + value[index + 1];
			index += 1;
		} else if (character === ";") {
			parts.push(current);
			current = "";
		} else {
			current += character;
		}
	}

	return [...parts, current].map(unescapeValue);
}

export function fold(line: string): string {
	const bytes = new TextEncoder().encode(line);

	if (bytes.length <= 75) {
		return line;
	}

	const pieces: string[] = [];
	let current = "";
	let size = 0;

	for (const character of line) {
		const length = new TextEncoder().encode(character).length;

		if (size + length > (pieces.length === 0 ? 75 : 74)) {
			pieces.push(current);
			current = "";
			size = 0;
		}

		current += character;
		size += length;
	}

	return [...pieces, current].join("\r\n ");
}

export function cardLines(text: string): VCardLine[] | null {
	if (new TextEncoder().encode(text).length > MAX_VCARD_BYTES) {
		return null;
	}

	const lines = unfold(text).map(parseLine);

	if (lines.some((line) => line === null)) {
		return null;
	}

	const parsed = lines as VCardLine[];
	const begins = parsed.filter((line) => line.name === "BEGIN" && line.value.trim().toUpperCase() === "VCARD").length;
	const first = parsed[0];
	const last = parsed.at(-1);

	if (
		begins !== 1 ||
		first?.name !== "BEGIN" ||
		first.value.trim().toUpperCase() !== "VCARD" ||
		last?.name !== "END" ||
		last.value.trim().toUpperCase() !== "VCARD"
	) {
		return null;
	}

	return parsed;
}

function clip(value: string, limit = MAX_CONTACT_FIELD): string {
	return value.trim().slice(0, limit);
}

export function parseVCard(text: string): ContactCard | null {
	const lines = cardLines(text);

	if (!lines) {
		return null;
	}

	const values = (name: string) => lines.filter((line) => line.name === name);
	const single = (name: string) => values(name)[0];
	const fullName = single("FN");
	const structured = single("N");
	const name = fullName
		? unescapeValue(fullName.value)
		: structured
			? ((parts) => [parts[1], parts[2], parts[0]].filter((part) => part?.trim()).join(" "))(splitComponents(structured.value))
			: "";
	const emails = values("EMAIL")
		.map((line) =>
			unescapeValue(line.value)
				.trim()
				.replace(/^mailto:/iu, ""),
		)
		.filter((address) => EMAIL.test(address));
	const phones = values("TEL")
		.map((line) => unescapeValue(line.value).trim().replace(/^tel:/iu, ""))
		.filter((phone) => phone.length > 0);
	const organization = single("ORG");

	return {
		uid: clip(unescapeValue(single("UID")?.value ?? ""), 250),
		name: clip(name),
		emails: [...new Set(emails.map((address) => address.toLowerCase()))].slice(0, MAX_CONTACT_VALUES),
		phones: phones.map((phone) => clip(phone, 40)).slice(0, MAX_CONTACT_VALUES),
		organization: organization ? clip(splitComponents(organization.value).filter(Boolean).join(", ")) : "",
		note: clip(unescapeValue(single("NOTE")?.value ?? ""), MAX_CONTACT_NOTE),
	};
}

export function validContactInput(value: unknown): ContactCardInput | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return null;
	}

	const record = value as Record<string, unknown>;
	const keys = Object.keys(record);
	const text = (item: unknown, limit: number) => (typeof item === "string" && item.length <= limit ? item.trim() : null);
	const list = (item: unknown, valid: RegExp) =>
		Array.isArray(item) && item.length <= MAX_CONTACT_VALUES && item.every((entry) => typeof entry === "string" && valid.test(entry.trim()))
			? [...new Set((item as string[]).map((entry) => entry.trim()))]
			: null;
	const name = text(record.name, MAX_CONTACT_FIELD);
	const organization = text(record.organization, MAX_CONTACT_FIELD);
	const note = text(record.note, MAX_CONTACT_NOTE);
	const emails = list(record.emails, EMAIL);
	const phones = list(record.phones, PHONE);

	if (
		keys.length !== 5 ||
		!keys.every((key) => ["name", "emails", "phones", "organization", "note"].includes(key)) ||
		name === null ||
		organization === null ||
		note === null ||
		!emails ||
		!phones ||
		(!name && emails.length === 0 && phones.length === 0 && !organization)
	) {
		return null;
	}

	return { name, emails: emails.map((address) => address.toLowerCase()), phones, organization, note };
}

export function buildVCard(uid: string, contact: ContactCardInput, existing = "", now = new Date()): string {
	const kept = (existing ? (cardLines(existing) ?? []) : []).filter(
		(line) =>
			line.name !== "BEGIN" &&
			line.name !== "END" &&
			!MANAGED.has(line.name) &&
			!(line.group && line.name.startsWith("X-AB")) &&
			!(line.name === "JSPROP" && STALE_POINTER.test(line.params)),
	);
	const name = contact.name || contact.organization || contact.emails[0] || contact.phones[0] || "Contact";
	const parts = name.split(/\s+/u);
	const family = parts.length > 1 ? parts.at(-1)! : "";
	const given = parts.length > 1 ? parts.slice(0, -1).join(" ") : name;
	const lines = [
		"BEGIN:VCARD",
		"VERSION:3.0",
		"PRODID:-//RabbitMail//Contacts//EN",
		`UID:${escapeValue(uid)}`,
		`FN:${escapeValue(name)}`,
		`N:${escapeValue(family)};${escapeValue(given)};;;`,
		...contact.emails.map((address) => `EMAIL;TYPE=INTERNET:${escapeValue(address)}`),
		...contact.phones.map((phone) => `TEL;TYPE=VOICE:${escapeValue(phone)}`),
		...(contact.organization ? [`ORG:${escapeValue(contact.organization)}`] : []),
		...(contact.note ? [`NOTE:${escapeValue(contact.note)}`] : []),
		...kept.map((line) => line.raw),
		`REV:${now
			.toISOString()
			.replace(/[-:]/gu, "")
			.replace(/\.\d{3}/u, "")}`,
		"END:VCARD",
	];
	return `${lines.map(fold).join("\r\n")}\r\n`;
}
