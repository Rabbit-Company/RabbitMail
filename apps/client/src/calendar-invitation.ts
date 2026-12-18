import { parseCalendarEvent, type CalendarEvent } from "@rabbitmail/protocol";
import type { Email } from "postal-mime";

export function calendarInvitation(email: Email): { event: CalendarEvent; ical: string } | undefined {
	for (const attachment of email.attachments) {
		if (attachment.mimeType !== "text/calendar" && !/\.ics$/iu.test(attachment.filename ?? "")) continue;
		if (attachment.method?.toUpperCase() === "CANCEL") continue;
		const content = attachment.content;
		const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content instanceof ArrayBuffer ? new Uint8Array(content) : content;
		if (bytes.byteLength > 1024 * 1024) continue;
		const ical = typeof content === "string" ? content : new TextDecoder().decode(bytes);
		const event = parseCalendarEvent(ical);
		if (event && event.status !== "CANCELLED" && !/(?:^|\r?\n)METHOD:CANCEL\b/imu.test(ical)) return { event, ical };
	}
	const body = email.text ?? "";
	if (body.includes("BEGIN:VCALENDAR") && body.length <= 1024 * 1024) {
		const event = parseCalendarEvent(body);
		if (event && event.status !== "CANCELLED" && !/(?:^|\r?\n)METHOD:CANCEL\b/imu.test(body)) return { event, ical: body };
	}
	return undefined;
}
