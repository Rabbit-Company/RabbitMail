import { describe, expect, test } from "bun:test";
import { notificationText, parsePushPayload } from "../src/notification-text.ts";

describe("notification text", () => {
	test("reads only well formed push payloads", () => {
		expect(parsePushPayload({ type: "mail", mailbox: "info@passky.org", count: 2 })).toEqual({ type: "mail", mailbox: "info@passky.org", count: 2 });
		expect(parsePushPayload({ type: "mail", mailbox: "info@passky.org", count: -4 })?.count).toBe(1);
		expect(parsePushPayload({ type: "other", mailbox: "info@passky.org" })).toBeNull();
		expect(parsePushPayload({ type: "mail" })).toBeNull();
		expect(parsePushPayload("mail")).toBeNull();
	});

	test("words each kind of notice", () => {
		expect(notificationText({ type: "test", mailbox: "a@example.com" })).toEqual({ title: "RabbitMail", body: "Notifications work for a@example.com" });
		expect(notificationText({ type: "mail", mailbox: "a@example.com", count: 1 })).toEqual({ title: "New mail", body: "a@example.com" });
		expect(notificationText({ type: "mail", mailbox: "a@example.com", count: 3 })).toEqual({ title: "3 new messages", body: "a@example.com" });
		expect(notificationText({ type: "mail", mailbox: "a@example.com", count: 2, source: "Work" })).toEqual({
			title: "2 new messages in Work",
			body: "a@example.com",
		});
		expect(notificationText({ type: "mail", mailbox: "a@example.com", from: "Ana", subject: "" })).toEqual({ title: "Ana", body: "No subject" });
		expect(notificationText({ type: "mail", mailbox: "a@example.com", count: 1, reason: "snooze" })).toEqual({
			title: "A snoozed message is back",
			body: "a@example.com",
		});
		expect(notificationText({ type: "mail", mailbox: "a@example.com", count: 2, reason: "follow-up" })).toEqual({
			title: "2 messages have no reply yet",
			body: "a@example.com",
		});
		expect(parsePushPayload({ type: "mail", mailbox: "a@example.com", reason: "follow-up" })?.reason).toBe("follow-up");
		expect(parsePushPayload({ type: "mail", mailbox: "a@example.com", reason: "other" })?.reason).toBeUndefined();
	});
});
