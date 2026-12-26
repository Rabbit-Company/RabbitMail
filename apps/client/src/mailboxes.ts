import { SLOT_PATTERN } from "./native.ts";

export interface SavedMailbox {
	slot: string;
	serverUrl: string;
	email: string;
	accountId: string;
	shared?: boolean;
	kind?: "imap";
}

interface AddingMailbox {
	slot: string;
	from: string;
}

const LIST_KEY = "rabbitmail.mailboxes";
const ACTIVE_KEY = "rabbitmail.mailbox";
const ADDING_KEY = "rabbitmail.addingMailbox";
const MAX_MAILBOXES = 20;

function validSlot(value: unknown): value is string {
	return typeof value === "string" && (value === "" || SLOT_PATTERN.test(value));
}

function parse(value: string | null): unknown {
	try {
		return value ? JSON.parse(value) : null;
	} catch {
		return null;
	}
}

export function savedMailboxes(): SavedMailbox[] {
	const stored = parse(localStorage.getItem(LIST_KEY));

	if (!Array.isArray(stored)) {
		return [];
	}

	const seen = new Set<string>();
	return stored
		.filter(
			(item): item is SavedMailbox =>
				typeof item === "object" &&
				item !== null &&
				validSlot(item.slot) &&
				typeof item.serverUrl === "string" &&
				typeof item.email === "string" &&
				typeof item.accountId === "string",
		)
		.filter((item) => !seen.has(item.slot) && seen.add(item.slot))
		.slice(0, MAX_MAILBOXES)
		.map(({ slot, serverUrl, email, accountId, shared, kind }) => ({
			slot,
			serverUrl,
			email,
			accountId,
			...(shared === true && { shared: true }),
			...(kind === "imap" && slot !== "" && { kind: "imap" as const }),
		}));
}

function store(mailboxes: SavedMailbox[]): void {
	localStorage.setItem(LIST_KEY, JSON.stringify(mailboxes.slice(0, MAX_MAILBOXES)));
}

export function addingMailbox(): AddingMailbox | null {
	const stored = parse(sessionStorage.getItem(ADDING_KEY));

	if (typeof stored !== "object" || stored === null) {
		return null;
	}

	const { slot, from } = stored as Record<string, unknown>;
	return validSlot(slot) && slot !== "" && validSlot(from) ? { slot, from } : null;
}

export function activeMailboxSlot(): string {
	const adding = addingMailbox();

	if (adding) {
		return adding.slot;
	}

	const mailboxes = savedMailboxes();
	const preferred = [sessionStorage.getItem(ACTIVE_KEY), localStorage.getItem(ACTIVE_KEY)];
	return preferred.find((slot) => validSlot(slot) && mailboxes.some((mailbox) => mailbox.slot === slot)) ?? mailboxes[0]?.slot ?? "";
}

export function selectMailbox(slot: string): void {
	sessionStorage.removeItem(ADDING_KEY);

	if (validSlot(slot)) {
		sessionStorage.setItem(ACTIVE_KEY, slot);
		localStorage.setItem(ACTIVE_KEY, slot);
	}
}

export function newMailboxSlot(): string {
	const taken = new Set(savedMailboxes().map((mailbox) => mailbox.slot));
	let slot = "";

	while (!slot || taken.has(slot)) {
		const bytes = crypto.getRandomValues(new Uint8Array(12));
		slot = [...bytes].map((byte) => "abcdefghijklmnopqrstuvwxyz0123456789"[byte % 36]).join("");
	}

	return slot;
}

export function startAddingMailbox(from: string): void {
	sessionStorage.setItem(ADDING_KEY, JSON.stringify({ slot: newMailboxSlot(), from }));
}

export function canAddMailbox(): boolean {
	return savedMailboxes().length < MAX_MAILBOXES;
}

export function rememberMailbox(mailbox: SavedMailbox): SavedMailbox[] {
	const mailboxes = savedMailboxes();
	const duplicates =
		mailbox.kind === "imap"
			? []
			: mailboxes.filter(
					(item) => item.slot !== mailbox.slot && item.kind !== "imap" && item.accountId === mailbox.accountId && item.serverUrl === mailbox.serverUrl,
				);
	const existing = mailboxes.findIndex((item) => item.slot === mailbox.slot);
	const next = mailboxes.filter((item) => !duplicates.includes(item));

	if (existing === -1) {
		next.push(mailbox);
	} else {
		next[next.findIndex((item) => item.slot === mailbox.slot)] = mailbox;
	}

	store(next);
	return duplicates;
}

export function moveMailbox(slot: string, index: number): boolean {
	const mailboxes = savedMailboxes();
	const from = mailboxes.findIndex((mailbox) => mailbox.slot === slot);
	const to = Math.max(0, Math.min(Math.trunc(index), mailboxes.length - 1));

	if (from === -1 || from === to || !Number.isFinite(index)) {
		return false;
	}

	const [moved] = mailboxes.splice(from, 1);
	mailboxes.splice(to, 0, moved as SavedMailbox);
	store(mailboxes);
	return true;
}

export function forgetMailbox(slot: string): SavedMailbox[] {
	const remaining = savedMailboxes().filter((mailbox) => mailbox.slot !== slot);
	store(remaining);
	return remaining;
}

export function mailboxInitials(email: string): string {
	const [local = "", domain = ""] = email.split("@");
	return `${local[0] ?? "?"}${domain[0] ?? ""}`.toUpperCase();
}
