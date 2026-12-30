import { icalendarToJsEvents } from "@rabbitmail/protocol";
import { inlineMedia, mediaHash } from "./contact-blobs.ts";
import { isObject, type JmapCall, type Json } from "./types.ts";

const CALENDAR_BLOB = /^V([0-9a-f-]{36})([A-Za-z0-9_-]{22})$/u;

export function calendarBlobId(eventId: string, bytes: Uint8Array): string {
	return `V${eventId}${mediaHash(bytes)}`;
}

export async function readCalendarBlob(call: JmapCall, blobId: string): Promise<{ bytes: Uint8Array; type: string } | null> {
	const match = CALENDAR_BLOB.exec(blobId);
	const [stored] = match && call.services.calendars ? await call.services.calendars.hostedEventsById(call.accountId, [match[1]!]) : [];
	const event = stored ? icalendarToJsEvents(stored.ical)?.events[0] : undefined;

	for (const link of Object.values(event && isObject(event.links as Json) ? (event.links as Record<string, Json>) : {})) {
		const inline = isObject(link) ? inlineMedia(link.href) : null;

		if (inline && mediaHash(inline.bytes) === match![2]) {
			return inline;
		}
	}

	return null;
}
