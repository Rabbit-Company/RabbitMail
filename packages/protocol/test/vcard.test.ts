import { describe, expect, test } from "bun:test";
import { buildVCard, parseVCard, validContactInput } from "../src/vcard.ts";

const APPLE = [
	"BEGIN:VCARD",
	"VERSION:3.0",
	"PRODID:-//Apple Inc.//iOS 18.0//EN",
	"N:Novak;Ana;Marija;;",
	"FN:Ana Novak",
	"ORG:Rabbit d.o.o.;Engineering",
	"item1.EMAIL;type=INTERNET;type=pref:Ana@Example.com",
	"item1.X-ABLabel:_$!<Work>!$_",
	"EMAIL;type=INTERNET;type=HOME:ana.home@example.net",
	"TEL;type=CELL;type=VOICE;type=pref:+386 40 123 456",
	"NOTE:Met at the conference\\, room 3\\nSecond line",
	"BDAY:1990-04-01",
	"PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL",
	" /2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIy",
	"UID:4E6F-AB12",
	"END:VCARD",
	"",
].join("\r\n");

describe("vCard", () => {
	test("reads the fields RabbitMail shows from a card made by another app", () => {
		expect(parseVCard(APPLE)).toEqual({
			uid: "4E6F-AB12",
			name: "Ana Novak",
			emails: ["ana@example.com", "ana.home@example.net"],
			phones: ["+386 40 123 456"],
			organization: "Rabbit d.o.o., Engineering",
			note: "Met at the conference, room 3\nSecond line",
		});
	});

	test("falls back to the structured name and refuses broken cards", () => {
		expect(parseVCard("BEGIN:VCARD\r\nVERSION:4.0\r\nN:Kos;Luka;;;\r\nUID:x\r\nEND:VCARD\r\n")?.name).toBe("Luka Kos");
		expect(parseVCard("BEGIN:VCARD\r\nFN:Missing end\r\n")).toBeNull();
		expect(parseVCard("BEGIN:VCARD\r\nFN:One\r\nEND:VCARD\r\nBEGIN:VCARD\r\nFN:Two\r\nEND:VCARD\r\n")).toBeNull();
		expect(parseVCard("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n")).toBeNull();
	});

	test("writes an edited card and keeps what only other apps use", () => {
		const card = buildVCard(
			"4E6F-AB12",
			{ name: "Ana Novak-Kos", emails: ["ana@example.com"], phones: [], organization: "", note: "Semicolons; commas, and\nlines" },
			APPLE,
			new Date("2026-12-21T10:00:00.000Z"),
		);

		expect(card).toContain("BDAY:1990-04-01");
		expect(card).toContain("PHOTO;ENCODING=b;TYPE=JPEG:");
		expect(card).not.toContain("X-ABLabel");
		expect(card).not.toContain("ana.home@example.net");
		expect(card).toContain("REV:20261221T100000Z");
		expect(card.split("\r\n").every((line) => new TextEncoder().encode(line).length <= 75)).toBe(true);
		expect(parseVCard(card)).toEqual({
			uid: "4E6F-AB12",
			name: "Ana Novak-Kos",
			emails: ["ana@example.com"],
			phones: [],
			organization: "",
			note: "Semicolons; commas, and\nlines",
		});
	});

	test("accepts only complete contact input", () => {
		const valid = { name: " Ana ", emails: ["Ana@Example.com"], phones: ["+386 1 234 5678"], organization: "", note: "" };

		expect(validContactInput(valid)).toEqual({ name: "Ana", emails: ["ana@example.com"], phones: ["+386 1 234 5678"], organization: "", note: "" });
		expect(validContactInput({ ...valid, emails: ["not an address"] })).toBeNull();
		expect(validContactInput({ ...valid, phones: ["call me"] })).toBeNull();
		expect(validContactInput({ ...valid, extra: true })).toBeNull();
		expect(validContactInput({ name: "", emails: [], phones: [], organization: "", note: "Only a note" })).toBeNull();
		expect(validContactInput({ ...valid, name: "x".repeat(201) })).toBeNull();
	});
});
