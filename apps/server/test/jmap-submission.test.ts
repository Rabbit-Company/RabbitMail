import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { basic, createHarness, message, type Harness } from "./jmap-harness.ts";

describe("JMAP sending", () => {
	let harness: Harness;
	let ids: Record<string, string>;
	let identityId: string;

	beforeEach(async () => {
		harness = await createHarness();
		ids = await harness.folderIds();
		identityId = Buffer.from("info@example.com").toString("base64url");
	});

	afterEach(async () => {
		await harness.close();
	});

	const delivered = async () => {
		await harness.outbound.runOnce();
		return harness.transport.calls;
	};

	test("lists the mailbox address and its aliases as identities", async () => {
		await harness.aliases.add(harness.account.id, "sales@example.com");
		const got = await harness.one("Identity/get");
		expect(got.list).toEqual([
			{ id: identityId, name: "", email: "info@example.com", replyTo: null, bcc: null, textSignature: "", htmlSignature: "", mayDelete: false },
			{
				id: Buffer.from("sales@example.com").toString("base64url"),
				name: "",
				email: "sales@example.com",
				replyTo: null,
				bcc: null,
				textSignature: "",
				htmlSignature: "",
				mayDelete: false,
			},
		]);
		expect(await harness.one("Identity/changes", { sinceState: got.state })).toMatchObject({ created: [], updated: [], destroyed: [] });
		expect((await harness.api([["Identity/changes", { accountId: harness.account.id, sinceState: "old" }, "a"]]))[0]![1].type).toBe("cannotCalculateChanges");
		const set = await harness.one("Identity/set", {
			create: { a: { email: "boss@example.com" } },
			update: { [identityId]: { name: "Boss" } },
			destroy: [identityId],
		});
		expect(set.notCreated.a.type).toBe("forbidden");
		expect(set.notUpdated[identityId].type).toBe("forbidden");
		expect(set.notDestroyed[identityId].type).toBe("forbidden");
	});

	test("sends a draft and files it in Sent in one request", async () => {
		const replies = await harness.api([
			[
				"Email/set",
				{
					accountId: harness.account.id,
					create: {
						draft: {
							mailboxIds: { [ids.Drafts!]: true },
							keywords: { $draft: true, $seen: true },
							from: [{ name: "Info", email: "info@example.com" }],
							to: [{ name: "Ana", email: "ana@example.org" }],
							cc: [{ name: null, email: "bor@example.org" }],
							bcc: [{ name: null, email: "hidden@example.org" }],
							subject: "Hello from JMAP",
							textBody: [{ partId: "t" }],
							bodyValues: { t: { value: "Sent through JMAP." } },
						},
					},
				},
				"a",
			],
			[
				"EmailSubmission/set",
				{
					accountId: harness.account.id,
					create: { send: { identityId, emailId: "#draft" } },
					onSuccessUpdateEmail: { "#send": { [`mailboxIds/${ids.Drafts!}`]: null, [`mailboxIds/${ids.Sent!}`]: true, "keywords/$draft": null } },
				},
				"b",
			],
		]);
		expect(replies.map((reply) => [reply[0], reply[2]])).toEqual([
			["Email/set", "a"],
			["EmailSubmission/set", "b"],
			["Email/set", "b"],
		]);
		const emailId = replies[0]![1].created.draft.id as string;
		const sent = replies[1]![1].created.send;
		expect(sent).toMatchObject({ undoStatus: "final", deliveryStatus: null, dsnBlobIds: [], mdnBlobIds: [] });
		expect(sent.envelope).toEqual({
			mailFrom: { email: "info@example.com", parameters: null },
			rcptTo: ["ana@example.org", "bor@example.org", "hidden@example.org"].map((email) => ({ email, parameters: null })),
		});
		expect(replies[2]![1].updated).toEqual({ [emailId]: null });
		const filed = await harness.one("Email/get", { ids: [emailId], properties: ["mailboxIds", "keywords"] });
		expect(filed.list[0]).toEqual({ id: emailId, mailboxIds: { [ids.Sent!]: true }, keywords: { $seen: true } });
		const calls = await delivered();
		expect(calls.flatMap((call) => call.recipients).sort()).toEqual(["ana@example.org", "bor@example.org", "hidden@example.org"]);
		expect(calls[0]!.from).toBe("info@example.com");
		expect(calls[0]!.raw).toContain("Subject: Hello from JMAP");
		expect(calls[0]!.raw).not.toMatch(/^Bcc:/imu);
		expect(calls[0]!.raw).toContain("Sent through JMAP.");

		const listed = await harness.one("EmailSubmission/get");
		expect(listed.list).toHaveLength(1);
		expect(listed.list[0]).toMatchObject({ id: sent.id, identityId, emailId, threadId: sent.threadId, undoStatus: "final" });
		expect(listed.list[0].envelope.rcptTo.map((item: any) => item.email).sort()).toEqual(["ana@example.org", "bor@example.org", "hidden@example.org"]);
		expect((await harness.one("EmailSubmission/query", { filter: { emailIds: [emailId] } })).ids).toEqual([sent.id]);
		expect((await harness.one("EmailSubmission/query", { filter: { emailIds: ["other"] } })).ids).toEqual([]);
		expect(await harness.one("EmailSubmission/changes", { sinceState: "0" })).toMatchObject({ created: [sent.id], destroyed: [] });
		const undo = await harness.one("EmailSubmission/set", { update: { [sent.id]: { undoStatus: "canceled" } } });
		expect(undo.notUpdated[sent.id].type).toBe("cannotUnsend");
		const removed = await harness.one("EmailSubmission/set", { destroy: [sent.id, "missing"], onSuccessDestroyEmail: [sent.id] });
		expect(removed.destroyed).toEqual([sent.id]);
		expect(removed.notDestroyed.missing.type).toBe("notFound");
		expect((await harness.one("EmailSubmission/get")).list).toEqual([]);
	});

	test("sends to the envelope recipients when they are given", async () => {
		const emailId = await harness.add("Drafts", message({ From: "info@example.com", To: "ana@example.org", Subject: "Envelope" }), "2026-11-04T10:00:00Z", [
			"\\Draft",
		]);
		const sent = await harness.one("EmailSubmission/set", {
			create: {
				a: {
					identityId,
					emailId,
					envelope: { mailFrom: { email: "info@example.com", parameters: null }, rcptTo: [{ email: "only@example.org", parameters: null }] },
				},
			},
			onSuccessDestroyEmail: ["#a"],
		});
		expect(sent.created.a.envelope).toBeUndefined();
		expect((await delivered()).flatMap((call) => call.recipients)).toEqual(["only@example.org"]);
		expect(await harness.store.entries(harness.account.id)).toEqual([]);
	});

	test("refuses what it should not send", async () => {
		const noRecipients = await harness.add("Drafts", message({ From: "info@example.com", Subject: "Nobody" }), "2026-11-04T10:00:00Z");
		const spoofed = await harness.add("Drafts", message({ From: "ceo@example.com", To: "ana@example.org", Subject: "Spoof" }), "2026-11-04T10:00:00Z");
		const fine = await harness.add("Drafts", message({ From: "info@example.com", To: "ana@example.org", Subject: "Fine" }), "2026-11-04T10:00:00Z");
		const badAddress = await harness.add("Drafts", message({ From: "info@example.com", To: "not-an-address", Subject: "Bad" }), "2026-11-04T10:00:00Z");
		const result = await harness.one("EmailSubmission/set", {
			create: {
				a: { identityId, emailId: noRecipients },
				b: { identityId, emailId: spoofed },
				c: { identityId: "missing", emailId: fine },
				d: { identityId, emailId: "missing" },
				e: {
					identityId,
					emailId: fine,
					envelope: { mailFrom: { email: "ceo@example.com", parameters: null }, rcptTo: [{ email: "ana@example.org", parameters: null }] },
				},
				f: { identityId, emailId: badAddress },
				g: { identityId, emailId: fine, sendAt: "2030-01-01T00:00:00Z" },
			},
			onSuccessDestroyEmail: ["#a", "#b"],
		});
		expect(result.created).toBeNull();
		expect(Object.fromEntries(Object.entries(result.notCreated).map(([key, value]: [string, any]) => [key, value.type]))).toEqual({
			a: "noRecipients",
			b: "forbiddenFrom",
			c: "invalidProperties",
			d: "invalidProperties",
			e: "forbiddenMailFrom",
			f: "invalidRecipients",
			g: "invalidProperties",
		});
		expect(result.notCreated.f.invalidRecipients).toEqual(["not-an-address"]);
		expect(await delivered()).toEqual([]);
		expect((await harness.store.entries(harness.account.id)).length).toBe(4);
		const theirs = basic("other@example.com", harness.otherSecret);
		const [crossed] = await harness.api(
			[
				[
					"EmailSubmission/set",
					{ accountId: harness.other.id, create: { a: { identityId: Buffer.from("other@example.com").toString("base64url"), emailId: fine } } },
					"a",
				],
			],
			{ authorization: theirs },
		);
		expect(crossed![1].notCreated.a.type).toBe("invalidProperties");
	});

	test("reads and sets the vacation response", async () => {
		const empty = await harness.one("VacationResponse/get");
		expect(empty.list).toEqual([{ id: "singleton", isEnabled: false, fromDate: null, toDate: null, subject: null, textBody: null, htmlBody: null }]);
		const set = await harness.one("VacationResponse/set", {
			update: {
				singleton: { isEnabled: true, subject: "Away", textBody: "Back on Monday.", fromDate: "2026-12-24T08:00:00Z", toDate: "2026-12-31T08:00:00Z" },
			},
		});
		expect(set.updated).toEqual({ singleton: { fromDate: "2026-12-24T00:00:00Z", toDate: "2026-12-31T23:59:59Z" } });
		expect(set.newState).not.toBe(set.oldState);
		const saved = await harness.one("VacationResponse/get", { ids: ["singleton", "other"] });
		expect(saved.list[0]).toMatchObject({
			isEnabled: true,
			subject: "Away",
			textBody: "Back on Monday.",
			fromDate: "2026-12-24T00:00:00Z",
			toDate: "2026-12-31T23:59:59Z",
		});
		expect(saved.notFound).toEqual(["other"]);
		expect(saved.state).toBe(set.newState);
		const off = await harness.one("VacationResponse/set", { update: { singleton: { isEnabled: false } } });
		expect(off.updated).toEqual({ singleton: null });
		expect((await harness.one("VacationResponse/get")).list[0]).toMatchObject({ isEnabled: false, subject: "Away" });
		const refused = await harness.one("VacationResponse/set", {
			create: { a: { isEnabled: true } },
			update: { singleton: { htmlBody: "<p>Away</p>" }, other: { isEnabled: true } },
			destroy: ["singleton"],
		});
		expect(refused.notCreated.a.type).toBe("singleton");
		expect(refused.notUpdated.singleton).toMatchObject({ type: "invalidProperties", properties: ["htmlBody"] });
		expect(refused.notUpdated.other.type).toBe("notFound");
		expect(refused.notDestroyed.singleton.type).toBe("singleton");
		const invalid = await harness.one("VacationResponse/set", { update: { singleton: { isEnabled: true, subject: "", textBody: "" } } });
		expect(invalid.notUpdated.singleton.type).toBe("invalidProperties");
	});
});

describe("JMAP push", () => {
	let harness: Harness;

	beforeEach(async () => {
		harness = await createHarness();
	});

	afterEach(async () => {
		await harness.close();
	});

	const events = async (response: Response, wanted: number, timeoutMs = 3000): Promise<Array<{ event: string; data: any }>> => {
		const reader = response.body!.getReader();
		const decoder = new TextDecoder();
		const found: Array<{ event: string; data: any }> = [];
		let buffer = "";
		const deadline = Date.now() + timeoutMs;

		while (found.length < wanted && Date.now() < deadline) {
			const chunk = await Promise.race([reader.read(), new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(1, deadline - Date.now())))]);

			if (!chunk || chunk.done) {
				break;
			}

			buffer += decoder.decode(chunk.value, { stream: true });
			let end = buffer.indexOf("\n\n");

			while (end >= 0) {
				const block = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const event = /^event: (.+)$/mu.exec(block)?.[1];
				const data = /^data: (.+)$/mu.exec(block)?.[1];

				if (event && data) {
					found.push({ event, data: JSON.parse(data) });
				}

				end = buffer.indexOf("\n\n");
			}
		}

		await reader.cancel().catch(() => undefined);
		return found;
	};

	test("announces new states when mail changes", async () => {
		const abort = new AbortController();
		const response = await harness.fetch("/jmap/eventsource?types=*&closeafter=no&ping=0", { signal: abort.signal });
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/event-stream");
		expect(harness.notifier.connections(harness.account.id)).toBe(1);
		const waiting = events(response, 1);
		await harness.add("INBOX", message({ Subject: "Pushed" }), "2026-11-04T10:00:00Z");
		const [event] = await waiting;
		expect(event!.event).toBe("state");
		expect(event!.data["@type"]).toBe("StateChange");
		const changed = event!.data.changed[harness.account.id];
		expect(Object.keys(changed).sort()).toEqual(["Email", "Mailbox"]);
		expect(changed.Email).toBe((await harness.one("Email/get", { ids: [] })).state);
		abort.abort();
		await Bun.sleep(20);
		expect(harness.notifier.connections(harness.account.id)).toBe(0);
	});

	test("only announces the types that were asked for and can close after one", async () => {
		const response = await harness.fetch("/jmap/eventsource?types=Mailbox&closeafter=state&ping=0");
		const waiting = events(response, 5, 1500);
		await harness.store.createMailbox(harness.account.id, "Later");
		const found = await waiting;
		expect(found).toHaveLength(1);
		expect(Object.keys(found[0]!.data.changed[harness.account.id])).toEqual(["Mailbox"]);
		await Bun.sleep(20);
		expect(harness.notifier.connections(harness.account.id)).toBe(0);
	});

	test("closes when the app password is removed and checks its input", async () => {
		expect((await harness.fetch("/jmap/eventsource?types=Email&closeafter=maybe")).status).toBe(400);
		expect((await harness.fetch("/jmap/eventsource?types=Em!ail")).status).toBe(400);
		expect((await harness.fetch("/jmap/eventsource", {}, null)).status).toBe(401);
		const response = await harness.fetch("/jmap/eventsource?types=*&closeafter=no&ping=0");
		expect(harness.notifier.connections(harness.account.id)).toBe(1);
		await harness.database`DELETE FROM rabbitmail_app_passwords WHERE account_id = ${harness.account.id}`;
		await Bun.sleep(200);
		expect(harness.notifier.connections(harness.account.id)).toBe(0);
		expect(await events(response, 1, 300)).toEqual([]);
	});

	test("limits open streams for one mailbox", async () => {
		const open: AbortController[] = [];

		for (let index = 0; index < 10; index += 1) {
			const abort = new AbortController();
			open.push(abort);
			expect((await harness.fetch("/jmap/eventsource", { signal: abort.signal })).status).toBe(200);
		}

		expect((await harness.fetch("/jmap/eventsource")).status).toBe(429);

		for (const abort of open) {
			abort.abort();
		}
	});
});
