import type { Context, Web } from "@rabbit-company/web";
import { calendarObjectData, calendarOccurrences, parseCalendarEvent } from "@rabbitmail/protocol";
import type { CalendarRepository } from "../database/calendar-repository.ts";
import { calDavRequest, readExternalCalendar, validCalDavUrl } from "../services/caldav-client.ts";
import { currentAccount, exactRecord, jsonRequest, originAllowed, requestBody, type AuthRouteConfig, type AuthServices } from "./auth.ts";

export interface CalendarServices {
	calendars: CalendarRepository;
}

const noStore = { "Cache-Control": "no-store" };
const DAY = 86_400_000;

export async function syncExternalCalendar(calendars: CalendarRepository, accountId: string, calendarId: string): Promise<{ count: number; skipped: number }> {
	const connection = await calendars.credentials(accountId, calendarId);
	if (!connection) throw new Error("Calendar connection was not found");
	try {
		const entries = await readExternalCalendar(connection);
		const result = await calendars.replaceExternal(accountId, calendarId, entries);
		await calendars.syncStatus(accountId, calendarId, null);
		return result;
	} catch (error) {
		await calendars.syncStatus(accountId, calendarId, error instanceof Error ? error.message.slice(0, 300) : "Calendar sync failed");
		throw error;
	}
}

export function registerCalendarRoutes(app: Web, config: AuthRouteConfig, services: AuthServices & CalendarServices): void {
	const account = async (context: Context, mutation = false) => {
		if (mutation && !originAllowed(context, config)) return { response: context.json({ error: "Origin is not allowed" }, 403) };
		const owner = await currentAccount(context, services);
		return owner ? { owner } : { response: context.json({ error: "Authentication required" }, 401) };
	};

	app.get("/api/v1/calendars", async (context) => {
		const { owner, response } = await account(context);
		return response ?? context.json({ calendars: await services.calendars.list(owner.id) }, 200, noStore);
	});

	app.post("/api/v1/calendars", async (context) => {
		const { owner, response } = await account(context, true);
		if (response) return response;
		if (!jsonRequest(context)) return context.json({ error: "Content-Type must be application/json" }, 415);
		const body = exactRecord(await requestBody(context), ["name", "url", "username", "password"]);
		if (!body || typeof body.name !== "string" || typeof body.url !== "string" || typeof body.username !== "string" || typeof body.password !== "string") {
			return context.json({ error: "Calendar connection is invalid" }, 400);
		}
		const name = body.name.trim();
		const username = body.username.trim();
		if (!name || name.length > 100 || !username || username.length > 320 || !body.password || body.password.length > 4096) {
			return context.json({ error: "Calendar name or credentials are invalid" }, 400);
		}
		let url: URL;
		let entries: Awaited<ReturnType<typeof readExternalCalendar>>;
		try {
			url = validCalDavUrl(body.url);
			if (!url.pathname.endsWith("/")) url.pathname += "/";
			entries = await readExternalCalendar({ url: url.href, username, password: body.password });
		} catch (error) {
			return context.json({ error: error instanceof Error ? error.message : "Calendar could not be reached" }, 422);
		}
		const calendar = await services.calendars.addExternal(owner.id, name, url.href, username, body.password);
		try {
			await services.calendars.replaceExternal(owner.id, calendar.id, entries);
			await services.calendars.syncStatus(owner.id, calendar.id, null);
		} catch (error) {
			await services.calendars.remove(owner.id, calendar.id);
			return context.json({ error: error instanceof Error ? error.message : "Calendar could not be read" }, 422);
		}
		return context.json({ calendar }, 201, noStore);
	});

	app.delete("/api/v1/calendars/:id", async (context) => {
		const { owner, response } = await account(context, true);
		if (response) return response;
		return (await services.calendars.remove(owner.id, context.params.id ?? ""))
			? new Response(null, { status: 204 })
			: context.json({ error: "Calendar not found" }, 404);
	});

	app.post("/api/v1/calendars/:id/sync", async (context) => {
		const { owner, response } = await account(context, true);
		if (response) return response;
		try {
			return context.json(await syncExternalCalendar(services.calendars, owner.id, context.params.id ?? ""), 200, noStore);
		} catch (error) {
			return context.json({ error: error instanceof Error ? error.message : "Calendar sync failed" }, 502);
		}
	});

	app.get("/api/v1/calendars/events", async (context) => {
		const { owner, response } = await account(context);
		if (response) return response;
		await services.calendars.ensureHosted(owner.id);
		const query = new URL(context.req.url).searchParams;
		const from = query.get("from") ?? "";
		const to = query.get("to") ?? "";
		if (!/^\d{4}-\d{2}-\d{2}$/u.test(from) || !/^\d{4}-\d{2}-\d{2}$/u.test(to) || to <= from) return context.json({ error: "Date range is invalid" }, 400);
		const first = Date.parse(from) - DAY;
		const last = Date.parse(to) + DAY;
		if (!Number.isFinite(first) || !Number.isFinite(last) || last - first > 500 * DAY) return context.json({ error: "Date range is invalid" }, 400);
		const stored = await services.calendars.eventsInRange(owner.id, new Date(first).toISOString().slice(0, 10), new Date(last).toISOString().slice(0, 10));
		const events = stored
			.flatMap(({ id, calendarId, resourceName, ical, etag, updatedAt }) =>
				calendarOccurrences(ical, first, last).map((occurrence) => ({ ...occurrence, id, calendarId, resourceName, etag, updatedAt })),
			)
			.sort((left, right) => left.start.localeCompare(right.start))
			.slice(0, 5000);
		return context.json({ events }, 200, noStore);
	});

	app.get("/api/v1/calendars/event", async (context) => {
		const { owner, response } = await account(context);
		if (response) return response;
		const uid = new URL(context.req.url).searchParams.get("uid") ?? "";
		if (!uid || uid.length > 255) return context.json({ error: "Event id is invalid" }, 400);
		await services.calendars.ensureHosted(owner.id);
		const event = await services.calendars.hostedByUid(owner.id, uid);
		return context.json({ event: event ? { calendarId: event.calendarId, resourceName: event.resourceName, ical: event.ical } : null }, 200, noStore);
	});

	app.get("/api/v1/calendars/:id/events/:name", async (context) => {
		const { owner, response } = await account(context);
		if (response) return response;
		const event = await services.calendars.event(owner.id, context.params.id ?? "", context.params.name ?? "");
		return event ? context.json({ event }, 200, noStore) : context.json({ error: "Event not found" }, 404);
	});

	app.post("/api/v1/calendars/:id/events", async (context) => {
		const { owner, response } = await account(context, true);
		if (response) return response;
		if (!jsonRequest(context)) return context.json({ error: "Content-Type must be application/json" }, 415);
		const body = exactRecord(await requestBody(context), ["ical"]);
		const ical = body?.ical;
		const parsed = typeof ical === "string" ? parseCalendarEvent(ical) : null;
		if (!parsed) return context.json({ error: "Calendar event is invalid" }, 400);
		const calendarId = context.params.id ?? "";
		if (calendarId === owner.id) await services.calendars.ensureHosted(owner.id);
		const calendar = await services.calendars.get(owner.id, calendarId);
		if (!calendar) return context.json({ error: "Calendar not found" }, 404);
		const duplicate = await services.calendars.byUid(owner.id, calendarId, parsed.uid);
		if (duplicate) return context.json({ event: duplicate, alreadyAdded: true }, 200, noStore);
		const resourceName = `${crypto.randomUUID()}.ics`;
		const storedData = calendarObjectData(ical as string);
		let remoteHref: string | null = null;
		let remoteEtag: string | null = null;
		if (calendar.kind === "external") {
			const connection = await services.calendars.credentials(owner.id, calendarId);
			if (!connection) return context.json({ error: "Calendar connection was not found" }, 404);
			remoteHref = new URL(resourceName, connection.url).href;
			try {
				const result = await calDavRequest(connection, "PUT", remoteHref, storedData, { "If-None-Match": "*" });
				if (result.status !== 201 && result.status !== 204) throw new Error(`Calendar server returned ${result.status}`);
				remoteEtag = result.etag;
			} catch (error) {
				return context.json({ error: error instanceof Error ? error.message : "Calendar event was not saved" }, 502);
			}
		}
		try {
			const event = await services.calendars.put(owner.id, calendarId, resourceName, storedData, remoteHref, remoteEtag);
			return context.json({ event }, 201, noStore);
		} catch (error) {
			return context.json({ error: error instanceof Error ? error.message : "Calendar event is invalid" }, 400);
		}
	});

	app.put("/api/v1/calendars/:id/events/:name", async (context) => {
		const { owner, response } = await account(context, true);
		if (response) return response;
		if (!jsonRequest(context)) return context.json({ error: "Content-Type must be application/json" }, 415);
		const body = exactRecord(await requestBody(context), ["ical"]);
		const ical = body?.ical;
		const parsed = typeof ical === "string" ? parseCalendarEvent(ical) : null;
		if (!parsed) return context.json({ error: "Calendar event is invalid" }, 400);
		const calendarId = context.params.id ?? "";
		const name = context.params.name ?? "";
		const current = await services.calendars.event(owner.id, calendarId, name);
		if (!current) return context.json({ error: "Event not found" }, 404);
		if (parsed.uid !== current.uid) return context.json({ error: "Event UID cannot change" }, 400);
		const storedData = calendarObjectData(ical as string);
		if (current.remoteHref) {
			const connection = await services.calendars.credentials(owner.id, calendarId);
			if (!connection) return context.json({ error: "Calendar connection was not found" }, 404);
			try {
				const result = await calDavRequest(connection, "PUT", current.remoteHref, storedData, current.remoteEtag ? { "If-Match": current.remoteEtag } : {});
				if (![200, 201, 204].includes(result.status)) throw new Error(`Calendar server returned ${result.status}`);
				current.remoteEtag = result.etag;
			} catch (error) {
				return context.json({ error: error instanceof Error ? error.message : "Event was not saved" }, 502);
			}
		}
		const event = await services.calendars.put(owner.id, calendarId, name, storedData, current.remoteHref, current.remoteEtag);
		return context.json({ event }, 200, noStore);
	});

	app.delete("/api/v1/calendars/:id/events/:name", async (context) => {
		const { owner, response } = await account(context, true);
		if (response) return response;
		const calendarId = context.params.id ?? "";
		const name = context.params.name ?? "";
		const event = await services.calendars.event(owner.id, calendarId, name);
		if (!event) return context.json({ error: "Event not found" }, 404);
		if (event.remoteHref) {
			const connection = await services.calendars.credentials(owner.id, calendarId);
			if (!connection) return context.json({ error: "Calendar connection was not found" }, 404);
			try {
				const result = await calDavRequest(connection, "DELETE", event.remoteHref, "", event.remoteEtag ? { "If-Match": event.remoteEtag } : {});
				if (![200, 202, 204, 404].includes(result.status)) throw new Error(`Calendar server returned ${result.status}`);
			} catch (error) {
				return context.json({ error: error instanceof Error ? error.message : "Event was not deleted" }, 502);
			}
		}
		await services.calendars.deleteEvent(owner.id, calendarId, name);
		return new Response(null, { status: 204 });
	});
}
