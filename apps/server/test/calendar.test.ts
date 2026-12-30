import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createServer } from "node:https";
import { join } from "node:path";
import { calendarObjectData, createCalendarData, parseCalendarEvent, updateCalendarData, type CalendarEvent } from "@rabbitmail/protocol";
import { createStandardVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AppPasswordRepository } from "../src/database/app-password-repository.ts";
import { CalendarRepository } from "../src/database/calendar-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { VaultKeyRepository } from "../src/database/vault-key-repository.ts";
import { calendarResponses, createCalDavRequester } from "../src/services/caldav-client.ts";

const sample: CalendarEvent = {
	uid: "meeting@example.org",
	summary: "Planning, review",
	start: "2027-01-12T10:00:00.000Z",
	end: "2027-01-12T11:00:00.000Z",
	allDay: false,
	location: "Office",
	description: "Bring notes\nSecond line",
	status: "CONFIRMED",
	organizer: "",
};

describe("calendar data", () => {
	test("round trips event details and unfolds invitations", () => {
		expect(parseCalendarEvent(createCalendarData(sample))).toMatchObject(sample);
		const folded = createCalendarData(sample).replace("SUMMARY:Planning\\, review", "SUMMARY:Planning\r\n \\, review");
		expect(parseCalendarEvent(folded)?.summary).toBe(sample.summary);
	});

	test("reads all day and timezone based invitations", () => {
		const allDay = createCalendarData({ ...sample, start: "2027-01-12", end: "2027-01-13", allDay: true });
		expect(parseCalendarEvent(allDay)).toMatchObject({ start: "2027-01-12", end: "2027-01-13", allDay: true });
		const zoned = createCalendarData(sample).replace("DTSTART:20270112T100000Z", "DTSTART;TZID=Europe/Ljubljana:20270112T110000");
		expect(parseCalendarEvent(zoned)?.start).toBe(sample.start);
	});

	test("keeps other calendar fields while editing", () => {
		const original = createCalendarData(sample).replace("END:VEVENT", "ATTENDEE:mailto:friend@example.org\r\nEND:VEVENT");
		const updated = updateCalendarData(original, { ...sample, summary: "New title" });
		expect(updated).toContain("ATTENDEE:mailto:friend@example.org");
		expect(parseCalendarEvent(updated)?.summary).toBe("New title");
	});

	test("removes invitation method before storing a calendar object", () => {
		const invitation = createCalendarData(sample).replace("VERSION:2.0", "VERSION:2.0\r\nMETHOD:REQUEST");
		expect(calendarObjectData(invitation)).not.toContain("METHOD:REQUEST");
		expect(parseCalendarEvent(calendarObjectData(invitation))?.uid).toBe(sample.uid);
	});

	test("reads CalDAV multistatus calendar data", () => {
		const ical = createCalendarData(sample);
		const xml = `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/events/one.ics</d:href><d:propstat><d:prop><c:calendar-data>${ical.replace(/&/gu, "&amp;").replace(/</gu, "&lt;")}</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>`;
		expect(calendarResponses(xml)).toEqual([{ href: "/events/one.ics", ical: ical.trim(), etag: null }]);
	});

	test("sends an authenticated report over HTTPS", async () => {
		const cert = await Bun.file(join(import.meta.dir, "fixtures/smtp-test-cert.pem")).text();
		const key = await Bun.file(join(import.meta.dir, "fixtures/smtp-test-key.pem")).text();
		let received = "";
		const server = createServer({ cert, key }, (request, response) => {
			received = `${request.method} ${request.url} ${request.headers.authorization}`;
			response.writeHead(207, { "Content-Type": "application/xml", ETag: '"remote"' });
			response.end('<d:multistatus xmlns:d="DAV:"/>');
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Test server did not start");
			const request = createCalDavRequester(async () => ({ address: "127.0.0.1", servername: "localhost" }), false);
			const result = await request(
				{ url: `https://localhost:${address.port}/calendar/`, username: "user", password: "secret" },
				"REPORT",
				null,
				"<calendar-query/>",
				{ Depth: "1" },
			);
			expect(result.status).toBe(207);
			expect(result.etag).toBe('"remote"');
			expect(received).toBe(`REPORT /calendar/ Basic ${Buffer.from("user:secret").toString("base64")}`);
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});

describe("hosted CalDAV", () => {
	let database: SQL;
	let calendars: CalendarRepository;
	let accountId: string;
	let token: string;
	let password: string;
	let app: ReturnType<typeof createServerApp>;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const sessions = new SessionRepository(database);
		const secret = new SecretCipher(crypto.getRandomValues(new Uint8Array(32)));
		const vaultKeys = new VaultKeyRepository(database, secret);
		const appPasswords = new AppPasswordRepository(database);
		calendars = new CalendarRepository(database, secret);
		const vault = await createStandardVault();
		const account = await accounts.create({
			email: "calendar@example.org",
			authenticationPassword: "strong server password",
			vaultRegistration: vault.registration,
		});
		accountId = account.id;
		await vaultKeys.store(account.id, account.vaultRegistration, vault.vaultKey);
		token = (await sessions.create(account.id)).token;
		password = (await appPasswords.create(account.id, "Calendar app")).secret;
		app = createServerApp({ allowedOrigins: [] }, { accounts, sessions, appPasswords, calendars, vaultKeys });
	});

	afterEach(async () => {
		await database.close();
	});

	test("authenticates, saves, lists and deletes events through CalDAV", async () => {
		const path = `/caldav/calendars/${accountId}/default/meeting.ics`;
		const auth = `Basic ${Buffer.from(`calendar@example.org:${password}`).toString("base64")}`;
		const request = (method: string, url: string, body?: string) =>
			app.handle(
				new Request(`https://mail.example.org${url}`, {
					method,
					headers: { Authorization: auth, ...(body ? { "Content-Type": "text/calendar" } : {}) },
					...(body !== undefined ? { body } : {}),
				}),
			);
		expect((await request("PROPFIND", "/caldav/")).status).toBe(207);
		expect((await app.handle(new Request(`https://mail.example.org${path}`, { method: "GET" }))).status).toBe(401);
		expect((await app.handle(new Request(`http://mail.example.org${path}`, { method: "GET", headers: { Authorization: auth } }))).status).toBe(403);
		const invitation = createCalendarData(sample).replace("VERSION:2.0", "VERSION:2.0\r\nMETHOD:REQUEST");
		expect((await request("PUT", path, invitation)).status).toBe(400);
		expect((await request("PUT", path, createCalendarData(sample))).status).toBe(201);
		const fetched = await request("GET", path);
		expect(fetched.status).toBe(200);
		expect(parseCalendarEvent(await fetched.text())?.summary).toBe(sample.summary);
		const report = await app.handle(
			new Request(`https://mail.example.org/caldav/calendars/${accountId}/default/`, {
				method: "REPORT",
				headers: { Authorization: auth },
				body: '<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav"/>',
			}),
		);
		expect(report.status).toBe(207);
		expect(await report.text()).toContain("SUMMARY:Planning\\, review");
		expect((await request("DELETE", path)).status).toBe(204);
		expect((await request("GET", path)).status).toBe(404);
	});

	test("adds an event from the client API once per UID", async () => {
		const url = `https://mail.example.org/api/v1/calendars/${accountId}/events`;
		const request = () =>
			app.handle(
				new Request(url, {
					method: "POST",
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
					body: JSON.stringify({ ical: createCalendarData(sample) }),
				}),
			);
		expect((await request()).status).toBe(201);
		const second = await request();
		expect(second.status).toBe(200);
		expect((await second.json()).alreadyAdded).toBe(true);
		const saved = (await calendars.events(accountId, accountId))[0]!;
		expect(saved).toBeDefined();
		const listed = await app.handle(
			new Request("https://mail.example.org/api/v1/calendars/events?from=2027-01-01&to=2027-02-01", { headers: { Authorization: `Bearer ${token}` } }),
		);
		expect((await listed.json()).events[0]).not.toHaveProperty("ical");
		const details = await app.handle(
			new Request(`https://mail.example.org/api/v1/calendars/${accountId}/events/${saved.resourceName}`, { headers: { Authorization: `Bearer ${token}` } }),
		);
		expect((await details.json()).event.ical).toContain("BEGIN:VEVENT");
	});

	test("finds an event of the mailbox by its event id", async () => {
		const find = (uid: string, authorization = `Bearer ${token}`) =>
			app.handle(new Request(`https://mail.example.org/api/v1/calendars/event?uid=${encodeURIComponent(uid)}`, { headers: { Authorization: authorization } }));
		expect(await (await find(sample.uid)).json()).toEqual({ event: null });
		await calendars.put(accountId, accountId, "found.ics", createCalendarData(sample));
		const found = await (await find(sample.uid)).json();
		expect(found.event).toMatchObject({ calendarId: accountId, resourceName: "found.ics" });
		expect(Object.keys(found.event).sort()).toEqual(["calendarId", "ical", "resourceName"]);
		expect(found.event.ical).toContain(`UID:${sample.uid}`);
		expect((await find("")).status).toBe(400);
		expect((await find("x".repeat(256))).status).toBe(400);
		expect((await find(sample.uid, "Bearer wrong")).status).toBe(401);
	});

	test("lists every occurrence of a repeating event in the range", async () => {
		const series = createCalendarData(sample, { rule: "FREQ=WEEKLY;COUNT=4", timeZone: "Europe/Ljubljana" });
		await calendars.ensureHosted(accountId);
		await calendars.put(accountId, accountId, "series.ics", series);
		const list = (query: string) =>
			app.handle(new Request(`https://mail.example.org/api/v1/calendars/events${query}`, { headers: { Cookie: `rabbitmail_session=${token}` } }));
		const { events } = (await (await list("?from=2027-01-18&to=2027-01-28")).json()) as { events: Array<Record<string, unknown>> };
		expect(events.map((event) => event.start)).toEqual(["2027-01-19T10:00:00.000Z", "2027-01-26T10:00:00.000Z"]);
		expect(events[0]).toMatchObject({ recurring: true, recurrenceId: "2027-01-19T10:00:00.000Z", resourceName: "series.ics" });
		expect((await list("")).status).toBe(400);
		expect((await list("?from=2020-01-01&to=2030-01-01")).status).toBe(400);
	});

	test("finds repeating events by time range and accepts events with alarms", async () => {
		const auth = `Basic ${Buffer.from(`calendar@example.org:${password}`).toString("base64")}`;
		const send = (method: string, path: string, body?: string) =>
			app.handle(new Request(`https://mail.example.org${path}`, { method, headers: { Authorization: auth }, ...(body && { body }) }));
		const collection = `/caldav/calendars/${accountId}/default/`;
		const alarm = createCalendarData(sample, { rule: "FREQ=WEEKLY;COUNT=2", timeZone: "Europe/Ljubljana" }).replace(
			"END:VEVENT",
			"BEGIN:VALARM\r\nUID:alarm-1\r\nTRIGGER:-PT15M\r\nACTION:DISPLAY\r\nEND:VALARM\r\nEND:VEVENT",
		);
		expect((await send("PUT", `${collection}alarm.ics`, alarm)).status).toBe(201);
		const report = async (range: string) =>
			(await send("REPORT", collection, `<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:time-range ${range}/></c:calendar-query>`)).text();
		expect(await report('start="20270118T000000Z" end="20270120T000000Z"')).toContain("alarm.ics");
		expect(await report('start="20270201T000000Z" end="20270301T000000Z"')).not.toContain("alarm.ics");
		expect(await report('start="20270118T000000Z"')).toContain("alarm.ics");
	});

	test("redirects discovery without changing the scheme or host", async () => {
		for (const path of ["/.well-known/caldav", "/caldav"]) {
			const response = await app.handle(new Request(`http://mail.example.org${path}`));
			expect(response.status).toBe(301);
			expect(response.headers.get("Location")).toBe("/caldav/");
		}
	});

	test("skips events it cannot read and keeps the last sync time after a failure", async () => {
		const source = await calendars.addExternal(accountId, "Work", "https://calendar.example.org/work/", "user", "secret");
		const entry = (name: string, ical: string) => ({ href: `/work/${name}.ics`, ical, etag: `"${name}"` });
		const entries = [entry("good", createCalendarData(sample)), entry("bad", "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VEVENT\r\nEND:VCALENDAR")];
		expect(await calendars.replaceExternal(accountId, source.id, entries)).toEqual({ count: 1, skipped: 1 });
		const before = (await calendars.events(accountId, source.id))[0]!;
		await Bun.sleep(5);
		await calendars.replaceExternal(accountId, source.id, entries);
		expect((await calendars.events(accountId, source.id))[0]?.updatedAt).toBe(before.updatedAt);
		await calendars.syncStatus(accountId, source.id, null);
		const synced = (await calendars.get(accountId, source.id))!.lastSyncedAt;
		await calendars.syncStatus(accountId, source.id, "Calendar server timed out");
		expect(await calendars.get(accountId, source.id)).toMatchObject({ lastSyncedAt: synced, syncError: "Calendar server timed out" });
		expect(await calendars.due(new Date(Date.now() - 60_000))).toEqual([]);
		expect(await calendars.due(new Date(Date.now() + 60_000))).toEqual([{ accountId, calendarId: source.id }]);
	});

	test("stores external credentials encrypted and reconciles remote events", async () => {
		const source = await calendars.addExternal(accountId, "Work", "https://calendar.example.org/user/events/", "calendar@example.org", "private app password");
		const credentials = await calendars.credentials(accountId, source.id);
		expect(credentials).toEqual({ url: "https://calendar.example.org/user/events/", username: "calendar@example.org", password: "private app password" });
		await calendars.replaceExternal(accountId, source.id, [{ href: "/user/events/one.ics", ical: createCalendarData(sample), etag: '"remote-1"' }]);
		expect((await calendars.events(accountId, source.id))[0]).toMatchObject({ summary: sample.summary, remoteEtag: '"remote-1"' });
		await calendars.replaceExternal(accountId, source.id, []);
		expect(await calendars.events(accountId, source.id)).toEqual([]);
	});
});
