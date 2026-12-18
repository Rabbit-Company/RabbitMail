import { describe, expect, test } from "bun:test";
import { bodyStructure, envelope, extractSection, parseAddresses, parseMime } from "../src/imap/mime.ts";

const message = [
	'From: "Doe, Jane" <jane@example.com>',
	"To: info@example.com, Team <team@example.com>",
	"Subject: Quarterly",
	" report",
	"Date: Tue, 06 Oct 2026 10:00:00 +0000",
	"Message-ID: <m1@example.com>",
	"MIME-Version: 1.0",
	'Content-Type: multipart/mixed; boundary="outer"',
	"",
	"preamble",
	"--outer",
	"Content-Type: multipart/alternative; boundary=inner",
	"",
	"--inner",
	"Content-Type: text/plain; charset=utf-8",
	"",
	"Plain body",
	"second line",
	"--inner",
	"Content-Type: text/html; charset=utf-8",
	"Content-Transfer-Encoding: quoted-printable",
	"",
	"<p>HTML body</p>",
	"--inner--",
	"--outer",
	'Content-Type: application/pdf; name="report.pdf"',
	'Content-Disposition: attachment; filename="report.pdf"',
	"Content-Transfer-Encoding: base64",
	"",
	"JVBERi0xLjQK",
	"--outer",
	"Content-Type: message/rfc822",
	"",
	"From: inner@example.com",
	"Subject: Forwarded",
	"",
	"Inner text",
	"--outer--",
	"epilogue",
	"",
].join("\r\n");
const raw = Buffer.from(message, "latin1");

function section(path: number[], specifier = "", fields: string[] = []) {
	return extractSection(raw, parseMime(raw), {
		path,
		specifier: specifier as "",
		fields,
	})?.toString("latin1");
}

describe("IMAP MIME handling", () => {
	test("describes nested structure with sizes taken from the original bytes", () => {
		expect(bodyStructure(parseMime(raw), false)).toBe(
			"(" +
				'(("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 23 1)' +
				'("TEXT" "HTML" ("CHARSET" "utf-8") NIL NIL "QUOTED-PRINTABLE" 16 0) "ALTERNATIVE")' +
				'("APPLICATION" "PDF" ("NAME" "report.pdf") NIL NIL "BASE64" 12)' +
				'("MESSAGE" "RFC822" NIL NIL NIL "7BIT" 57 ' +
				'(NIL "Forwarded" ((NIL NIL "inner" "example.com")) ((NIL NIL "inner" "example.com")) ' +
				'((NIL NIL "inner" "example.com")) NIL NIL NIL NIL NIL) ' +
				'("TEXT" "PLAIN" NIL NIL NIL "7BIT" 10 0) 3)' +
				' "MIXED")',
		);
		expect(bodyStructure(parseMime(raw), true)).toContain('("ATTACHMENT" ("FILENAME" "report.pdf")) NIL NIL');
		expect(bodyStructure(parseMime(raw), true)).toEndWith(' "MIXED" ("BOUNDARY" "outer") NIL NIL NIL)');
	});

	test("returns the exact bytes of each addressable section", () => {
		expect(section([])).toBe(message);
		expect(section([], "HEADER")).toStartWith('From: "Doe, Jane"');
		expect(section([], "HEADER")).toEndWith('boundary="outer"\r\n\r\n');
		expect(section([], "TEXT")).toStartWith("preamble\r\n--outer");
		expect(section([1, 1])).toBe("Plain body\r\nsecond line");
		expect(section([1, 2])).toBe("<p>HTML body</p>");
		expect(section([1, 2], "MIME")).toBe("Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n");
		expect(section([2])).toBe("JVBERi0xLjQK");
		expect(section([3])).toBe("From: inner@example.com\r\nSubject: Forwarded\r\n\r\nInner text");
		expect(section([3], "HEADER")).toBe("From: inner@example.com\r\nSubject: Forwarded\r\n\r\n");
		expect(section([3], "TEXT")).toBe("Inner text");
		expect(section([3, 1])).toBe("Inner text");
		expect(section([], "HEADER.FIELDS", ["subject", "TO"])).toBe("To: info@example.com, Team <team@example.com>\r\nSubject: Quarterly\r\n report\r\n\r\n");
		expect(section([], "HEADER.FIELDS.NOT", ["from", "to", "subject", "date", "mime-version", "content-type"])).toBe("Message-ID: <m1@example.com>\r\n\r\n");
		expect(section([4])).toBeUndefined();
		expect(section([1, 3])).toBeUndefined();
		expect(section([2], "HEADER")).toBeUndefined();
	});

	test("addresses a single-part message as part 1", () => {
		const simple = Buffer.from("Subject: Hi\r\n\r\nBody text\r\n", "latin1");
		const root = parseMime(simple);

		expect(bodyStructure(root, false)).toBe('("TEXT" "PLAIN" NIL NIL NIL "7BIT" 11 1)');
		expect(extractSection(simple, root, { path: [1], specifier: "", fields: [] })?.toString()).toBe("Body text\r\n");
		expect(extractSection(simple, root, { path: [1], specifier: "MIME", fields: [] })?.toString()).toBe("Subject: Hi\r\n\r\n");
		expect(extractSection(simple, root, { path: [2], specifier: "", fields: [] })).toBeNull();
	});

	test("builds an envelope with quoted names, folded subjects and literals", () => {
		const text = envelope(parseMime(raw));

		expect(text).toBe(
			'("Tue, 06 Oct 2026 10:00:00 +0000" "Quarterly report" ' +
				'(("Doe, Jane" NIL "jane" "example.com")) ' +
				'(("Doe, Jane" NIL "jane" "example.com")) ' +
				'(("Doe, Jane" NIL "jane" "example.com")) ' +
				'((NIL NIL "info" "example.com")("Team" NIL "team" "example.com")) ' +
				'NIL NIL NIL "<m1@example.com>")',
		);
		expect(envelope(parseMime(Buffer.from('Subject: He said "hi"\r\n\r\n')))).toContain('{12}\r\nHe said "hi"');
		expect(parseAddresses('Undisclosed: ;, (comment) a@b.example, "x <y@z>" <c@d.example>')).toEqual([
			{ name: null, mailbox: "a", host: "b.example" },
			{ name: "x <y@z>", mailbox: "c", host: "d.example" },
		]);
	});

	test("survives malformed and hostile structure", () => {
		const unterminated = Buffer.from("Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\n\r\nonly part", "latin1");
		const noBoundary = Buffer.from("Content-Type: multipart/mixed\r\n\r\nbody", "latin1");
		let nested = "Content-Type: text/plain\r\n\r\ndeep";

		for (let depth = 0; depth < 60; depth += 1) {
			nested = `Content-Type: multipart/mixed; boundary=b${depth}\r\n\r\n--b${depth}\r\n${nested}\r\n--b${depth}--`;
		}

		expect(parseMime(unterminated).children).toHaveLength(1);
		expect(bodyStructure(parseMime(noBoundary), false)).toContain('"APPLICATION" "OCTET-STREAM"');
		expect(bodyStructure(parseMime(Buffer.from(nested, "latin1")), true).length).toBeGreaterThan(0);
		expect(bodyStructure(parseMime(Buffer.alloc(0)), false)).toBe('("TEXT" "PLAIN" NIL NIL NIL "7BIT" 0 0)');
		expect(bodyStructure(parseMime(Buffer.from("no headers at all")), false)).toBe('("TEXT" "PLAIN" NIL NIL NIL "7BIT" 0 0)');
	});
});
