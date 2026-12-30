import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseCalendarEvent } from "@rabbitmail/protocol";
import { createHarness, USING, type Harness } from "./jmap-harness.ts";

type Reply = Record<string, any>;

const CALENDARS = "urn:ietf:params:jmap:calendars";
const zone = "Europe/Ljubljana";

function meeting(extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { title: "Planning", start: "2027-03-22T09:00:00", timeZone: zone, duration: "PT1H", ...extra };
}

describe("JMAP calendars", () => {
	let harness: Harness;

	beforeEach(async () => {
		harness = await createHarness();
	});

	afterEach(async () => {
		await harness.close();
	});

	const create = async (events: Record<string, Record<string, unknown>>, extra: Record<string, unknown> = {}): Promise<Reply> =>
		harness.one("CalendarEvent/set", { create: events, ...extra });
	const add = async (extra: Record<string, unknown> = {}): Promise<string> => {
		const reply = await create({ a: meeting(extra) });
		expect(reply.notCreated).toEqual({});
		return reply.created.a.id;
	};
	const ids = async (args: Record<string, unknown> = {}): Promise<string[]> => (await harness.one("CalendarEvent/query", args)).ids;
	const event = async (id: string, args: Record<string, unknown> = {}): Promise<Reply> =>
		(await harness.one("CalendarEvent/get", { ids: [id], ...args })).list[0];
	const caldav = (path: string, init: RequestInit = {}, calendar = "default") =>
		harness.app.handle(
			new Request(`https://localhost/caldav/calendars/${harness.account.id}/${calendar}/${path}`, {
				...init,
				headers: { Authorization: harness.authorization, ...(init.headers as Record<string, string> | undefined) },
			}),
		);

	test("the session offers calendars and the mailbox starts with one calendar", async () => {
		const session = (await (await harness.fetch("/jmap/session")).json()) as Reply;
		expect(session.capabilities[CALENDARS]).toEqual({});
		expect(session.capabilities[`${CALENDARS}:parse`]).toEqual({});
		expect(session.accounts[harness.account.id].accountCapabilities[CALENDARS]).toEqual({
			maxCalendarsPerEvent: 1,
			minDateTime: "0001-01-01T00:00:00Z",
			maxDateTime: "9999-12-31T23:59:59Z",
			maxExpandedQueryDuration: "P366D",
			maxParticipantsPerEvent: 500,
			mayCreateCalendar: true,
		});
		expect(session.primaryAccounts[CALENDARS]).toBe(harness.account.id);

		const calendars = await harness.one("Calendar/get", { ids: null });
		expect(calendars.list).toEqual([
			{
				id: harness.account.id,
				name: "Calendar",
				description: null,
				color: null,
				sortOrder: 0,
				isSubscribed: true,
				isVisible: true,
				isDefault: true,
				includeInAvailability: "all",
				defaultAlertsWithTime: null,
				defaultAlertsWithoutTime: null,
				timeZone: null,
				shareWith: null,
				myRights: {
					mayReadFreeBusy: true,
					mayReadItems: true,
					mayWriteAll: true,
					mayWriteOwn: true,
					mayUpdatePrivate: true,
					mayRSVP: true,
					mayShare: false,
					mayDelete: false,
				},
			},
		]);
		expect((await harness.one("Calendar/get", { ids: ["missing"], properties: ["name"] })).notFound).toEqual(["missing"]);
	});

	test("calendars can be added, changed, made the default and removed", async () => {
		const first = await harness.one("Calendar/get", { ids: null });
		const made = await harness.one("Calendar/set", {
			create: {
				work: {
					name: "Work",
					color: "#3366ff",
					timeZone: zone,
					defaultAlertsWithTime: { a: { "@type": "Alert", trigger: { "@type": "OffsetTrigger", offset: "-PT10M" } } },
				},
				bad: { name: "", shareWith: { someone: { mayReadItems: true } }, isDefault: true },
				absolute: { name: "Alerts", defaultAlertsWithTime: { a: { trigger: { "@type": "AbsoluteTrigger", when: "2027-01-01T00:00:00Z" } } } },
			},
		});
		const work = made.created.work.id as string;
		expect(made.oldState).toBe(first.state);
		expect(made.newState).not.toBe(first.state);
		expect(made.created.work).toMatchObject({ isDefault: false, sortOrder: 0, myRights: { mayDelete: true } });
		expect(made.notCreated.bad.type).toBe("invalidProperties");
		expect(made.notCreated.bad.properties.sort()).toEqual(["isDefault", "name", "shareWith"]);
		expect(made.notCreated.absolute.properties).toEqual(["defaultAlertsWithTime"]);

		const changes = await harness.one("Calendar/changes", { sinceState: first.state });
		expect(changes.created).toEqual([work]);

		const changed = await harness.one("Calendar/set", {
			update: {
				[work]: { name: "Office", sortOrder: 4, "defaultAlertsWithTime/b": { trigger: { "@type": "OffsetTrigger", offset: "-PT1H" } } },
				missing: { name: "x" },
			},
			onSuccessSetIsDefault: work,
		});
		expect(changed.updated).toEqual({ [work]: null });
		expect(changed.notUpdated.missing.type).toBe("notFound");
		expect((await harness.one("Calendar/get", { ids: [work] })).list[0]).toMatchObject({ name: "Office", sortOrder: 4, isDefault: false });

		const chosen = await harness.one("Calendar/set", { onSuccessSetIsDefault: work });
		expect(chosen.updated).toEqual({ [work]: { isDefault: true }, [harness.account.id]: { isDefault: false } });
		const listed = (await harness.one("Calendar/get", { ids: null })).list as Reply[];
		expect(listed.map((calendar) => [calendar.name, calendar.isDefault])).toEqual([
			["Calendar", false],
			["Office", true],
		]);
		expect(Object.keys(listed[1]!.defaultAlertsWithTime)).toEqual(["a", "b"]);

		const id = await add();
		expect((await event(id)).calendarIds).toEqual({ [work]: true });
		const kept = await harness.one("Calendar/set", { destroy: [work, harness.account.id, "missing"] });
		expect(kept.notDestroyed[work].type).toBe("calendarHasEvent");
		expect(kept.notDestroyed[harness.account.id].type).toBe("forbidden");
		expect(kept.notDestroyed.missing.type).toBe("notFound");

		const state = (await harness.one("CalendarEvent/get", { ids: [] })).state;
		const removed = await harness.one("Calendar/set", { destroy: [work], onDestroyRemoveEvents: true });
		expect(removed.destroyed).toEqual([work]);
		expect((await harness.one("CalendarEvent/changes", { sinceState: state })).destroyed).toEqual([id]);
		expect((await harness.one("Calendar/get", { ids: null })).list.map((calendar: Reply) => calendar.isDefault)).toEqual([true]);
	});

	test("an event is created with what the server has to fill in", async () => {
		const reply = await create({ a: meeting({ description: null }), b: { title: "No start" }, c: meeting({ method: "request" }), d: meeting({ id: "mine" }) });
		expect(Object.keys(reply.notCreated).sort()).toEqual(["b", "c", "d"]);
		expect(reply.notCreated.b).toMatchObject({ type: "invalidProperties", properties: ["start"] });
		expect(reply.notCreated.c.properties).toEqual(["method"]);
		const made = reply.created.a;
		expect(made).toMatchObject({ "@type": "Event", version: "2.0", baseEventId: null, isDraft: false, isOrigin: true, useDefaultAlerts: false });
		expect(made.uid).toMatch(/^[0-9a-f-]{36}$/u);
		expect(made.calendarIds).toEqual({ [harness.account.id]: true });
		expect(made.created).toBe(made.updated);
		expect(made.title).toBeUndefined();

		const stored = await event(made.id);
		expect(stored).toEqual({
			"@type": "Event",
			version: "2.0",
			id: made.id,
			baseEventId: null,
			calendarIds: { [harness.account.id]: true },
			isDraft: false,
			isOrigin: true,
			useDefaultAlerts: false,
			mayInviteSelf: false,
			mayInviteOthers: false,
			hideAttendees: false,
			uid: made.uid,
			created: made.created,
			updated: made.updated,
			title: "Planning",
			start: "2027-03-22T09:00:00",
			timeZone: zone,
			duration: "PT1H",
		});
		expect(await event(made.id, { properties: ["title", "utcStart", "utcEnd"] })).toEqual({
			id: made.id,
			title: "Planning",
			utcStart: "2027-03-22T08:00:00Z",
			utcEnd: "2027-03-22T09:00:00Z",
		});
		const [refused] = await harness.api([
			["CalendarEvent/get", { accountId: harness.account.id, ids: [made.id], properties: ["utcStart", "recurrenceOverrides"] }, "c"],
		]);
		expect(refused![1].type).toBe("invalidArguments");
	});

	test("a second event with the same uid is refused and points to the first", async () => {
		const first = await create({ a: meeting({ uid: "same@example.com" }) });
		const second = await create({ b: meeting({ uid: "same@example.com", title: "Again" }) });
		expect(second.notCreated.b).toMatchObject({ type: "alreadyExists", existingId: first.created.a.id });
	});

	test("changes keep the revision of an event up to date", async () => {
		const id = await add({ sequence: 2, created: "2020-01-01T00:00:00Z", updated: "2020-01-01T00:00:00Z" });
		const before = await event(id);
		expect(before.updated).not.toBe("2020-01-01T00:00:00Z");
		expect(before.created).toBe("2020-01-01T00:00:00Z");

		const renamed = await harness.one("CalendarEvent/set", { update: { [id]: { title: "Planning, part two" } } });
		expect(renamed.updated[id]).toMatchObject({ sequence: 3 });
		const personal = await harness.one("CalendarEvent/set", {
			update: {
				[id]: { alerts: { a: { trigger: { "@type": "OffsetTrigger", offset: "-PT15M" }, action: "display" } }, color: "red", keywords: { work: true } },
			},
		});
		expect(personal.notUpdated).toEqual({});
		expect((await event(id)).sequence).toBe(3);
		const jumped = await harness.one("CalendarEvent/set", { update: { [id]: { duration: "PT2H", sequence: 9 } } });
		expect(jumped.notUpdated).toEqual({});
		expect(await event(id)).toMatchObject({
			title: "Planning, part two",
			duration: "PT2H",
			sequence: 9,
			color: "red",
			keywords: { work: true },
			alerts: { a: { "@type": "Alert", trigger: { "@type": "OffsetTrigger", offset: "-PT15M" }, action: "display" } },
		});

		const wrong = await harness.one("CalendarEvent/set", {
			update: {
				[id]: { uid: "other" },
				missing: { title: "x" },
				[`${id}x`]: { title: "x" },
			},
		});
		expect(wrong.notUpdated[id]).toMatchObject({ type: "invalidProperties", properties: ["uid"] });
		expect(wrong.notUpdated.missing.type).toBe("notFound");
		const patch = await harness.one("CalendarEvent/set", { update: { [id]: { "locations/room/name": "Room" } } });
		expect(patch.notUpdated[id].type).toBe("invalidPatch");
		const cleared = await harness.one("CalendarEvent/set", { update: { [id]: { keywords: null, "alerts/a/action": "email" } } });
		expect(cleared.notUpdated).toEqual({});
		const after = await event(id);
		expect(after.keywords).toBeUndefined();
		expect(after.alerts.a.action).toBe("email");
	});

	test("drafts, invitations from elsewhere and the organizer are handled", async () => {
		const reply = await create({
			draft: meeting({
				isDraft: true,
				participants: { me: { calendarAddress: "mailto:info@example.com", isOwner: true }, tom: { calendarAddress: "mailto:tom@example.org" } },
			}),
			invited: meeting({
				uid: "invite@example.org",
				updated: "2026-01-01T00:00:00Z",
				sequence: 4,
				organizerCalendarAddress: "mailto:boss@example.org",
				participants: {
					boss: { calendarAddress: "mailto:boss@example.org", isOwner: true },
					me: { calendarAddress: "mailto:info@example.com", participationStatus: "needs-action" },
				},
			}),
		});
		expect(reply.notCreated).toEqual({});
		const draft = reply.created.draft.id as string;
		const invited = reply.created.invited.id as string;
		expect(await event(draft)).toMatchObject({ isDraft: true, isOrigin: true, organizerCalendarAddress: "mailto:info@example.com" });
		expect(await event(invited)).toMatchObject({ isOrigin: false, updated: "2026-01-01T00:00:00Z", sequence: 4 });

		const sent = await harness.one("CalendarEvent/set", {
			update: { [draft]: { isDraft: false }, [invited]: { "participants/me/participationStatus": "accepted" } },
		});
		expect(sent.notUpdated).toEqual({});
		expect((await event(draft)).isDraft).toBe(false);
		expect(await event(invited)).toMatchObject({ updated: "2026-01-01T00:00:00Z", sequence: 4, participants: { me: { participationStatus: "accepted" } } });
		const back = await harness.one("CalendarEvent/set", { update: { [draft]: { isDraft: true } } });
		expect(back.notUpdated[draft]).toMatchObject({ type: "invalidProperties", properties: ["isDraft"] });

		const reducedView = await event(invited, { reduceParticipants: true });
		expect(Object.keys(reducedView.participants).sort()).toEqual(["boss", "me"]);
		const all = await event(draft, { reduceParticipants: true });
		expect(Object.keys(all.participants)).toEqual(["me"]);
	});

	test("times can be given and read in UTC", async () => {
		const reply = await create({
			a: { title: "UTC", utcStart: "2027-03-22T08:00:00Z", utcEnd: "2027-03-22T09:30:00Z", timeZone: zone },
			b: { title: "No zone", utcStart: "2027-03-22T08:00:00Z" },
			c: meeting({ utcStart: "2027-03-22T08:00:00Z" }),
			d: meeting({ utcEnd: "2027-03-22T08:00:00Z" }),
		});
		expect(reply.notCreated.c.properties).toEqual(["utcStart"]);
		expect(reply.notCreated.d.properties).toEqual(["utcEnd"]);
		expect(await event(reply.created.a.id)).toMatchObject({ start: "2027-03-22T09:00:00", timeZone: zone, duration: "PT1H30M" });
		expect(await event(reply.created.b.id)).toMatchObject({ start: "2027-03-22T08:00:00", timeZone: "Etc/UTC" });
		const moved = await harness.one("CalendarEvent/set", { update: { [reply.created.a.id]: { utcStart: "2027-03-23T10:00:00Z" } } });
		expect(moved.notUpdated).toEqual({});
		expect(await event(reply.created.a.id)).toMatchObject({ start: "2027-03-23T11:00:00", duration: "PT1H30M" });
	});

	test("events move between calendars", async () => {
		const made = await harness.one("Calendar/set", { create: { work: { name: "Work" } } });
		const work = made.created.work.id as string;
		const id = await add();
		const moved = await harness.one("CalendarEvent/set", { update: { [id]: { calendarIds: { [work]: true } } } });
		expect(moved.notUpdated).toEqual({});
		expect((await event(id)).calendarIds).toEqual({ [work]: true });
		expect((await event(id)).sequence).toBeUndefined();
		expect(await ids({ filter: { inCalendar: work } })).toEqual([id]);
		expect(await ids({ filter: { inCalendar: harness.account.id } })).toEqual([]);
		const both = await harness.one("CalendarEvent/set", { update: { [id]: { [`calendarIds/${harness.account.id}`]: true } } });
		expect(both.notUpdated[id]).toMatchObject({ type: "invalidProperties", properties: ["calendarIds"] });
		const nowhere = await create({ a: meeting({ calendarIds: { missing: true } }) });
		expect(nowhere.notCreated.a.properties).toEqual(["calendarIds"]);
	});

	test("repeating events are expanded and single days can be changed or removed", async () => {
		const id = await add({ title: "Standup", duration: "PT30M", recurrenceRule: { "@type": "RecurrenceRule", frequency: "daily", count: 5 } });
		const window = { after: "2027-03-01T00:00:00", before: "2027-04-01T00:00:00" };
		const expanded = await harness.one("CalendarEvent/query", {
			filter: window,
			expandRecurrences: true,
			timeZone: zone,
			sort: [{ property: "start" }],
			calculateTotal: true,
		});
		expect(expanded.canCalculateChanges).toBe(false);
		expect(expanded.total).toBe(5);
		expect(expanded.ids[1]).toBe(`${id}_20270323T090000`);
		expect(await ids({ filter: window, timeZone: zone })).toEqual([id]);

		const second = await event(expanded.ids[1], {
			properties: ["start", "recurrenceId", "recurrenceIdTimeZone", "recurrenceRule", "recurrenceOverrides", "baseEventId", "title"],
		});
		expect(second).toEqual({
			id: expanded.ids[1],
			baseEventId: id,
			start: "2027-03-23T09:00:00",
			recurrenceId: "2027-03-23T09:00:00",
			recurrenceIdTimeZone: zone,
			recurrenceRule: null,
			recurrenceOverrides: null,
			title: "Standup",
		});

		const changed = await harness.one("CalendarEvent/set", {
			update: { [expanded.ids[1]]: { title: "Standup, late", start: "2027-03-23T11:00:00" }, [expanded.ids[3]]: { uid: "other" } },
			destroy: [expanded.ids[2], `${id}_20270401T090000`],
		});
		expect(changed.updated).toEqual({ [expanded.ids[1]]: null });
		expect(changed.notUpdated[expanded.ids[3]].type).toBe("invalidProperties");
		expect(changed.destroyed).toEqual([expanded.ids[2]]);
		expect(changed.notDestroyed[`${id}_20270401T090000`].type).toBe("notFound");

		const base = await event(id);
		expect(base.recurrenceOverrides).toEqual({
			"2027-03-23T09:00:00": { title: "Standup, late", start: "2027-03-23T11:00:00" },
			"2027-03-24T09:00:00": { excluded: true },
		});
		expect(base.sequence).toBe(2);
		expect((await harness.one("CalendarEvent/get", { ids: [expanded.ids[2]] })).notFound).toEqual([expanded.ids[2]]);
		expect(await event(expanded.ids[1], { properties: ["title", "utcStart"] })).toEqual({
			id: expanded.ids[1],
			title: "Standup, late",
			utcStart: "2027-03-23T10:00:00Z",
		});
		expect((await event(id, { recurrenceOverridesAfter: "2027-03-24T00:00:00Z" })).recurrenceOverrides).toEqual({ "2027-03-24T09:00:00": { excluded: true } });

		const again = await harness.one("CalendarEvent/query", { filter: window, expandRecurrences: true, timeZone: zone, sort: [{ property: "start" }] });
		expect(again.ids).toHaveLength(4);
		expect(await ids({ filter: { title: "late" } })).toEqual([id]);
		expect(await ids({ filter: { ...window, title: "late" }, expandRecurrences: true, timeZone: zone })).toEqual([expanded.ids[1]]);

		const [tooLong] = await harness.api([
			[
				"CalendarEvent/query",
				{ accountId: harness.account.id, filter: { after: "2027-01-01T00:00:00", before: "2029-01-01T00:00:00" }, expandRecurrences: true },
				"c",
			],
		]);
		expect(tooLong![1].type).toBe("expandDurationTooLarge");
		const [open] = await harness.api([
			["CalendarEvent/query", { accountId: harness.account.id, filter: { after: "2027-01-01T00:00:00" }, expandRecurrences: true }, "c"],
		]);
		expect(open![1].type).toBe("invalidArguments");
		await add({ title: "Hourly", recurrenceRule: { frequency: "hourly" } });
		const [unknown] = await harness.api([["CalendarEvent/query", { accountId: harness.account.id, filter: window, expandRecurrences: true }, "c"]]);
		expect(unknown![1].type).toBe("cannotCalculateOccurrences");
	});

	test("events are found by time, text, calendar and uid and sorted", async () => {
		const reply = await create({
			early: meeting({ title: "Breakfast", start: "2027-03-20T08:00:00", uid: "b@example.com", locations: { l: { name: "Cafe Central" } } }),
			late: meeting({ title: "Dinner with Tom", start: "2027-03-25T19:00:00", uid: "a@example.com", description: "Bring the report" }),
			people: meeting({
				title: "Review",
				start: "2027-03-22T09:00:00",
				uid: "c@example.com",
				participants: {
					me: { calendarAddress: "mailto:info@example.com", name: "Info Person", isOwner: true },
					ana: { calendarAddress: "mailto:ana@example.org", name: "Ana Novak" },
				},
			}),
			weekly: meeting({ title: "Weekly", start: "2027-01-04T10:00:00", recurrenceRule: { frequency: "weekly" } }),
			day: { title: "Holiday", start: "2027-03-22T00:00:00", showWithoutTime: true, duration: "P1D" },
		});
		expect(reply.notCreated).toEqual({});
		const id = (name: string) => reply.created[name].id as string;
		const titles = async (args: Record<string, unknown>) => {
			const found = await harness.one("CalendarEvent/get", { ids: await ids(args), properties: ["title"] });
			return found.list.map((item: Reply) => item.title);
		};

		expect(await titles({ sort: [{ property: "start" }] })).toEqual(["Weekly", "Breakfast", "Holiday", "Review", "Dinner with Tom"]);
		expect(await titles({ sort: [{ property: "start", isAscending: false }], limit: 2 })).toEqual(["Dinner with Tom", "Review"]);
		expect(await titles({ sort: [{ property: "uid" }], filter: { operator: "NOT", conditions: [{ title: "weekly" }, { title: "holiday" }] } })).toEqual([
			"Dinner with Tom",
			"Breakfast",
			"Review",
		]);
		expect(await titles({ filter: { after: "2027-03-22T00:00:00", before: "2027-03-23T00:00:00" }, sort: [{ property: "start" }] })).toEqual([
			"Weekly",
			"Holiday",
			"Review",
		]);
		expect(await titles({ filter: { after: "2027-03-22T00:00:00", before: "2027-03-23T00:00:00" }, timeZone: "Pacific/Honolulu" })).toEqual(["Holiday"]);
		expect(await titles({ filter: { before: "2027-01-01T00:00:00" } })).toEqual([]);
		expect(await titles({ filter: { after: "2027-03-26T00:00:00" } })).toEqual(["Weekly"]);
		expect(await ids({ filter: { text: "central" } })).toEqual([id("early")]);
		expect(await ids({ filter: { text: '"the report"' } })).toEqual([id("late")]);
		expect(await ids({ filter: { location: "cafe" } })).toEqual([id("early")]);
		expect(await ids({ filter: { description: "report" } })).toEqual([id("late")]);
		expect(await ids({ filter: { participant: "ana novak" } })).toEqual([id("people")]);
		expect(await ids({ filter: { owner: "ana" } })).toEqual([]);
		expect(await ids({ filter: { owner: "info@example.com" } })).toEqual([id("people")]);
		expect(await ids({ filter: { uid: "a@example.com" } })).toEqual([id("late")]);
		expect(await ids({ filter: { operator: "OR", conditions: [{ uid: "a@example.com" }, { uid: "b@example.com" }] }, sort: [{ property: "uid" }] })).toEqual([
			id("late"),
			id("early"),
		]);

		const page = await harness.one("CalendarEvent/query", {
			sort: [{ property: "start" }],
			anchor: id("day"),
			anchorOffset: 1,
			limit: 1,
			calculateTotal: true,
		});
		expect(page).toMatchObject({ ids: [id("people")], position: 3, total: 5 });
		const [filter] = await harness.api([["CalendarEvent/query", { accountId: harness.account.id, filter: { colour: "red" } }, "c"]]);
		expect(filter![1].type).toBe("unsupportedFilter");
		const [sort] = await harness.api([["CalendarEvent/query", { accountId: harness.account.id, sort: [{ property: "title" }] }, "c"]]);
		expect(sort![1].type).toBe("unsupportedSort");
	});

	test("changes and query changes follow what happened", async () => {
		const first = await add({ title: "One" });
		const query = await harness.one("CalendarEvent/query", { sort: [{ property: "start" }] });
		const state = (await harness.one("CalendarEvent/get", { ids: [] })).state;
		const second = await add({ title: "Two", start: "2027-03-21T09:00:00" });
		await harness.one("CalendarEvent/set", { update: { [first]: { title: "One, renamed" } } });
		const third = await add({ title: "Three" });
		await harness.one("CalendarEvent/set", { destroy: [third] });

		const changes = await harness.one("CalendarEvent/changes", { sinceState: state });
		expect(changes).toMatchObject({ created: [second], updated: [first], destroyed: [], hasMoreChanges: false });
		const moved = await harness.one("CalendarEvent/queryChanges", { sinceQueryState: query.queryState, sort: [{ property: "start" }], calculateTotal: true });
		expect(moved.total).toBe(2);
		expect(moved.removed.sort()).toEqual([first, second, third].sort());
		expect(moved.added).toEqual([
			{ id: second, index: 0 },
			{ id: first, index: 1 },
		]);
		const [old] = await harness.api([["CalendarEvent/changes", { accountId: harness.account.id, sinceState: "999999" }, "c"]]);
		expect(old![1].type).toBe("cannotCalculateChanges");
		const [expanded] = await harness.api([
			["CalendarEvent/queryChanges", { accountId: harness.account.id, sinceQueryState: query.queryState, expandRecurrences: true }, "c"],
		]);
		expect(expanded![1].type).toBe("cannotCalculateChanges");
	});

	test("attachments come from uploads and are given back as downloads", async () => {
		const bytes = Buffer.from("%PDF-1.4 small file");
		const upload = await harness.fetch(`/jmap/upload/${harness.account.id}/`, { method: "POST", headers: { "Content-Type": "application/pdf" }, body: bytes });
		const blobId = ((await upload.json()) as { blobId: string }).blobId;
		const reply = await create({
			a: meeting({ links: { file: { rel: "enclosure", blobId, title: "plan.pdf" }, page: { href: "https://example.com/agenda", rel: "describedby" } } }),
			b: meeting({ links: { file: { blobId: "Umissingmissingmissingmissingmissing" } } }),
			c: meeting({ links: { file: { title: "nothing" } } }),
		});
		expect(reply.notCreated.b.type).toBe("blobNotFound");
		expect(reply.notCreated.c.properties).toEqual(["links/file"]);
		const stored = await event(reply.created.a.id);
		expect(stored.links.page).toEqual({ "@type": "Link", href: "https://example.com/agenda", rel: "describedby" });
		expect(stored.links.file).toMatchObject({ rel: "enclosure", title: "plan.pdf", contentType: "application/pdf", size: bytes.length });
		expect(stored.links.file.href).toBeUndefined();
		expect(stored.links.file.blobId).toMatch(/^V/u);

		const download = await harness.fetch(`/jmap/download/${harness.account.id}/${stored.links.file.blobId}/plan.pdf`);
		expect(download.status).toBe(200);
		expect(Buffer.from(await download.arrayBuffer()).equals(bytes)).toBe(true);
		const foreign = await harness.fetch(
			`/jmap/download/${harness.other.id}/${stored.links.file.blobId}/plan.pdf`,
			{},
			`Basic ${Buffer.from(`${harness.other.email}:${harness.otherSecret}`).toString("base64")}`,
		);
		expect(foreign.status).toBe(404);

		const kept = await harness.one("CalendarEvent/set", { update: { [reply.created.a.id]: { title: "With file" } } });
		expect(kept.notUpdated).toEqual({});
		expect((await event(reply.created.a.id)).links.file.blobId).toBe(stored.links.file.blobId);
	});

	test("calendar files are read without storing them", async () => {
		const ical = [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"METHOD:REQUEST",
			"BEGIN:VEVENT",
			"UID:invite@example.org",
			"DTSTAMP:20270101T000000Z",
			"DTSTART:20270322T090000Z",
			"SUMMARY:Invitation",
			"ORGANIZER:mailto:boss@example.org",
			"ATTENDEE;RSVP=TRUE:mailto:info@example.com",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
		const upload = async (body: string) =>
			(
				(await (
					await harness.fetch(`/jmap/upload/${harness.account.id}/`, { method: "POST", headers: { "Content-Type": "text/calendar" }, body })
				).json()) as Reply
			).blobId as string;
		const good = await upload(ical);
		const bad = await upload("not a calendar");
		const reply = await harness.one("CalendarEvent/parse", { blobIds: [good, bad, "Umissingmissingmissingmissingmissing"] });
		expect(reply.notParsable).toEqual([bad]);
		expect(reply.notFound).toEqual(["Umissingmissingmissingmissingmissing"]);
		expect(reply.parsed[good]).toHaveLength(1);
		expect(reply.parsed[good][0]).toMatchObject({
			id: null,
			calendarIds: null,
			isOrigin: null,
			method: "request",
			uid: "invite@example.org",
			title: "Invitation",
			organizerCalendarAddress: "mailto:boss@example.org",
		});
		const some = await harness.one("CalendarEvent/parse", { blobIds: [good], properties: ["title"] });
		expect(some.parsed[good]).toEqual([{ id: null, title: "Invitation" }]);
		expect(await ids()).toEqual([]);
	});

	test("the same events are seen over CalDAV and the web API", async () => {
		const made = await harness.one("Calendar/set", { create: { work: { name: "Work" } } });
		const work = made.created.work.id as string;
		const id = await add({ title: "From JMAP", "example.com:note": "kept" });
		const listing = await caldav("", { method: "PROPFIND", headers: { Depth: "1" } });
		const href = /<d:href>([^<]+\.ics)<\/d:href>/u.exec(await listing.text())![1]!;
		const name = href.split("/").at(-1)!;
		const fetched = await caldav(name);
		const ical = await fetched.text();
		expect(parseCalendarEvent(ical)).toMatchObject({ summary: "From JMAP", start: "2027-03-22T08:00:00.000Z", end: "2027-03-22T09:00:00.000Z" });

		const state = (await harness.one("CalendarEvent/get", { ids: [] })).state;
		const put = await caldav(name, {
			method: "PUT",
			headers: { "Content-Type": "text/calendar" },
			body: ical.replace("SUMMARY:From JMAP", "SUMMARY:Edited over CalDAV"),
		});
		expect(put.status).toBe(204);
		expect(await event(id)).toMatchObject({ title: "Edited over CalDAV", "example.com:note": "kept" });
		const fresh = [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"BEGIN:VEVENT",
			"UID:dav@example.com",
			"DTSTART;VALUE=DATE:20270401",
			"SUMMARY:All day",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		];
		expect((await caldav("new.ics", { method: "PUT", body: fresh.join("\r\n") }, work)).status).toBe(201);
		const changes = await harness.one("CalendarEvent/changes", { sinceState: state });
		expect(changes.updated).toEqual([id]);
		expect(changes.created).toHaveLength(1);
		expect(await event(changes.created[0])).toMatchObject({
			uid: "dav@example.com",
			title: "All day",
			start: "2027-04-01T00:00:00",
			showWithoutTime: true,
			duration: "P1D",
			calendarIds: { [work]: true },
		});
		const home = await harness.app.handle(
			new Request(`https://localhost/caldav/calendars/${harness.account.id}/`, {
				method: "PROPFIND",
				headers: { Authorization: harness.authorization, Depth: "1" },
			}),
		);
		const homeText = await home.text();
		expect(homeText).toContain(`/caldav/calendars/${harness.account.id}/default/`);
		expect(homeText).toContain(`/caldav/calendars/${harness.account.id}/${work}/`);
		expect(homeText).toContain("<d:displayname>Work</d:displayname>");
		expect((await caldav("copy.ics", { method: "PUT", body: fresh.join("\r\n") })).status).toBe(400);
		expect((await caldav("new.ics", { method: "DELETE" }, work)).status).toBe(204);
		expect((await harness.one("CalendarEvent/get", { ids: [changes.created[0]] })).notFound).toEqual([changes.created[0]]);
	});

	test("the addresses of the mailbox are its participant identities", async () => {
		await harness.aliases.add(harness.account.id, "sales@example.com");
		const reply = await harness.one("ParticipantIdentity/get", { ids: null });
		expect(reply.list.map((identity: Reply) => [identity.calendarAddress, identity.isDefault])).toEqual([
			["mailto:info@example.com", true],
			["mailto:sales@example.com", false],
		]);
		const refused = await harness.one("ParticipantIdentity/set", {
			create: { a: { calendarAddress: "mailto:x@example.org" } },
			update: { [reply.list[0].id]: { name: "Me" }, missing: { name: "x" } },
			destroy: [reply.list[1].id],
		});
		expect(refused.notCreated.a.type).toBe("forbidden");
		expect(refused.notUpdated[reply.list[0].id].type).toBe("forbidden");
		expect(refused.notUpdated.missing.type).toBe("notFound");
		expect(refused.notDestroyed[reply.list[1].id].type).toBe("forbidden");
		expect((await harness.one("ParticipantIdentity/changes", { sinceState: reply.state })).updated).toEqual([]);
		const id = await add({ organizerCalendarAddress: "mailto:sales@example.com" });
		expect((await event(id)).isOrigin).toBe(true);
	});

	test("there are no notifications from other people in a mailbox of one", async () => {
		const reply = await harness.one("CalendarEventNotification/get", { ids: ["x"] });
		expect(reply).toMatchObject({ list: [], notFound: ["x"] });
		expect((await harness.one("CalendarEventNotification/query", { calculateTotal: true })).total).toBe(0);
		expect((await harness.one("CalendarEventNotification/changes", { sinceState: reply.state })).created).toEqual([]);
		expect((await harness.one("CalendarEventNotification/queryChanges", { sinceQueryState: reply.state })).added).toEqual([]);
		const set = await harness.one("CalendarEventNotification/set", { create: { a: {} }, destroy: ["x"] });
		expect(set.notCreated.a.type).toBe("forbidden");
		expect(set.notDestroyed.x.type).toBe("notFound");
	});

	test("another mailbox cannot see or change the events", async () => {
		const id = await add();
		const authorization = `Basic ${Buffer.from(`${harness.other.email}:${harness.otherSecret}`).toString("base64")}`;
		const replies = await harness.api(
			[
				["CalendarEvent/get", { accountId: harness.other.id, ids: [id] }, "a"],
				["CalendarEvent/set", { accountId: harness.other.id, update: { [id]: { title: "Taken" } }, destroy: [id] }, "b"],
				["CalendarEvent/query", { accountId: harness.other.id }, "c"],
				["CalendarEvent/get", { accountId: harness.account.id, ids: [id] }, "d"],
			],
			{ authorization },
		);
		expect(replies[0]![1].notFound).toEqual([id]);
		expect(replies[1]![1].notUpdated[id].type).toBe("notFound");
		expect(replies[1]![1].notDestroyed[id].type).toBe("notFound");
		expect(replies[2]![1].ids).toEqual([]);
		expect(replies[3]![1].type).toBe("accountNotFound");
		expect((await event(id)).title).toBe("Planning");
	});

	test("pushes tell when calendars and events change", async () => {
		const stream = await harness.fetch("/jmap/eventsource?types=Calendar,CalendarEvent&closeafter=state&ping=0");
		const reader = stream.body!.getReader();
		const decoder = new TextDecoder();
		const waiting = (async () => {
			let text = "";

			while (!/^data: /mu.test(text) || !text.endsWith("\n\n")) {
				const part = await reader.read();

				if (part.done) {
					break;
				}

				text += decoder.decode(part.value, { stream: true });
			}

			return text;
		})();
		await Bun.sleep(20);
		const made = await create({ a: meeting() });
		const data = JSON.parse(/^data: (.+)$/mu.exec(await waiting)![1]!) as Reply;
		expect(data.changed[harness.account.id]).toEqual({ CalendarEvent: made.newState });
	});

	const mails = async () => {
		await harness.outbound.runOnce();
		const calls = harness.transport.calls.map((call) => ({ ...call, raw: call.raw.replace(/\r\n[ \t]/gu, "") }));
		harness.transport.calls = [];
		return calls;
	};
	const guests = {
		me: { calendarAddress: "mailto:info@example.com", isOwner: true },
		ana: { calendarAddress: "mailto:ana@example.org", name: "Ana Novak" },
		bor: { calendarAddress: "mailto:bor@example.org" },
	};

	test("invitations are mailed when asked for and only then", async () => {
		const quiet = await create({ a: meeting({ participants: guests }) });
		expect(quiet.notCreated).toEqual({});
		expect(await mails()).toEqual([]);

		const reply = await create(
			{ a: meeting({ uid: "invite@example.com", participants: guests, alerts: { one: { trigger: { offset: "-PT15M" } } }, color: "red" }) },
			{ sendSchedulingMessages: true },
		);
		expect(reply.notCreated).toEqual({});
		const sent = await mails();
		expect(sent).toHaveLength(1);
		expect(sent[0]!.from).toBe("info@example.com");
		expect(sent[0]!.recipients.sort()).toEqual(["ana@example.org", "bor@example.org"]);
		expect(sent[0]!.raw).toContain("Subject: Invitation: Planning");
		expect(sent[0]!.raw).toMatch(/Content-Type: text\/calendar; charset=utf-8; method=REQUEST/u);
		expect(sent[0]!.raw).toContain("METHOD:REQUEST");
		expect(sent[0]!.raw).toContain("UID:invite@example.com");
		expect(sent[0]!.raw).toMatch(/ORGANIZER[^\r\n]*:mailto:info@example.com/u);
		expect(sent[0]!.raw).toMatch(/ATTENDEE[^\r\n]*:mailto:ana@example.org/u);
		expect(sent[0]!.raw).toMatch(/ATTENDEE[^\r\n]*:mailto:bor@example.org/u);
		expect(sent[0]!.raw).not.toContain("VALARM");
		expect(sent[0]!.raw).not.toContain("COLOR");
		expect(sent[0]!.raw).toContain("When: 2027-03-22 09:00:00 (Europe/Ljubljana)");
	});

	test("changes, removed people and deleted events are mailed to the right people", async () => {
		const reply = await create({ a: meeting({ uid: "change@example.com", participants: guests }) }, { sendSchedulingMessages: true });
		const id = reply.created.a.id as string;
		await mails();

		await harness.one("CalendarEvent/set", {
			update: { [id]: { color: "blue", alerts: { one: { trigger: { offset: "-PT5M" } } } } },
			sendSchedulingMessages: true,
		});
		expect(await mails()).toEqual([]);

		await harness.one("CalendarEvent/set", { update: { [id]: { title: "Planning, moved" } } });
		expect(await mails()).toEqual([]);

		const moved = await harness.one("CalendarEvent/set", { update: { [id]: { start: "2027-03-23T09:00:00" } }, sendSchedulingMessages: true });
		expect(moved.notUpdated).toEqual({});
		const update = await mails();
		expect(update).toHaveLength(1);
		expect(update[0]!.recipients.sort()).toEqual(["ana@example.org", "bor@example.org"]);
		expect(update[0]!.raw).toContain("Subject: Updated invitation: Planning, moved");
		expect(update[0]!.raw).toContain("SEQUENCE:2");
		expect(update[0]!.raw).toContain("DTSTART;TZID=Europe/Ljubljana:20270323T090000");

		const removed = await harness.one("CalendarEvent/set", { update: { [id]: { "participants/bor": null } }, sendSchedulingMessages: true });
		expect(removed.notUpdated).toEqual({});
		const after = await mails();
		const cancel = after.find((mail) => mail.raw.includes("METHOD:CANCEL"))!;
		const request = after.find((mail) => mail.raw.includes("METHOD:REQUEST"))!;
		expect(after).toHaveLength(2);
		expect(cancel.recipients).toEqual(["bor@example.org"]);
		expect(cancel.raw).toContain("Subject: Cancelled: Planning, moved");
		expect(cancel.raw).toContain("STATUS:CANCELLED");
		expect(cancel.raw).not.toContain("ana@example.org");
		expect(request.recipients).toEqual(["ana@example.org"]);
		expect(request.raw).not.toContain("bor@example.org");

		const gone = await harness.one("CalendarEvent/set", { destroy: [id], sendSchedulingMessages: true });
		expect(gone.destroyed).toEqual([id]);
		const last = await mails();
		expect(last).toHaveLength(1);
		expect(last[0]!.recipients).toEqual(["ana@example.org"]);
		expect(last[0]!.raw).toContain("METHOD:CANCEL");
		expect(last[0]!.raw).toContain("UID:change@example.com");
		expect(last[0]!.raw).toContain("SEQUENCE:4");
	});

	test("a draft is mailed once it stops being a draft and hidden guests stay hidden", async () => {
		const reply = await create({ a: meeting({ isDraft: true, hideAttendees: true, participants: guests }) }, { sendSchedulingMessages: true });
		const id = reply.created.a.id as string;
		expect(await mails()).toEqual([]);

		await harness.one("CalendarEvent/set", { update: { [id]: { isDraft: false } }, sendSchedulingMessages: true });
		const sent = await mails();
		expect(sent.map((mail) => mail.recipients).sort()).toEqual([["ana@example.org"], ["bor@example.org"]]);
		const forAna = sent.find((mail) => mail.recipients[0] === "ana@example.org")!;
		expect(forAna.raw).toContain("ana@example.org");
		expect(forAna.raw).not.toContain("bor@example.org");
	});

	test("one occurrence can be cancelled or changed for the guests", async () => {
		const reply = await create(
			{ a: meeting({ uid: "weekly@example.com", start: "2027-01-04T10:00:00", recurrenceRule: { frequency: "weekly", count: 5 }, participants: guests }) },
			{ sendSchedulingMessages: true },
		);
		const id = reply.created.a.id as string;
		await mails();

		const gone = await harness.one("CalendarEvent/set", { destroy: [`${id}_20270111T100000`], sendSchedulingMessages: true });
		expect(gone.notDestroyed).toEqual({});
		const cancelled = await mails();
		expect(cancelled).toHaveLength(1);
		expect(cancelled[0]!.raw).toContain("METHOD:CANCEL");
		expect(cancelled[0]!.raw).toContain("RECURRENCE-ID;TZID=Europe/Ljubljana:20270111T100000");
		expect(cancelled[0]!.raw).not.toContain("RRULE:FREQ=WEEKLY");
		expect(cancelled[0]!.recipients.sort()).toEqual(["ana@example.org", "bor@example.org"]);

		const moved = await harness.one("CalendarEvent/set", {
			update: { [`${id}_20270118T100000`]: { start: "2027-01-18T15:00:00" } },
			sendSchedulingMessages: true,
		});
		expect(moved.notUpdated).toEqual({});
		const changed = await mails();
		expect(changed).toHaveLength(1);
		expect(changed[0]!.raw).toContain("METHOD:REQUEST");
		expect(changed[0]!.raw).toContain("RRULE:FREQ=WEEKLY;COUNT=5");
		expect(changed[0]!.raw).toContain("EXDATE;TZID=Europe/Ljubljana:20270111T100000");
		expect(changed[0]!.raw).toContain("RECURRENCE-ID;TZID=Europe/Ljubljana:20270118T100000");
		expect(changed[0]!.raw).toContain("DTSTART;TZID=Europe/Ljubljana:20270118T150000");
	});

	test("answers to invitations from elsewhere go to the organizer", async () => {
		const people = {
			boss: { calendarAddress: "mailto:boss@example.org", isOwner: true },
			me: { calendarAddress: "mailto:info@example.com", name: "Info", participationStatus: "needs-action" },
			tom: { calendarAddress: "mailto:tom@example.org", participationStatus: "accepted" },
		};
		const invitation = meeting({
			uid: "party@example.org",
			title: "Party",
			sequence: 3,
			organizerCalendarAddress: "mailto:boss@example.org",
			participants: people,
		});
		const reply = await create({ a: invitation }, { sendSchedulingMessages: true });
		const id = reply.created.a.id as string;
		expect(await mails()).toEqual([]);

		await harness.one("CalendarEvent/set", { update: { [id]: { color: "green" } }, sendSchedulingMessages: true });
		expect(await mails()).toEqual([]);

		const answered = await harness.one("CalendarEvent/set", {
			update: { [id]: { "participants/me/participationStatus": "accepted" } },
			sendSchedulingMessages: true,
		});
		expect(answered.notUpdated).toEqual({});
		const sent = await mails();
		expect(sent).toHaveLength(1);
		expect(sent[0]!.from).toBe("info@example.com");
		expect(sent[0]!.recipients).toEqual(["boss@example.org"]);
		expect(sent[0]!.raw).toContain("Subject: Accepted: Party");
		expect(sent[0]!.raw).toMatch(/Content-Type: text\/calendar; charset=utf-8; method=REPLY/u);
		expect(sent[0]!.raw).toContain("METHOD:REPLY");
		expect(sent[0]!.raw).toContain("UID:party@example.org");
		expect(sent[0]!.raw).toContain("SEQUENCE:3");
		expect(sent[0]!.raw).toMatch(/ATTENDEE[^\r\n]*PARTSTAT=ACCEPTED[^\r\n]*:mailto:info@example.com/u);
		expect(sent[0]!.raw).toMatch(/ORGANIZER[^\r\n]*:mailto:boss@example.org/u);
		expect(sent[0]!.raw).not.toContain("tom@example.org");

		const gone = await harness.one("CalendarEvent/set", { destroy: [id], sendSchedulingMessages: true });
		expect(gone.destroyed).toEqual([id]);
		const declined = await mails();
		expect(declined).toHaveLength(1);
		expect(declined[0]!.raw).toContain("Subject: Declined: Party");
		expect(declined[0]!.raw).toMatch(/ATTENDEE[^\r\n]*PARTSTAT=DECLINED/u);

		const direct = await create(
			{ a: { ...invitation, participants: { ...people, me: { calendarAddress: "mailto:info@example.com", participationStatus: "tentative" } } } },
			{ sendSchedulingMessages: true },
		);
		expect(direct.notCreated).toEqual({});
		expect((await mails())[0]!.raw).toMatch(/PARTSTAT=TENTATIVE/u);
	});

	test("an event is refused when a guest cannot be reached by mail", async () => {
		const reply = await create(
			{ a: meeting({ uid: "phone@example.com", participants: { ...guests, phone: { calendarAddress: "tel:+38640000000" } } }) },
			{ sendSchedulingMessages: true },
		);
		expect(reply.notCreated.a.type).toBe("noSupportedScheduleMethods");
		expect(await ids({ filter: { uid: "phone@example.com" } })).toEqual([]);
		expect(await mails()).toEqual([]);

		const kept = await create({ a: meeting({ uid: "phone@example.com", participants: { ...guests, phone: { calendarAddress: "tel:+38640000000" } } }) });
		expect(kept.notCreated).toEqual({});
	});

	test("an invitation that the server refuses to send leaves nothing behind", async () => {
		const reply = await create({ a: meeting({ uid: "kept@example.com", participants: guests }) });
		const id = reply.created.a.id as string;
		const original = harness.transport.calls.length;
		await harness.database`UPDATE rabbitmail_domain_policies SET monthly_send_limit = 0`;

		const failed = await create({ b: meeting({ uid: "refused@example.com", participants: guests }) }, { sendSchedulingMessages: true });
		expect(failed.notCreated.b.type).toBe("forbidden");
		expect(await ids({ filter: { uid: "refused@example.com" } })).toEqual([]);

		const changed = await harness.one("CalendarEvent/set", { update: { [id]: { title: "Other" } }, sendSchedulingMessages: true });
		expect(changed.notUpdated[id].type).toBe("forbidden");
		expect((await event(id)).title).toBe("Planning");
		expect((await event(id)).sequence ?? 0).toBe(0);

		const removed = await harness.one("CalendarEvent/set", { destroy: [id], sendSchedulingMessages: true });
		expect(removed.notDestroyed[id].type).toBe("forbidden");
		expect(await event(id)).toBeDefined();
		await harness.outbound.runOnce();
		expect(harness.transport.calls.length).toBe(original);
	});

	const local = (at: number) => new Date(at).toISOString().slice(0, 19);
	const minutes = (count: number) => count * 60 * 1000;
	const planned = async (id: string) =>
		(await harness.calendars.alerts(harness.account.id, id)).map((alert) => [alert.alertId, alert.recurrenceId, alert.action, alert.triggerAt]);
	const offset = (value: string, action?: string) => ({ trigger: { "@type": "OffsetTrigger", offset: value }, ...(action && { action }) });

	test("reminders are planned, pushed to apps and sent as mail", async () => {
		const start = Math.floor(Date.now() / 1000) * 1000 + minutes(30);
		const id = await add({
			uid: "remind@example.com",
			start: local(start),
			timeZone: "Etc/UTC",
			alerts: { pop: offset("-PT10M"), mail: offset("-PT5M", "email"), old: offset("-PT45M") },
		});
		expect(await planned(id)).toEqual([
			["pop", null, "display", new Date(start - minutes(10)).toISOString()],
			["mail", null, "email", new Date(start - minutes(5)).toISOString()],
		]);
		expect(await harness.alerts.runOnce(new Date(start - minutes(11)))).toBe(0);

		const stream = await harness.fetch("/jmap/eventsource?types=CalendarAlert&closeafter=no&ping=0");
		const reader = stream.body!.getReader();
		const decoder = new TextDecoder();
		const waiting = (async () => {
			let text = "";

			while (!/^data: /mu.test(text) || !text.endsWith("\n\n")) {
				const part = await reader.read();

				if (part.done) {
					break;
				}

				text += decoder.decode(part.value, { stream: true });
			}

			return text;
		})();
		await Bun.sleep(20);
		expect(await harness.alerts.runOnce(new Date(start - minutes(9)))).toBe(1);
		const pushed = await waiting;
		await reader.cancel();
		expect(pushed).toContain("event: calendarAlert");
		expect(JSON.parse(/^data: (.+)$/mu.exec(pushed)![1]!)).toEqual({
			"@type": "CalendarAlert",
			accountId: harness.account.id,
			calendarEventId: id,
			uid: "remind@example.com",
			recurrenceId: null,
			alertId: "pop",
		});
		expect(await planned(id)).toEqual([["mail", null, "email", new Date(start - minutes(5)).toISOString()]]);

		expect(await harness.alerts.runOnce(new Date(start - minutes(4)))).toBe(1);
		expect(await planned(id)).toEqual([]);
		const found = await harness.one("Email/query", {});
		const mail = (await harness.one("Email/get", { ids: found.ids, properties: ["subject", "from", "to", "preview"] })).list;
		expect(mail).toHaveLength(1);
		expect(mail[0]).toMatchObject({
			subject: "Reminder: Planning",
			from: [{ name: "Calendar", email: "info@example.com" }],
			to: [{ name: null, email: "info@example.com" }],
		});
		expect(mail[0].preview).toContain(`When: ${local(start).replace("T", " ").slice(0, 16)} (Etc/UTC)`);
		expect(await harness.alerts.runOnce(new Date(start + minutes(60)))).toBe(0);
	});

	test("dismissed, late and cancelled reminders stay quiet", async () => {
		const start = Math.floor(Date.now() / 1000) * 1000 + minutes(30);
		const id = await add({ start: local(start), timeZone: "Etc/UTC", alerts: { pop: offset("-PT10M"), mail: offset("-PT5M", "email") } });
		const dismissed = await harness.one("CalendarEvent/set", {
			update: { [id]: { "alerts/pop/acknowledged": new Date(start).toISOString().replace(".000Z", "Z") } },
		});
		expect(dismissed.notUpdated).toEqual({});
		expect((await planned(id)).map((alert) => alert[0])).toEqual(["mail"]);

		expect(await harness.alerts.runOnce(new Date(start + minutes(120)))).toBe(0);
		expect(await planned(id)).toEqual([]);
		expect((await harness.one("Email/query", {})).ids).toEqual([]);

		const other = await add({ uid: "off@example.com", start: local(start), timeZone: "Etc/UTC", status: "cancelled", alerts: { pop: offset("-PT10M") } });
		expect(await planned(other)).toEqual([]);
		const removed = await add({ uid: "gone@example.com", start: local(start), timeZone: "Etc/UTC", alerts: { pop: offset("-PT10M") } });
		expect(await planned(removed)).toHaveLength(1);
		await harness.one("CalendarEvent/set", { destroy: [removed] });
		expect(await planned(removed)).toEqual([]);
	});

	test("a repeating event reminds for each occurrence in turn", async () => {
		const day = 24 * 60 * minutes(1);
		const first = Math.floor(Date.now() / 1000) * 1000 + minutes(60) - 21 * day;
		const id = await add({
			uid: "weekly-alert@example.com",
			start: local(first),
			timeZone: "Etc/UTC",
			recurrenceRule: { frequency: "weekly" },
			alerts: { pop: offset("-PT15M") },
			recurrenceOverrides: { [local(first + 28 * day)]: { "alerts/pop/trigger/offset": "-PT30M" }, [local(first + 35 * day)]: { excluded: true } },
		});
		expect(await planned(id)).toEqual([["pop", local(first + 21 * day), "display", new Date(first + 21 * day - minutes(15)).toISOString()]]);
		expect(await harness.alerts.runOnce(new Date(first + 21 * day - minutes(14)))).toBe(1);
		expect(await planned(id)).toEqual([["pop", local(first + 28 * day), "display", new Date(first + 28 * day - minutes(30)).toISOString()]]);
		expect(await harness.alerts.runOnce(new Date(first + 28 * day - minutes(29)))).toBe(1);
		expect(await planned(id)).toEqual([["pop", local(first + 42 * day), "display", new Date(first + 42 * day - minutes(15)).toISOString()]]);
	});

	test("the reminders of a calendar apply to events that ask for them", async () => {
		const start = Math.floor(Date.now() / 1000) * 1000 + minutes(120);
		const calendar = harness.account.id;
		const set = await harness.one("Calendar/set", { update: { [calendar]: { defaultAlertsWithTime: { usual: offset("-PT20M") } } } });
		expect(set.notUpdated).toEqual({});
		const id = await add({ start: local(start), timeZone: "Etc/UTC", useDefaultAlerts: true, alerts: { own: offset("-PT1M") } });
		expect(await planned(id)).toEqual([["usual", null, "display", new Date(start - minutes(20)).toISOString()]]);

		await harness.one("Calendar/set", { update: { [calendar]: { defaultAlertsWithTime: { usual: offset("-PT40M", "email") } } } });
		expect(await planned(id)).toEqual([["usual", null, "email", new Date(start - minutes(40)).toISOString()]]);

		const snoozed = await harness.one("CalendarEvent/set", {
			update: {
				[id]: {
					alerts: {
						usual: { trigger: { "@type": "OffsetTrigger", offset: "-PT40M" }, acknowledged: new Date(start).toISOString().replace(".000Z", "Z") },
						later: {
							trigger: { "@type": "AbsoluteTrigger", when: new Date(start - minutes(3)).toISOString().replace(".000Z", "Z") },
							relatedTo: { usual: { relation: { snooze: true } } },
						},
					},
				},
			},
		});
		expect(snoozed.notUpdated).toEqual({});
		expect(await planned(id)).toEqual([["later", null, "display", new Date(start - minutes(3)).toISOString()]]);

		await harness.one("Calendar/set", { update: { [calendar]: { isSubscribed: false } } });
		expect(await planned(id)).toEqual([]);
		await harness.one("Calendar/set", { update: { [calendar]: { isSubscribed: true } } });
		expect(await planned(id)).toHaveLength(1);
	});

	test("alarms written over CalDAV are planned too", async () => {
		const start = new Date(Math.floor(Date.now() / 1000) * 1000 + minutes(90));
		const stamp = start.toISOString().replace(/[-:]|\.\d{3}/gu, "");
		const ical = [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Test//EN",
			"BEGIN:VEVENT",
			"UID:dav-alarm@example.com",
			`DTSTAMP:${stamp}`,
			`DTSTART:${stamp}`,
			"SUMMARY:From CalDAV",
			"BEGIN:VALARM",
			"UID:dav-one",
			"ACTION:EMAIL",
			"TRIGGER:-PT25M",
			"SUMMARY:From CalDAV",
			"DESCRIPTION:From CalDAV",
			"END:VALARM",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
		expect((await caldav("alarm.ics", { method: "PUT", headers: { "Content-Type": "text/calendar" }, body: ical })).status).toBe(201);
		const [id] = await ids({ filter: { uid: "dav-alarm@example.com" } });
		expect(await planned(id!)).toEqual([["dav-one", null, "email", new Date(start.getTime() - minutes(25)).toISOString()]]);
		expect((await caldav("alarm.ics", { method: "DELETE" })).status).toBe(204);
		expect(await planned(id!)).toEqual([]);
	});
});

describe("JMAP without calendars", () => {
	test("the methods and the capability are missing when no calendar store is given", async () => {
		const harness = await createHarness({ calendars: false });

		try {
			const session = (await (await harness.fetch("/jmap/session")).json()) as Reply;
			expect(session.capabilities[CALENDARS]).toBeUndefined();
			expect(session.accounts[harness.account.id].accountCapabilities[CALENDARS]).toBeUndefined();
			const response = await harness.fetch("/jmap/api", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ using: USING, methodCalls: [["CalendarEvent/get", { accountId: harness.account.id, ids: [] }, "c"]] }),
			});
			expect(response.status).toBe(400);
			expect(((await response.json()) as Reply).type).toBe("urn:ietf:params:jmap:error:unknownCapability");
		} finally {
			await harness.close();
		}
	});
});
