import { calendarOccurrences, calendarRepeats } from "@rabbitmail/protocol";
import type { AppPasswordRepository } from "../database/app-password-repository.ts";
import type { CalendarRepository, StoredCalendarEvent } from "../database/calendar-repository.ts";

const XML = "application/xml; charset=utf-8";
const DAV = "1, 3, calendar-access";

export function xml(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");
}

function response(body: string, status = 207, headers: Record<string, string> = {}): Response {
	return new Response(body, { status, headers: { "Content-Type": XML, DAV, "Cache-Control": "no-store", ...headers } });
}

function redirect(path: string): Response {
	return new Response(null, { status: 301, headers: { Location: path } });
}

function href(value: string): string {
	return `<d:href>${xml(value)}</d:href>`;
}

function prop(path: string, properties: string): string {
	return `<d:response>${href(path)}<d:propstat><d:prop>${properties}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

function multistatus(items: string[]): Response {
	return response(
		`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">${items.join("")}</d:multistatus>`,
	);
}

function eventProps(event: StoredCalendarEvent, includeData: boolean): string {
	return `<d:getetag>${xml(event.etag)}</d:getetag><d:getcontenttype>text/calendar; charset=utf-8</d:getcontenttype>${includeData ? `<c:calendar-data>${xml(event.ical)}</c:calendar-data>` : ""}`;
}

export function basicCredentials(request: Request): { username: string; password: string } | null {
	const match = /^Basic\s+([A-Za-z0-9+/=]+)$/iu.exec(request.headers.get("authorization") ?? "");
	if (!match) return null;
	try {
		const value = Buffer.from(match[1]!, "base64").toString("utf8");
		const separator = value.indexOf(":");
		return separator > 0 ? { username: value.slice(0, separator), password: value.slice(separator + 1) } : null;
	} catch {
		return null;
	}
}

export async function readLimited(request: Request, limit: number): Promise<string | null> {
	if (Number(request.headers.get("content-length")) > limit) return null;
	const reader = request.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	return new TextDecoder().decode(Buffer.concat(chunks, size));
}

function collectionPaths(accountId: string): { principal: string; home: string; calendar: string } {
	const encoded = encodeURIComponent(accountId);
	return {
		principal: `/caldav/principals/${encoded}/`,
		home: `/caldav/calendars/${encoded}/`,
		calendar: `/caldav/calendars/${encoded}/default/`,
	};
}

export async function handleCalDav(
	request: Request,
	calendars: CalendarRepository,
	appPasswords: Pick<AppPasswordRepository, "authenticate">,
	secureDeployment = false,
): Promise<Response | null> {
	const url = new URL(request.url);
	if (url.pathname === "/.well-known/caldav" || url.pathname === "/caldav") {
		return redirect("/caldav/");
	}
	if (!url.pathname.startsWith("/caldav/")) return null;
	if (url.protocol !== "https:" && !secureDeployment) return new Response("CalDAV requires HTTPS", { status: 403 });
	const method = request.method.toUpperCase();
	if (method === "OPTIONS") {
		return new Response(null, { status: 204, headers: { DAV, Allow: "OPTIONS, PROPFIND, REPORT, GET, HEAD, PUT, DELETE" } });
	}
	const credentials = basicCredentials(request);
	const identity = credentials && (await appPasswords.authenticate(credentials.username, credentials.password));
	if (!identity) {
		return new Response("Authentication required", {
			status: 401,
			headers: { "WWW-Authenticate": 'Basic realm="RabbitMail Calendar"', "Cache-Control": "no-store" },
		});
	}
	const hosted = await calendars.hosted(identity.accountId);
	const fixed = collectionPaths(identity.accountId);
	const segment = url.pathname.startsWith(fixed.home) ? (url.pathname.slice(fixed.home.length).split("/")[0] ?? "") : "";
	const chosen = hosted.find((calendar) => calendar.id !== identity.accountId && calendar.id === segment);
	const calendarId = chosen?.id ?? identity.accountId;
	const pathOf = (id: string) => (id === identity.accountId ? fixed.calendar : `${fixed.home}${encodeURIComponent(id)}/`);
	const paths = { ...fixed, calendar: pathOf(calendarId) };
	if ([paths.principal, paths.home, paths.calendar].some((path) => url.pathname === path.slice(0, -1))) {
		return redirect(`${url.pathname}/`);
	}
	const root = url.pathname === "/caldav/";
	const principalCollection = url.pathname === "/caldav/principals/";
	const principal = url.pathname === paths.principal;
	const home = url.pathname === paths.home;
	const collection = url.pathname === paths.calendar;
	const resource = url.pathname.startsWith(paths.calendar) ? url.pathname.slice(paths.calendar.length) : "";
	if (
		!root &&
		!principalCollection &&
		!principal &&
		!home &&
		!collection &&
		(!resource || resource.includes("/") || !/^[A-Za-z0-9._-]{1,250}\.ics$/u.test(resource))
	) {
		return new Response("Not found", { status: 404 });
	}
	const principalProps = `<d:resourcetype><d:principal/></d:resourcetype><d:displayname>${xml(identity.email)}</d:displayname><d:principal-URL>${href(paths.principal)}</d:principal-URL><c:calendar-home-set>${href(paths.home)}</c:calendar-home-set><d:current-user-principal>${href(paths.principal)}</d:current-user-principal>`;
	const homeProps = `<d:resourcetype><d:collection/></d:resourcetype><d:current-user-principal>${href(paths.principal)}</d:current-user-principal><d:principal-collection-set>${href("/caldav/principals/")}</d:principal-collection-set>`;
	if (method === "PROPFIND") {
		const described = async (id: string, name: string) => {
			const listed = await calendars.events(identity.accountId, id);
			const tag = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(listed.map((event) => event.etag).join("|")))).toString("hex");
			return { listed, props: calendarProperties(name, tag) };
		};
		const calendarProperties = (name: string, calendarTag: string) =>
			`<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>${xml(name)}</d:displayname><d:current-user-privilege-set><d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege><d:privilege><d:write-content/></d:privilege><d:privilege><d:bind/></d:privilege><d:privilege><d:unbind/></d:privilege></d:current-user-privilege-set><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set><d:supported-report-set><d:supported-report><d:report><c:calendar-query/></d:report></d:supported-report><d:supported-report><d:report><c:calendar-multiget/></d:report></d:supported-report></d:supported-report-set><d:current-user-principal>${href(paths.principal)}</d:current-user-principal><cs:getctag>${calendarTag}</cs:getctag>`;
		const depth = request.headers.get("depth") === "0" ? 0 : 1;
		if (root) return multistatus([prop("/caldav/", homeProps), ...(depth ? [prop("/caldav/principals/", homeProps), prop(paths.home, homeProps)] : [])]);
		if (principalCollection) return multistatus([prop("/caldav/principals/", homeProps), ...(depth ? [prop(paths.principal, principalProps)] : [])]);
		if (principal) return multistatus([prop(paths.principal, principalProps)]);
		if (home) {
			const items = [prop(paths.home, homeProps)];
			for (const calendar of depth ? hosted : []) items.push(prop(pathOf(calendar.id), (await described(calendar.id, calendar.name)).props));
			return multistatus(items);
		}
		if (collection) {
			const { listed: events, props: calendarProps } = await described(calendarId, hosted.find((calendar) => calendar.id === calendarId)?.name ?? "Calendar");
			const items = [prop(paths.calendar, calendarProps)];
			if (depth) {
				for (const event of events) {
					items.push(prop(`${paths.calendar}${encodeURIComponent(event.resourceName)}`, eventProps(event, false)));
				}
			}
			return multistatus(items);
		}
		const event = await calendars.event(identity.accountId, calendarId, resource);
		return event ? multistatus([prop(url.pathname, eventProps(event, false))]) : new Response("Not found", { status: 404 });
	}
	if (method === "REPORT" && collection) {
		const body = await readLimited(request, 64_000);
		if (body === null) return new Response("Report is too large", { status: 413 });
		const isMultiget = /<(?:[\w-]+:)?calendar-multiget\b/iu.test(body);
		const isQuery = /<(?:[\w-]+:)?calendar-query\b/iu.test(body);
		if (!isMultiget && !isQuery) return new Response("Unsupported report", { status: 400 });
		const requested = isMultiget
			? [...body.matchAll(/<(?:[\w-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?href>/giu)].map((match) => match[1]?.replace(/&amp;/gu, "&") ?? "")
			: [];
		const timeRange = /<(?:[\w-]+:)?time-range\b([^>]*)>/iu.exec(body)?.[1] ?? "";
		const startValue = /\bstart="(\d{8}T\d{6}Z)"/iu.exec(timeRange)?.[1];
		const endValue = /\bend="(\d{8}T\d{6}Z)"/iu.exec(timeRange)?.[1];
		const rangeStart = startValue ? Date.parse(startValue.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u, "$1-$2-$3T$4:$5:$6Z")) : null;
		const rangeEnd = endValue ? Date.parse(endValue.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u, "$1-$2-$3T$4:$5:$6Z")) : null;
		const events = await calendars.events(identity.accountId, calendarId);
		const items = isMultiget
			? requested.map((item) => {
					let path: string;
					try {
						path = new URL(item, url).pathname;
					} catch {
						path = "";
					}
					const event = events.find(
						(candidate) => path === `${paths.calendar}${encodeURIComponent(candidate.resourceName)}` || path === `${paths.calendar}${candidate.resourceName}`,
					);
					return event
						? prop(`${paths.calendar}${encodeURIComponent(event.resourceName)}`, eventProps(event, true))
						: `<d:response>${href(item)}<d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
				})
			: events
					.filter(
						(event) =>
							(rangeStart === null && rangeEnd === null) ||
							(rangeStart !== null && rangeEnd !== null
								? calendarOccurrences(event.ical, rangeStart, rangeEnd).length > 0
								: calendarRepeats(event.ical) ||
									((rangeEnd === null || Date.parse(event.start) < rangeEnd) && (rangeStart === null || Date.parse(event.end) > rangeStart))),
					)
					.map((event) => prop(`${paths.calendar}${encodeURIComponent(event.resourceName)}`, eventProps(event, true)));
		return multistatus(items);
	}
	if (resource && (method === "GET" || method === "HEAD")) {
		const event = await calendars.event(identity.accountId, calendarId, resource);
		return event
			? new Response(method === "HEAD" ? null : event.ical, {
					status: 200,
					headers: { "Content-Type": "text/calendar; charset=utf-8", ETag: event.etag, "Cache-Control": "no-store" },
				})
			: new Response("Not found", { status: 404 });
	}
	if (resource && method === "PUT") {
		const existing = await calendars.event(identity.accountId, calendarId, resource);
		if (request.headers.get("if-none-match") === "*" && existing) return new Response("Already exists", { status: 412 });
		if (request.headers.has("if-match") && request.headers.get("if-match") !== existing?.etag) return new Response("Event was changed", { status: 412 });
		const body = await readLimited(request, 1024 * 1024);
		if (body === null) return new Response("Event is too large", { status: 413 });
		if (/(?:^|\r?\n)METHOD(?:;[^:]*)?:/imu.test(body)) return new Response("Calendar object must not contain METHOD", { status: 400 });
		try {
			const saved = await calendars.put(identity.accountId, calendarId, resource, body);
			return new Response(null, { status: existing ? 204 : 201, headers: { ETag: saved.etag, Location: `${paths.calendar}${encodeURIComponent(resource)}` } });
		} catch (error) {
			return new Response(error instanceof Error ? error.message : "Invalid event", { status: 400 });
		}
	}
	if (resource && method === "DELETE") {
		const existing = await calendars.event(identity.accountId, calendarId, resource);
		if (!existing) return new Response("Not found", { status: 404 });
		if (request.headers.has("if-match") && request.headers.get("if-match") !== existing.etag) return new Response("Event was changed", { status: 412 });
		await calendars.deleteEvent(identity.accountId, calendarId, resource);
		return new Response(null, { status: 204 });
	}
	return new Response("Method not allowed", { status: 405 });
}
