import { expect, test } from "bun:test";
import { createCalendarData } from "@rabbitmail/protocol";
import PostalMime from "postal-mime";
import { calendarInvitation } from "../src/calendar-invitation.ts";

test("offers a calendar event from an invitation attachment", async () => {
	const ical = createCalendarData({
		uid: "invite@example.org",
		summary: "Team planning",
		start: "2027-03-10T09:00:00.000Z",
		end: "2027-03-10T10:00:00.000Z",
		allDay: false,
		location: "Meeting room",
		description: "Bring notes",
		status: "CONFIRMED",
		organizer: "",
	});
	const raw = `From: organizer@example.org\r\nTo: attendee@example.org\r\nSubject: Invitation\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="invite"\r\n\r\n--invite\r\nContent-Type: text/plain\r\n\r\nPlease join.\r\n--invite\r\nContent-Type: text/calendar; method=REQUEST; charset=UTF-8\r\nContent-Disposition: attachment; filename="meeting.ics"\r\n\r\n${ical}--invite--\r\n`;
	const email = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
	expect(calendarInvitation(email)?.event).toMatchObject({ uid: "invite@example.org", summary: "Team planning", location: "Meeting room" });
});
