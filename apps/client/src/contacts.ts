import type { MailMessage } from "./data.ts";

export interface Contact {
	address: string;
	name: string;
	sent: number;
	received: number;
	last: number;
}

const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/u;
const DAY = 24 * 60 * 60 * 1000;

function clean(address: string): string | null {
	const value = (/<([^>]+)>/u.exec(address)?.[1] ?? address).trim().toLowerCase();
	return ADDRESS.test(value) ? value : null;
}

export function buildContacts(messages: MailMessage[], own: Set<string>): Map<string, Contact> {
	const contacts = new Map<string, Contact>();

	const note = (raw: string, name: string, kind: "sent" | "received", time: number) => {
		const address = clean(raw);

		if (!address || own.has(address) || /^(?:no-?reply|mailer-daemon|postmaster|bounces?)[@+.-]/u.test(address)) {
			return;
		}

		const contact = contacts.get(address) ?? { address, name: "", sent: 0, received: 0, last: 0 };
		contact[kind]++;
		contact.last = Math.max(contact.last, time);

		if (name && name.toLowerCase() !== address && (!contact.name || kind === "received")) {
			contact.name = name.trim();
		}

		contacts.set(address, contact);
	};

	for (const message of messages) {
		const time = message.sortTime ?? 0;
		const fromMe = message.folder === "sent" || message.folder === "drafts" || own.has(clean(message.senderAddress) ?? "");

		if (fromMe) {
			if (message.folder === "drafts") {
				continue;
			}

			for (const address of [...message.recipients, ...(message.cc ?? [])]) {
				note(address, "", "sent", time);
			}
		} else if (message.folder !== "junk" && message.analysis?.rating !== "dangerous") {
			note(message.senderAddress, message.sender, "received", time);
		}
	}

	return contacts;
}

function score(contact: Contact, now: number): number {
	const age = Math.max(0, now - contact.last) / DAY;
	return (contact.sent * 3 + contact.received) / (1 + age / 30);
}

export function suggestContacts(contacts: Map<string, Contact>, query: string, exclude: string[], limit = 6, now = Date.now()): Contact[] {
	const needle = query.trim().toLowerCase();

	if (!needle) {
		return [];
	}

	const skip = new Set(exclude.map((address) => clean(address)).filter((address): address is string => address !== null));
	const matches: Array<{ contact: Contact; rank: number }> = [];

	for (const contact of contacts.values()) {
		if (skip.has(contact.address)) {
			continue;
		}

		const name = contact.name.toLowerCase();
		const rank = contact.address.startsWith(needle)
			? 3
			: name.startsWith(needle) || name.split(/\s+/u).some((word) => word.startsWith(needle))
				? 2
				: needle.length >= 3 && (contact.address.includes(needle) || name.includes(needle))
					? 1
					: 0;

		if (rank > 0) {
			matches.push({ contact, rank });
		}
	}

	return matches
		.sort(
			(left, right) =>
				right.rank - left.rank || score(right.contact, now) - score(left.contact, now) || left.contact.address.localeCompare(right.contact.address),
		)
		.slice(0, limit)
		.map((match) => match.contact);
}

export function currentToken(value: string, caret: number): { start: number; end: number; text: string } {
	const before = value.slice(0, caret);
	const start = Math.max(before.lastIndexOf(","), before.lastIndexOf(";")) + 1;
	const nextComma = value.slice(caret).search(/[,;]/u);
	const end = nextComma < 0 ? value.length : caret + nextComma;
	return { start, end, text: value.slice(start, end).trim() };
}

export function insertContact(value: string, caret: number, address: string): { value: string; caret: number } {
	const token = currentToken(value, caret);
	const before = value.slice(0, token.start).trimEnd();
	const after = value.slice(token.end).replace(/^[,;\s]*/u, "");
	const head = before ? `${before} ` : "";
	const inserted = `${head}${address}, `;
	return { value: `${inserted}${after}`, caret: inserted.length };
}

export function listedAddresses(value: string): string[] {
	return value
		.split(/[,;]/u)
		.map((part) => part.trim())
		.filter(Boolean);
}
