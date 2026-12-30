import { describe, expect, test } from "bun:test";
import type { MailSummary } from "@rabbitmail/protocol";
import { LocalFilters, type FilterHost } from "../src/local-filters.ts";
import type { LocalEntry } from "../src/local-mail.ts";
import { LocalSnooze, type SnoozeHost } from "../src/local-snooze.ts";

const ROLES: Record<string, string> = { INBOX: "inbox", Archive: "archive", Junk: "junk", Trash: "trash", Sent: "sent", Snoozed: "snoozed" };

interface Mail {
	from?: string;
	to?: string[];
	subject?: string;
	list?: string;
	messageId?: string | null;
	flags?: string[];
}

class Mailbox implements FilterHost, SnoozeHost {
	account = { email: "ana@example.com" };
	saved = new Map<string, string>();
	offline = false;
	storage = true;
	created: string[] = [];
	#folders = new Map<string, { uidNext: number; messages: Map<number, { summary: MailSummary; list: string }> }>();
	#counter = 0;

	constructor(paths = ["INBOX", "Archive", "Junk", "Trash"]) {
		for (const path of paths) this.#folders.set(path, { uidNext: 1, messages: new Map() });
	}

	get map() {
		return {
			custom: [...this.#folders.keys()].filter((path) => !(path in ROLES)).map((path) => ({ id: `custom:${path}`, label: path })),
		};
	}

	folderId(path: string): string {
		return ROLES[path] ?? `custom:${path}`;
	}

	pathOf(folder: string): string | undefined {
		return [...this.#folders.keys()].find((path) => this.folderId(path) === folder);
	}

	id(path: string, uid: number): string {
		return `${path}#${uid}`;
	}

	deliver(path: string, mail: Mail = {}): string {
		const folder = this.#folders.get(path)!;
		const uid = folder.uidNext++;
		const messageId = mail.messageId === undefined ? `<${++this.#counter}@example.net>` : mail.messageId;
		const summary = {
			version: 1,
			from: { name: "", address: mail.from ?? "carl@example.net" },
			to: mail.to ?? ["ana@example.com"],
			cc: [],
			bcc: [],
			replyTo: null,
			subject: mail.subject ?? "Hello",
			date: null,
			preview: "",
			messageId,
			inReplyTo: null,
			references: [],
			attachments: [],
			encrypted: false,
			source: "imap",
			mailbox: path,
			flags: mail.flags ?? [],
			internalDate: null,
			rawSize: 0,
		} as MailSummary;
		folder.messages.set(uid, { summary, list: mail.list ?? "" });
		return this.id(path, uid);
	}

	#locate(id: string): { path: string; uid: number } | undefined {
		const [path, uid] = id.split("#");
		return path && this.#folders.get(path)?.messages.has(Number(uid)) ? { path, uid: Number(uid) } : undefined;
	}

	position(folder: string): { uidValidity: number; uidNext: number } | null {
		const path = this.pathOf(folder);
		return path ? { uidValidity: 1, uidNext: this.#folders.get(path)!.uidNext } : null;
	}

	entries(): LocalEntry[] {
		return [...this.#folders].flatMap(([path, folder]) =>
			[...folder.messages].map(([uid, message]) => ({ id: this.id(path, uid), folder: this.folderId(path), path, uid, summary: message.summary })),
		);
	}

	entry(id: string): LocalEntry | undefined {
		return this.entries().find((entry) => entry.id === id);
	}

	in(folder: string): string[] {
		return this.entries()
			.filter((entry) => entry.folder === folder)
			.map((entry) => entry.summary.subject);
	}

	flags(folder: string, subject: string): string[] {
		return this.entries().find((entry) => entry.folder === folder && entry.summary.subject === subject)?.summary.flags ?? [];
	}

	listId(id: string): string {
		const location = this.#locate(id);
		return location ? this.#folders.get(location.path)!.messages.get(location.uid)!.list : "";
	}

	#online(): void {
		if (this.offline) throw new Error("The connection to the mail server was lost");
	}

	async setFlag(ids: string[], flag: string, on: boolean): Promise<void> {
		this.#online();

		for (const id of ids) {
			const location = this.#locate(id);
			if (!location) continue;
			const message = this.#folders.get(location.path)!.messages.get(location.uid)!;
			const flags = message.summary.flags.filter((item) => item !== flag);
			message.summary = { ...message.summary, flags: on ? [...flags, flag] : flags };
		}
	}

	async move(ids: string[], folder: string): Promise<void> {
		this.#online();
		const target = this.pathOf(folder);
		if (!target) throw new Error("This folder does not exist on the mail server");

		for (const id of ids) {
			const location = this.#locate(id);
			if (!location || location.path === target) continue;
			const source = this.#folders.get(location.path)!;
			const destination = this.#folders.get(target)!;
			destination.messages.set(destination.uidNext++, source.messages.get(location.uid)!);
			source.messages.delete(location.uid);
		}
	}

	async findByMessageId(folder: string, messageId: string): Promise<string[]> {
		this.#online();
		return this.entries()
			.filter((entry) => entry.folder === folder && entry.summary.messageId === messageId)
			.map((entry) => entry.id);
	}

	async createFolder(name: string): Promise<string> {
		this.#online();
		this.created.push(name);
		this.#folders.set(name, { uidNext: 1, messages: new Map() });
		return this.folderId(name);
	}

	removeFolder(path: string): void {
		this.#folders.delete(path);
	}

	async stored(name: string): Promise<unknown> {
		return this.saved.has(name) ? JSON.parse(this.saved.get(name)!) : null;
	}

	async store(name: string, value: unknown): Promise<void> {
		if (!this.storage) throw new Error("This cannot be kept on this device, because its secure storage is not available");
		this.saved.set(name, JSON.stringify(value));
	}
}

function rule(name: string, field: string, value: string, actions: Record<string, unknown>, extra: Record<string, unknown> = {}) {
	return {
		id: name.toLowerCase().replace(/[^a-z0-9]+/gu, "-"),
		name,
		enabled: true,
		match: "all",
		conditions: [{ field, operator: "contains", value }],
		actions: { folder: null, markRead: false, star: false, trash: false, labels: [], ...actions },
		stop: false,
		...extra,
	};
}

const HOUR = 60 * 60_000;

describe("filter rules on the device", () => {
	test("mail that was already in the Inbox is left alone, and new mail is filed", async () => {
		const mailbox = new Mailbox();
		mailbox.deliver("INBOX", { from: "news@shop.example", subject: "Old offer" });
		const filters = await LocalFilters.open(mailbox);
		await filters.save([rule("Shop", "from", "shop.example", { folder: "Shopping", markRead: true })]);
		expect(await filters.run()).toBe(0);
		expect(mailbox.in("inbox")).toEqual(["Old offer"]);

		mailbox.deliver("INBOX", { from: "news@shop.example", subject: "New offer" });
		mailbox.deliver("INBOX", { from: "bor@example.net", subject: "Lunch" });
		expect(await filters.run()).toBe(1);
		expect(mailbox.in("inbox")).toEqual(["Old offer", "Lunch"]);
		expect(mailbox.in("custom:Shopping")).toEqual(["New offer"]);
		expect(mailbox.flags("custom:Shopping", "New offer")).toEqual(["\\Seen"]);
		expect(mailbox.created).toEqual(["Shopping"]);
		expect(await filters.run()).toBe(0);
	});

	test("rules and the place they reached survive a restart, so mail from the time the app was closed is caught up", async () => {
		const mailbox = new Mailbox();
		const filters = await LocalFilters.open(mailbox);
		await filters.save([rule("Bills", "subject", "invoice", { star: true })]);
		await filters.run();
		mailbox.deliver("INBOX", { subject: "Invoice 12" });

		const reopened = await LocalFilters.open(mailbox);
		expect(reopened.rules.map((item) => item.name)).toEqual(["Bills"]);
		expect(await reopened.run()).toBe(1);
		expect(mailbox.flags("inbox", "Invoice 12")).toEqual(["\\Flagged"]);
	});

	test("a rule added later does not reach back to mail that arrived before it", async () => {
		const mailbox = new Mailbox();
		const filters = await LocalFilters.open(mailbox);
		await filters.run();
		mailbox.deliver("INBOX", { subject: "Invoice 1" });
		await filters.run();
		await filters.save([rule("Bills", "subject", "invoice", { trash: true })]);
		mailbox.deliver("INBOX", { subject: "Invoice 2" });
		await filters.run();
		expect(mailbox.in("inbox")).toEqual(["Invoice 1"]);
		expect(mailbox.in("trash")).toEqual(["Invoice 2"]);
	});

	test("rules run from top to bottom, add labels, match the mailing list and stop when told to", async () => {
		const mailbox = new Mailbox();
		const filters = await LocalFilters.open(mailbox);
		await filters.run();
		await filters.save([
			rule("List", "list", "dev.lists.example", { folder: "Lists", labels: ["dev"] }, { stop: true }),
			rule("Everything", "to", "ana@example.com", { star: true }),
			{ ...rule("Off", "subject", "patch", { trash: true }), enabled: false },
		]);
		mailbox.deliver("INBOX", { subject: "Patch 1", list: "Developers <dev.lists.example>" });
		mailbox.deliver("INBOX", { subject: "Bcc copy", to: ["someone@example.org"] });
		await filters.run();
		expect(mailbox.in("custom:Lists")).toEqual(["Patch 1"]);
		expect(mailbox.flags("custom:Lists", "Patch 1")).toEqual(["dev"]);
		expect(mailbox.flags("inbox", "Bcc copy")).toEqual(["\\Flagged"]);
	});

	test("a blocked sender goes to Junk, with accents and case ignored", async () => {
		const mailbox = new Mailbox();
		const filters = await LocalFilters.open(mailbox);
		await filters.run();
		await filters.save([
			{
				...rule("Blocked: spam@example.org", "from", "spam@example.org", { folder: "Junk" }, { stop: true }),
				conditions: [{ field: "from", operator: "is", value: "SPAM@example.org" }],
			},
			rule("Cafe", "subject", "café", { folder: "archive" }),
		]);
		mailbox.deliver("INBOX", { from: "spam@example.org", subject: "Win" });
		mailbox.deliver("INBOX", { from: "notspam@example.org", subject: "CAFE menu" });
		await filters.run();
		expect(mailbox.in("junk")).toEqual(["Win"]);
		expect(mailbox.in("archive")).toEqual(["CAFE menu"]);
		expect(mailbox.created).toEqual([]);
	});

	test("a failed move is tried again and nothing is skipped", async () => {
		const mailbox = new Mailbox();
		const filters = await LocalFilters.open(mailbox);
		await filters.run();
		await filters.save([rule("Shop", "from", "shop.example", { folder: "Shopping" })]);
		mailbox.deliver("INBOX", { from: "news@shop.example", subject: "Offer" });
		mailbox.offline = true;
		await expect(filters.run()).rejects.toThrow("connection");
		expect(mailbox.in("inbox")).toEqual(["Offer"]);
		mailbox.offline = false;
		expect(await filters.run()).toBe(1);
		expect(mailbox.in("custom:Shopping")).toEqual(["Offer"]);
	});

	test("a rule that does nothing or is malformed is refused and the saved rules stay", async () => {
		const mailbox = new Mailbox();
		const filters = await LocalFilters.open(mailbox);
		await filters.save([rule("Bills", "subject", "invoice", { star: true })]);
		await expect(filters.save([rule("Empty", "subject", "x", {})])).rejects.toThrow("does nothing");
		await expect(filters.save([{ name: "Broken" }])).rejects.toThrow();
		expect(filters.rules.map((item) => item.name)).toEqual(["Bills"]);
		mailbox.storage = false;
		await expect(filters.save([])).rejects.toThrow("secure storage");
		expect(filters.rules).toHaveLength(1);
	});

	test("mail that was moved back into the Inbox by hand is not filed again", async () => {
		const mailbox = new Mailbox();
		const filters = await LocalFilters.open(mailbox);
		await filters.run();
		await filters.save([rule("Shop", "from", "shop.example", { folder: "Shopping" })]);
		const id = mailbox.deliver("INBOX", { from: "news@shop.example", subject: "Offer" });
		await filters.run();
		expect(mailbox.in("custom:Shopping")).toEqual(["Offer"]);

		const filed = mailbox.entries().find((entry) => entry.folder === "custom:Shopping")!;
		expect(filed.id).not.toBe(id);
		filters.ignore([filed.summary.messageId]);
		await mailbox.move([filed.id], "inbox");
		await filters.run();
		expect(mailbox.in("inbox")).toEqual(["Offer"]);
		mailbox.deliver("INBOX", { from: "news@shop.example", subject: "Next offer" });
		await filters.run();
		expect(mailbox.in("inbox")).toEqual(["Offer"]);
		expect(mailbox.in("custom:Shopping")).toEqual(["Next offer"]);
	});
});

describe("snooze on the device", () => {
	test("a snoozed message moves to a Snoozed folder and comes back unread when it is due", async () => {
		const mailbox = new Mailbox();
		const id = mailbox.deliver("INBOX", { subject: "Tickets", flags: ["\\Seen"] });
		const snooze = await LocalSnooze.open(mailbox);
		const at = new Date(Date.now() + HOUR);
		expect(await snooze.snooze([id], at)).toEqual([id]);
		expect(mailbox.created).toEqual(["Snoozed"]);
		expect(mailbox.in("inbox")).toEqual([]);
		expect(mailbox.in("snoozed")).toEqual(["Tickets"]);
		expect(snooze.next()).toBe(at.valueOf());
		const waiting = [...snooze.view()];
		expect(waiting).toHaveLength(1);
		expect(waiting[0]![1]).toMatchObject({ wokeAt: null, returnMailbox: "INBOX" });
		expect(mailbox.entry(waiting[0]![0])?.folder).toBe("snoozed");

		expect(await snooze.wake(Date.now())).toEqual([]);
		expect(mailbox.in("snoozed")).toEqual(["Tickets"]);
		expect(await snooze.wake(at.valueOf() + 1000)).toHaveLength(1);
		expect(mailbox.in("snoozed")).toEqual([]);
		expect(mailbox.in("inbox")).toEqual(["Tickets"]);
		expect(mailbox.flags("inbox", "Tickets")).toEqual([]);
		expect(snooze.next()).toBeNull();
		const woken = [...snooze.view()];
		expect(woken).toHaveLength(1);
		expect(mailbox.entry(woken[0]![0])?.folder).toBe("inbox");
		expect(woken[0]![1].wokeAt).not.toBeNull();
	});

	test("the wake time survives a restart, and a message goes back to the folder it came from", async () => {
		const mailbox = new Mailbox(["INBOX", "Archive", "Junk", "Trash", "Projects", "Snoozed"]);
		const id = mailbox.deliver("Projects", { subject: "Plan" });
		const at = new Date(Date.now() + HOUR);
		await (await LocalSnooze.open(mailbox)).snooze([id], at);
		expect(mailbox.created).toEqual([]);

		const reopened = await LocalSnooze.open(mailbox);
		expect(reopened.next()).toBe(at.valueOf());
		await reopened.wake(at.valueOf() + 1);
		expect(mailbox.in("custom:Projects")).toEqual(["Plan"]);
	});

	test("unsnooze brings a message back early, also one this device knows nothing about", async () => {
		const mailbox = new Mailbox(["INBOX", "Archive", "Junk", "Trash", "Snoozed"]);
		const mine = mailbox.deliver("Archive", { subject: "Mine" });
		const other = mailbox.deliver("Snoozed", { subject: "From another app" });
		const snooze = await LocalSnooze.open(mailbox);
		await snooze.snooze([mine], new Date(Date.now() + HOUR));
		const snoozed = mailbox.entries().find((entry) => entry.folder === "snoozed" && entry.summary.subject === "Mine")!;
		const returning = await snooze.unsnooze([snoozed.id, other]);
		expect([...returning.values()].sort()).toEqual(["archive", "inbox"]);
		expect(mailbox.in("archive")).toEqual(["Mine"]);
		expect(mailbox.in("inbox")).toEqual(["From another app"]);
		expect(snooze.next()).toBeNull();
		expect(await snooze.wake(Date.now() + 2 * HOUR)).toEqual([]);
		expect(mailbox.in("archive")).toEqual(["Mine"]);
	});

	test("a wake that fails while offline is tried again later", async () => {
		const mailbox = new Mailbox();
		const id = mailbox.deliver("INBOX", { subject: "Tickets" });
		const snooze = await LocalSnooze.open(mailbox);
		const at = new Date(Date.now() + HOUR);
		await snooze.snooze([id], at);
		mailbox.offline = true;
		await expect(snooze.wake(at.valueOf() + 1)).rejects.toThrow("connection");
		expect(snooze.next()).toBe(at.valueOf());
		mailbox.offline = false;
		expect(await snooze.wake(at.valueOf() + 2)).toHaveLength(1);
		expect(mailbox.in("inbox")).toEqual(["Tickets"]);
	});

	test("a message that was moved or deleted elsewhere is forgotten, and a missing folder falls back to the Inbox", async () => {
		const mailbox = new Mailbox(["INBOX", "Archive", "Junk", "Trash", "Projects"]);
		const gone = mailbox.deliver("INBOX", { subject: "Gone" });
		const plan = mailbox.deliver("Projects", { subject: "Plan" });
		const snooze = await LocalSnooze.open(mailbox);
		const at = new Date(Date.now() + HOUR);
		await snooze.snooze([gone, plan], at);
		await mailbox.move([mailbox.entries().find((entry) => entry.summary.subject === "Gone")!.id], "trash");
		mailbox.removeFolder("Projects");
		expect(await snooze.wake(at.valueOf() + 1)).toHaveLength(1);
		expect(mailbox.in("trash")).toEqual(["Gone"]);
		expect(mailbox.in("inbox")).toEqual(["Plan"]);
		expect(snooze.records.filter((record) => !record.wokeAt)).toEqual([]);
	});

	test("a message without a Message-ID is refused, and a failed move leaves no wake time behind", async () => {
		const mailbox = new Mailbox();
		const bare = mailbox.deliver("INBOX", { subject: "Bare", messageId: null });
		const id = mailbox.deliver("INBOX", { subject: "Tickets" });
		const snooze = await LocalSnooze.open(mailbox);
		await expect(snooze.snooze([bare], new Date(Date.now() + HOUR))).rejects.toThrow("no Message-ID");
		await snooze.snooze([id], new Date(Date.now() + HOUR));
		const second = mailbox.deliver("INBOX", { subject: "Second" });
		mailbox.offline = true;
		await expect(snooze.snooze([second], new Date(Date.now() + HOUR))).rejects.toThrow("connection");
		expect(snooze.records).toHaveLength(1);
		expect(mailbox.in("inbox")).toEqual(["Bare", "Second"]);
	});

	test("woken mail is not filed by the rules again", async () => {
		const mailbox = new Mailbox();
		const filters = await LocalFilters.open(mailbox);
		const snooze = await LocalSnooze.open(mailbox);
		await filters.run();
		const id = mailbox.deliver("INBOX", { from: "news@shop.example", subject: "Offer" });
		await filters.run();
		await filters.save([rule("Shop", "from", "shop.example", { folder: "Shopping" })]);
		const at = new Date(Date.now() + HOUR);
		await snooze.snooze([id], at);
		const woken = await snooze.wake(at.valueOf() + 1);
		filters.ignore(woken);
		await filters.run();
		expect(mailbox.in("inbox")).toEqual(["Offer"]);
	});

	test("mail snoozed long ago still comes back, and wake times for a deleted Snoozed folder are dropped", async () => {
		const mailbox = new Mailbox();
		const late = mailbox.deliver("INBOX", { subject: "Late" });
		const snooze = await LocalSnooze.open(mailbox);
		const at = new Date(Date.now() + HOUR);
		await snooze.snooze([late], at);
		expect(await snooze.wake(at.valueOf() + 90 * 24 * HOUR)).toHaveLength(1);
		expect(mailbox.in("inbox")).toEqual(["Late"]);

		const lost = mailbox.deliver("INBOX", { subject: "Lost" });
		await snooze.snooze([lost], at);
		mailbox.removeFolder("Snoozed");
		expect(await snooze.wake(at.valueOf() + 1)).toEqual([]);
		expect(snooze.next()).toBeNull();
	});

	test("old wake times are cleared out", async () => {
		const mailbox = new Mailbox();
		const first = mailbox.deliver("INBOX", { subject: "First" });
		const second = mailbox.deliver("INBOX", { subject: "Second" });
		const snooze = await LocalSnooze.open(mailbox);
		const at = new Date(Date.now() + HOUR);
		await snooze.snooze([first, second], at);
		await snooze.wake(at.valueOf() + 1);
		expect(snooze.records).toHaveLength(2);
		await snooze.wake(at.valueOf() + 8 * 24 * HOUR);
		expect(snooze.records).toEqual([]);
	});
});
