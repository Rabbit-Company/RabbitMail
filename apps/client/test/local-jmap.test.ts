import { describe, expect, test } from "bun:test";
import { flagsOf, JmapBridge, keywordOf } from "../src/local-jmap.ts";
import type { FlagState, FolderCount, FolderStatus, LocalFolder, LocalSendResult, RemoteSummary } from "../src/local-mail.ts";
import { FakeJmap, MemoryStore } from "./jmap-fake.ts";

interface Opened {
	status: FolderStatus;
}

function setup(store = new MemoryStore()) {
	const server = new FakeJmap();
	const clock = { now: 1_800_000_000_000 };
	const bridge = () => new JmapBridge(server, store, () => clock.now);
	return { server, store, clock, bridge, first: bridge() };
}

function later(clock: { now: number }): void {
	clock.now += 5000;
}

const raw = (value: string) => btoa(value);

describe("flags and keywords", () => {
	test("system flags map to JMAP keywords and back", () => {
		expect(keywordOf("\\Seen")).toBe("$seen");
		expect(keywordOf("\\Flagged")).toBe("$flagged");
		expect(keywordOf("\\Answered")).toBe("$answered");
		expect(keywordOf("\\Draft")).toBe("$draft");
		expect(keywordOf("\\Deleted")).toBeNull();
		expect(keywordOf("\\Recent")).toBeNull();
		expect(keywordOf("$Forwarded")).toBe("$forwarded");
		expect(keywordOf("Work")).toBe("work");
		expect(flagsOf({ $seen: true, $flagged: true, work: true, $forwarded: true, old: false })).toEqual(["$Forwarded", "\\Flagged", "\\Seen", "work"]);
		expect(flagsOf(null)).toEqual([]);
	});
});

describe("folders", () => {
	test("the inbox keeps the path the app expects and other folders use their id", async () => {
		const { first } = setup();
		const folders = (await first.run("local_folders", {})) as LocalFolder[];
		expect(folders.map((folder) => [folder.path, folder.name, folder.special])).toEqual([
			["b-drafts", "Drafts", "drafts"],
			["INBOX", "Inbox", null],
			["b-sent", "Sent", "sent"],
			["b-trash", "Trash", "trash"],
			["b-work", "Work", null],
			["b-deep", "Work/Reports", null],
		]);
		expect(folders.every((folder) => folder.selectable && folder.delimiter === "/")).toBe(true);
	});

	test("counts come from the server", async () => {
		const { server, first } = setup();
		const read = server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		server.deliver("b-inbox", "Two", "2026-12-02T10:00:00Z");
		server.change(read, (email) => (email.keywords.$seen = true));
		const counts = (await first.run("local_folder_counts", { paths: ["INBOX", "b-work", "missing"] })) as FolderCount[];
		expect(counts).toEqual([
			{ path: "INBOX", messages: 2, unseen: 1 },
			{ path: "b-work", messages: 0, unseen: 0 },
		]);
	});

	test("a new folder is created under its parents", async () => {
		const { server, first } = setup();
		const path = (await first.run("local_create_folder", { name: "Work/Clients/Acme" })) as string;
		const created = [...server.mailboxes.values()].filter((mailbox) => mailbox.id.startsWith("b-new"));
		expect(created.map((mailbox) => mailbox.name)).toEqual(["Clients", "Acme"]);
		expect(created[0]!.parentId).toBe("b-work");
		expect(created[1]!.parentId).toBe(created[0]!.id);
		expect(path).toBe(created[1]!.id);
		expect((await first.run("local_create_folder", { name: "INBOX/Receipts" })) as string).toMatch(/^b-new/u);
		expect([...server.mailboxes.values()].find((mailbox) => mailbox.name === "Receipts")!.parentId).toBe("b-inbox");
		await expect(first.run("local_create_folder", { name: " / " })).rejects.toThrow("Enter a name");
	});
});

describe("message numbers", () => {
	test("numbers follow the arrival order and survive a restart", async () => {
		const { server, store, clock, bridge, first } = setup();
		const second = server.deliver("b-inbox", "Second", "2026-12-02T10:00:00Z");
		const firstId = server.deliver("b-inbox", "First", "2026-12-01T10:00:00Z");
		server.deliver("b-work", "Elsewhere", "2026-12-03T10:00:00Z");
		const opened = (await first.run("local_folder_status", { path: "INBOX" })) as Opened;
		expect(opened.status.exists).toBe(2);
		expect(opened.status.uidNext).toBe(3);
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([1, 2]);
		const stored = JSON.parse(store.values.get("jmap:index:b-inbox")!) as { ids: string[]; uids: number[] };
		expect(stored.ids).toEqual([firstId, second]);

		later(clock);
		const third = server.deliver("b-inbox", "Third", "2026-12-04T10:00:00Z");
		const restarted = bridge();
		server.calls.length = 0;
		const again = (await restarted.run("local_folder_status", { path: "INBOX" })) as Opened;
		expect(again.status.uidValidity).toBe(opened.status.uidValidity);
		expect(again.status.exists).toBe(3);
		expect(await restarted.run("local_folder_uids", { path: "INBOX" })).toEqual([1, 2, 3]);
		expect(server.calls).not.toContain("Email/query");
		expect((JSON.parse(store.values.get("jmap:index:b-inbox")!) as { ids: string[] }).ids.at(-1)).toBe(third);
	});

	test("arrivals, removals and moves change the list without renumbering", async () => {
		const { server, clock, first } = setup();
		const one = server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		const two = server.deliver("b-inbox", "Two", "2026-12-02T10:00:00Z");
		const three = server.deliver("b-inbox", "Three", "2026-12-03T10:00:00Z");
		await first.run("local_folder_status", { path: "INBOX" });
		await first.run("local_folder_status", { path: "b-work" });

		later(clock);
		server.destroy(one);
		server.change(two, (email) => (email.mailboxIds = { "b-work": true }));
		const late = server.deliver("b-inbox", "Late", "2026-12-05T10:00:00Z");
		const early = server.deliver("b-inbox", "Early", "2026-12-04T10:00:00Z");
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([3, 4, 5]);
		expect(await first.run("local_folder_uids", { path: "b-work" })).toEqual([1]);
		const summaries = (await first.run("local_fetch_summaries", { path: "INBOX", uids: [3, 4, 5], preview: false })) as RemoteSummary[];
		const subject = (uid: number) => /Subject: (\w+)/u.exec(atob(summaries.find((summary) => summary.uid === uid)!.header))![1];
		expect([subject(3), subject(4), subject(5)]).toEqual(["Three", "Early", "Late"]);
		expect([three, early, late].length).toBe(3);

		later(clock);
		server.change(two, (email) => (email.mailboxIds = { "b-inbox": true }));
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([3, 4, 5, 6]);
		expect(await first.run("local_folder_uids", { path: "b-work" })).toEqual([]);
	});

	test("nothing is asked twice within a moment, and a change is seen after one", async () => {
		const { server, clock, first } = setup();
		server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		await first.run("local_folder_status", { path: "INBOX" });
		server.calls.length = 0;
		await first.run("local_folder_status", { path: "INBOX" });
		await first.run("local_folder_uids", { path: "INBOX" });
		expect(server.calls).toEqual([]);
		later(clock);
		await first.run("local_folder_status", { path: "INBOX" });
		expect(server.calls).toEqual(["Email/changes", "Email/get", "Email/get"]);
	});

	test("a signal from the server is never skipped, even right after a check", async () => {
		const { server, first } = setup();
		server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		await first.run("local_folder_status", { path: "INBOX" });
		server.deliver("b-inbox", "Two", "2026-12-02T10:00:00Z");
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([1]);
		first.changed();
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([1, 2]);
		server.calls.length = 0;
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([1, 2]);
		expect(server.calls).toEqual([]);
	});

	test("a signal that arrives during a check causes another check", async () => {
		const { server, first } = setup();
		server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		await first.run("local_folder_status", { path: "INBOX" });
		first.changed();
		const request = server.request.bind(server);
		let raced = false;
		server.request = async (input) => {
			const answer = await request(input);
			if (!raced) {
				raced = true;
				server.deliver("b-inbox", "Two", "2026-12-02T10:00:00Z");
				first.changed();
			}
			return answer;
		};
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([1]);
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([1, 2]);
	});

	test("a long list and a long history are read in pages", async () => {
		const { server, clock, first } = setup();
		server.queryCap = 2;
		server.maxGet = 2;
		for (let index = 1; index <= 5; index += 1) server.deliver("b-inbox", `M${index}`, `2026-12-0${index}T10:00:00Z`);
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([1, 2, 3, 4, 5]);
		expect(server.calls.filter((call) => call === "Email/query").length).toBe(3);
		later(clock);
		for (let index = 6; index <= 9; index += 1) server.deliver("b-inbox", `M${index}`, `2026-12-0${index}T10:00:00Z`);
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
		const summaries = (await first.run("local_fetch_summaries", { path: "INBOX", uids: [1, 2, 3, 4, 5], preview: true })) as RemoteSummary[];
		expect(summaries.map((summary) => summary.uid).sort()).toEqual([1, 2, 3, 4, 5]);
	});

	test("when the server forgot its history the known numbers are kept", async () => {
		const { server, clock, first } = setup();
		const one = server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		server.deliver("b-inbox", "Two", "2026-12-02T10:00:00Z");
		const before = (await first.run("local_folder_status", { path: "INBOX" })) as Opened;
		later(clock);
		server.destroy(one);
		server.deliver("b-inbox", "Three", "2026-12-03T10:00:00Z");
		server.forgetHistory();
		server.calls.length = 0;
		const after = (await first.run("local_folder_status", { path: "INBOX" })) as Opened;
		expect(server.calls).toContain("Email/query");
		expect(after.status.uidValidity).toBe(before.status.uidValidity);
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([2, 3]);
		expect(after.status.highestModseq).toBeGreaterThan(before.status.highestModseq!);
		const flags = (await first.run("local_fetch_flags", { path: "INBOX", uids: [2, 3], changedSince: before.status.highestModseq })) as FlagState[];
		expect(flags.map((flag) => flag.uid).sort()).toEqual([2, 3]);
	});

	test("a list that could not be saved is not trusted after a restart", async () => {
		const { server, store, clock, bridge, first } = setup();
		server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		const opened = (await first.run("local_folder_status", { path: "INBOX" })) as Opened;
		expect(store.values.has("jmap:index:b-inbox")).toBe(true);
		later(clock);
		store.failing = true;
		server.deliver("b-inbox", "Two", "2026-12-02T10:00:00Z");
		await first.run("local_folder_status", { path: "INBOX" });
		expect(store.values.has("jmap:index:b-inbox")).toBe(false);
		store.failing = false;
		clock.now += 60_000;
		const restarted = (await bridge().run("local_folder_status", { path: "INBOX" })) as Opened;
		expect(restarted.status.uidValidity).not.toBe(opened.status.uidValidity);
	});
});

describe("flags", () => {
	test("only changed flags are sent again", async () => {
		const { server, clock, first } = setup();
		const one = server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		const two = server.deliver("b-inbox", "Two", "2026-12-02T10:00:00Z");
		const opened = (await first.run("local_folder_status", { path: "INBOX" })) as Opened;
		const all = (await first.run("local_fetch_flags", { path: "INBOX", uids: [1, 2], changedSince: null })) as FlagState[];
		expect(all.map((flag) => [flag.uid, flag.flags])).toEqual([
			[1, []],
			[2, []],
		]);

		later(clock);
		server.change(two, (email) => (email.keywords = { $seen: true, work: true }));
		const next = (await first.run("local_folder_status", { path: "INBOX" })) as Opened;
		expect(next.status.highestModseq).toBeGreaterThan(opened.status.highestModseq!);
		expect(next.status.uidNext).toBe(opened.status.uidNext);
		server.calls.length = 0;
		const changed = (await first.run("local_fetch_flags", { path: "INBOX", uids: [1, 2], changedSince: opened.status.highestModseq })) as FlagState[];
		expect(changed).toEqual([{ uid: 2, flags: ["\\Seen", "work"], modseq: next.status.highestModseq! }]);
		expect(server.calls).toEqual([]);
		expect(await first.run("local_fetch_flags", { path: "INBOX", uids: [1, 2], changedSince: next.status.highestModseq })).toEqual([]);
		expect(one).toBeTruthy();
	});

	test("flags older than this run are read in full", async () => {
		const { server, clock, bridge, first } = setup();
		const one = server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		const opened = (await first.run("local_folder_status", { path: "INBOX" })) as Opened;
		later(clock);
		server.change(one, (email) => (email.keywords.$flagged = true));
		await first.run("local_folder_status", { path: "INBOX" });
		later(clock);
		const restarted = bridge();
		const flags = (await restarted.run("local_fetch_flags", { path: "INBOX", uids: [1], changedSince: opened.status.highestModseq })) as FlagState[];
		expect(flags.map((flag) => flag.flags)).toEqual([["\\Flagged"]]);
	});

	test("setting and clearing a flag reaches the server", async () => {
		const { server, first } = setup();
		const one = server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		await first.run("local_store_flags", { path: "INBOX", uids: [1], add: ["\\Seen", "Work"], remove: [] });
		expect(server.emails.get(one)!.keywords).toEqual({ $seen: true, work: true });
		await first.run("local_store_flags", { path: "INBOX", uids: [1], add: [], remove: ["\\Seen", "\\Deleted"] });
		expect(server.emails.get(one)!.keywords).toEqual({ work: true });
		const flags = (await first.run("local_fetch_flags", { path: "INBOX", uids: [1], changedSince: null })) as FlagState[];
		expect(flags[0]!.flags).toEqual(["work"]);
	});
});

describe("reading", () => {
	test("a summary carries the real headers, a preview and the attachments", async () => {
		const { server, first } = setup();
		server.deliver("b-inbox", "Plain", "2026-12-01T10:00:00Z", {
			keywords: { $seen: true },
			attachments: [
				{ name: "report.pdf", size: 1200, type: "application/pdf", disposition: "attachment", cid: null },
				{ name: "logo.png", size: 300, type: "image/png", disposition: "inline", cid: "logo@x" },
				{ name: "signature.asc", size: 200, type: "application/pgp-signature", disposition: "attachment", cid: null },
			],
		});
		server.deliver("b-inbox", "Web", "2026-12-02T10:00:00Z", { html: true, text: "<p>Hello <b>there</b></p>" });
		server.deliver("b-inbox", "Sealed", "2026-12-03T10:00:00Z", {
			raw: 'From: bob@example.org\r\nSubject: Sealed\r\nContent-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="b"\r\n\r\n--b--\r\n',
			attachments: [{ name: "encrypted.asc", size: 900, type: "application/octet-stream", disposition: "inline", cid: null }],
		});
		const summaries = (await first.run("local_fetch_summaries", { path: "INBOX", uids: [1, 2, 3], preview: true })) as RemoteSummary[];
		const [plain, web, sealed] = [1, 2, 3].map((uid) => summaries.find((summary) => summary.uid === uid)!);
		expect(atob(plain!.header)).toContain("Subject: Plain\r\n");
		expect(atob(plain!.header).endsWith("\r\n\r\n")).toBe(true);
		expect(plain!.flags).toEqual(["\\Seen"]);
		expect(plain!.internalDate).toBe("2026-12-01T10:00:00Z");
		expect(plain!.size).toBeGreaterThan(100);
		expect(plain!.preview).toEqual({ text: "Body of Plain" });
		expect(plain!.attachments).toEqual([{ name: "report.pdf", size: 1200 }]);
		expect(web!.preview).toEqual({ html: "<p>Hello <b>there</b></p>" });
		expect(sealed!.attachments).toEqual([]);
		const bare = (await first.run("local_fetch_summaries", { path: "INBOX", uids: [1], preview: false })) as RemoteSummary[];
		expect(bare[0]!.preview).toBeUndefined();
	});

	test("a message is downloaded from the address the session names", async () => {
		const { server, first } = setup();
		const id = server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		const bytes = (await first.run("local_fetch_message", { path: "INBOX", uid: 1 })) as ArrayBuffer;
		expect(new TextDecoder().decode(bytes)).toBe(server.emails.get(id)!.raw);
		expect(server.downloads).toEqual([`https://mail.example.com/jmap/download/acc/blob-${id}/message.eml?type=message%2Frfc822`]);
		await expect(first.run("local_fetch_message", { path: "INBOX", uid: 9 })).rejects.toThrow("no longer in this folder");
	});

	test("a search answers with the numbers of the matches", async () => {
		const { server, first } = setup();
		server.deliver("b-inbox", "Invoice March", "2026-12-01T10:00:00Z");
		server.deliver("b-inbox", "Lunch", "2026-12-02T10:00:00Z");
		server.deliver("b-inbox", "Invoice April", "2026-12-03T10:00:00Z");
		expect(await first.run("local_search", { path: "INBOX", text: "invoice" })).toEqual([1, 3]);
		expect(await first.run("local_search", { path: "INBOX", text: "nothing" })).toEqual([]);
	});
});

describe("changing", () => {
	test("a move changes the folder of the message", async () => {
		const { server, clock, first } = setup();
		const one = server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		await first.run("local_move", { path: "INBOX", uids: [1], target: "b-work" });
		expect(server.emails.get(one)!.mailboxIds).toEqual({ "b-work": true });
		later(clock);
		expect(await first.run("local_folder_uids", { path: "INBOX" })).toEqual([]);
		await expect(first.run("local_move", { path: "INBOX", uids: [1], target: "nowhere" })).rejects.toThrow("does not exist");
	});

	test("deleting removes the message, or only takes it out of this folder when it is in another one too", async () => {
		const { server, first } = setup();
		const single = server.deliver("b-inbox", "Single", "2026-12-01T10:00:00Z");
		const shared = server.deliver("b-inbox", "Shared", "2026-12-02T10:00:00Z", { mailboxIds: { "b-inbox": true, "b-work": true } });
		await first.run("local_delete", { path: "INBOX", uids: [1, 2] });
		expect(server.emails.has(single)).toBe(false);
		expect(server.emails.get(shared)!.mailboxIds).toEqual({ "b-work": true });
	});

	test("a refused change is reported", async () => {
		const { server, first } = setup();
		const one = server.deliver("b-inbox", "One", "2026-12-01T10:00:00Z");
		await first.run("local_folder_status", { path: "INBOX" });
		server.emails.delete(one);
		await expect(first.run("local_store_flags", { path: "INBOX", uids: [1], add: ["\\Seen"], remove: [] })).rejects.toThrow("refused");
	});

	test("a copy is stored in a folder with its flags", async () => {
		const { server, first } = setup();
		await first.run("local_append", { path: "b-sent", raw: raw("Subject: Copy\r\n\r\nKept"), flags: ["\\Seen", "\\Recent"] });
		const stored = [...server.emails.values()][0]!;
		expect(stored.raw).toBe("Subject: Copy\r\n\r\nKept");
		expect(stored.mailboxIds).toEqual({ "b-sent": true });
		expect(stored.keywords).toEqual({ $seen: true });
	});
});

describe("sending", () => {
	test("a message is handed over with its envelope and leaves nothing behind", async () => {
		const { server, first } = setup();
		const result = (await first.run("local_send", {
			from: "Ana@Example.com",
			recipients: ["bob@example.org", "hidden@example.net"],
			raw: raw("From: ana@example.com\r\nTo: bob@example.org\r\nSubject: Hi\r\n\r\nHello"),
		})) as LocalSendResult;
		expect(result).toEqual({ accepted: ["bob@example.org", "hidden@example.net"], rejected: [] });
		expect(server.sent.length).toBe(1);
		expect(server.sent[0]!.identityId).toBe("i-main");
		expect(server.sent[0]!.from).toBe("Ana@Example.com");
		expect(server.sent[0]!.to).toEqual(["bob@example.org", "hidden@example.net"]);
		expect(server.sent[0]!.raw).toContain("Subject: Hi");
		expect(server.emails.size).toBe(0);
		await first.run("local_send", { from: "sales@alias.example", recipients: ["bob@example.org"], raw: raw("Subject: Two\r\n\r\nx") });
		expect(server.sent[1]!.identityId).toBe("i-any");
		expect(server.calls.filter((call) => call === "Identity/get").length).toBe(1);
	});

	test("a refused message is explained and its copy is removed", async () => {
		const { server, first } = setup();
		server.refuseSend = { type: "forbiddenFrom", description: "nope" };
		await expect(first.run("local_send", { from: "ana@example.com", recipients: ["bob@example.org"], raw: raw("Subject: Hi\r\n\r\nx") })).rejects.toThrow(
			"does not let this account send from that address",
		);
		expect(server.emails.size).toBe(0);
		server.refuseSend = { type: "somethingNew", description: "The queue is closed" };
		await expect(first.run("local_send", { from: "ana@example.com", recipients: ["bob@example.org"], raw: raw("Subject: Hi\r\n\r\nx") })).rejects.toThrow(
			"The queue is closed",
		);
		expect(server.sent.length).toBe(0);
	});

	test("a server without sending says so before anything is uploaded", async () => {
		const { server, first } = setup();
		server.submission = false;
		await expect(first.run("local_send", { from: "ana@example.com", recipients: ["bob@example.org"], raw: raw("Subject: Hi\r\n\r\nx") })).rejects.toThrow(
			"does not send mail over JMAP",
		);
		expect(server.uploads.size).toBe(0);
	});
});

describe("the session", () => {
	test("it is read once and again after the server says it changed", async () => {
		const { server, clock, first } = setup();
		await first.run("local_folders", {});
		later(clock);
		await first.run("local_folders", {});
		expect(server.sessions).toBe(1);
		server.sessionState = "s2";
		later(clock);
		await first.run("local_folders", {});
		later(clock);
		await first.run("local_folders", {});
		expect(server.sessions).toBe(2);
	});

	test("an unknown command is refused", async () => {
		const { first } = setup();
		await expect(first.run("local_idle", {})).rejects.toThrow("not available");
	});
});
