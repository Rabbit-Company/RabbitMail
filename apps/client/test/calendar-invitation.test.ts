import { expect, test } from "bun:test";
import { answerCalendarInvitation, createCalendarData, planCalendarChange } from "@rabbitmail/protocol";
import PostalMime from "postal-mime";
import { calendarInvitation } from "../src/calendar-invitation.ts";
import { composeMime } from "../src/mime-compose.ts";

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

test("tells an invitation, an answer and a cancellation apart", async () => {
	const ana = { addresses: ["ana@example.org"], primary: "ana@example.org", name: "Ana" };
	const bor = { addresses: ["bor@example.org"], primary: "bor@example.org", name: "Bor" };
	const base = createCalendarData({
		uid: "kinds@example.org",
		summary: "Review",
		start: "2027-03-10T09:00:00.000Z",
		end: "2027-03-10T10:00:00.000Z",
		allDay: false,
		location: "",
		description: "",
		status: "CONFIRMED",
		organizer: "",
	});
	const now = Date.parse("2027-01-01T00:00:00Z");
	const plan = planCalendarChange(null, base, ana, [{ email: "bor@example.org", name: "" }], now);
	const reply = answerCalendarInvitation(null, plan.messages[0]!.ical, bor, "declined")!.messages[0]!;
	const cancel = planCalendarChange(plan.ical, null, ana, null, now).messages[0]!;
	const kinds: string[] = [];

	for (const message of [plan.messages[0]!, reply, cancel]) {
		const composed = composeMime({
			from: { name: "", address: message.from },
			to: message.to,
			subject: message.subject,
			text: message.text,
			calendar: { method: message.method, content: message.ical },
		});
		const invite = calendarInvitation(await PostalMime.parse(composed.raw, { attachmentEncoding: "arraybuffer" }));
		expect(invite?.event).toMatchObject({ uid: "kinds@example.org", summary: "Review" });
		expect(invite?.ical.replace(/\r\n/gu, "\n").trim()).toBe(message.ical.replace(/\r\n/gu, "\n").trim());
		kinds.push(invite?.method ?? "none");
	}

	expect(kinds).toEqual(["request", "reply", "cancel"]);
});
