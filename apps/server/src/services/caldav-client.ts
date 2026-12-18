import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { resolveAllowedMailHost } from "@rabbitmail/smtp";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface CalDavConnection {
	url: string;
	username: string;
	password: string;
}

export function validCalDavUrl(value: string): URL {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new TypeError("Enter a valid calendar URL");
	}
	if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.hash) {
		throw new TypeError("Calendar URL must use public HTTPS");
	}
	return url;
}

export function decodeXmlText(value: string): string {
	return value.replace(/&#(x[0-9a-f]+|\d+);|&(amp|lt|gt|quot|apos);/giu, (match, number: string | undefined, named: string | undefined) => {
		if (number) {
			const code = number[0]?.toLowerCase() === "x" ? Number.parseInt(number.slice(1), 16) : Number(number);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
		}
		return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[named?.toLowerCase() as "amp"] ?? match;
	});
}

export function calendarResponses(xml: string): Array<{ href: string; ical: string; etag: string | null }> {
	const entries: Array<{ href: string; ical: string; etag: string | null }> = [];
	const responses = xml.match(/<(?:[\w-]+:)?response\b[^>]*>[\s\S]*?<\/(?:[\w-]+:)?response>/giu) ?? [];
	for (const response of responses) {
		const href = /<(?:[\w-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?href>/iu.exec(response)?.[1];
		const data = /<(?:[\w-]+:)?calendar-data\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?calendar-data>/iu.exec(response)?.[1];
		const etag = /<(?:[\w-]+:)?getetag\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?getetag>/iu.exec(response)?.[1];
		if (href && data) {
			const calendarData = data.trim();
			const content = calendarData.startsWith("<![CDATA[") ? calendarData.slice(9, -3) : decodeXmlText(calendarData);
			entries.push({ href: decodeXmlText(href).trim(), ical: content.trim(), etag: etag ? decodeXmlText(etag).trim() : null });
		}
	}
	return entries;
}

async function requestWithResolver(
	connection: CalDavConnection,
	method: string,
	resolveHost: (hostname: string) => Promise<{ address: string; servername: string | undefined }>,
	rejectUnauthorized = true,
	path: string | null = null,
	body = "",
	extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: string; etag: string | null }> {
	const base = validCalDavUrl(connection.url);
	const target = path ? new URL(path, base) : base;
	if (target.origin !== base.origin || target.protocol !== "https:" || !target.pathname.startsWith(base.pathname))
		throw new TypeError("Calendar resource must be in the configured collection");
	const resolved = await resolveHost(target.hostname);
	const authorization = Buffer.from(`${connection.username}:${connection.password}`).toString("base64");
	return new Promise((resolve, reject) => {
		const request = httpsRequest(
			{
				hostname: target.hostname,
				port: Number(target.port || 443),
				path: `${target.pathname}${target.search}`,
				method,
				servername: resolved.servername,
				rejectUnauthorized,
				lookup: (_host, options, callback) => {
					const family = isIP(resolved.address);
					if (options.all) callback(null, [{ address: resolved.address, family }]);
					else callback(null, resolved.address, family);
				},
				headers: {
					Authorization: `Basic ${authorization}`,
					Accept: "application/xml, text/xml, text/calendar",
					...(body ? { "Content-Type": method === "PUT" ? "text/calendar; charset=utf-8" : "application/xml; charset=utf-8" } : {}),
					...(body ? { "Content-Length": Buffer.byteLength(body) } : {}),
					...extraHeaders,
				},
				timeout: 15_000,
			},
			(response) => {
				const chunks: Buffer[] = [];
				let size = 0;
				response.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > MAX_RESPONSE_BYTES) {
						request.destroy(new Error("Calendar response is too large"));
						return;
					}
					chunks.push(chunk);
				});
				response.on("end", () =>
					resolve({ status: response.statusCode ?? 502, body: Buffer.concat(chunks).toString("utf8"), etag: response.headers.etag ?? null }),
				);
			},
		);
		request.on("timeout", () => request.destroy(new Error("Calendar server timed out")));
		request.on("error", reject);
		request.end(body);
	});
}

export function createCalDavRequester(
	resolveHost: (hostname: string) => Promise<{ address: string; servername: string | undefined }>,
	rejectUnauthorized = true,
): (
	connection: CalDavConnection,
	method: string,
	path?: string | null,
	body?: string,
	extraHeaders?: Record<string, string>,
) => Promise<{ status: number; body: string; etag: string | null }> {
	return (connection, method, path = null, body = "", extraHeaders = {}) =>
		requestWithResolver(connection, method, resolveHost, rejectUnauthorized, path, body, extraHeaders);
}

export const calDavRequest = createCalDavRequester((hostname) => resolveAllowedMailHost(hostname, false));

const query = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter>
</c:calendar-query>`;

export async function readExternalCalendar(connection: CalDavConnection): Promise<Array<{ href: string; ical: string; etag: string | null }>> {
	const response = await calDavRequest(connection, "REPORT", null, query, { Depth: "1" });
	if (response.status === 401 || response.status === 403) throw new Error("Calendar server refused the username or password");
	if (response.status !== 207) throw new Error(`Calendar server returned ${response.status}`);
	if (!/<(?:[\w-]+:)?multistatus\b/iu.test(response.body)) throw new Error("Calendar server returned an invalid response");
	const entries = calendarResponses(response.body);
	if (entries.length >= 5000) throw new Error("Calendar has too many events to sync");
	const base = validCalDavUrl(connection.url);
	if (
		entries.some((entry) => {
			const resource = new URL(entry.href, base);
			return resource.origin !== base.origin || !resource.pathname.startsWith(base.pathname);
		})
	)
		throw new Error("Calendar response includes a resource outside the collection");
	return entries;
}
