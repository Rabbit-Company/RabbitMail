import {
	encodeLocalStoredMailMessage,
	encodeMailSummary,
	isFlag,
	isLabelKeyword,
	summarizeMail,
	type EncryptedVaultObject,
	type MailAnalysis,
	type VaultObjectDescriptor,
} from "@rabbitmail/protocol";
import { createStandardVault, encryptVaultObject } from "@rabbitmail/vault";
import PostalMime from "postal-mime";
import type { FilterRule, MailboxEntry, OutgoingMailMessage, ScheduledMessage, ScheduledMessageContent, VaultObjectRecord } from "./api.ts";
import {
	addresses,
	body,
	failure,
	ids,
	json,
	on,
	routes,
	strings,
	type DemoAccount,
	type DemoState,
	type PendingMail,
	type StoredMessage,
} from "./demo-http.ts";
import { DEMO_SENDER_ICONS } from "./demo-icons.ts";
import { demoMessageId, demoPeople, demoRaw, type DemoPerson } from "./demo-seed.ts";
import { composeMime } from "./mime-compose.ts";
import { seedContacts, seedEvents } from "./demo-pim.ts";
import { labelSummaries, seedLabels } from "./demo-labels.ts";
import { seedSettings } from "./demo-settings.ts";

export const DEMO_ORIGIN = "https://demo.rabbitmail.invalid";

export interface DemoPersistence {
	read(): string | null;
	write(value: string): void;
}

const STATE_VERSION = 4;
const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
const STORAGE_LIMIT = 5 * 1024 * 1024 * 1024;
const SCHEDULED_LIMIT = 100;
const REPLY_DELAY_MS = 12_000;
const MIN_LEAD_MS = 60_000;
const MAX_DAYS = 366;
const PAGE_LIMIT = 200;
const SLOT_HEADER = "RabbitMail-Slot";
const DEFAULT_FOLDERS: Array<[string, string | null]> = [
	["INBOX", null],
	["Drafts", "\\Drafts"],
	["Sent", "\\Sent"],
	["Archive", "\\Archive"],
	["Junk", "\\Junk"],
	["Trash", "\\Trash"],
];
const UNSNOOZABLE = new Set(["Drafts", "Trash", "Junk", "Snoozed"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const encoder = new TextEncoder();
const objects = new Map<string, Promise<EncryptedVaultObject>>();
const summaries = new Map<string, Promise<EncryptedVaultObject | null>>();
const plaintextSizes = new Map<string, number>();
const searchText = new Map<string, Promise<string>>();
const listeners = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();

let persistence: DemoPersistence | null = null;
let loading: Promise<DemoState> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

async function recordIdFor(descriptor: VaultObjectDescriptor): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([descriptor.accountId, descriptor.objectId, descriptor.purpose])));
	return base64url(new Uint8Array(digest));
}

async function messageHash(accountId: string, messageId: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`${accountId}\n${messageId}`));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function bareMessageId(value: string): string | null {
	return /^\s*<([^<>\s]{1,990})>\s*$/u.exec(value)?.[1] ?? null;
}

function descriptorOf(account: DemoAccount, message: StoredMessage): VaultObjectDescriptor {
	return { accountId: `native:${account.id}`, objectId: message.objectId, purpose: "message" };
}

function storedPlaintext(message: StoredMessage): Uint8Array {
	return encodeLocalStoredMailMessage(
		{ mailbox: message.folder, uidValidity: "1", uid: message.uid, flags: message.flags, internalDate: message.internalDate },
		encoder.encode(message.raw),
		message.analysis,
	);
}

function plaintextSize(message: StoredMessage): number {
	let size = plaintextSizes.get(message.id);

	if (size === undefined) {
		size = storedPlaintext(message).length;
		plaintextSizes.set(message.id, size);
	}

	return size;
}

function recordOf(state: DemoState, account: DemoAccount, message: StoredMessage): VaultObjectRecord {
	return {
		id: message.id,
		descriptor: descriptorOf(account, message),
		keyId: state.vault.registration.keyId,
		plaintextSize: plaintextSize(message),
		createdAt: message.internalDate,
		updatedAt: message.internalDate,
	};
}

function entryOf(message: StoredMessage): MailboxEntry {
	return { id: message.id, folder: message.folder, flags: [...message.flags], internalDate: message.internalDate, size: message.raw.length };
}

function encryptedObject(state: DemoState, account: DemoAccount, message: StoredMessage): Promise<EncryptedVaultObject> {
	let object = objects.get(message.id);

	if (!object) {
		object = encryptVaultObject(state.vault.registration, descriptorOf(account, message), storedPlaintext(message));
		objects.set(message.id, object);
	}

	return object;
}

async function parsed(message: StoredMessage) {
	return PostalMime.parse(encoder.encode(message.raw), { attachmentEncoding: "arraybuffer", maxNestingDepth: 50, maxPartCount: 500 });
}

function encryptedSummary(state: DemoState, account: DemoAccount, message: StoredMessage): Promise<EncryptedVaultObject | null> {
	let summary = summaries.get(message.id);

	if (!summary) {
		summary = (async () => {
			try {
				const email = await parsed(message);
				const metadata = {
					version: 1 as const,
					source: "local" as const,
					mailbox: message.folder,
					uidValidity: "1",
					uid: message.uid,
					flags: message.flags,
					internalDate: message.internalDate,
					rawSize: message.raw.length,
					...(message.analysis && { analysis: message.analysis }),
				};
				return await encryptVaultObject(
					state.vault.registration,
					{ ...descriptorOf(account, message), purpose: "summary" },
					encodeMailSummary(summarizeMail(email, metadata)),
				);
			} catch {
				return null;
			}
		})();
		summaries.set(message.id, summary);
	}

	return summary;
}

function forget(id: string): void {
	objects.delete(id);
	summaries.delete(id);
	plaintextSizes.delete(id);
	searchText.delete(id);
}

function folderNames(account: DemoAccount): string[] {
	return [...DEFAULT_FOLDERS.map(([name]) => name), ...account.folders];
}

function folderExists(account: DemoAccount, name: string): string | null {
	if (name.toUpperCase() === "INBOX") {
		return "INBOX";
	}

	return folderNames(account).find((folder) => folder === name) ?? null;
}

function inRange(message: StoredMessage, url: URL): boolean {
	const since = url.searchParams.get("since") ?? "";
	const until = url.searchParams.get("until") ?? "9999";
	return message.internalDate >= since && message.internalDate < until;
}

function validRange(url: URL): boolean {
	return ["since", "until"].every((key) => {
		const value = url.searchParams.get(key);
		return value === null || (value.length <= 40 && Number.isFinite(Date.parse(value)));
	});
}

function newest(left: StoredMessage, right: StoredMessage): number {
	return right.internalDate.localeCompare(left.internalDate) || right.id.localeCompare(left.id);
}

function save(state: DemoState): void {
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => {
		try {
			persistence?.write(JSON.stringify(state));
		} catch {
			return;
		}
	}, 50);
}

function notify(account: DemoAccount): void {
	const message = encoder.encode(`event: mail\ndata: ${JSON.stringify({ type: "mail" })}\n\n`);

	for (const controller of listeners.get(account.id) ?? []) {
		try {
			controller.enqueue(message);
		} catch {
			listeners.get(account.id)?.delete(controller);
		}
	}
}

async function append(account: DemoAccount, folder: string, raw: string, flags: string[], date: Date, analysis?: MailAnalysis): Promise<StoredMessage> {
	account.uid += 1;
	const objectId = `smtp:${crypto.randomUUID()}`;
	const message: StoredMessage = {
		id: await recordIdFor({ accountId: `native:${account.id}`, objectId, purpose: "message" }),
		objectId,
		folder,
		flags,
		internalDate: date.toISOString(),
		uid: account.uid,
		raw,
		...(analysis && { analysis }),
	};
	account.messages.push(message);
	return message;
}

function trustedAnalysis(): MailAnalysis {
	return {
		version: 1,
		rating: "trusted",
		score: -1.6,
		auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
		reasons: ["authenticated"],
		attachments: [],
		ai: null,
	};
}

function received(raw: string, from: string, to: string, date: Date): string {
	const domain = from.split("@")[1] ?? "example.com";
	const local = to.split("@")[1] ?? "example.com";
	return [
		`Received: from mail.${domain} (mail.${domain} [198.51.100.24])`,
		`\tby mx.${local} (RabbitMail) with ESMTPS`,
		`\t(version=TLS1.3 cipher=TLS_AES_256_GCM_SHA384) for <${to}>; ${date.toUTCString().replace("GMT", "+0000")}`,
		`Authentication-Results: mx.${local};`,
		`\tspf=pass smtp.mailfrom=${domain};`,
		`\tdkim=pass header.d=${domain} header.s=rm2026;`,
		`\tdmarc=pass header.from=${domain}`,
		raw,
	].join("\r\n");
}

function knownName(state: DemoState, address: string): string {
	const lower = address.toLowerCase();
	const own = state.accounts.find((account) => account.email === lower);

	if (own) {
		return own.displayName;
	}

	for (const account of state.accounts) {
		for (const contact of account.contacts) {
			if (contact.emails.some((email) => email.toLowerCase() === lower) && contact.name) {
				return contact.name;
			}
		}

		for (const message of account.messages) {
			const match = new RegExp(`^From: (.+?) <${lower.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}>`, "imu").exec(message.raw);

			if (match?.[1] && !match[1].startsWith("=?")) {
				return match[1];
			}
		}
	}

	const local = address.split("@")[0] ?? address;
	return local.charAt(0).toUpperCase() + local.slice(1);
}

async function answered(account: DemoAccount, raw: string): Promise<void> {
	const header = /^(?:In-Reply-To|References):[^\r\n]*(?:\r\n[ \t][^\r\n]*)*/gimu;
	const ids = [...raw.split("\r\n\r\n")[0]!.matchAll(header)].flatMap((match) => [...match[0].matchAll(/<([^<>\s]{1,990})>/gu)].map((id) => id[1]!));

	if (ids.length === 0) {
		return;
	}

	const hashes = new Set(await Promise.all(ids.map((id) => messageHash(account.id, id))));
	account.followUps = account.followUps.filter((item) => !hashes.has(item.hash));
}

async function deliver(state: DemoState, pending: PendingMail): Promise<DemoAccount | null> {
	const account = state.accounts.find((item) => item.id === pending.account);

	if (!account) {
		return null;
	}

	await append(account, "INBOX", pending.raw, [], new Date(), pending.analysis);
	await answered(account, pending.raw);
	return account;
}

function replySubject(subject: string): string {
	return subject === "..." ? "Re: your encrypted message" : /^re:/iu.test(subject) ? subject : `Re: ${subject}`;
}

function replyRaw(state: DemoState, account: DemoAccount, to: string, subject: string, messageId: string, references: string[]): string {
	const name = knownName(state, to);
	const first = account.displayName.split(" ")[0] ?? account.displayName;
	const composed = composeMime({
		from: { name, address: to },
		to: [account.email],
		subject: replySubject(subject),
		text: [
			`Hi ${first},`,
			"Thanks, your message arrived safely.",
			"This reply comes from the RabbitMail demo. Nobody outside this page got your message, and everything here disappears when you close the tab.",
			name.split(" ")[0] ?? name,
		].join("\r\n\r\n"),
		inReplyTo: messageId,
		references: [...references, messageId].slice(-20),
	});
	return received(new TextDecoder().decode(composed.raw), to, account.email, new Date());
}

async function transmit(
	state: DemoState,
	account: DemoAccount,
	message: ScheduledMessageContent,
	now: Date,
): Promise<{ messageId: string; accepted: string[] }> {
	const from = message.from ?? account.email;
	const composed = composeMime({
		from: { name: account.displayName, address: from },
		to: message.to,
		...(message.cc && { cc: message.cc }),
		...(message.bcc && { bcc: message.bcc }),
		subject: message.subject,
		text: message.text,
		...(message.html && { html: message.html }),
		...(message.inReplyTo && { inReplyTo: message.inReplyTo }),
		...(message.references && { references: message.references }),
		...(message.openpgp && { openpgp: message.openpgp }),
		attachments: (message.attachments ?? []).map((attachment) => ({
			name: attachment.filename,
			type: attachment.contentType,
			content: fromBase64(attachment.content),
		})),
		date: now,
	});
	const raw = new TextDecoder().decode(composed.raw);
	await append(account, "Sent", raw, ["\\Seen"], now);
	let replied = false;

	for (const recipient of composed.envelope) {
		const target = state.accounts.find((item) => item.email === recipient && item.id !== account.id);

		if (target) {
			await deliver(state, { at: now.valueOf(), account: target.id, raw: received(raw, from, recipient, now), analysis: trustedAnalysis() });
			notify(target);
		} else if (!replied) {
			replied = true;
			state.pending.push({
				at: now.valueOf() + REPLY_DELAY_MS,
				account: account.id,
				raw: replyRaw(state, account, recipient, message.subject, composed.messageId, message.references ?? []),
				analysis: trustedAnalysis(),
			});
		}
	}

	if (account.shared) {
		const member = state.accounts.find((item) => item.slot === account.shared?.memberSlot);
		account.activity.unshift({
			id: crypto.randomUUID(),
			member: member?.email ?? "",
			action: "sent",
			targetKind: "message",
			target: composed.messageId,
			createdAt: now.toISOString(),
		});
	}

	return { messageId: composed.messageId, accepted: composed.envelope };
}

async function tick(state: DemoState): Promise<void> {
	const now = Date.now();
	const changed = new Set<DemoAccount>();
	const due = state.pending.filter((item) => item.at <= now);
	state.pending = state.pending.filter((item) => item.at > now);

	for (const pending of due) {
		const account = await deliver(state, pending);
		if (account) changed.add(account);
	}

	for (const account of state.accounts) {
		for (const snooze of account.snoozed) {
			if (snooze.wokeAt || Date.parse(snooze.wakeAt) > now) continue;
			const message = account.messages.find((item) => item.id === snooze.id);
			snooze.wokeAt = new Date(now).toISOString();

			if (message?.folder === "Snoozed") {
				message.folder = folderExists(account, snooze.returnMailbox) && snooze.returnMailbox !== "Snoozed" ? snooze.returnMailbox : "INBOX";
				message.flags = message.flags.filter((flag) => flag !== "\\Seen");
				message.internalDate = new Date(now).toISOString();
				changed.add(account);
			}
		}

		for (const followUp of account.followUps) {
			if (followUp.dueAt === null && Date.parse(followUp.remindAt) <= now) {
				followUp.dueAt = new Date(now).toISOString();
				changed.add(account);
			}
		}

		const sending = account.scheduled.filter((item) => Date.parse(item.item.sendAt) <= now);
		account.scheduled = account.scheduled.filter((item) => Date.parse(item.item.sendAt) > now);

		for (const item of sending) {
			await transmit(state, account, item.message, new Date(now));
			changed.add(account);
		}
	}

	if (changed.size > 0) {
		save(state);
		changed.forEach(notify);
	}
}

async function seed(person: DemoPerson, now: number): Promise<DemoAccount> {
	const ids = new Map(person.seeds.map((item) => [item.key, demoMessageId(item.key, item.from.address.split("@")[1] ?? "example.com")]));
	const account: DemoAccount = {
		id: person.id,
		slot: person.slot,
		email: person.email,
		displayName: person.displayName,
		createdAt: new Date(now - 400 * 24 * 60 * 60_000).toISOString(),
		...(person.shared && { shared: person.shared }),
		folders: [...new Set(person.seeds.map((item) => item.folder).filter((folder) => !DEFAULT_FOLDERS.some(([name]) => name === folder)))],
		messages: [],
		snoozed: [],
		followUps: [],
		scheduled: [],
		protected: [],
		activity: [],
		signature: "",
		rules: [],
		contacts: [],
		events: [],
		labels: [],
		settings: undefined as unknown as DemoAccount["settings"],
		uid: 0,
	};
	account.settings = seedSettings(account, "support@copperlane.example");
	account.contacts = seedContacts(account);
	account.events = seedEvents(account);
	account.labels = seedLabels(account);

	for (const item of person.seeds) {
		const date = new Date(now - item.minutesAgo * 60_000);
		const message = await append(
			account,
			item.folder,
			demoRaw(item, person.email, date, (key) => ids.get(key) ?? `<${key}@example.com>`),
			item.flags,
			date,
			item.analysis,
		);
		message.objectId = `demo:${person.slot}:${item.key}`;
		message.id = await recordIdFor(descriptorOf(account, message));

		if (item.snoozeUntil !== undefined) {
			account.snoozed.push({ id: message.id, wakeAt: new Date(now + item.snoozeUntil * 60_000).toISOString(), wokeAt: null, returnMailbox: "INBOX" });
		}

		if (item.followUpDueMinutesAgo !== undefined) {
			const at = new Date(now - item.followUpDueMinutesAgo * 60_000).toISOString();
			account.followUps.push({ hash: await messageHash(account.id, bareMessageId(ids.get(item.key) ?? "") ?? ""), remindAt: at, dueAt: at });
		}
	}

	return account;
}

function validState(value: unknown): value is DemoState {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as DemoState).version === STATE_VERSION &&
		Array.isArray((value as DemoState).accounts) &&
		Array.isArray((value as DemoState).pending) &&
		typeof (value as DemoState).vault?.vaultKey === "string"
	);
}

function load(): Promise<DemoState> {
	loading ??= (async () => {
		try {
			const stored = JSON.parse(persistence?.read() ?? "null") as unknown;

			if (validState(stored)) {
				return stored;
			}
		} catch {
			persistence?.write("");
		}

		const { registration, vaultKey } = await createStandardVault();
		const now = Date.now();
		const state: DemoState = {
			version: STATE_VERSION,
			vault: { registration, vaultKey },
			accounts: await Promise.all(demoPeople().map((person) => seed(person, now))),
			pending: [],
		};
		save(state);
		return state;
	})();
	return loading;
}

export function demoPeopleSlots(): Array<{ slot: string; email: string; accountId: string; shared: boolean }> {
	return demoPeople().map((person) => ({ slot: person.slot, email: person.email, accountId: person.id, shared: Boolean(person.shared) }));
}

function outgoing(value: Record<string, unknown> | null, account: DemoAccount): ScheduledMessageContent | string {
	if (!value) {
		return "Request body is invalid";
	}

	const to = addresses(value.to);
	const cc = addresses(value.cc);
	const bcc = addresses(value.bcc);

	if (!to || !cc || !bcc) {
		return "Every recipient needs a valid email address";
	}

	if (to.length + cc.length + bcc.length === 0) {
		return "Add at least one recipient";
	}

	if (typeof value.subject !== "string" || typeof value.text !== "string") {
		return "Request body is invalid";
	}

	if (value.from !== undefined && value.from !== account.email) {
		return "You cannot send from this address";
	}

	const attachments = Array.isArray(value.attachments) ? (value.attachments as OutgoingMailMessage["attachments"]) : [];
	return {
		...(typeof value.from === "string" && { from: value.from }),
		to,
		...(cc.length > 0 && { cc }),
		...(bcc.length > 0 && { bcc }),
		subject: value.subject,
		text: value.text,
		...(typeof value.html === "string" && { html: value.html }),
		...(typeof value.inReplyTo === "string" && { inReplyTo: value.inReplyTo }),
		...(strings(value.references, 100) && { references: value.references as string[] }),
		...(attachments && attachments.length > 0 && { attachments }),
		...(typeof value.openpgp === "string" && { openpgp: value.openpgp }),
	};
}

function canSend(account: DemoAccount): boolean {
	return account.shared?.role !== "read";
}

function reminders(account: DemoAccount): Response {
	return json({ snoozed: account.snoozed, followUps: account.followUps.map(({ hash, remindAt, dueAt }) => ({ hash, remindAt, dueAt })) });
}

function reminderTime(value: unknown): Date | string {
	const date = typeof value === "string" && value.length <= 40 ? new Date(value) : null;

	if (!date || !Number.isFinite(date.valueOf())) {
		return "Give a valid time";
	}

	if (date.valueOf() < Date.now() + MIN_LEAD_MS) {
		return "Pick a time at least a minute from now";
	}

	if (date.valueOf() > Date.now() + MAX_DAYS * 24 * 60 * 60_000) {
		return `Pick a time within ${MAX_DAYS} days`;
	}

	return date;
}

function messagesFor(account: DemoAccount, list: string[]): StoredMessage[] {
	const wanted = new Set(list);
	return account.messages.filter((message) => wanted.has(message.id));
}

function scheduledSummary(id: string, message: ScheduledMessageContent, sendAt: Date, createdAt: string): ScheduledMessage {
	return {
		id,
		sendAt: sendAt.toISOString(),
		status: "scheduled",
		error: null,
		from: message.from ?? null,
		to: message.to,
		cc: message.cc ?? [],
		bcc: message.bcc ?? [],
		subject: message.subject,
		encrypted: Boolean(message.openpgp),
		attachments: message.attachments?.length ?? 0,
		sizeBytes: JSON.stringify(message).length,
		createdAt,
	};
}

on("GET", "/api/v1/auth/me", (context) => json({ account: context.me() }));

on("GET", "/api/v1/auth/vault-key", ({ state }) => json({ vaultKey: state.vault.vaultKey }));
on("POST", "/api/v1/auth/logout", () => json({ success: true }));

on("GET", "/api/v1/mailbox/overview", ({ account, url }) => {
	if (!validRange(url)) return failure(400, "The date range is invalid");
	const counts = new Map<string, { total: number; unread: number }>();

	for (const message of account.messages) {
		if (!inRange(message, url)) continue;
		const count = counts.get(message.folder) ?? { total: 0, unread: 0 };
		count.total += 1;
		count.unread += message.flags.includes("\\Seen") ? 0 : 1;
		counts.set(message.folder, count);
	}

	return json({
		folders: folderNames(account).map((name) => ({
			name,
			specialUse: DEFAULT_FOLDERS.find(([folder]) => folder === name)?.[1] ?? null,
			total: counts.get(name)?.total ?? 0,
			unread: counts.get(name)?.unread ?? 0,
		})),
		unindexed: [],
		labels: labelSummaries(account, (message) => inRange(message, url)),
		starred: account.messages
			.filter((message) => inRange(message, url) && message.folder !== "Trash" && message.folder !== "Junk" && message.flags.includes("\\Flagged"))
			.reduce((count, message) => ({ total: count.total + 1, unread: count.unread + (message.flags.includes("\\Seen") ? 0 : 1) }), { total: 0, unread: 0 }),
	});
});

on("GET", "/api/v1/mailbox/page", ({ account, state, url }) => {
	const view = url.searchParams.get("view");
	const label = view === "starred" ? "\\Flagged" : url.searchParams.get("label");
	const folder = label !== null ? "" : (folderExists(account, url.searchParams.get("folder") ?? "") ?? url.searchParams.get("folder") ?? "");
	const limit = Number(url.searchParams.get("limit") ?? PAGE_LIMIT);
	const cursor = url.searchParams.get("before");
	const before = cursor === null ? null : /^([0-9T:.Z+-]{10,32})\|([a-zA-Z0-9_-]{43})$/u.exec(cursor);

	if (view !== null ? view !== "starred" : label !== null ? !isLabelKeyword(label) : !folder) return failure(400, "Send a folder, a label or the starred view");

	if (!Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_LIMIT || (cursor !== null && !before) || !validRange(url)) {
		return failure(400, "Send a folder, a limit of up to 200 and a valid cursor");
	}

	const entries = account.messages
		.filter((message) =>
			label !== null ? message.folder !== "Trash" && message.folder !== "Junk" && message.flags.includes(label) : message.folder === folder,
		)
		.filter((message) => inRange(message, url))
		.filter((message) => !before || message.internalDate < before[1]! || (message.internalDate === before[1] && message.id < before[2]!))
		.sort(newest);
	const listed = entries.slice(0, limit);
	const last = listed.at(-1);
	return json({
		messages: listed.map(entryOf),
		records: listed.map((message) => recordOf(state, account, message)),
		next: entries.length > limit && last ? `${last.internalDate}|${last.id}` : null,
	});
});

on("GET", "/api/v1/mailbox", ({ account, url }) =>
	json({
		folders: folderNames(account).map((name) => ({ name, specialUse: DEFAULT_FOLDERS.find(([folder]) => folder === name)?.[1] ?? null })),
		messages: account.messages.filter((message) => inRange(message, url)).map(entryOf),
		unindexed: [],
	}),
);

on("GET", "/api/v1/mailbox/storage", ({ account }) => {
	const used = account.messages.reduce((total, message) => total + message.raw.length, 0);
	return json({ scope: "mailbox", usedBytes: used, limitBytes: STORAGE_LIMIT, remainingBytes: STORAGE_LIMIT - used, mailboxUsedBytes: used });
});

on("POST", "/api/v1/mailbox/flags", async (context) => {
	const value = await body(context);
	const list = ids(value?.ids);
	const add = strings(value?.add);
	const remove = strings(value?.remove);
	if (!list || !add || !remove || ![...add, ...remove].every(isFlag)) return failure(400, "Request body is invalid");

	for (const message of messagesFor(context.account, list)) {
		message.flags = [...new Set([...message.flags.filter((flag) => !remove.includes(flag)), ...add])];
	}

	return json({ success: true });
});

on("POST", "/api/v1/mailbox/move", async (context) => {
	const value = await body(context);
	const list = ids(value?.ids);
	const folder = typeof value?.folder === "string" ? folderExists(context.account, value.folder) : null;
	if (!list) return failure(400, "Request body is invalid");
	if (!folder) return failure(400, "Mailbox does not exist");

	for (const message of messagesFor(context.account, list)) {
		message.folder = folder;
	}

	if (folder === "Trash" && context.account.shared) {
		const member = context.state.accounts.find((item) => item.slot === context.account.shared?.memberSlot);
		context.account.activity.unshift({
			id: crypto.randomUUID(),
			member: member?.email ?? "",
			action: "trashed",
			targetKind: "record",
			target: list[0]!,
			createdAt: new Date().toISOString(),
		});
	}

	return json({ success: true });
});

on("POST", "/api/v1/mailbox/delete", async (context) => {
	const list = ids((await body(context))?.ids);
	if (!list) return failure(400, "Request body is invalid");
	const removed = new Set(list);
	context.account.messages = context.account.messages.filter((message) => !removed.has(message.id));
	list.forEach(forget);
	return json({ success: true });
});

on("POST", "/api/v1/mailbox/index", () => json({ success: true }));

on("POST", "/api/v1/mailbox/empty-trash", ({ account }) => {
	const trash = account.messages.filter((message) => message.folder === "Trash");
	account.messages = account.messages.filter((message) => message.folder !== "Trash");
	trash.forEach((message) => forget(message.id));
	return json({ deleted: trash.length });
});

on("POST", "/api/v1/mailbox/search", async (context) => {
	const value = await body(context);
	const query = typeof value?.query === "string" ? value.query.trim().toLowerCase() : "";
	if (!query || query.length > 200) return failure(400, "Send a search of up to 200 characters");
	const words = query.split(/\s+/u);
	const matches: StoredMessage[] = [];

	for (const message of context.account.messages) {
		let text = searchText.get(message.id);

		if (!text) {
			text = parsed(message)
				.then((email) =>
					[
						email.subject ?? "",
						email.from?.name ?? "",
						email.from?.address ?? "",
						...(email.to ?? []).map((item) => `${item.name} ${item.address ?? ""}`),
						email.text ?? "",
					]
						.join(" ")
						.toLowerCase(),
				)
				.catch(() => "");
			searchText.set(message.id, text);
		}

		const content = await text;

		if (words.every((word) => content.includes(word))) {
			matches.push(message);
		}
	}

	return json({
		records: matches.sort(newest).map((message) => recordOf(context.state, context.account, message)),
		next: null,
		scanned: context.account.messages.length,
	});
});

on("GET", "/api/v1/mailbox/reminders", ({ account }) => reminders(account));

on("POST", "/api/v1/mailbox/snooze", async (context) => {
	const value = await body(context);
	const list = ids(value?.ids);
	const until = reminderTime(value?.until);
	if (!list) return failure(400, "Send the message ids and the time they come back");
	if (typeof until === "string") return failure(400, until);
	const account = context.account;

	for (const message of messagesFor(account, list)) {
		if (UNSNOOZABLE.has(message.folder) && message.folder !== "Snoozed") {
			return failure(409, `Messages in ${message.folder} cannot be snoozed`);
		}
	}

	if (!account.folders.includes("Snoozed")) account.folders.push("Snoozed");

	for (const message of messagesFor(account, list)) {
		const existing = account.snoozed.find((item) => item.id === message.id);
		const returnMailbox = message.folder === "Snoozed" ? (existing?.returnMailbox ?? "INBOX") : message.folder;
		account.snoozed = account.snoozed.filter((item) => item.id !== message.id);
		account.snoozed.push({ id: message.id, wakeAt: until.toISOString(), wokeAt: null, returnMailbox });
		message.folder = "Snoozed";
	}

	return reminders(account);
});

on("POST", "/api/v1/mailbox/unsnooze", async (context) => {
	const list = ids((await body(context))?.ids);
	if (!list) return failure(400, "Send the message ids");
	const account = context.account;

	for (const message of messagesFor(account, list)) {
		const snooze = account.snoozed.find((item) => item.id === message.id);

		if (message.folder === "Snoozed") {
			message.folder = snooze && folderExists(account, snooze.returnMailbox) && snooze.returnMailbox !== "Snoozed" ? snooze.returnMailbox : "INBOX";
		}
	}

	account.snoozed = account.snoozed.filter((item) => !list.includes(item.id));
	return reminders(account);
});

on("POST", "/api/v1/mailbox/follow-ups", async (context) => {
	const value = await body(context);
	const messageId = typeof value?.messageId === "string" ? bareMessageId(value.messageId) : null;
	if (!messageId) return failure(400, "Give the Message-ID of a sent message");
	const remindAt = reminderTime(value?.remindAt);
	if (typeof remindAt === "string") return failure(400, remindAt);
	const hash = await messageHash(context.account.id, messageId);
	context.account.followUps = context.account.followUps.filter((item) => item.hash !== hash);
	context.account.followUps.push({ hash, remindAt: remindAt.toISOString(), dueAt: null });
	return reminders(context.account);
});

on("DELETE", "/api/v1/mailbox/follow-ups/:hash", ({ account, params }) => {
	if (!/^[0-9a-f]{64}$/u.test(params.hash ?? "")) return failure(400, "The reminder is not valid");
	account.followUps = account.followUps.filter((item) => item.hash !== params.hash);
	return reminders(account);
});

on("GET", "/api/v1/vault/objects", ({ account, state, url }) => {
	if (url.searchParams.get("scope") === "other-accounts" || url.searchParams.has("key")) return json({ records: [] });
	const limit = Number(url.searchParams.get("limit") ?? 100);
	const offset = Number(url.searchParams.get("offset") ?? 0);
	if (!validRange(url)) return failure(400, "The date range is invalid");
	return json({
		records: account.messages
			.filter((message) => inRange(message, url))
			.sort(newest)
			.slice(offset, offset + limit)
			.map((message) => recordOf(state, account, message)),
	});
});

on("GET", "/api/v1/vault/objects/:id", async ({ account, state, params }) => {
	const message = account.messages.find((item) => item.id === params.id);
	if (message) return json({ record: recordOf(state, account, message), object: await encryptedObject(state, account, message) });
	const stored = account.settings.objects[params.id ?? ""];
	return stored ? json(stored) : failure(404, "Vault object not found");
});

on("DELETE", "/api/v1/vault/objects/:id", ({ account, params }) => {
	const id = params.id ?? "";

	if (account.settings.objects[id]) {
		delete account.settings.objects[id];
		return json({ success: true });
	}

	const before = account.messages.length;
	account.messages = account.messages.filter((item) => item.id !== id);
	if (account.messages.length === before) return failure(404, "Vault object not found");
	forget(id);
	return json({ success: true });
});

on("POST", "/api/v1/vault/objects", async (context) => {
	const object = (await body(context))?.object as EncryptedVaultObject | undefined;
	const descriptor = object?.descriptor;
	if (!object || typeof descriptor?.accountId !== "string" || typeof descriptor.objectId !== "string" || typeof descriptor.purpose !== "string")
		return failure(400, "Request body is invalid");
	if (descriptor.purpose === "summary" || descriptor.purpose === "alias-note") return failure(400, "Summaries are stored with their message");
	if (descriptor.purpose === "message") return failure(400, "The demo keeps its sample mail as it is");
	if (object.keyId !== context.state.vault.registration.keyId) return failure(409, "Vault key does not belong to this account");
	const id = await recordIdFor(descriptor);
	const now = new Date().toISOString();
	const record: VaultObjectRecord = {
		id,
		descriptor,
		keyId: object.keyId,
		plaintextSize: object.payload.plaintextSize,
		createdAt: context.account.settings.objects[id]?.record.createdAt ?? now,
		updatedAt: now,
	};
	context.account.settings.objects[id] = { record, object };
	return json({ record });
});

on("PUT", "/api/v1/vault/objects/:id/summary", async (context) => {
	const value = await body(context);
	const message = context.account.messages.find((item) => item.id === context.params.id);
	if (!message) return failure(404, "Vault object not found");
	if (value?.summary) summaries.set(message.id, Promise.resolve(value.summary as EncryptedVaultObject));
	return new Response(null, { status: 204 });
});

on("POST", "/api/v1/vault/summaries", async (context) => {
	const list = (await body(context))?.ids;
	if (!Array.isArray(list) || list.length > 100) return failure(400, "Request body is invalid");
	const found: Record<string, EncryptedVaultObject | null> = {};

	await Promise.all(
		list.map(async (id) => {
			const message = context.account.messages.find((item) => item.id === id);
			if (message) found[message.id] = await encryptedSummary(context.state, context.account, message);
		}),
	);

	return json({ summaries: found });
});

on("GET", "/api/v1/mail/native", ({ account }) =>
	json({
		native: {
			address: account.email,
			addresses: canSend(account) ? [account.email] : [account.email],
			sending: canSend(account),
			maxMessageBytes: MAX_MESSAGE_BYTES,
			scheduledLimit: canSend(account) ? SCHEDULED_LIMIT : 0,
			protectedMessages: canSend(account),
		},
	}),
);

on("POST", "/api/v1/mail/send", async (context) => {
	if (!canSend(context.account)) return failure(403, "You can read this shared mailbox but not send from it");
	const message = outgoing(await body(context), context.account);
	if (typeof message === "string") return failure(message.startsWith("You cannot") ? 403 : 400, message);
	if (JSON.stringify(message).length > MAX_MESSAGE_BYTES * 1.4) return failure(413, "The message is too large");
	const result = await transmit(context.state, context.account, message, new Date());
	return json({ result: { messageId: result.messageId, accepted: result.accepted, rejected: [], archived: true } }, 202);
});

on("POST", "/api/v1/mail/drafts", async (context) => {
	const value = await body(context);
	if (!value) return failure(400, "Request body is invalid");
	const account = context.account;
	const draftId = typeof value.draftId === "string" ? value.draftId : null;
	const composed = composeMime({
		from: { name: account.displayName, address: account.email },
		to: addresses(value.to) ?? [],
		cc: addresses(value.cc) ?? [],
		bcc: addresses(value.bcc) ?? [],
		subject: typeof value.subject === "string" ? value.subject : "",
		text: typeof value.text === "string" ? value.text : "",
		...(typeof value.html === "string" && { html: value.html }),
		...(typeof value.inReplyTo === "string" && { inReplyTo: value.inReplyTo }),
		...(strings(value.references, 100) && { references: value.references as string[] }),
		attachments: (Array.isArray(value.attachments) ? (value.attachments as NonNullable<OutgoingMailMessage["attachments"]>) : []).map((attachment) => ({
			name: attachment.filename,
			type: attachment.contentType,
			content: fromBase64(attachment.content),
		})),
		keepBcc: true,
	});
	const stored = await append(account, "Drafts", new TextDecoder().decode(composed.raw), ["\\Draft", "\\Seen"], new Date());

	if (draftId && draftId !== stored.id) {
		const previous = account.messages.find((item) => item.id === draftId);

		if (previous?.folder === "Drafts") {
			account.messages = account.messages.filter((item) => item.id !== draftId);
			forget(draftId);
		}
	}

	return json({ draft: { id: stored.id } });
});

on("GET", "/api/v1/mail/scheduled", ({ account }) =>
	json({ scheduled: account.scheduled.map((item) => item.item).sort((left, right) => left.sendAt.localeCompare(right.sendAt)), limit: SCHEDULED_LIMIT }),
);

on("POST", "/api/v1/mail/scheduled", async (context) => {
	if (!canSend(context.account)) return failure(403, "This account cannot send mail");
	const sendAt = new Date(context.url.searchParams.get("sendAt") ?? "");
	const message = outgoing(await body(context), context.account);
	if (typeof message === "string") return failure(message.startsWith("You cannot") ? 403 : 400, message);
	if (!Number.isFinite(sendAt.valueOf())) return failure(400, "The send time is invalid");
	if (sendAt.valueOf() <= Date.now()) return failure(400, "The send time has already passed");
	if (sendAt.valueOf() > Date.now() + 365 * 24 * 60 * 60_000) return failure(400, "Messages can be scheduled at most 365 days ahead");
	if (context.account.scheduled.length >= SCHEDULED_LIMIT)
		return failure(429, `You can have at most ${SCHEDULED_LIMIT} scheduled messages. Send or cancel one first`);
	const item = scheduledSummary(crypto.randomUUID(), message, sendAt, new Date().toISOString());
	context.account.scheduled.push({ item, message });
	return json({ scheduled: item }, 201);
});

on("GET", "/api/v1/mail/scheduled/:id", ({ account, params }) => {
	const found = UUID.test(params.id ?? "") ? account.scheduled.find((item) => item.item.id === params.id) : undefined;
	return found ? json({ message: found.message }) : failure(404, "The scheduled message was not found");
});

on("PATCH", "/api/v1/mail/scheduled/:id", async (context) => {
	const found = context.account.scheduled.find((item) => item.item.id === context.params.id);
	if (!found) return failure(404, "The scheduled message was not found");
	const value = await body(context);
	const sendAt = new Date(typeof value?.sendAt === "string" && value.sendAt.length <= 40 ? value.sendAt : "");
	if (!Number.isFinite(sendAt.valueOf())) return failure(400, "The send time is invalid");
	if (sendAt.valueOf() <= Date.now()) return failure(400, "The send time has already passed");
	if (sendAt.valueOf() > Date.now() + 365 * 24 * 60 * 60_000) return failure(400, "Messages can be scheduled at most 365 days ahead");
	found.item = { ...found.item, sendAt: sendAt.toISOString() };
	return json({ scheduled: found.item });
});

on("DELETE", "/api/v1/mail/scheduled/:id", ({ account, params }) => {
	if (!account.scheduled.some((item) => item.item.id === params.id)) return failure(404, "The scheduled message was not found");
	account.scheduled = account.scheduled.filter((item) => item.item.id !== params.id);
	return json({ ok: true });
});

on("POST", "/api/v1/protected-messages", async (context) => {
	if (!canSend(context.account)) return failure(403, "Sending mail is not available for this account");
	const value = await body(context);
	const to = addresses(value?.to);
	const days = Number(value?.expiresInDays);
	if (!to || to.length === 0 || !Number.isInteger(days) || days < 1 || days > 30) return failure(400, "The password-protected message is invalid");
	const now = new Date();
	const expiresAt = new Date(now.valueOf() + days * 24 * 60 * 60_000).toISOString();
	const id = crypto.randomUUID();
	context.account.protected.unshift({
		id,
		sender: context.account.email,
		createdAt: now.toISOString(),
		expiresAt,
		links: to.map((recipient) => ({ id: crypto.randomUUID(), recipient, openedAt: null, replies: 0 })),
	});
	return json({ id, expiresAt, sent: to, failed: [] }, 201);
});

on("GET", "/api/v1/protected-messages", ({ account }) => json({ messages: account.protected }));

on("DELETE", "/api/v1/protected-messages/:id", ({ account, params }) => {
	if (!account.protected.some((item) => item.id === params.id)) return failure(404, "The message does not exist");
	account.protected = account.protected.filter((item) => item.id !== params.id);
	return json({ messages: account.protected });
});

on("GET", "/api/v1/settings/signature", ({ account }) => json({ signature: account.signature }));

on("PUT", "/api/v1/settings/signature", async (context) => {
	const signature = (await body(context))?.signature;
	if (typeof signature !== "string" || signature.length > 10_000) return failure(400, "Request body is invalid");
	context.account.signature = signature;
	return json({ signature });
});

on("GET", "/api/v1/filter-rules", ({ account }) => json({ rules: account.rules }));

on("PUT", "/api/v1/filter-rules", async (context) => {
	const rules = (await body(context))?.rules;
	if (!Array.isArray(rules) || rules.length > 100) return failure(400, "Request body is invalid");
	context.account.rules = rules as FilterRule[];
	return json({ rules: context.account.rules });
});

on("GET", "/api/v1/mail-accounts", () => json({ accounts: [] }));
on("GET", "/api/v1/mail-accounts/messages", () => json({ messages: [] }));

on("GET", "/api/v1/shared-mailboxes", ({ account, state }) =>
	json({
		sharedMailboxes: account.shared
			? []
			: state.accounts
					.filter((item) => item.shared?.memberSlot === account.slot)
					.map((item) => ({
						accountId: item.id,
						email: item.email,
						displayName: item.displayName,
						role: item.shared!.role,
						notify: true,
						showMemberName: true,
					})),
	}),
);

on("GET", "/api/v1/shared-mailbox/activity", ({ account }) => json({ entries: account.activity }));

on("POST", "/api/v1/sender-icons", async (context) => {
	const senders = strings((await body(context))?.senders, 200) ?? [];
	const wanted = new Set(senders.map((sender) => sender.toLowerCase()));
	return json({ icons: DEMO_SENDER_ICONS.filter((icon) => wanted.has(icon.address)) });
});

on("POST", "/api/v1/unsubscribe", () => json({ success: true }));

function events(account: DemoAccount, signal: AbortSignal): Response {
	let current: ReadableStreamDefaultController<Uint8Array> | null = null;
	const close = () => {
		if (current) listeners.get(account.id)?.delete(current);
	};
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			current = controller;
			const set = listeners.get(account.id) ?? new Set();
			set.add(controller);
			listeners.set(account.id, set);
			controller.enqueue(encoder.encode(": connected\n\n"));
			signal.addEventListener("abort", () => {
				close();
				try {
					controller.close();
				} catch {
					return;
				}
			});
		},
		cancel: close,
	});
	return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } });
}

function accountView(state: DemoState, account: DemoAccount) {
	const member = account.shared ? state.accounts.find((item) => item.slot === account.shared?.memberSlot) : undefined;
	return {
		id: account.id,
		email: account.email,
		displayName: account.displayName,
		mode: "standard",
		vaultRegistration: state.vault.registration,
		createdAt: account.createdAt,
		updatedAt: account.createdAt,
		...(account.shared && { shared: { role: account.shared.role, memberEmail: member?.email ?? "", memberId: `member-${member?.id ?? ""}` } }),
	};
}

async function notice(state: DemoState, account: DemoAccount, target: string, subject: string, lines: string[]): Promise<void> {
	const recipient = state.accounts.find((item) => item.email === target) ?? account;
	const from = `postmaster@${account.email.split("@")[1] ?? "example.com"}`;
	const composed = composeMime({ from: { name: "RabbitMail", address: from }, to: [target], subject, text: lines.join("\r\n\r\n") });
	const now = new Date();
	await append(recipient, "INBOX", received(new TextDecoder().decode(composed.raw), from, recipient.email, now), [], now, trustedAnalysis());
	notify(recipient);
}

async function importSample(state: DemoState, account: DemoAccount, host: string): Promise<void> {
	const first = account.displayName.split(" ")[0] ?? account.displayName;
	const samples: Array<{ folder: string; from: [string, string]; to: string; subject: string; text: string[]; days: number; reply?: number }> = [
		{
			folder: "INBOX",
			from: ["Mail Team", "team@oldmail.example"],
			to: account.email,
			subject: "Welcome to your mailbox",
			text: [
				`Hello ${first},`,
				`This message was copied by the RabbitMail demo. A real import copies every folder from ${host} and keeps the read, starred and answered marks.`,
			],
			days: 54,
		},
		{
			folder: "INBOX",
			from: ["Corner Bookshop", "orders@bookshop.example"],
			to: account.email,
			subject: "Your order has shipped",
			text: ["Hello,", "Your two books are on their way and should arrive on Thursday.", "Corner Bookshop"],
			days: 41,
		},
		{
			folder: "INBOX",
			from: ["Ana Novak", "ana@novak.example"],
			to: account.email,
			subject: "Photos from the summer",
			text: [`Hi ${first},`, "Here are the photos from the lake. The sunset ones are my favorite.", "Ana"],
			days: 33,
		},
		{
			folder: "Sent",
			from: [account.displayName, account.email],
			to: "ana@novak.example",
			subject: "Re: Photos from the summer",
			text: ["They are beautiful, thank you!", first],
			days: 32,
		},
	];

	for (const sample of samples) {
		const date = new Date(Date.now() - sample.days * 24 * 60 * 60_000);
		const composed = composeMime({
			from: { name: sample.from[0], address: sample.from[1] },
			to: [sample.to],
			subject: sample.subject,
			text: sample.text.join("\r\n\r\n"),
			date,
		});
		const raw = new TextDecoder().decode(composed.raw);
		const incoming = sample.folder === "INBOX";
		await append(
			account,
			sample.folder,
			incoming ? received(raw, sample.from[1], account.email, date) : raw,
			["\\Seen"],
			date,
			incoming ? trustedAnalysis() : undefined,
		);
	}

	notify(account);
}

async function handle(request: Request): Promise<Response> {
	const url = new URL(request.url);

	if (url.pathname === "/api/v1/capabilities") {
		return json({ serverVersion: "Demo", turnstile: false });
	}

	const state = await load();
	await tick(state);
	const slot = request.headers.get(SLOT_HEADER) ?? "";
	const account = state.accounts.find((item) => item.slot === slot);

	if (!account) {
		return failure(401, "Authentication required");
	}

	if (url.pathname === "/api/v1/events") {
		return events(account, request.signal);
	}

	for (const [method, pattern, keys, handler] of routes) {
		if (method !== request.method) continue;
		const match = pattern.exec(url.pathname);
		if (!match) continue;
		const params = Object.fromEntries(keys.map((key, index) => [key, decodeURIComponent(match[index + 1] ?? "")]));
		const response = await handler({
			request,
			url,
			params,
			account,
			state,
			me: () => accountView(state, account),
			notice: (target, subject, lines) => notice(state, account, target, subject, lines),
			importSample: (host) => importSample(state, account, host),
		});

		if (request.method !== "GET") {
			save(state);
		}

		return response;
	}

	return failure(404, "This is not available in the demo");
}

export function installDemoServer(storage: DemoPersistence): void {
	persistence = storage;
	const realFetch = window.fetch.bind(window);

	const demoFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const address = input instanceof Request ? input.url : String(input);

		if (!address.startsWith(`${DEMO_ORIGIN}/`)) {
			return realFetch(input, init);
		}

		return handle(new Request(input, init)).catch((error: unknown) => failure(500, error instanceof Error ? error.message : "The demo server failed"));
	};
	window.fetch = Object.assign(demoFetch, { preconnect: window.fetch.preconnect }) as typeof fetch;

	setInterval(() => {
		if (loading) void loading.then(tick);
	}, 5000);
	void load();
}
