import { describe, expect, test } from "bun:test";
import {
	answerCalendarInvitation,
	applyCalendarCancel,
	applyCalendarReply,
	calendarInvitationView,
	calendarPeople,
	calendarSequence,
	createCalendarData,
	parseCalendarEvent,
	planCalendarChange,
	removeCalendarOccurrence,
	updateCalendarData,
	validGuestAddress,
	type CalendarEvent,
	type CalendarIdentity,
} from "../src/index.ts";

const NOW = Date.parse("2027-01-01T00:00:00Z");
const ana: CalendarIdentity = {
	addresses: ["ana@example.com", "ana.alias@example.com"],
	primary: "ana@example.com",
	name: "Ana",
	timeZone: "Europe/Ljubljana",
};
const bor: CalendarIdentity = { addresses: ["bor@example.org"], primary: "bor@example.org", name: "Bor" };
const event: CalendarEvent = {
	uid: "meeting-1@rabbitmail",
	summary: "Planning",
	start: "2027-03-01T09:00:00.000Z",
	end: "2027-03-01T10:00:00.000Z",
	allDay: false,
	location: "https://meet.example.com/room",
	description: "Bring notes",
	status: "CONFIRMED",
	organizer: "",
};
const guests = [
	{ email: "bor@example.org", name: "Bor" },
	{ email: "cene@example.net", name: "" },
];

function invited(): string {
	return planCalendarChange(null, createCalendarData(event), ana, guests, NOW).ical!;
}

function accepted(ical: string, sent = "2027-01-02T10:00:00Z"): string {
	const answer = answerCalendarInvitation(null, ical, bor, "accepted")!;
	return answer.messages[0]!.ical.replace(/DTSTAMP:\d{8}T\d{6}Z/u, `DTSTAMP:${sent.replace(/[-:]/gu, "")}`);
}

describe("guests of a calendar event", () => {
	test("an event without guests is left as it was and nobody is mailed", () => {
		const ical = createCalendarData(event);
		expect(planCalendarChange(null, ical, ana, [], NOW)).toEqual({ ical, messages: [] });
		expect(planCalendarChange(ical, updateCalendarData(ical, { ...event, summary: "Renamed" }), ana, null, NOW).messages).toEqual([]);
	});

	test("a new event with guests names the organizer and mails one invitation", () => {
		const plan = planCalendarChange(null, createCalendarData(event), ana, guests, NOW);
		expect(plan.messages).toHaveLength(1);
		const [message] = plan.messages;
		expect(message).toMatchObject({ method: "REQUEST", from: "ana@example.com", to: ["bor@example.org", "cene@example.net"], subject: "Invitation: Planning" });
		expect(message!.ical).toContain("METHOD:REQUEST");
		expect(message!.ical).toContain("PARTSTAT=NEEDS-ACTION");
		expect(message!.text).toContain("Planning");
		expect(plan.ical).not.toContain("METHOD");
		expect(parseCalendarEvent(plan.ical!)).toMatchObject({ uid: event.uid, summary: "Planning", location: event.location });
		expect(calendarPeople(plan.ical!)).toEqual({
			organizer: { email: "ana@example.com", name: "Ana" },
			guests: [
				{ email: "bor@example.org", name: "Bor", status: "needs-action" },
				{ email: "cene@example.net", name: "", status: "needs-action" },
			],
		});
	});

	test("the mailbox itself and addresses that cannot be mailed are not added as guests", () => {
		const plan = planCalendarChange(
			null,
			createCalendarData(event),
			ana,
			[{ email: "ANA.alias@example.com", name: "" }, { email: "not an address", name: "" }, guests[0]!],
			NOW,
		);
		expect(calendarPeople(plan.ical!).guests.map((guest) => guest.email)).toEqual(["bor@example.org"]);
		expect(validGuestAddress("a@b.com")).toBe(true);
		expect(validGuestAddress("a@b.com,c@d.com")).toBe(false);
		expect(validGuestAddress("a b@c.com")).toBe(false);
	});

	test("a change of the title mails an update and keeps the answers and the sequence", () => {
		const first = applyCalendarReply(invited(), accepted(invited()), "bor@example.org");
		expect(first?.kind).toBe("applied");
		const stored = (first as { ical: string }).ical;
		const plan = planCalendarChange(stored, updateCalendarData(stored, { ...event, summary: "Planning 2027" }), ana, guests, NOW);
		expect(plan.messages.map((message) => message.subject)).toEqual(["Updated invitation: Planning 2027"]);
		expect(calendarSequence(plan.ical!)).toBe(calendarSequence(stored));
		expect(calendarPeople(plan.ical!).guests[0]).toMatchObject({ email: "bor@example.org", status: "accepted" });
	});

	test("a change of the time raises the sequence and asks every guest again", () => {
		const stored = (applyCalendarReply(invited(), accepted(invited()), "bor@example.org") as { ical: string }).ical;
		const moved = { ...event, start: "2027-03-02T09:00:00.000Z", end: "2027-03-02T10:00:00.000Z" };
		const plan = planCalendarChange(stored, updateCalendarData(stored, moved), ana, guests, NOW);
		expect(plan.messages).toHaveLength(1);
		expect(calendarSequence(plan.ical!)).toBe(calendarSequence(stored) + 1);
		expect(calendarPeople(plan.ical!).guests.map((guest) => guest.status)).toEqual(["needs-action", "needs-action"]);
		expect(plan.messages[0]!.ical).toContain("PARTSTAT=NEEDS-ACTION");
		expect(plan.messages[0]!.ical).not.toContain("PARTSTAT=ACCEPTED:mailto:bor");
	});

	test("an added guest gets an invitation and the others an update", () => {
		const stored = invited();
		const plan = planCalendarChange(stored, updateCalendarData(stored, event), ana, [...guests, { email: "dora@example.com", name: "Dora" }], NOW);
		expect(plan.messages.map((message) => [message.subject, message.to]).sort()).toEqual([
			["Invitation: Planning", ["dora@example.com"]],
			["Updated invitation: Planning", ["bor@example.org", "cene@example.net"]],
		]);
	});

	test("a removed guest is told that the event is cancelled", () => {
		const stored = invited();
		const plan = planCalendarChange(stored, updateCalendarData(stored, event), ana, [guests[0]!], NOW);
		const cancel = plan.messages.find((message) => message.method === "CANCEL");
		expect(cancel).toMatchObject({ to: ["cene@example.net"], subject: "Cancelled: Planning" });
		expect(cancel!.ical).toContain("METHOD:CANCEL");
		expect(calendarPeople(plan.ical!).guests.map((guest) => guest.email)).toEqual(["bor@example.org"]);
		const none = planCalendarChange(stored, updateCalendarData(stored, event), ana, [], NOW);
		expect(none.messages.map((message) => message.method)).toEqual(["CANCEL"]);
		expect(none.ical).not.toContain("ATTENDEE");
		expect(none.ical).not.toContain("ORGANIZER");
		expect(calendarPeople(none.ical!)).toEqual({ organizer: null, guests: [] });
	});

	test("deleting an event cancels it for every guest, unless it is over", () => {
		const stored = invited();
		const plan = planCalendarChange(stored, null, ana, null, NOW);
		expect(plan.ical).toBeNull();
		expect(plan.messages).toHaveLength(1);
		expect(plan.messages[0]).toMatchObject({ method: "CANCEL", to: ["bor@example.org", "cene@example.net"] });
		expect(plan.messages[0]!.ical).toContain("STATUS:CANCELLED");
		expect(planCalendarChange(stored, null, ana, null, Date.parse("2028-01-01T00:00:00Z")).messages).toEqual([]);
	});

	test("deleting one date of a series cancels only that date", () => {
		const series = planCalendarChange(null, createCalendarData(event, { rule: "FREQ=WEEKLY;COUNT=5", timeZone: "Europe/Ljubljana" }), ana, guests, NOW).ical!;
		const plan = planCalendarChange(series, removeCalendarOccurrence(series, "2027-03-08T09:00:00.000Z"), ana, null, NOW);
		expect(plan.messages).toHaveLength(1);
		expect(plan.messages[0]!.method).toBe("CANCEL");
		expect(plan.messages[0]!.ical).toContain("RECURRENCE-ID");
		expect(plan.ical).toContain("EXDATE");
	});

	test("deleting one date keeps the answers for the other dates", () => {
		const series = planCalendarChange(null, createCalendarData(event, { rule: "FREQ=WEEKLY;COUNT=5", timeZone: "Europe/Ljubljana" }), ana, guests, NOW);
		const reply = answerCalendarInvitation(null, series.messages[0]!.ical, bor, "accepted")!.messages[0]!.ical;
		const held = (applyCalendarReply(series.ical!, reply, "bor@example.org") as { ical: string }).ical;
		const plan = planCalendarChange(held, removeCalendarOccurrence(held, "2027-03-08T09:00:00.000Z"), ana, null, NOW);
		expect(plan.messages.map((message) => message.method)).toEqual(["CANCEL"]);
		expect(plan.ical).toContain("SEQUENCE:0");
		expect(calendarPeople(plan.ical!).guests.find((guest) => guest.email === "bor@example.org")?.status).toBe("accepted");
		const mine = answerCalendarInvitation(null, series.messages[0]!.ical, bor, "accepted")!.ical;
		const dropped = applyCalendarCancel(mine, plan.messages[0]!.ical) as { kind: string; ical: string };
		expect(dropped.kind).toBe("update");
		const late = answerCalendarInvitation(dropped.ical, series.messages[0]!.ical, bor, "accepted")!;
		expect(late.messages).toEqual([]);
		expect(late.ical).toContain("EXDATE");
	});

	test("changed details reach a guest who keeps the answer without another mail", () => {
		const first = planCalendarChange(null, createCalendarData(event), ana, guests, NOW);
		const mine = answerCalendarInvitation(null, first.messages[0]!.ical, bor, "accepted")!.ical;
		const renamed = planCalendarChange(first.ical, updateCalendarData(first.ical!, { ...event, summary: "Planning, part two" }), ana, null, NOW + 60_000);
		const update = renamed.messages.find((message) => message.to.includes("bor@example.org"))!.ical;
		const [held, view] = [calendarInvitationView(mine, bor.addresses)!, calendarInvitationView(update, bor.addresses)!];
		expect(view.sequence).toBe(held.sequence);
		expect(view.updated).toBeGreaterThan(held.updated);
		const kept = answerCalendarInvitation(mine, update, bor, "accepted")!;
		expect(kept.messages).toEqual([]);
		expect(kept.ical).toContain("Planning\\, part two");
		expect(calendarInvitationView(kept.ical, bor.addresses)!.mine!.status).toBe("accepted");
	});

	test("an invitation cannot plant reminders or break the subject of the answer", () => {
		const request = planCalendarChange(null, createCalendarData({ ...event, summary: "Line one\nBcc: eve@example.com" }), ana, guests, NOW).messages[0]!.ical;
		const armed = request.replace("END:VEVENT", "BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Now\r\nTRIGGER:-PT5M\r\nEND:VALARM\r\nEND:VEVENT");
		expect(armed).toContain("BEGIN:VALARM");
		const yes = answerCalendarInvitation(null, armed, bor, "accepted")!;
		expect(yes.ical).not.toContain("VALARM");
		expect(yes.messages[0]!.subject).toBe("Accepted: Line one Bcc: eve@example.com");
		const forged = request.replace("ORGANIZER;CN=Ana:mailto:ana@example.com", "ORGANIZER;CN=Ana:mailto:ana@example.com\\, eve@example.com");
		expect(() => answerCalendarInvitation(null, forged, bor, "accepted")).toThrow("organizer");
	});

	test("a guest answers once and the organizer hears about a change of mind", () => {
		const request = planCalendarChange(null, createCalendarData(event), ana, guests, NOW).messages[0]!.ical;
		expect(calendarInvitationView(request, bor.addresses)).toMatchObject({
			method: "request",
			uid: event.uid,
			organizer: { email: "ana@example.com", name: "Ana" },
			mine: { email: "bor@example.org", status: "needs-action" },
		});
		const yes = answerCalendarInvitation(null, request, bor, "accepted")!;
		expect(yes.messages).toHaveLength(1);
		expect(yes.messages[0]).toMatchObject({ method: "REPLY", from: "bor@example.org", to: ["ana@example.com"], subject: "Accepted: Planning" });
		expect(yes.messages[0]!.ical).toContain("METHOD:REPLY");
		expect(yes.messages[0]!.ical).not.toContain("cene@example.net");
		expect(yes.ical).toContain("PARTSTAT=ACCEPTED");
		expect(answerCalendarInvitation(yes.ical, yes.ical, bor, "accepted")!.messages).toEqual([]);
		const no = answerCalendarInvitation(yes.ical, yes.ical, bor, "declined")!;
		expect(no.messages.map((message) => message.subject)).toEqual(["Declined: Planning"]);
		expect(planCalendarChange(yes.ical, null, bor, null, NOW).messages.map((message) => message.subject)).toEqual(["Declined: Planning"]);
		expect(answerCalendarInvitation(null, request, { addresses: ["eva@example.com"], primary: "eva@example.com", name: "Eva" }, "accepted")).toBeNull();
		expect(answerCalendarInvitation(null, request, ana, "accepted")).toBeNull();
	});

	test("an answer is recorded once, and only when it is newer and from the guest", () => {
		const stored = invited();
		const first = applyCalendarReply(stored, accepted(stored, "2027-01-02T10:00:00Z"), "bor@example.org");
		expect(first).toMatchObject({ kind: "applied", guest: { email: "bor@example.org", status: "accepted" } });
		const held = (first as { ical: string }).ical;
		expect(calendarPeople(held).guests[0]!.status).toBe("accepted");
		expect(applyCalendarReply(held, accepted(stored, "2027-01-02T10:00:00Z"), "bor@example.org")?.kind).toBe("current");
		const declined = answerCalendarInvitation(null, stored, bor, "declined")!.messages[0]!.ical;
		const later = declined.replace(/DTSTAMP:\d{8}T\d{6}Z/u, "DTSTAMP:20270103T100000Z");
		const second = applyCalendarReply(held, later, "bor@example.org");
		expect(second?.kind).toBe("applied");
		const latest = (second as { ical: string }).ical;
		expect(calendarPeople(latest).guests[0]!.status).toBe("declined");
		expect(applyCalendarReply(latest, accepted(stored, "2027-01-02T10:00:00Z"), "bor@example.org")?.kind).toBe("current");
		expect(applyCalendarReply(stored, accepted(stored), "mallory@example.com")?.kind).toBe("sender");
		expect(applyCalendarReply(stored, accepted(stored), null)?.kind).toBe("applied");
		const other = planCalendarChange(null, createCalendarData(event), ana, [{ email: "eva@example.com", name: "" }], NOW).ical!;
		const outsider = answerCalendarInvitation(null, other, { addresses: ["eva@example.com"], primary: "eva@example.com", name: "Eva" }, "accepted")!;
		expect(applyCalendarReply(stored, outsider.messages[0]!.ical, "eva@example.com")?.kind).toBe("stranger");
		const moved = planCalendarChange(
			stored,
			updateCalendarData(stored, { ...event, start: "2027-03-02T09:00:00.000Z", end: "2027-03-02T10:00:00.000Z" }),
			ana,
			guests,
			NOW,
		);
		expect(applyCalendarReply(moved.ical!, accepted(stored), "bor@example.org")?.kind).toBe("outdated");
		expect(applyCalendarReply(stored, stored, "bor@example.org")).toBeNull();
	});

	test("a cancellation from the organizer removes the event or one of its dates", () => {
		const stored = invited();
		const cancel = planCalendarChange(stored, null, ana, null, NOW).messages[0]!.ical;
		expect(applyCalendarCancel(stored, cancel)).toEqual({ kind: "remove" });
		expect(applyCalendarCancel(stored, cancel.replace(/ana@example\.com/gu, "mallory@example.com"))).toEqual({ kind: "refused" });
		expect(applyCalendarCancel(stored, stored)).toEqual({ kind: "refused" });
		expect(applyCalendarCancel(createCalendarData(event), cancel)).toEqual({ kind: "refused" });
		const series = planCalendarChange(null, createCalendarData(event, { rule: "FREQ=WEEKLY;COUNT=5", timeZone: "Europe/Ljubljana" }), ana, guests, NOW).ical!;
		const one = planCalendarChange(series, removeCalendarOccurrence(series, "2027-03-08T09:00:00.000Z"), ana, null, NOW).messages[0]!.ical;
		expect(calendarInvitationView(one, bor.addresses)).toMatchObject({ method: "cancel", dates: true });
		const outcome = applyCalendarCancel(series, one);
		expect(outcome.kind).toBe("update");
		expect((outcome as { ical: string }).ical).toContain("EXDATE");
		expect(applyCalendarCancel((outcome as { ical: string }).ical, one)).toEqual({ kind: "gone" });
	});
});
