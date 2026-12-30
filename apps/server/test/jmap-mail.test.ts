import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHarness, message, type Harness } from "./jmap-harness.ts";

describe("JMAP folders", () => {
	let harness: Harness;

	beforeEach(async () => {
		harness = await createHarness();
	});

	afterEach(async () => {
		await harness.close();
	});

	test("lists the folders with roles and counts", async () => {
		await harness.add("INBOX", message({ From: "a@example.org", Subject: "One", "Message-ID": "<1@example.org>" }), "2026-11-04T10:00:00Z");
		await harness.add(
			"INBOX",
			message({ From: "b@example.org", Subject: "Re: One", "Message-ID": "<2@example.org>", "In-Reply-To": "<1@example.org>" }),
			"2026-11-04T11:00:00Z",
			["\\Seen"],
		);
		await harness.add("INBOX", message({ From: "c@example.org", Subject: "Other", "Message-ID": "<3@example.org>" }), "2026-11-04T12:00:00Z", ["\\Seen"]);
		const got = await harness.one("Mailbox/get");
		const byRole = Object.fromEntries(got.list.filter((folder: any) => folder.role).map((folder: any) => [folder.role, folder]));
		expect(Object.keys(byRole).sort()).toEqual(["archive", "drafts", "inbox", "junk", "sent", "trash"]);
		expect(byRole.inbox).toMatchObject({
			name: "Inbox",
			parentId: null,
			totalEmails: 3,
			unreadEmails: 1,
			totalThreads: 2,
			unreadThreads: 1,
			isSubscribed: true,
			sortOrder: 0,
		});
		expect(byRole.inbox.myRights).toMatchObject({ mayReadItems: true, mayRename: false, mayDelete: false });
		expect(byRole.trash).toMatchObject({ totalEmails: 0, unreadThreads: 0 });
		const some = await harness.one("Mailbox/get", { ids: [byRole.inbox.id, "missing"], properties: ["name", "role"] });
		expect(some.list).toEqual([{ id: byRole.inbox.id, name: "Inbox", role: "inbox" }]);
		expect(some.notFound).toEqual(["missing"]);
		expect((await harness.api([["Mailbox/get", { accountId: harness.account.id, properties: ["nope"] }, "a"]]))[0]![1].type).toBe("invalidArguments");
	});

	test("creates, nests, renames, moves and deletes folders", async () => {
		const first = await harness.one("Mailbox/set", {
			create: {
				a: { name: "Projects", parentId: null },
				b: { name: "Rabbit", parentId: "#a" },
				c: { name: "Bad/Name", parentId: null },
				d: { name: "Orphan", parentId: "missing" },
			},
		});
		expect(Object.keys(first.created).sort()).toEqual(["a", "b"]);
		expect(first.created.a).toMatchObject({ totalEmails: 0, isSubscribed: true });
		expect(first.notCreated.c.type).toBe("invalidProperties");
		expect(first.notCreated.d).toMatchObject({ type: "invalidProperties", properties: ["parentId"] });
		const projects = first.created.a.id as string;
		const rabbit = first.created.b.id as string;
		expect((await harness.store.mailboxes(harness.account.id)).map((mailbox) => mailbox.name)).toContain("Projects/Rabbit");
		const listed = await harness.one("Mailbox/get", { ids: [rabbit] });
		expect(listed.list[0]).toMatchObject({ name: "Rabbit", parentId: projects, role: null });
		expect(listed.list[0].myRights).toMatchObject({ mayRename: true, mayDelete: true });

		const renamed = await harness.one("Mailbox/set", { update: { [projects]: { name: "Work" } } });
		expect(renamed.updated).toEqual({ [projects]: null });
		expect((await harness.store.mailboxes(harness.account.id)).map((mailbox) => mailbox.name)).toEqual(expect.arrayContaining(["Work", "Work/Rabbit"]));
		expect((await harness.one("Mailbox/get", { ids: [rabbit] })).list[0]).toMatchObject({ id: rabbit, name: "Rabbit", parentId: projects });

		const moved = await harness.one("Mailbox/set", { update: { [rabbit]: { parentId: null, sortOrder: 3 } } });
		expect(moved.updated).toEqual({ [rabbit]: { sortOrder: 10 } });
		expect((await harness.one("Mailbox/get", { ids: [rabbit] })).list[0]).toMatchObject({ name: "Rabbit", parentId: null });

		const ids = await harness.folderIds();
		const refused = await harness.one("Mailbox/set", {
			update: { [ids.INBOX!]: { name: "Box" }, [projects]: { parentId: projects }, [rabbit]: { name: "Work" }, missing: { name: "x" } },
			destroy: [ids.Trash!, "missing"],
		});
		expect(refused.updated).toBeNull();
		expect(refused.notUpdated[ids.INBOX!].type).toBe("forbidden");
		expect(refused.notUpdated[projects].type).toBe("invalidProperties");
		expect(refused.notUpdated[rabbit].type).toBe("invalidProperties");
		expect(refused.notUpdated.missing.type).toBe("notFound");
		expect(refused.notDestroyed[ids.Trash!].type).toBe("forbidden");
		expect(refused.notDestroyed.missing.type).toBe("notFound");

		await harness.one("Mailbox/set", { update: { [rabbit]: { parentId: projects } } });
		const kept = await harness.add("Work/Rabbit", message({ Subject: "Kept" }), "2026-11-04T10:00:00Z");
		await harness.store.copy(harness.account.id, "Work/Rabbit", [1], "INBOX");
		const only = await harness.add("Work/Rabbit", message({ Subject: "Only here" }), "2026-11-04T11:00:00Z");
		const blocked = await harness.one("Mailbox/set", { destroy: [projects, rabbit] });
		expect(blocked.notDestroyed[projects].type).toBe("mailboxHasChild");
		expect(blocked.notDestroyed[rabbit].type).toBe("mailboxHasEmail");
		const removed = await harness.one("Mailbox/set", { destroy: [rabbit, projects], onDestroyRemoveEmails: true });
		expect(removed.destroyed).toEqual([rabbit, projects]);
		const left = await harness.one("Email/get", { ids: [kept, only], properties: ["mailboxIds"] });
		expect(left.list).toEqual([{ id: kept, mailboxIds: { [ids.INBOX!]: true } }]);
		expect(left.notFound).toEqual([only]);
	});

	test("reports folder changes and queries", async () => {
		const start = (await harness.one("Mailbox/get", { ids: [] })).state as string;
		expect((await harness.one("Mailbox/changes", { sinceState: start })).created).toEqual([]);
		const made = (await harness.one("Mailbox/set", { create: { a: { name: "Receipts" } } })).created.a.id as string;
		const ids = await harness.folderIds();
		const afterCreate = await harness.one("Mailbox/changes", { sinceState: start });
		expect(afterCreate).toMatchObject({ created: [made], updated: [], destroyed: [], hasMoreChanges: false, updatedProperties: null });
		await harness.add("INBOX", message({ Subject: "New" }), "2026-11-04T10:00:00Z");
		const counts = await harness.one("Mailbox/changes", { sinceState: afterCreate.newState });
		expect(counts).toMatchObject({
			created: [],
			updated: [ids.INBOX!],
			destroyed: [],
			updatedProperties: ["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"],
		});
		await harness.one("Mailbox/set", { destroy: [made] });
		expect(await harness.one("Mailbox/changes", { sinceState: afterCreate.newState })).toMatchObject({ updated: [ids.INBOX!], destroyed: [made] });
		expect(await harness.one("Mailbox/changes", { sinceState: start })).toMatchObject({ created: [], updated: [ids.INBOX!], destroyed: [] });
		const stale = await harness.api([
			["Mailbox/changes", { accountId: harness.account.id, sinceState: "999999" }, "a"],
			["Mailbox/changes", { accountId: harness.account.id, sinceState: "abc" }, "b"],
		]);
		expect(stale.map((reply) => reply[1].type)).toEqual(["cannotCalculateChanges", "cannotCalculateChanges"]);

		const roles = await harness.one("Mailbox/query", { filter: { hasAnyRole: true }, sort: [{ property: "sortOrder" }], calculateTotal: true });
		expect(roles.total).toBe(6);
		expect(roles.ids[0]).toBe(ids.INBOX!);
		expect(roles.ids.at(-1)).toBe(ids.Trash!);
		const named = await harness.one("Mailbox/query", { filter: { name: "arch" } });
		expect(named.ids).toEqual([ids.Archive!]);
		const page = await harness.one("Mailbox/query", { sort: [{ property: "name", isAscending: false }], position: 1, limit: 2 });
		expect(page.ids).toEqual([ids.Sent!, ids.Junk!]);
		const bad = await harness.api([
			["Mailbox/query", { accountId: harness.account.id, filter: { color: "red" } }, "a"],
			["Mailbox/query", { accountId: harness.account.id, sort: [{ property: "color" }] }, "b"],
			["Mailbox/query", { accountId: harness.account.id, anchor: "missing" }, "c"],
		]);
		expect(bad.map((reply) => reply[1].type)).toEqual(["unsupportedFilter", "unsupportedSort", "anchorNotFound"]);
		const made2 = (await harness.one("Mailbox/set", { create: { a: { name: "Zebra" } } })).created.a.id as string;
		const queryChanges = await harness.one("Mailbox/queryChanges", { sinceQueryState: roles.queryState, sort: [{ property: "name" }] });
		expect(queryChanges.added).toEqual([{ id: made2, index: 6 }]);
	});
});

describe("JMAP messages", () => {
	let harness: Harness;
	let ids: Record<string, string>;

	beforeEach(async () => {
		harness = await createHarness();
		ids = await harness.folderIds();
	});

	afterEach(async () => {
		await harness.close();
	});

	const invoice = [
		"From: Ana Novak <ana@example.org>",
		"To: Info <info@example.com>",
		"Subject: Invoice 42",
		"Date: Wed, 4 Nov 2026 09:59:00 +0000",
		"Message-ID: <invoice-42@example.org>",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="b"',
		"",
		"--b",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Please find the invoice attached.",
		"--b",
		'Content-Type: text/csv; name="invoice.csv"',
		'Content-Disposition: attachment; filename="invoice.csv"',
		"",
		"item,price",
		"--b--",
		"",
	].join("\r\n");

	test("reads messages with metadata, headers and bodies", async () => {
		const id = await harness.add("INBOX", invoice, "2026-11-04T10:00:00Z", ["\\Flagged", "$Forwarded", "\\Deleted"]);
		const got = await harness.one("Email/get", { ids: [id, "A".repeat(43), "short"], fetchTextBodyValues: true });
		expect(got.notFound).toEqual(["A".repeat(43), "short"]);
		const email = got.list[0];
		expect(email).toMatchObject({
			id,
			blobId: `E${id}`,
			mailboxIds: { [ids.INBOX!]: true },
			keywords: { $flagged: true, $forwarded: true },
			size: Buffer.byteLength(invoice),
			receivedAt: "2026-11-04T10:00:00Z",
			messageId: ["invoice-42@example.org"],
			inReplyTo: null,
			from: [{ name: "Ana Novak", email: "ana@example.org" }],
			to: [{ name: "Info", email: "info@example.com" }],
			subject: "Invoice 42",
			sentAt: "2026-11-04T09:59:00Z",
			hasAttachment: true,
			preview: "Please find the invoice attached.",
		});
		expect(email.threadId).toMatch(/^T[A-Za-z0-9_-]{20}$/u);
		expect(email.bodyValues).toEqual({ "1_1": { value: "Please find the invoice attached.", isEncodingProblem: false, isTruncated: false } });
		expect(email.attachments).toMatchObject([{ partId: "1_2", blobId: `E${id}p1_2`, name: "invoice.csv", type: "text/csv", size: 10 }]);
		const light = await harness.one("Email/get", { ids: [id], properties: ["keywords", "size"] });
		expect(light.list).toEqual([{ id, keywords: { $flagged: true, $forwarded: true }, size: Buffer.byteLength(invoice) }]);
		const errors = await harness.api([
			["Email/get", { accountId: harness.account.id, ids: null }, "a"],
			["Email/get", { accountId: harness.account.id, ids: [id], properties: ["nope"] }, "b"],
			["Email/get", { accountId: harness.account.id, ids: [id], properties: ["header:Subject:asAddresses"] }, "c"],
			["Email/get", { accountId: harness.account.id, ids: [id], bodyProperties: ["nope"] }, "d"],
		]);
		expect(errors.map((reply) => reply[1].type)).toEqual(["requestTooLarge", "invalidArguments", "invalidArguments", "invalidArguments"]);
	});

	test("downloads messages and parts, uploads files", async () => {
		const id = await harness.add("INBOX", invoice, "2026-11-04T10:00:00Z");
		const whole = await harness.fetch(`/jmap/download/${harness.account.id}/E${id}/message.eml`);
		expect(whole.status).toBe(200);
		expect(whole.headers.get("content-type")).toBe("message/rfc822");
		expect(whole.headers.get("x-content-type-options")).toBe("nosniff");
		expect(whole.headers.get("content-security-policy")).toContain("sandbox");
		expect(whole.headers.get("cache-control")).toBe("no-store");
		expect(await whole.text()).toBe(invoice);
		const part = await harness.fetch(`/jmap/download/${harness.account.id}/E${id}p1_2/ra%C4%8Dun.csv?accept=text/plain`);
		expect(part.headers.get("content-type")).toBe("text/plain");
		expect(part.headers.get("content-disposition")).toBe("attachment; filename=\"ra_un.csv\"; filename*=UTF-8''ra%C4%8Dun.csv");
		expect(await part.text()).toBe("item,price");

		for (const blob of [`E${id}p1`, `E${id}p1_7`, `E${"A".repeat(43)}`, "nope", `U${"A".repeat(32)}`]) {
			expect((await harness.fetch(`/jmap/download/${harness.account.id}/${blob}/x`)).status).toBe(404);
		}

		expect((await harness.fetch(`/jmap/download/${harness.other.id}/E${id}/x`)).status).toBe(404);
		const upload = await harness.fetch(`/jmap/upload/${harness.account.id}/`, { method: "POST", headers: { "Content-Type": "text/csv" }, body: "a,b\n1,2\n" });
		expect(upload.status).toBe(201);
		const uploaded = (await upload.json()) as { accountId: string; blobId: string; type: string; size: number };
		expect(uploaded).toMatchObject({ accountId: harness.account.id, type: "text/csv", size: 8 });
		expect(uploaded.blobId).toMatch(/^U[A-Za-z0-9_-]{32}$/u);
		expect(await (await harness.fetch(`/jmap/download/${harness.account.id}/${uploaded.blobId}/data.csv`)).text()).toBe("a,b\n1,2\n");
		expect((await harness.fetch(`/jmap/upload/${harness.other.id}/`, { method: "POST", body: "x" })).status).toBe(404);
		const large = await harness.fetch(`/jmap/upload/${harness.account.id}/`, { method: "POST", body: new Uint8Array(4 * 1024 * 1024 + 1) });
		expect(large.status).toBe(413);
	});

	test("creates a draft, changes its keywords and folders, and deletes it", async () => {
		const upload = (await (
			await harness.fetch(`/jmap/upload/${harness.account.id}/`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "attached text" })
		).json()) as { blobId: string };
		const made = await harness.one("Email/set", {
			create: {
				draft: {
					mailboxIds: { [ids.Drafts!]: true },
					keywords: { $draft: true, $seen: true },
					from: [{ name: "Info", email: "info@example.com" }],
					to: [{ name: "Ana", email: "ana@example.org" }],
					subject: "Plan",
					textBody: [{ partId: "t", type: "text/plain" }],
					attachments: [{ blobId: upload.blobId, type: "text/plain", name: "notes.txt" }],
					bodyValues: { t: { value: "See the notes." } },
				},
				bad1: { mailboxIds: {}, subject: "x" },
				bad2: { mailboxIds: { [ids.Drafts!]: true }, textBody: [{ blobId: `U${"A".repeat(32)}`, type: "text/plain" }] },
				bad3: { mailboxIds: { [ids.Drafts!]: true }, id: "x" },
				bad4: { mailboxIds: { [ids.Drafts!]: true }, keywords: { "bad keyword": true } },
				bad5: { mailboxIds: { [ids.Drafts!]: true }, "header:X-A": "a\r\nBcc: b@example.org" },
			},
		});
		expect(Object.keys(made.created)).toEqual(["draft"]);
		expect(made.notCreated.bad1).toMatchObject({ type: "invalidProperties", properties: ["mailboxIds"] });
		expect(made.notCreated.bad2).toMatchObject({ type: "blobNotFound", notFound: [`U${"A".repeat(32)}`] });
		expect(made.notCreated.bad3).toMatchObject({ type: "invalidProperties", properties: ["id"] });
		expect(made.notCreated.bad4).toMatchObject({ type: "invalidProperties", properties: ["keywords"] });
		expect(made.notCreated.bad5.type).toBe("invalidProperties");
		const id = made.created.draft.id as string;
		expect(made.created.draft).toMatchObject({ blobId: `E${id}` });
		expect(made.created.draft.threadId).toMatch(/^T/u);
		expect(made.newState).not.toBe(made.oldState);
		const stored = await harness.one("Email/get", { ids: [id], fetchTextBodyValues: true });
		expect(stored.list[0]).toMatchObject({
			subject: "Plan",
			keywords: { $draft: true, $seen: true },
			mailboxIds: { [ids.Drafts!]: true },
			hasAttachment: true,
		});
		expect(stored.list[0].attachments).toMatchObject([{ name: "notes.txt", size: 13 }]);
		expect((await harness.store.messages(harness.account.id, "Drafts"))[0]!.flags.sort()).toEqual(["\\Draft", "\\Seen"]);

		const patched = await harness.one("Email/set", {
			update: { [id]: { "keywords/$flagged": true, "keywords/$seen": null, [`mailboxIds/${ids.Archive!}`]: true } },
		});
		expect(patched.updated).toEqual({ [id]: null });
		expect((await harness.one("Email/get", { ids: [id], properties: ["keywords", "mailboxIds"] })).list[0]).toEqual({
			id,
			keywords: { $draft: true, $flagged: true },
			mailboxIds: { [ids.Drafts!]: true, [ids.Archive!]: true },
		});
		const moved = await harness.one("Email/set", { update: { [id]: { mailboxIds: { [ids.Sent!]: true }, keywords: { $seen: true } } } });
		expect(moved.updated).toEqual({ [id]: null });
		expect((await harness.one("Email/get", { ids: [id], properties: ["keywords", "mailboxIds"] })).list[0]).toEqual({
			id,
			keywords: { $seen: true },
			mailboxIds: { [ids.Sent!]: true },
		});
		expect((await harness.store.messages(harness.account.id, "Sent")).map((entry) => entry.flags)).toEqual([["\\Seen"]]);
		expect(await harness.store.messages(harness.account.id, "Drafts")).toEqual([]);

		const refused = await harness.one("Email/set", {
			update: {
				[id]: { subject: "Changed" },
				missing: { "keywords/$seen": true },
			},
		});
		expect(refused.notUpdated[id]).toMatchObject({ type: "invalidProperties", properties: ["subject"] });
		expect(refused.notUpdated.missing.type).toBe("notFound");
		const more = await harness.one("Email/set", { update: { [id]: { mailboxIds: {} } } });
		expect(more.notUpdated[id].type).toBe("invalidProperties");
		const both = await harness.one("Email/set", { update: { [id]: { keywords: {}, "keywords/$seen": true } } });
		expect(both.notUpdated[id].type).toBe("invalidPatch");
		const gone = await harness.one("Email/set", { destroy: [id, "missing"] });
		expect(gone.destroyed).toEqual([id]);
		expect(gone.notDestroyed.missing.type).toBe("notFound");
		expect(await harness.store.entries(harness.account.id)).toEqual([]);
		const mismatch = await harness.api([["Email/set", { accountId: harness.account.id, ifInState: "0", destroy: [] }, "a"]]);
		expect(mismatch[0]![1].type).toBe("stateMismatch");
	});

	test("imports and parses messages from blobs", async () => {
		const raw = "From: Old <old@example.org>\nSubject: Imported\nMessage-ID: <old@example.org>\n\nFrom long ago.\n";
		const upload = (await (
			await harness.fetch(`/jmap/upload/${harness.account.id}/`, { method: "POST", headers: { "Content-Type": "message/rfc822" }, body: raw })
		).json()) as { blobId: string };
		const imported = await harness.one("Email/import", {
			emails: {
				a: { blobId: upload.blobId, mailboxIds: { [ids.Archive!]: true }, keywords: { $seen: true }, receivedAt: "2020-02-03T04:05:06Z" },
				b: { blobId: `U${"B".repeat(32)}`, mailboxIds: { [ids.Archive!]: true } },
				c: { blobId: upload.blobId, mailboxIds: { missing: true } },
			},
		});
		expect(Object.keys(imported.created)).toEqual(["a"]);
		expect(imported.notCreated.b).toMatchObject({ type: "invalidProperties", properties: ["blobId"] });
		expect(imported.notCreated.c).toMatchObject({ type: "invalidProperties", properties: ["mailboxIds"] });
		const id = imported.created.a.id as string;
		const got = await harness.one("Email/get", { ids: [id], properties: ["subject", "receivedAt", "keywords", "mailboxIds", "preview"] });
		expect(got.list[0]).toEqual({
			id,
			subject: "Imported",
			receivedAt: "2020-02-03T04:05:06Z",
			keywords: { $seen: true },
			mailboxIds: { [ids.Archive!]: true },
			preview: "From long ago.",
		});
		const junk = (await (await harness.fetch(`/jmap/upload/${harness.account.id}/`, { method: "POST", body: new Uint8Array(0) })).json()) as { blobId: string };
		const notMail = await harness.one("Email/import", { emails: { a: { blobId: junk.blobId, mailboxIds: { [ids.Archive!]: true } } } });
		expect(notMail.notCreated.a.type).toBe("invalidEmail");

		const forwarded = [
			"From: a@example.org",
			"Subject: Fwd",
			'Content-Type: multipart/mixed; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"See attached.",
			"--b",
			"Content-Type: message/rfc822",
			"",
			"From: inner@example.org",
			"Subject: Inner subject",
			"",
			"Inner body.",
			"--b--",
			"",
		].join("\r\n");
		const outer = await harness.add("INBOX", forwarded, "2026-11-04T10:00:00Z");
		const parsed = await harness.one("Email/parse", {
			blobIds: [`E${outer}p1_2`, upload.blobId, "nope", junk.blobId],
			properties: ["subject", "from", "preview", "id", "blobId", "size"],
		});
		expect(parsed.parsed[`E${outer}p1_2`]).toMatchObject({
			id: null,
			blobId: `E${outer}p1_2`,
			subject: "Inner subject",
			from: [{ name: null, email: "inner@example.org" }],
			preview: "Inner body.",
		});
		expect(parsed.parsed[upload.blobId].subject).toBe("Imported");
		expect(parsed.notFound).toEqual(["nope"]);
		expect(parsed.notParsable).toEqual([junk.blobId]);
		const copied = await harness.api([
			["Email/copy", { accountId: harness.account.id, fromAccountId: harness.other.id, create: {} }, "a"],
			["Email/copy", { accountId: harness.account.id, fromAccountId: harness.account.id, create: {} }, "b"],
		]);
		expect(copied.map((reply) => reply[1].type)).toEqual(["fromAccountNotFound", "invalidArguments"]);
	});

	test("refuses a message that is too large or over quota", async () => {
		const small = await createHarness({ maxMessageBytes: 300 });

		try {
			const drafts = (await small.folderIds()).Drafts!;
			const made = await small.one("Email/set", {
				create: { a: { mailboxIds: { [drafts]: true }, subject: "Big", textBody: [{ partId: "t" }], bodyValues: { t: { value: "x".repeat(400) } } } },
			});
			expect(made.notCreated.a.type).toBe("tooLarge");
		} finally {
			await small.close();
		}

		const full = await createHarness({ storageLimitBytes: 2000 });

		try {
			const drafts = (await full.folderIds()).Drafts!;
			const made = await full.one("Email/set", {
				create: { a: { mailboxIds: { [drafts]: true }, subject: "Big", textBody: [{ partId: "t" }], bodyValues: { t: { value: "x".repeat(4000) } } } },
			});
			expect(made.notCreated.a.type).toBe("overQuota");
		} finally {
			await full.close();
		}
	});

	test("queries with filters, sorting, paging and conversations", async () => {
		const a = await harness.add(
			"INBOX",
			message({ From: "Ana <ana@example.org>", To: "info@example.com", Subject: "Budget", "Message-ID": "<a@x>" }, "The numbers for spring.\r\n"),
			"2026-11-01T10:00:00Z",
			["\\Seen"],
		);
		const b = await harness.add(
			"INBOX",
			message(
				{ From: "Bor <bor@example.org>", To: "info@example.com", Subject: "Re: Budget", "Message-ID": "<b@x>", "In-Reply-To": "<a@x>" },
				"Looks fine to me.\r\n",
			),
			"2026-11-02T10:00:00Z",
		);
		const c = await harness.add(
			"Archive",
			message(
				{ From: "Cene <cene@example.org>", To: "team@example.com", Subject: "Holiday", "Message-ID": "<c@x>", "X-Tag": "blue" },
				`Pictures from the coast. ${"z".repeat(500)}\r\n`,
			),
			"2026-11-03T10:00:00Z",
			["\\Flagged"],
		);
		const d = await harness.add("INBOX", invoice, "2026-11-04T10:00:00Z");
		const query = async (args: Record<string, unknown>) => (await harness.one("Email/query", args)).ids as string[];

		expect(await query({})).toEqual([d, c, b, a]);
		expect(await query({ filter: { inMailbox: ids.INBOX! } })).toEqual([d, b, a]);
		expect(await query({ filter: { inMailboxOtherThan: [ids.INBOX!] } })).toEqual([c]);
		expect(await query({ filter: { inMailbox: "missing" } })).toEqual([]);
		expect(await query({ filter: { after: "2026-11-02T10:00:00Z", before: "2026-11-04T10:00:00Z" } })).toEqual([c, b]);
		expect(await query({ filter: { hasKeyword: "$seen" } })).toEqual([a]);
		expect(await query({ filter: { notKeyword: "$SEEN", inMailbox: ids.INBOX! } })).toEqual([d, b]);
		expect(await query({ filter: { minSize: 500 } })).toEqual([c]);
		expect(await query({ filter: { maxSize: 200 } })).toEqual([b, a]);
		expect(await query({ filter: { hasAttachment: true } })).toEqual([d]);
		expect(await query({ filter: { from: "bor" } })).toEqual([b]);
		expect(await query({ filter: { to: "team@example.com" } })).toEqual([c]);
		expect(await query({ filter: { subject: "budget" } })).toEqual([b, a]);
		expect(await query({ filter: { body: "coast" } })).toEqual([c]);
		expect(await query({ filter: { text: "numbers" } })).toEqual([a]);
		expect(await query({ filter: { text: "cene" } })).toEqual([c]);
		expect(await query({ filter: { header: ["X-Tag"] } })).toEqual([c]);
		expect(await query({ filter: { header: ["X-Tag", "red"] } })).toEqual([]);
		expect(await query({ filter: { operator: "OR", conditions: [{ from: "ana" }, { body: "coast" }] } })).toEqual([d, c, a]);
		expect(await query({ filter: { operator: "NOT", conditions: [{ inMailbox: ids.INBOX! }, { hasKeyword: "$flagged" }] } })).toEqual([]);
		expect(
			await query({ filter: { operator: "AND", conditions: [{ inMailbox: ids.INBOX! }, { operator: "NOT", conditions: [{ subject: "budget" }] }] } }),
		).toEqual([d]);
		expect(await query({ filter: { someInThreadHaveKeyword: "$seen" } })).toEqual([b, a]);
		expect(await query({ filter: { allInThreadHaveKeyword: "$seen" } })).toEqual([]);
		expect(await query({ filter: { noneInThreadHaveKeyword: "$seen" } })).toEqual([d, c]);

		expect(await query({ sort: [{ property: "receivedAt", isAscending: true }] })).toEqual([a, b, c, d]);
		expect(await query({ sort: [{ property: "size", isAscending: false }] })).toEqual([c, d, b, a]);
		expect(await query({ sort: [{ property: "from" }] })).toEqual([a, d, b, c]);
		expect(await query({ sort: [{ property: "subject" }, { property: "receivedAt" }] })).toEqual([a, b, c, d]);
		expect(await query({ sort: [{ property: "hasKeyword", keyword: "$flagged", isAscending: false }] })).toEqual([c, d, b, a]);
		expect(await query({ collapseThreads: true })).toEqual([d, c, b]);
		expect(await query({ collapseThreads: true, sort: [{ property: "receivedAt", isAscending: true }] })).toEqual([a, c, d]);

		const page = await harness.one("Email/query", { position: 1, limit: 2, calculateTotal: true });
		expect(page).toMatchObject({ ids: [c, b], position: 1, total: 4, canCalculateChanges: true });
		expect((await harness.one("Email/query", { position: -1 })).ids).toEqual([a]);
		expect((await harness.one("Email/query", { anchor: b, anchorOffset: -1, limit: 2 })).ids).toEqual([c, b]);
		expect((await harness.one("Email/query", { collapseThreads: true })).canCalculateChanges).toBe(false);
		const bad = await harness.api([
			["Email/query", { accountId: harness.account.id, filter: { color: "red" } }, "a"],
			["Email/query", { accountId: harness.account.id, sort: [{ property: "color" }] }, "b"],
			["Email/query", { accountId: harness.account.id, anchor: "missing" }, "c"],
			["Email/query", { accountId: harness.account.id, filter: { operator: "XOR", conditions: [] } }, "d"],
		]);
		expect(bad.map((reply) => reply[1].type)).toEqual(["unsupportedFilter", "unsupportedSort", "anchorNotFound", "invalidArguments"]);

		const snippets = await harness.one("SearchSnippet/get", { filter: { text: "budget numbers" }, emailIds: [a, c, "missing"] });
		expect(snippets.list).toEqual([
			{ emailId: a, subject: "<mark>Budget</mark>", preview: "The <mark>numbers</mark> for spring." },
			{ emailId: c, subject: null, preview: null },
		]);
		expect(snippets.notFound).toEqual(["missing"]);
		const marked = await harness.one("SearchSnippet/get", { filter: { body: "zzz" }, emailIds: [c] });
		expect(marked.list[0].preview).toContain("<mark>zzz</mark>");
		expect(marked.list[0].preview.replace(/<\/?mark>/gu, "").length).toBeLessThan(260);
		expect(marked.list[0].preview.endsWith("...")).toBe(true);
	});

	test("leaves old mail out of body searches past the search window", async () => {
		const narrow = await createHarness({ searchWindowDays: 30 });

		try {
			const old = await narrow.add("INBOX", message({ From: "a@example.org", Subject: "Old" }, "ancient words\r\n"), "2020-01-01T10:00:00Z");
			const recent = await narrow.add(
				"INBOX",
				message({ From: "a@example.org", Subject: "New" }, "ancient words\r\n"),
				new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
			);
			expect((await narrow.one("Email/query", { filter: { body: "ancient" } })).ids).toEqual([recent]);
			expect((await narrow.one("Email/query", { filter: { subject: "old" } })).ids).toEqual([old]);
		} finally {
			await narrow.close();
		}
	});

	test("groups conversations and keeps them in step", async () => {
		const a = await harness.add("INBOX", message({ Subject: "Trip", "Message-ID": "<a@x>" }), "2026-11-01T10:00:00Z");
		const b = await harness.add("Sent", message({ Subject: "Re: Trip", "Message-ID": "<b@x>", References: "<a@x>" }), "2026-11-02T10:00:00Z");
		const c = await harness.add(
			"INBOX",
			message({ Subject: "RE: Trip", "Message-ID": "<c@x>", References: "<a@x> <b@x>", "In-Reply-To": "<b@x>" }),
			"2026-11-03T10:00:00Z",
		);
		const d = await harness.add("INBOX", message({ Subject: "Something else", "Message-ID": "<d@x>", "In-Reply-To": "<a@x>" }), "2026-11-04T10:00:00Z");
		const e = await harness.add("INBOX", message({ Subject: "No id" }), "2026-11-05T10:00:00Z");
		const got = await harness.one("Email/get", { ids: [a, b, c, d, e], properties: ["threadId"] });
		const thread = Object.fromEntries(got.list.map((email: any) => [email.id, email.threadId]));
		expect(thread[a]).toBe(thread[b]);
		expect(thread[a]).toBe(thread[c]);
		expect(new Set([thread[a], thread[d], thread[e]]).size).toBe(3);
		const threads = await harness.one("Thread/get", { ids: [thread[a], thread[e], "missing"] });
		expect(threads.list).toEqual([
			{ id: thread[a], emailIds: [a, b, c] },
			{ id: thread[e], emailIds: [e] },
		]);
		expect(threads.notFound).toEqual(["missing"]);
		expect((await harness.one("Email/get", { ids: [a], properties: ["threadId"] })).list[0].threadId).toBe(thread[a]);
		const state = threads.state as string;
		await harness.one("Email/set", { destroy: [b, e] });
		const changes = await harness.one("Thread/changes", { sinceState: state });
		expect(changes).toMatchObject({ created: [], updated: [thread[a]], destroyed: [thread[e]] });
		expect((await harness.one("Thread/get", { ids: [thread[a]] })).list[0].emailIds).toEqual([a, c]);
		const f = await harness.add("INBOX", message({ Subject: "Re: Trip", "Message-ID": "<f@x>", "In-Reply-To": "<c@x>" }), "2026-11-06T10:00:00Z");
		expect((await harness.one("Email/get", { ids: [f], properties: ["threadId"] })).list[0].threadId).toBe(thread[a]);
		const rows = await harness.database<Array<{ digest: string }>>`SELECT digest FROM rabbitmail_jmap_thread_keys`;
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every((row) => /^[A-Za-z0-9_-]{40}$/u.test(row.digest))).toBe(true);
	});

	test("reports changes made over JMAP and over IMAP", async () => {
		const start = (await harness.one("Email/get", { ids: [] })).state as string;
		const a = await harness.add("INBOX", message({ Subject: "A" }), "2026-11-01T10:00:00Z");
		const b = await harness.add("INBOX", message({ Subject: "B" }), "2026-11-02T10:00:00Z");
		const first = await harness.one("Email/changes", { sinceState: start });
		expect(first).toMatchObject({ oldState: start, created: [a, b], updated: [], destroyed: [], hasMoreChanges: false });
		expect(await harness.one("Email/changes", { sinceState: first.newState })).toMatchObject({
			created: [],
			updated: [],
			destroyed: [],
			newState: first.newState,
		});

		const inbox = await harness.store.messages(harness.account.id, "INBOX");
		await harness.store.setFlags(harness.account.id, "INBOX", inbox[0]!.uid, ["\\Seen"]);
		await harness.store.setFlags(harness.account.id, "INBOX", inbox[0]!.uid, ["\\Seen"]);
		await harness.store.move(harness.account.id, "INBOX", [inbox[1]!.uid], "Archive");
		const c = await harness.add("INBOX", message({ Subject: "C" }), "2026-11-03T10:00:00Z");
		await harness.store.expunge(harness.account.id, "INBOX", [
			(await harness.store.messages(harness.account.id, "INBOX")).find((entry) => entry.recordId === c)!.uid,
		]);
		const second = await harness.one("Email/changes", { sinceState: first.newState });
		expect(second).toMatchObject({ created: [], updated: [a, b], destroyed: [] });
		expect(await harness.one("Email/changes", { sinceState: start })).toMatchObject({ created: [a, b], updated: [], destroyed: [] });

		const paged = await harness.one("Email/changes", { sinceState: start, maxChanges: 1 });
		expect(paged).toMatchObject({ created: [a], hasMoreChanges: true });
		const rest = await harness.one("Email/changes", { sinceState: paged.newState });
		expect(rest).toMatchObject({ created: [b], updated: [a], hasMoreChanges: false });

		const query = await harness.one("Email/query", { filter: { inMailbox: ids.INBOX! } });
		expect(query.ids).toEqual([a]);
		const d = await harness.add("INBOX", message({ Subject: "D" }), "2026-11-04T10:00:00Z");
		await harness.store.moveRecords(harness.account.id, [a], "Trash");
		const queryChanges = await harness.one("Email/queryChanges", {
			sinceQueryState: query.queryState,
			filter: { inMailbox: ids.INBOX! },
			calculateTotal: true,
		});
		expect(queryChanges).toMatchObject({ removed: [a], added: [{ id: d, index: 0 }], total: 1 });
		const refused = await harness.api([
			["Email/queryChanges", { accountId: harness.account.id, sinceQueryState: query.queryState, collapseThreads: true }, "a"],
			["Email/queryChanges", { accountId: harness.account.id, sinceQueryState: query.queryState, maxChanges: 1 }, "b"],
			["Email/changes", { accountId: harness.account.id, sinceState: "nope" }, "c"],
			["Email/changes", { accountId: harness.account.id, sinceState: start, maxChanges: 0 }, "d"],
		]);
		expect(refused.map((reply) => reply[1].type)).toEqual(["cannotCalculateChanges", "tooManyChanges", "cannotCalculateChanges", "invalidArguments"]);
	});

	test("forgets old states when the history is trimmed or JMAP was off", async () => {
		const start = (await harness.one("Email/get", { ids: [] })).state as string;
		const a = await harness.add("INBOX", message({ Subject: "A" }), "2026-11-01T10:00:00Z");
		const middle = (await harness.one("Email/get", { ids: [] })).state as string;
		await harness.add("INBOX", message({ Subject: "B" }), "2026-11-02T10:00:00Z");
		await harness.store.pruneChanges(new Date(0));
		expect((await harness.one("Email/changes", { sinceState: start })).created).toHaveLength(2);
		await harness.database`UPDATE rabbitmail_jmap_changes SET created_at = '2020-01-01T00:00:00.000Z' WHERE object_id = ${a}`;
		await harness.store.pruneChanges(new Date("2021-01-01T00:00:00Z"));
		const stale = await harness.api([["Email/changes", { accountId: harness.account.id, sinceState: start }, "a"]]);
		expect(stale[0]![1].type).toBe("cannotCalculateChanges");
		expect((await harness.one("Email/changes", { sinceState: middle })).created).toHaveLength(1);
		const latest = (await harness.one("Email/get", { ids: [] })).state as string;
		await harness.store.forgetChanges();
		const forgotten = await harness.api([["Email/changes", { accountId: harness.account.id, sinceState: latest }, "a"]]);
		expect(forgotten[0]![1].type).toBe("cannotCalculateChanges");
		const fresh = (await harness.one("Email/get", { ids: [] })).state as string;
		expect(fresh).not.toBe(latest);
		await harness.store.forgetChanges();
		expect((await harness.one("Email/get", { ids: [] })).state).toBe(fresh);
	});

	test("records nothing while JMAP is off", async () => {
		const off = await createHarness({ jmap: false });

		try {
			await off.add("INBOX", message({ Subject: "A" }), "2026-11-01T10:00:00Z");
			await off.store.createMailbox(off.account.id, "Extra");
			const [changes] = await off.database<Array<{ amount: number }>>`SELECT COUNT(*) AS amount FROM rabbitmail_jmap_changes`;
			const [states] = await off.database<Array<{ amount: number }>>`SELECT COUNT(*) AS amount FROM rabbitmail_jmap_states`;
			expect(Number(changes!.amount)).toBe(0);
			expect(Number(states!.amount)).toBe(0);
			expect((await off.store.mailboxes(off.account.id)).every((mailbox) => /^[A-Za-z0-9_-]{16}$/u.test(mailbox.id))).toBe(true);
		} finally {
			await off.close();
		}
	});
});
