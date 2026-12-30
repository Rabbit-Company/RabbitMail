import { parseCalendarEvent, type CalendarEvent } from "@rabbitmail/protocol";
import type { Email } from "postal-mime";

export interface CalendarInvite {
	event: CalendarEvent;
	ical: string;
	method: "request" | "reply" | "cancel" | "";
}

function invite(ical: string): CalendarInvite | undefined {
	const event = parseCalendarEvent(ical);
	if (!event) return undefined;
	const named = /(?:^|\r?\n)METHOD:(REQUEST|REPLY|CANCEL)[ \t]*(?:\r?\n|$)/iu.exec(ical)?.[1]?.toLowerCase() as CalendarInvite["method"] | undefined;
	return { event, ical, method: named ?? (event.status === "CANCELLED" ? "cancel" : "") };
}

export function calendarInvitation(email: Email): CalendarInvite | undefined {
	for (const attachment of email.attachments) {
		if (attachment.mimeType !== "text/calendar" && !/\.ics$/iu.test(attachment.filename ?? "")) continue;
		const content = attachment.content;
		const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content instanceof ArrayBuffer ? new Uint8Array(content) : content;
		if (bytes.byteLength > 1024 * 1024) continue;
		const found = invite(typeof content === "string" ? content : new TextDecoder().decode(bytes));
		if (found) return found;
	}
	const body = email.text ?? "";
	return body.includes("BEGIN:VCALENDAR") && body.length <= 1024 * 1024 ? invite(body) : undefined;
}
