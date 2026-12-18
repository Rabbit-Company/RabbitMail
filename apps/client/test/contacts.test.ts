import { describe, expect, test } from "bun:test";
import { buildContacts, currentToken, insertContact, listedAddresses, suggestContacts } from "../src/contacts.ts";
import type { MailMessage } from "../src/data.ts";

const now = Date.parse("2026-12-17T12:00:00Z");
const day = 24 * 60 * 60 * 1000;

function message(partial: Partial<MailMessage>): MailMessage {
	return {
		id: Math.random().toString(36),
		accountId: "a",
		sender: "",
		senderAddress: "",
		recipients: [],
		subject: "",
		preview: "",
		body: [],
		time: "",
		date: "",
		unread: false,
		starred: false,
		encrypted: false,
		folder: "inbox",
		sortTime: now,
		...partial,
	};
}

const messages = [
	message({ sender: "Nina Hart", senderAddress: "Nina@Example.net", sortTime: now - day }),
	message({ sender: "Nina Hart", senderAddress: "nina@example.net", sortTime: now - 2 * day }),
	message({ sender: "Nikola Tesla", senderAddress: "nikola@old.example", sortTime: now - 400 * day }),
	message({
		sender: "Me",
		senderAddress: "me@rabbit.si",
		folder: "sent",
		recipients: ["nick@friends.example", "Nina Hart <nina@example.net>"],
		cc: ["boss@rabbit.si"],
	}),
	message({ sender: "Me", senderAddress: "me@rabbit.si", folder: "sent", recipients: ["nick@friends.example"] }),
	message({ sender: "Me", senderAddress: "me@rabbit.si", folder: "drafts", recipients: ["nobody-yet@example.com"] }),
	message({ sender: "Spammer", senderAddress: "win@prize.example", folder: "junk" }),
	message({
		sender: "Northbank",
		senderAddress: "alerts@phish.example",
		analysis: { version: 1, rating: "dangerous", score: 20, auth: { spf: "fail", dkim: "none", dmarc: "fail" }, reasons: [], attachments: [], ai: null },
	}),
	message({ sender: "Robot", senderAddress: "noreply@service.example" }),
	message({ sender: "Me", senderAddress: "me@rabbit.si", recipients: ["me@rabbit.si"] }),
];

describe("contacts", () => {
	const contacts = buildContacts(messages, new Set(["me@rabbit.si"]));

	test("collects people from received and sent mail only", () => {
		expect([...contacts.keys()].sort()).toEqual(["boss@rabbit.si", "nick@friends.example", "nikola@old.example", "nina@example.net"]);
		expect(contacts.get("nina@example.net")).toMatchObject({ name: "Nina Hart", sent: 1, received: 2 });
		expect(contacts.get("nick@friends.example")).toMatchObject({ name: "", sent: 2, received: 0 });
	});

	test("ranks address prefixes, then names, then frequent and recent contacts", () => {
		expect(suggestContacts(contacts, "ni", [], 6, now).map((contact) => contact.address)).toEqual([
			"nick@friends.example",
			"nina@example.net",
			"nikola@old.example",
		]);
		expect(suggestContacts(contacts, "hart", [], 6, now).map((contact) => contact.address)).toEqual(["nina@example.net"]);
		expect(suggestContacts(contacts, "example", [], 6, now).map((contact) => contact.address)).toEqual([
			"nick@friends.example",
			"nina@example.net",
			"nikola@old.example",
		]);
		expect(suggestContacts(contacts, "  ", [], 6, now)).toEqual([]);
		expect(suggestContacts(contacts, "e", [], 6, now)).toEqual([]);
		expect(suggestContacts(contacts, "ex", [], 6, now)).toEqual([]);
	});

	test("leaves out addresses already in the field", () => {
		expect(suggestContacts(contacts, "ni", ["Nick <nick@friends.example>"], 6, now).map((contact) => contact.address)).toEqual([
			"nina@example.net",
			"nikola@old.example",
		]);
	});

	test("edits the address under the cursor", () => {
		expect(currentToken("a@x.com, ni", 11)).toEqual({ start: 8, end: 11, text: "ni" });
		expect(insertContact("a@x.com, ni", 11, "nina@example.net")).toEqual({ value: "a@x.com, nina@example.net, ", caret: 27 });
		expect(insertContact("ni, b@y.com", 2, "nina@example.net")).toEqual({ value: "nina@example.net, b@y.com", caret: 18 });
		expect(listedAddresses("a@x.com; b@y.com, ,")).toEqual(["a@x.com", "b@y.com"]);
	});
});
