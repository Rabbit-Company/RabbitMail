import { describe, expect, test } from "bun:test";
import { conversationKeys, groupConversations, type ThreadedMessage } from "../src/threads.ts";

const message = (id: string, folder: string, sortTime: number, links: Partial<ThreadedMessage> = {}): ThreadedMessage => ({
	id,
	accountId: "a",
	folder,
	sortTime,
	...links,
});

describe("conversations", () => {
	const original = message("in1", "inbox", 1, { messageId: "<one@example.com>" });
	const reply = message("sent1", "sent", 2, { messageId: "<two@rabbit>", inReplyTo: "<one@example.com>", references: ["<one@example.com>"] });
	const answer = message("in2", "inbox", 3, { messageId: "<three@example.com>", references: ["<one@example.com>", "<TWO@rabbit>"] });
	const other = message("in3", "inbox", 4, { messageId: "<four@example.com>" });

	test("links replies through In-Reply-To and References without caring about case", () => {
		const keys = conversationKeys([original, reply, answer, other]);
		expect(keys.get("in1")).toBe(keys.get("sent1"));
		expect(keys.get("in1")).toBe(keys.get("in2"));
		expect(keys.get("in3")).not.toBe(keys.get("in1"));
	});

	test("links a reply even when the message it answers was never loaded", () => {
		const late = message("in4", "inbox", 5, { inReplyTo: "<gone@example.com>" });
		const later = message("in5", "inbox", 6, { references: ["<gone@example.com>"] });
		const keys = conversationKeys([late, later]);
		expect(keys.get("in4")).toBe(keys.get("in5"));
	});

	test("keeps accounts apart and leaves messages without ids on their own", () => {
		const elsewhere = { ...message("b1", "inbox", 1, { messageId: "<one@example.com>" }), accountId: "b" };
		const loose = message("x", "inbox", 1);
		const keys = conversationKeys([original, elsewhere, loose, message("y", "inbox", 2)]);
		expect(keys.get("b1")).not.toBe(keys.get("in1"));
		expect(keys.get("x")).not.toBe(keys.get("y"));
	});

	test("shows the sent reply inside the inbox conversation, ordered oldest first", () => {
		const all = [original, reply, answer, other];
		const inbox = all.filter((item) => item.folder === "inbox");
		const conversations = groupConversations(inbox, all, "inbox");
		expect(conversations.map((item) => item.id)).toEqual(["in3", "in2"]);
		expect(conversations[1]?.members.map((item) => item.id)).toEqual(["in1", "sent1", "in2"]);
		expect(conversations[1]?.inFolder.map((item) => item.id)).toEqual(["in1", "in2"]);
	});

	test("lists a conversation whose newest message is the sent reply by that reply", () => {
		const all = [original, reply];
		const [conversation] = groupConversations([original], all, "inbox");
		expect(conversation?.id).toBe("in1");
		expect(conversation?.latest.id).toBe("sent1");
	});

	test("does not pull trash, junk or drafts into other folders", () => {
		const trashed = message("t1", "trash", 5, { inReplyTo: "<one@example.com>" });
		const draft = message("d1", "drafts", 6, { inReplyTo: "<one@example.com>" });
		const all = [original, trashed, draft];
		expect(groupConversations([original], all, "inbox")[0]?.members.map((item) => item.id)).toEqual(["in1"]);
		expect(groupConversations([trashed], all, "trash")[0]?.members.map((item) => item.id)).toEqual(["t1"]);
	});

	test("shows a message sent to yourself once, preferring the copy in the open folder", () => {
		const sentCopy = message("s", "sent", 1, { messageId: "<self@rabbit>" });
		const inboxCopy = message("i", "inbox", 1, { messageId: "<self@rabbit>" });
		const [conversation] = groupConversations([inboxCopy], [sentCopy, inboxCopy], "inbox");
		expect(conversation?.members.map((item) => item.id)).toEqual(["i"]);
	});
});
