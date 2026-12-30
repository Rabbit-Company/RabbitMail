import { describe, expect, test } from "bun:test";
import { composeMessage, ComposeError } from "../src/jmap/compose.ts";
import {
	addressGroups,
	addresses,
	bodyLists,
	contentProperties,
	headerDate,
	headerRequest,
	headerText,
	messageIds,
	parseMessage,
	partAt,
	partBytes,
	withCrlf,
	BODY_PROPERTIES,
	type BodyOptions,
} from "../src/jmap/message.ts";
import { baseSubject } from "../src/jmap/threads.ts";

const options: BodyOptions = {
	bodyProperties: BODY_PROPERTIES,
	fetchTextBodyValues: true,
	fetchHTMLBodyValues: true,
	fetchAllBodyValues: false,
	maxBodyValueBytes: 1024 * 1024,
};

const rich = [
	"From: =?UTF-8?B?xb1pZ2EgWmFqYw==?= <ziga@example.org>",
	'To: "Novak, Ana" <ana@example.com>, bor@example.com (Bor)',
	"Cc: Team: one@example.com, Two <two@example.com>;, three@example.com",
	"Subject: =?UTF-8?Q?Ra=C4=8Dun_?= =?UTF-8?Q?=C5=A1t._42?=",
	"Date: Thu, 5 Nov 2026 14:12:00 +0100",
	"Message-ID: <one@example.org>",
	"References: <zero@example.org>\r\n <half@example.org>",
	"List-Unsubscribe: <mailto:leave@example.org>, <https://example.org/leave>",
	"MIME-Version: 1.0",
	'Content-Type: multipart/mixed; boundary="outer"',
	"",
	"--outer",
	'Content-Type: multipart/alternative; boundary="inner"',
	"",
	"--inner",
	"Content-Type: text/plain; charset=iso-8859-2",
	"Content-Transfer-Encoding: quoted-printable",
	"",
	"Pozdravljen =E8as=",
	"",
	"--inner",
	"Content-Type: text/html; charset=utf-8",
	"Content-Transfer-Encoding: base64",
	"",
	Buffer.from("<p>Pozdravljen <b>čas</b></p>").toString("base64"),
	"--inner--",
	"--outer",
	"Content-Type: application/pdf",
	"Content-Disposition: attachment; filename*=UTF-8''ra%C4%8Dun.pdf",
	"Content-Transfer-Encoding: base64",
	"",
	Buffer.from("%PDF-1.7 pretend").toString("base64"),
	"--outer",
	'Content-Type: image/png; name="logo.png"',
	"Content-Disposition: inline",
	"Content-ID: <logo@example.org>",
	"Content-Transfer-Encoding: base64",
	"",
	Buffer.from([137, 80, 78, 71]).toString("base64"),
	"--outer--",
	"",
].join("\r\n");

describe("JMAP message parsing", () => {
	test("reads headers in every form", () => {
		const message = parseMessage(Buffer.from(rich));
		const email = contentProperties(
			message,
			"Eblob",
			[
				"from",
				"to",
				"cc",
				"subject",
				"sentAt",
				"messageId",
				"references",
				"header:Cc:asGroupedAddresses",
				"header:List-Unsubscribe:asURLs",
				"header:Subject",
				"header:X-Missing:asText",
				"header:References:asMessageIds:all",
			],
			options,
		);
		expect(email.from).toEqual([{ name: "Žiga Zajc", email: "ziga@example.org" }]);
		expect(email.to).toEqual([
			{ name: "Novak, Ana", email: "ana@example.com" },
			{ name: "Bor", email: "bor@example.com" },
		]);
		expect(email.cc).toEqual([
			{ name: null, email: "one@example.com" },
			{ name: "Two", email: "two@example.com" },
			{ name: null, email: "three@example.com" },
		]);
		expect(email["header:Cc:asGroupedAddresses"]).toEqual([
			{
				name: "Team",
				addresses: [
					{ name: null, email: "one@example.com" },
					{ name: "Two", email: "two@example.com" },
				],
			},
			{ name: null, addresses: [{ name: null, email: "three@example.com" }] },
		]);
		expect(email.subject).toBe("Račun št. 42");
		expect(email.sentAt).toBe("2026-11-05T14:12:00+01:00");
		expect(email.messageId).toEqual(["one@example.org"]);
		expect(email.references).toEqual(["zero@example.org", "half@example.org"]);
		expect(email["header:List-Unsubscribe:asURLs"]).toEqual(["mailto:leave@example.org", "https://example.org/leave"]);
		expect(email["header:Subject"]).toBe(" =?UTF-8?Q?Ra=C4=8Dun_?= =?UTF-8?Q?=C5=A1t._42?=");
		expect(email["header:X-Missing:asText"]).toBeNull();
		expect(email["header:References:asMessageIds:all"]).toEqual([["zero@example.org", "half@example.org"]]);
	});

	test("refuses a form a header cannot take", () => {
		expect(() => headerRequest("header:Subject:asAddresses")).toThrow();
		expect(() => headerRequest("header:From:asDate")).toThrow();
		expect(headerRequest("header:X-Custom:asDate")).toMatchObject({ name: "x-custom", form: "date", all: false });
		expect(headerRequest("header:From:asAddresses:all")).toMatchObject({ all: true });
		expect(headerRequest("header:From:all:asAddresses")).toBeNull();
		expect(headerRequest("header:")).toBeNull();
	});

	test("lays out the body, decodes text and sizes parts", () => {
		const message = parseMessage(Buffer.from(rich));
		const email = contentProperties(
			message,
			"Eblob",
			["bodyStructure", "textBody", "htmlBody", "attachments", "bodyValues", "hasAttachment", "preview"],
			options,
		);
		const structure = email.bodyStructure as any;
		expect(structure.type).toBe("multipart/mixed");
		expect(structure.partId).toBeNull();
		expect(structure.subParts.map((part: any) => part.type)).toEqual(["multipart/alternative", "application/pdf", "image/png"]);
		expect((email.textBody as any[]).map((part) => [part.partId, part.type, part.charset])).toEqual([
			["1_1_1", "text/plain", "iso-8859-2"],
			["1_3", "image/png", null],
		]);
		expect((email.htmlBody as any[]).map((part) => part.partId)).toEqual(["1_1_2", "1_3"]);
		expect(email.attachments).toEqual([
			{
				partId: "1_2",
				blobId: "Eblobp1_2",
				size: 16,
				name: "račun.pdf",
				type: "application/pdf",
				charset: null,
				disposition: "attachment",
				cid: null,
				language: null,
				location: null,
			},
		]);
		expect((email.textBody as any[])[1]).toMatchObject({ blobId: "Eblobp1_3", size: 4, name: "logo.png", disposition: "inline", cid: "logo@example.org" });
		expect(email.bodyValues).toEqual({
			"1_1_1": { value: "Pozdravljen čas", isEncodingProblem: false, isTruncated: false },
			"1_1_2": { value: "<p>Pozdravljen <b>čas</b></p>", isEncodingProblem: false, isTruncated: false },
		});
		expect(email.hasAttachment).toBe(true);
		expect(email.preview).toBe("Pozdravljen čas");
		expect(partBytes(message.raw, partAt(message.root, "1_2")!).toString()).toBe("%PDF-1.7 pretend");
		expect(partAt(message.root, "1_9")).toBeNull();
		expect(partAt(message.root, "2")).toBeNull();
	});

	test("cuts long body values on a character boundary", () => {
		const message = parseMessage(Buffer.from(`Content-Type: text/plain; charset=utf-8\r\n\r\n${"č".repeat(100)}`));
		const email = contentProperties(message, "E", ["bodyValues"], { ...options, maxBodyValueBytes: 11 });
		expect(email.bodyValues).toEqual({ "1": { value: "č".repeat(5), isEncodingProblem: false, isTruncated: true } });
	});

	test("flags text in a charset it cannot read", () => {
		const message = parseMessage(Buffer.concat([Buffer.from("Content-Type: text/plain; charset=utf-8\r\n\r\nbad "), Buffer.from([0xff, 0xfe])]));
		const email = contentProperties(message, "E", ["bodyValues"], options);
		expect((email.bodyValues as any)["1"].isEncodingProblem).toBe(true);
	});

	test("shows a lone HTML body as both text and HTML", () => {
		const message = parseMessage(Buffer.from("Content-Type: text/html\r\n\r\n<p>Only <i>HTML</i></p>"));
		const lists = bodyLists(message.root);
		expect(lists.text.map((ref) => ref.path)).toEqual(["1"]);
		expect(lists.html.map((ref) => ref.path)).toEqual(["1"]);
		expect(contentProperties(message, "E", ["preview", "hasAttachment"], options)).toEqual({ preview: "Only HTML", hasAttachment: false });
	});

	test("parses addresses, dates and ids on their own", () => {
		expect(addresses('"Last, First" <a@b.example>, c@d.example')).toEqual([
			{ name: "Last, First", email: "a@b.example" },
			{ name: null, email: "c@d.example" },
		]);
		expect(addresses("Undisclosed recipients:;")).toEqual([]);
		expect(addressGroups("Undisclosed recipients:;")).toEqual([{ name: "Undisclosed recipients", addresses: [] }]);
		expect(headerDate(" Mon, 2 Nov 2026 08:05:09 -0500 (EST)")).toBe("2026-11-02T08:05:09-05:00");
		expect(headerDate("2 Nov 2026 08:05 GMT")).toBe("2026-11-02T08:05:00Z");
		expect(headerDate("not a date")).toBeNull();
		expect(messageIds("no brackets here")).toBeNull();
		expect(headerText(" =?ISO-8859-1?Q?caf=E9?=\r\n =?ISO-8859-1?Q?_au_lait?=")).toBe("café au lait");
		expect(baseSubject("RE: Fwd: [list] Re[2]: Hello  there (fwd)")).toBe("hello there");
	});

	test("turns bare line feeds into CRLF", () => {
		expect(withCrlf(Buffer.from("A: 1\nB: 2\r\n\nbody\n")).toString()).toBe("A: 1\r\nB: 2\r\n\r\nbody\r\n");
		const same = Buffer.from("A: 1\r\n\r\nbody\r\n");
		expect(withCrlf(same)).toBe(same);
	});
});

describe("JMAP message building", () => {
	const input = { blob: async () => null, now: new Date("2026-11-05T10:00:00Z"), domain: "example.com" };

	test("builds a message the parser reads back", async () => {
		const raw = await composeMessage(
			{
				from: [{ name: "Žiga Zajc", email: "info@example.com" }],
				to: [
					{ name: "Novak, Ana", email: "ana@example.org" },
					{ name: null, email: "bor@example.org" },
				],
				subject: "Poročilo za četrto četrtletje, ki ima zelo dolg naslov, da se mora prelomiti v več vrstic",
				inReplyTo: ["first@example.org"],
				"header:X-Custom:asText": "vrednost",
				sentAt: "2026-11-05T11:00:00+01:00",
				textBody: [{ partId: "t" }],
				htmlBody: [{ partId: "h" }],
				attachments: [{ blobId: "Ufile", name: "poročilo.txt", type: "text/plain" }],
				bodyValues: { t: { value: "Pozdravljeni,\nčas je.\n" }, h: { value: "<p>Pozdravljeni, <b>čas</b> je.</p>" } },
			},
			{ ...input, blob: async (id) => (id === "Ufile" ? { bytes: Buffer.from("priloga"), type: "text/plain" } : null) },
		);
		const text = raw.toString("utf8");
		expect(text).toContain("Date: Thu, 5 Nov 2026 11:00:00 +0100");
		expect(text).toMatch(/^Message-ID: <[0-9a-f-]{36}@example\.com>\r\n/u);
		expect(text.split("\r\n").every((line) => line.length <= 998)).toBe(true);
		const message = parseMessage(raw);
		const email = contentProperties(
			message,
			"E",
			["from", "to", "subject", "inReplyTo", "header:X-Custom:asText", "textBody", "htmlBody", "attachments", "bodyValues", "bodyStructure"],
			options,
		);
		expect(email.from).toEqual([{ name: "Žiga Zajc", email: "info@example.com" }]);
		expect(email.to).toEqual([
			{ name: "Novak, Ana", email: "ana@example.org" },
			{ name: null, email: "bor@example.org" },
		]);
		expect(email.subject).toBe("Poročilo za četrto četrtletje, ki ima zelo dolg naslov, da se mora prelomiti v več vrstic");
		expect(email.inReplyTo).toEqual(["first@example.org"]);
		expect(email["header:X-Custom:asText"]).toBe("vrednost");
		expect((email.bodyStructure as any).type).toBe("multipart/mixed");
		expect((email.bodyStructure as any).subParts[0].type).toBe("multipart/alternative");
		const values = email.bodyValues as Record<string, { value: string }>;
		expect(values[(email.textBody as any[])[0].partId]!.value).toBe("Pozdravljeni,\nčas je.\n");
		expect(values[(email.htmlBody as any[])[0].partId]!.value).toBe("<p>Pozdravljeni, <b>čas</b> je.</p>");
		expect(email.attachments).toMatchObject([{ name: "poročilo.txt", type: "text/plain", size: 7, disposition: "attachment" }]);
	});

	test("accepts a full body structure with related images", async () => {
		const raw = await composeMessage(
			{
				from: [{ name: null, email: "info@example.com" }],
				bodyStructure: {
					type: "multipart/related",
					subParts: [
						{ type: "text/html", partId: "h" },
						{ type: "image/png", blobId: "Uimg", cid: "img@example.com", disposition: "inline", name: "a.png" },
					],
				},
				bodyValues: { h: { value: '<img src="cid:img@example.com">' } },
			},
			{ ...input, blob: async () => ({ bytes: Uint8Array.from([1, 2, 3]), type: "image/png" }) },
		);
		const email = contentProperties(parseMessage(raw), "E", ["bodyStructure", "htmlBody", "attachments"], options);
		expect((email.bodyStructure as any).subParts[1]).toMatchObject({
			type: "image/png",
			cid: "img@example.com",
			disposition: "inline",
			size: 3,
			name: "a.png",
		});
		expect((email.htmlBody as any[]).map((part) => part.type)).toEqual(["text/html"]);
	});

	test("refuses headers and parts that could smuggle content", async () => {
		const build = (source: Record<string, any>) => composeMessage(source, input);
		await expect(build({ "header:X-Test": "one\r\nBcc: victim@example.org" })).rejects.toBeInstanceOf(ComposeError);
		await expect(build({ from: [{ name: null, email: "a@b.example>\r\nBcc: x@y.example" }] })).rejects.toBeInstanceOf(ComposeError);
		await expect(build({ subject: "a", "header:Subject:asText": "b" })).rejects.toBeInstanceOf(ComposeError);
		await expect(build({ "header:Content-Type": "text/html" })).rejects.toBeInstanceOf(ComposeError);
		await expect(build({ headers: [] })).rejects.toBeInstanceOf(ComposeError);
		await expect(build({ textBody: [{ partId: "t" }], bodyStructure: { partId: "t" }, bodyValues: { t: { value: "x" } } })).rejects.toBeInstanceOf(
			ComposeError,
		);
		await expect(build({ textBody: [{ partId: "missing" }] })).rejects.toBeInstanceOf(ComposeError);
		await expect(build({ textBody: [{ partId: "t", charset: "utf-8" }], bodyValues: { t: { value: "x" } } })).rejects.toBeInstanceOf(ComposeError);
		await expect(build({ textBody: [{ partId: "t", "header:Content-Transfer-Encoding": "8bit" }], bodyValues: { t: { value: "x" } } })).rejects.toBeInstanceOf(
			ComposeError,
		);
		await expect(build({ messageId: ["a b"] })).rejects.toBeInstanceOf(ComposeError);
		const subject = (await build({ subject: "Line one\r\nBcc: victim@example.org" })).toString();
		expect(subject).not.toMatch(/\r\nBcc:/u);
	});

	test("builds an empty message when no body is given", async () => {
		const raw = await composeMessage({ subject: "Draft" }, input);
		const email = contentProperties(parseMessage(raw), "E", ["subject", "textBody", "bodyValues"], options);
		expect(email.subject).toBe("Draft");
		expect(email.bodyValues).toEqual({ "1": { value: "", isEncodingProblem: false, isTruncated: false } });
	});
});
