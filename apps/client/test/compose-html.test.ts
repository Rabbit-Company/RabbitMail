import { describe, expect, test } from "bun:test";
import { hasHtmlFormatting, isHtmlDocument } from "../src/compose-html.ts";
import { buildMime } from "../src/openpgp.ts";

describe("outgoing message format", () => {
	test("recognizes complete HTML templates and stylesheet fragments", () => {
		expect(isHtmlDocument("<!doctype html><html><head><style>.main{color:blue}</style></head><body></body></html>")).toBe(true);
		expect(isHtmlDocument('<style>.name{color:blue}</style><p class="name">Hello</p>')).toBe(true);
		expect(isHtmlDocument('<p style="color:blue">Hello</p>')).toBe(false);
	});

	test("treats contenteditable paragraphs, line breaks and pasted preformatted text as plain text", () => {
		expect(hasHtmlFormatting("<p>Hello<br>world</p><div>Second paragraph</div>")).toBe(false);
		expect(hasHtmlFormatting("<p>Literal &lt;b&gt; tags</p>")).toBe(false);
		expect(hasHtmlFormatting("<pre>Hello\n\n  indented line</pre>")).toBe(false);
	});

	test("keeps an HTML part for visible formatting", () => {
		for (const html of [
			"<p><strong>Important</strong></p>",
			'<p style="color:#c00;font-size:16px">Styled text</p>',
			'<p><a href="https://example.com">Link</a></p>',
			'<p><img src="https://example.com/logo.png" alt="Logo"></p>',
			"<ul><li>One</li></ul>",
			"<blockquote>Reply</blockquote>",
		]) {
			expect(hasHtmlFormatting(html)).toBe(true);
		}
	});

	test("uses a single plain text part inside an encrypted message", () => {
		const mime = new TextDecoder().decode(
			buildMime({
				from: { name: "Sender", address: "sender@example.com" },
				to: ["recipient@example.com"],
				cc: [],
				bcc: [],
				subject: "Plain message",
				text: "Hello",
				html: "",
				attachments: [],
			}),
		);

		expect(mime).toContain("Content-Type: text/plain");
		expect(mime).not.toContain("multipart/alternative");
		expect(mime).not.toContain("text/html");
	});
});
