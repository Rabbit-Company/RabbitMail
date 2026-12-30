import { describe, expect, test } from "bun:test";
import { encodeMailSummary, type EncryptedVaultObject, type MailSummary, type VaultRegistration } from "@rabbitmail/protocol";
import { createStandardVault, createVault, encryptVaultObject, unlockVault, type UnlockedVault } from "@rabbitmail/vault";
import type { ConnectedMessageState, MailboxApi, MailboxEntry, MailboxOverview, MailboxPage, ServerAccount, VaultObjectRecord } from "../src/api.ts";
import type { SavedMailbox } from "../src/mailboxes.ts";
import { UnifiedInbox, rowTime, unifiedHorizon, unifiedRow, withFlag } from "../src/unified.ts";

function summary(subject: string, date: string, flags: string[] = []): MailSummary {
	return {
		version: 1,
		from: { name: "Friend", address: "friend@remote.example" },
		to: ["ana@example.com"],
		cc: [],
		bcc: [],
		replyTo: null,
		subject,
		date,
		preview: `Preview of ${subject}`,
		messageId: null,
		inReplyTo: null,
		references: [],
		attachments: [],
		encrypted: false,
		source: "local",
		mailbox: "INBOX",
		flags,
		internalDate: date,
		rawSize: 100,
	};
}

interface Stored {
	entry: MailboxEntry;
	summary: MailSummary;
}

class FakeServer {
	account: ServerAccount | null;
	vaultKey = "";
	pages: Stored[][] = [];
	connected: Array<{ state: ConnectedMessageState; summary: MailSummary }> = [];
	arrived: Stored[] = [];
	indexed: MailboxEntry[] = [];
	calls: string[] = [];
	flagCalls: Array<{ ids: string[]; add: string[]; remove: string[]; connected: boolean }> = [];
	failFlags = false;
	summaryCalls = 0;
	readonly #registration: VaultRegistration;

	constructor(registration: VaultRegistration, mode: ServerAccount["mode"]) {
		this.#registration = registration;
		this.account = { id: "account-1", email: "ana@example.com", mode, vaultRegistration: registration, createdAt: "", updatedAt: "" };
	}

	add(page: number, id: string, subject: string, date: string, flags: string[] = []): void {
		(this.pages[page] ??= []).push({ entry: { id, folder: "INBOX", flags, internalDate: date, size: 100 }, summary: summary(subject, date, flags) });
	}

	arrive(id: string, subject: string, date: string): void {
		this.arrived.push({ entry: { id, folder: "INBOX", flags: [], internalDate: date, size: 100 }, summary: summary(subject, date) });
	}

	#record(id: string, accountId: string): VaultObjectRecord {
		return {
			id,
			descriptor: { accountId, objectId: id, purpose: "message" },
			keyId: this.#registration.keyId,
			plaintextSize: 100,
			createdAt: "",
			updatedAt: "",
		};
	}

	api(): MailboxApi {
		return {
			account: async () => this.account,
			vaultKey: async () => this.vaultKey,
			overview: async (): Promise<MailboxOverview | null> => {
				this.calls.push("overview");

				if (!this.account) {
					return null;
				}

				const listed = this.pages.flat();
				return {
					folders: [
						{ name: "INBOX", specialUse: "\\Inbox", total: listed.length, unread: listed.filter((item) => !item.entry.flags.includes("\\Seen")).length },
					],
					unindexed: this.arrived.map((item) => this.#record(item.entry.id, "native:account-1")),
				};
			},
			index: async (messages) => {
				this.calls.push("index");
				this.indexed.push(...messages);

				for (const message of messages) {
					const position = this.arrived.findIndex((item) => item.entry.id === message.id);

					if (position >= 0) {
						const [stored] = this.arrived.splice(position, 1);
						(this.pages[0] ??= []).unshift({ entry: message, summary: stored!.summary });
					}
				}
			},
			inbox: async (before): Promise<MailboxPage> => {
				this.calls.push("inbox");
				const index = before === null ? 0 : Number(before);
				return { messages: (this.pages[index] ?? []).map((item) => item.entry), records: [], next: this.pages[index + 1] ? String(index + 1) : null };
			},
			connected: async () => this.connected.map((item) => item.state),
			otherRecords: async () => this.connected.map((item) => this.#record(item.state.id, item.state.accountId)),
			summaries: async (ids) => {
				this.summaryCalls += 1;
				const found: Record<string, EncryptedVaultObject | null> = {};
				const all = [...this.pages.flat(), ...this.arrived]
					.map((item) => [item.entry.id, item.summary] as const)
					.concat(this.connected.map((item) => [item.state.id, item.summary] as const));

				for (const id of ids) {
					const stored = all.find(([known]) => known === id);
					found[id] = stored
						? await encryptVaultObject(this.#registration, { accountId: "account-1", objectId: id, purpose: "summary" }, encodeMailSummary(stored[1]))
						: null;
				}

				return found;
			},
			flags: async (ids, add, remove, connected) => {
				this.flagCalls.push({ ids, add, remove, connected });

				if (this.failFlags) {
					throw new Error("The server refused the change");
				}
			},
		};
	}
}

const ana: SavedMailbox = { slot: "", serverUrl: "http://mail.example", email: "ana@example.com", accountId: "account-1" };
const bor: SavedMailbox = { slot: "second", serverUrl: "http://mail.example", email: "bor@example.com", accountId: "account-2" };

function inboxFor(server: FakeServer, kept?: UnlockedVault): { inbox: UnifiedInbox; changes: () => number } {
	let changes = 0;
	const inbox = new UnifiedInbox({
		keptVault: () => kept,
		entry: (id, found) => ({ id, folder: found.mailbox, flags: found.flags, internalDate: found.internalDate ?? "", size: found.rawSize }),
		changed: () => {
			changes += 1;
		},
		api: () => server.api(),
	});
	return { inbox, changes: () => changes };
}

describe("the order of All inboxes", () => {
	test("nothing is hidden when every mailbox is loaded to its end", () => {
		expect(
			unifiedHorizon([
				{ times: [50, 40], more: false },
				{ times: [45, 5], more: false },
			]),
		).toBe(0);
	});

	test("a mailbox with older mail still on the server hides what lies behind its oldest loaded message", () => {
		expect(
			unifiedHorizon([
				{ times: [50, 40, 10], more: false },
				{ times: [45, 30], more: true },
				{ times: [60, 20], more: true },
			]),
		).toBe(30);
	});

	test("a mailbox that has loaded nothing does not move the line", () => {
		expect(
			unifiedHorizon([
				{ times: [], more: true },
				{ times: [9], more: true },
			]),
		).toBe(9);
	});

	test("a flag is added once and removed whatever its case", () => {
		expect(withFlag(["\\Seen"], "\\Flagged", true)).toEqual(["\\Seen", "\\Flagged"]);
		expect(withFlag(["\\Seen", "\\flagged"], "\\Flagged", true)).toEqual(["\\Seen", "\\Flagged"]);
		expect(withFlag(["\\Seen", "\\Flagged"], "\\flagged", false)).toEqual(["\\Seen"]);
	});

	test("a row takes its time from the message and falls back to the time it arrived", () => {
		expect(rowTime(summary("A", "2026-12-01T10:00:00.000Z"), "2026-12-02T10:00:00.000Z")).toBe(Date.parse("2026-12-01T10:00:00.000Z"));
		expect(rowTime(null, "2026-12-02T10:00:00.000Z")).toBe(Date.parse("2026-12-02T10:00:00.000Z"));
		expect(rowTime(null, "")).toBe(0);
	});

	test("a message without a summary is shown as not loaded", () => {
		const row = unifiedRow("second", "id", null, [], 5, false);
		expect(row.loaded).toBe(false);
		expect(row.subject).toBe("Open this mailbox to load the message");
		expect(unifiedRow("second", "id", summary("", "2026-12-01T10:00:00.000Z"), [], 5, false).subject).toBe("No subject");
	});
});

describe("another RabbitMail mailbox in All inboxes", () => {
	test("a standard mailbox is read with its own key, newest first, and the open mailbox is left out", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m1", "Older", "2026-12-01T10:00:00.000Z", ["\\Seen"]);
		server.add(0, "m2", "Newer", "2026-12-03T10:00:00.000Z");
		const { inbox, changes } = inboxFor(server);
		inbox.update([ana, bor], "");
		expect(inbox.sources().map((source) => source.slot)).toEqual(["second"]);
		await inbox.refresh();
		const source = inbox.source("second")!;
		expect(source.status).toBe("ready");
		expect(source.rows.map((row) => row.subject)).toEqual(["Newer", "Older"]);
		expect(source.rows[0]).toMatchObject({
			slot: "second",
			sender: "Friend",
			address: "friend@remote.example",
			preview: "Preview of Newer",
			loaded: true,
			connected: false,
		});
		expect(source.more).toBe(false);
		expect(changes()).toBeGreaterThan(0);
	});

	test("older mail is fetched page by page and a refresh keeps it", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m3", "Third", "2026-12-03T10:00:00.000Z");
		server.add(1, "m2", "Second", "2026-12-02T10:00:00.000Z");
		server.add(2, "m1", "First", "2026-12-01T10:00:00.000Z");
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		await inbox.refresh();
		const source = inbox.source("second")!;
		expect(source.rows.map((row) => row.subject)).toEqual(["Third"]);
		expect(source.more).toBe(true);
		await inbox.older(unifiedHorizon([{ times: source.rows.map((row) => row.time), more: source.more }]));
		expect(source.rows.map((row) => row.subject)).toEqual(["Third", "Second"]);
		expect(source.more).toBe(true);
		server.pages[0] = [];
		server.add(0, "m4", "Fourth", "2026-12-04T10:00:00.000Z");
		server.add(0, "m3", "Third", "2026-12-03T10:00:00.000Z");
		const before = server.summaryCalls;
		await inbox.refresh();
		expect(source.rows.map((row) => row.subject)).toEqual(["Fourth", "Third", "Second"]);
		expect(server.summaryCalls).toBe(before + 1);
		await source.older();
		expect(source.rows.map((row) => row.subject)).toEqual(["Fourth", "Third", "Second", "First"]);
		expect(source.more).toBe(false);
	});

	test("a message that left the inbox is gone after a refresh", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m2", "Stays", "2026-12-02T10:00:00.000Z");
		server.add(0, "m1", "Archived", "2026-12-01T10:00:00.000Z");
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		await inbox.refresh();
		server.pages[0] = server.pages[0]!.filter((item) => item.entry.id !== "m1");
		await inbox.refresh();
		expect(inbox.source("second")!.rows.map((row) => row.subject)).toEqual(["Stays"]);
	});

	test("mail of an account connected to that mailbox is part of its inbox", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m1", "Own", "2026-12-01T10:00:00.000Z");
		server.connected.push(
			{ state: { id: "c1", accountId: "gmail", folder: "INBOX", flags: [] }, summary: summary("From the provider", "2026-12-02T10:00:00.000Z") },
			{ state: { id: "c2", accountId: "gmail", folder: "Archive", flags: [] }, summary: summary("Archived at the provider", "2026-12-03T10:00:00.000Z") },
		);
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		await inbox.refresh();
		const rows = inbox.source("second")!.rows;
		expect(rows.map((row) => row.subject)).toEqual(["From the provider", "Own"]);
		expect(rows[0]!.connected).toBe(true);
	});

	test("a star shows at once, reaches the right place and is taken back when the server refuses it", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m1", "Own", "2026-12-01T10:00:00.000Z");
		server.connected.push({ state: { id: "c1", accountId: "gmail", folder: "INBOX", flags: [] }, summary: summary("Provider", "2026-12-02T10:00:00.000Z") });
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		await inbox.refresh();
		const source = inbox.source("second")!;
		await source.flag("m1", "\\Flagged", true);
		await source.flag("c1", "\\Flagged", true);
		expect(source.rows.map((row) => row.flags)).toEqual([["\\Flagged"], ["\\Flagged"]]);
		expect(server.flagCalls).toEqual([
			{ ids: ["m1"], add: ["\\Flagged"], remove: [], connected: false },
			{ ids: ["c1"], add: ["\\Flagged"], remove: [], connected: true },
		]);
		server.failFlags = true;
		await expect(source.flag("m1", "\\Flagged", false)).rejects.toThrow("The server refused the change");
		expect(source.rows.find((row) => row.id === "m1")!.flags).toEqual(["\\Flagged"]);
	});

	test("a zero-access mailbox stays locked until its vault is kept unlocked", async () => {
		const created = await createVault("a long master password");
		const server = new FakeServer(created.registration, "zero-access");
		server.add(0, "m1", "Private", "2026-12-01T10:00:00.000Z");
		const locked = inboxFor(server);
		locked.inbox.update([ana, bor], "");
		await locked.inbox.refresh();
		expect(locked.inbox.source("second")!.status).toBe("locked");
		expect(locked.inbox.source("second")!.rows).toEqual([]);
		expect(server.summaryCalls).toBe(0);
		const open = inboxFor(server, await unlockVault(created.registration, "a long master password"));
		open.inbox.update([ana, bor], "");
		await open.inbox.refresh();
		expect(open.inbox.source("second")!.status).toBe("ready");
		expect(open.inbox.source("second")!.rows.map((row) => row.subject)).toEqual(["Private"]);
	});

	test("a vault kept for another key does not open the mailbox", async () => {
		const created = await createVault("a long master password");
		const other = await createVault("another master password");
		const server = new FakeServer(created.registration, "zero-access");
		server.add(0, "m1", "Private", "2026-12-01T10:00:00.000Z");
		const { inbox } = inboxFor(server, await unlockVault(other.registration, "another master password"));
		inbox.update([ana, bor], "");
		await inbox.refresh();
		expect(inbox.source("second")!.status).toBe("locked");
	});

	test("the server is asked to file new mail before the inbox is read, and the unread count comes with it", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m1", "Unread", "2026-12-02T10:00:00.000Z");
		server.add(0, "m2", "Read", "2026-12-01T10:00:00.000Z", ["\\Seen"]);
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		await inbox.refresh();
		expect(server.calls.indexOf("overview")).toBeLessThan(server.calls.indexOf("inbox"));
		expect(server.indexed).toEqual([]);
		expect(inbox.source("second")!.unread).toBe(1);
	});

	test("mail the server cannot file in a zero-access mailbox is filed from its summary and shown", async () => {
		const created = await createVault("a long master password");
		const server = new FakeServer(created.registration, "zero-access");
		server.add(0, "m1", "Filed earlier", "2026-12-01T10:00:00.000Z", ["\\Seen"]);
		server.arrive("m2", "Just arrived", "2026-12-02T10:00:00.000Z");
		const { inbox } = inboxFor(server, await unlockVault(created.registration, "a long master password"));
		inbox.update([ana, bor], "");
		await inbox.refresh();
		const source = inbox.source("second")!;
		expect(server.indexed).toEqual([{ id: "m2", folder: "INBOX", flags: [], internalDate: "2026-12-02T10:00:00.000Z", size: 100 }]);
		expect(source.rows.map((row) => row.subject)).toEqual(["Just arrived", "Filed earlier"]);
		expect(source.unread).toBe(1);
	});

	test("mail waiting in a locked zero-access mailbox is left alone", async () => {
		const created = await createVault("a long master password");
		const server = new FakeServer(created.registration, "zero-access");
		server.arrive("m2", "Just arrived", "2026-12-02T10:00:00.000Z");
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		await inbox.refresh();
		expect(server.calls).toEqual([]);
		expect(server.indexed).toEqual([]);
		expect(inbox.source("second")!.unread).toBeNull();
	});

	test("a refresh asked for while one is running runs again afterwards", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m1", "First", "2026-12-01T10:00:00.000Z");
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		const first = inbox.refresh();
		server.add(0, "m2", "Second", "2026-12-02T10:00:00.000Z");
		const second = inbox.refresh();
		await Promise.all([first, second]);
		expect(server.calls.filter((call) => call === "inbox").length).toBe(2);
		expect(inbox.source("second")!.rows.map((row) => row.subject)).toEqual(["Second", "First"]);
	});

	test("a periodic check that finds nothing new asks only for the counts", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m1", "First", "2026-12-01T10:00:00.000Z");
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		await inbox.refresh();
		server.calls = [];
		await inbox.refresh(undefined, true);
		expect(server.calls).toEqual(["overview"]);
		server.pages[0]!.unshift({
			entry: { id: "m2", folder: "INBOX", flags: [], internalDate: "2026-12-02T10:00:00.000Z", size: 100 },
			summary: summary("Second", "2026-12-02T10:00:00.000Z"),
		});
		server.calls = [];
		await inbox.refresh(undefined, true);
		expect(server.calls).toEqual(["overview", "inbox"]);
		expect(inbox.source("second")!.rows.map((row) => row.subject)).toEqual(["Second", "First"]);
		expect(inbox.source("second")!.unread).toBe(2);
	});

	test("a periodic check notices a mailbox that was signed out and leaves a locked one alone", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m1", "First", "2026-12-01T10:00:00.000Z");
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		await inbox.refresh();
		server.account = null;
		await inbox.refresh(undefined, true);
		expect(inbox.source("second")!.status).toBe("signed-out");
		expect(inbox.source("second")!.rows).toEqual([]);
		const created = await createVault("a long master password");
		const locked = new FakeServer(created.registration, "zero-access");
		const other = inboxFor(locked);
		other.inbox.update([ana, bor], "");
		await other.inbox.refresh();
		expect(other.inbox.source("second")!.status).toBe("locked");
		let asked = 0;
		const account = locked.account;
		Object.defineProperty(locked, "account", {
			get() {
				asked += 1;
				return account;
			},
		});
		await other.inbox.refresh(undefined, true);
		expect(asked).toBe(0);
		await other.inbox.refresh();
		expect(asked).toBeGreaterThan(0);
	});

	test("a signed out mailbox says so and shows nothing", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m1", "Own", "2026-12-01T10:00:00.000Z");
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		await inbox.refresh();
		server.account = null;
		await inbox.refresh();
		expect(inbox.source("second")!.status).toBe("signed-out");
		expect(inbox.source("second")!.rows).toEqual([]);
	});

	test("rows shown before the first answer stay until it arrives, and a shared mailbox is never read", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		server.add(0, "m1", "From the server", "2026-12-01T10:00:00.000Z");
		const { inbox } = inboxFor(server);
		inbox.seed(bor, [unifiedRow("second", "old", summary("Shown at once", "2026-11-01T10:00:00.000Z"), [], 1, false)]);
		expect(inbox.source("second")!.rows.map((row) => row.subject)).toEqual(["Shown at once"]);
		await inbox.refresh();
		expect(inbox.source("second")!.rows.map((row) => row.subject)).toEqual(["From the server"]);
		inbox.update([ana, { ...bor, shared: true }], "");
		expect(inbox.sources()).toEqual([]);
		inbox.seed({ ...bor, shared: true }, []);
		expect(inbox.sources()).toEqual([]);
	});

	test("a mailbox that is opened or removed stops being read", async () => {
		const vault = await createStandardVault();
		const server = new FakeServer(vault.registration, "standard");
		server.vaultKey = vault.vaultKey;
		const { inbox } = inboxFor(server);
		inbox.update([ana, bor], "");
		await inbox.refresh();
		inbox.release("second");
		expect(inbox.sources()).toEqual([]);
		inbox.update([ana, bor], "second");
		expect(inbox.sources().map((source) => source.slot)).toEqual([""]);
		inbox.update([bor], "second");
		expect(inbox.sources()).toEqual([]);
		inbox.close();
	});
});
