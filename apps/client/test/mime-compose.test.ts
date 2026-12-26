import { describe, expect, test } from "bun:test";
import PostalMime from "postal-mime";
import { composeMime, envelopeOf, parseAddress, quotedPrintable } from "../src/mime-compose.ts";

const decoder = new TextDecoder();

describe("composeMime", () => {
	test("round-trips a plain message through a parser", async () => {
		const composed = composeMime({
			from: { name: "Žiga Test", address: "ana@example.com" },
			to: ["Bob <bob@example.com>", "carol@example.com"],
			cc: ['"Doe, Jane" <jane@example.com>'],
			bcc: ["hidden@example.com"],
			subject: "Pozdrav iz Ljubljane, a long subject that should be folded across several header lines nicely",
			text: "Hello\n.leading dot\nČšž and a very long line ".repeat(4),
			inReplyTo: "<parent@example.com>",
			references: ["<root@example.com>", "<parent@example.com>"],
		});
		const raw = decoder.decode(composed.raw);
		expect(raw).not.toContain("hidden@example.com");
		expect(raw.split("\r\n").every((line) => line.length <= 998)).toBe(true);
		expect(composed.envelope).toEqual(["bob@example.com", "carol@example.com", "jane@example.com", "hidden@example.com"]);

		const parsed = await PostalMime.parse(composed.raw);
		expect(parsed.from?.name).toBe("Žiga Test");
		expect(parsed.from?.address).toBe("ana@example.com");
		expect(parsed.to?.map((item) => item.address)).toEqual(["bob@example.com", "carol@example.com"]);
		expect(parsed.cc?.[0]?.name).toBe("Doe, Jane");
		expect(parsed.subject).toBe("Pozdrav iz Ljubljane, a long subject that should be folded across several header lines nicely");
		expect(parsed.text?.replace(/\r\n/gu, "\n")).toBe("Hello\n.leading dot\nČšž and a very long line ".repeat(4) + "\n");
		expect(parsed.inReplyTo).toBe("<parent@example.com>");
		expect(parsed.messageId).toBe(composed.messageId);
	});

	test("keeps html, attachments and non-English names", async () => {
		const content = new Uint8Array([0, 1, 2, 250, 251, 252]);
		const composed = composeMime({
			from: { name: "", address: "ana@example.com" },
			to: ["bob@example.com"],
			subject: "Račun",
			text: "See attached",
			html: "<p>See <b>attached</b></p>",
			attachments: [{ name: "račun 2026.pdf", type: "application/pdf", content }],
			keepBcc: true,
			bcc: ["copy@example.com"],
		});
		const parsed = await PostalMime.parse(composed.raw, { attachmentEncoding: "arraybuffer" });
		expect(parsed.subject).toBe("Račun");
		expect(parsed.html).toContain("<b>attached</b>");
		expect(parsed.bcc?.[0]?.address).toBe("copy@example.com");
		expect(parsed.attachments).toHaveLength(1);
		expect(parsed.attachments[0]!.filename).toBe("račun 2026.pdf");
		expect(new Uint8Array(parsed.attachments[0]!.content as ArrayBuffer)).toEqual(content);
	});

	test("wraps OpenPGP ciphertext as PGP/MIME and hides the subject", async () => {
		const composed = composeMime({
			from: { name: "", address: "ana@example.com" },
			to: ["bob@example.com"],
			subject: "Secret plans",
			text: "",
			openpgp: "-----BEGIN PGP MESSAGE-----\n\nwcBMA\n-----END PGP MESSAGE-----\n",
		});
		const raw = decoder.decode(composed.raw);
		expect(raw).not.toContain("Secret plans");
		expect(raw).toContain('multipart/encrypted; protocol="application/pgp-encrypted"');
		expect(raw).toContain("-----BEGIN PGP MESSAGE-----\r\n\r\nwcBMA\r\n-----END PGP MESSAGE-----");
	});
});

describe("address helpers", () => {
	test("parses display names and refuses header injection", () => {
		expect(parseAddress("Bob <bob@example.com>")).toEqual({ name: "Bob", address: "bob@example.com" });
		expect(parseAddress("bob@example.com")).toEqual({ name: "", address: "bob@example.com" });
		expect(parseAddress("bob@example.com\r\nBcc: x@y.z")).toBeNull();
		expect(parseAddress("not an address")).toBeNull();
		expect(envelopeOf(["A <A@Example.com>", "a@example.com", "bad"])).toEqual(["a@example.com"]);
	});

	test("encodes quoted-printable within line limits", () => {
		const encoded = quotedPrintable(`${"x".repeat(100)} \nšum=1 `);
		expect(encoded.split("\r\n").every((line) => line.length <= 76)).toBe(true);
		expect(encoded).toContain("=C5=A1um=3D1=20");
	});
});
