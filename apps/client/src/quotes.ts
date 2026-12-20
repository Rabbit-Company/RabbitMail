import { mailHtmlContent } from "./html-mail.ts";

const ATTRIBUTION_VERBS = [
	"wrote",
	"schrieb",
	"a écrit",
	"escribió",
	"scrisse",
	"escreveu",
	"napisal",
	"napisala",
	"napisal(a)",
	"napisał",
	"napisała",
	"написал",
	"написала",
	"skrev",
	"schreef",
	"kirjoitti",
	"napsal",
	"napsala",
];
const ATTRIBUTION = new RegExp(`(?:^|\\s)(?:${ATTRIBUTION_VERBS.map((verb) => verb.replace(/[()]/gu, "\\$&")).join("|")})(?=[\\s:]|$).*:\\s*$`, "iu");
const OUTLOOK_DIVIDER = /^\s*-{2,}\s*(?:original message|ursprüngliche nachricht|originalno sporočilo|message d'origine|mensaje original)\s*-{2,}\s*$/iu;
const QUOTE_SELECTORS = [
	".gmail_quote_container",
	".gmail_quote",
	".protonmail_quote",
	".yahoo_quoted",
	"#divRplyFwdMsg",
	"#appendonsend",
	"blockquote[type='cite']",
	".moz-cite-prefix",
];

export interface QuotedText {
	main: string[];
	quoted: string[];
}

function quoteLine(line: string): boolean {
	return /^\s*>/u.test(line);
}

function blank(line: string): boolean {
	return line.trim() === "";
}

export function splitQuotedText(paragraphs: readonly string[]): QuotedText | null {
	const lines = paragraphs.join("\n\n").split("\n");
	let cut = lines.length;

	while (cut > 0 && (quoteLine(lines[cut - 1]!) || blank(lines[cut - 1]!))) {
		cut -= 1;
	}

	const quotedLines = lines.slice(cut).filter(quoteLine).length;

	if (quotedLines === 0) {
		const divider = lines.findIndex((line) => OUTLOOK_DIVIDER.test(line));
		return divider > 0 ? finish(lines, divider) : null;
	}

	let start = cut;

	while (start > 0 && blank(lines[start - 1]!)) {
		start -= 1;
	}

	const attribution = start - 1;

	if (attribution >= 0 && ATTRIBUTION.test(lines[attribution]!)) {
		start = attribution;

		if (start > 0 && !/^\s*on\b/iu.test(lines[start]!) && /^\s*on\b/iu.test(lines[start - 1]!) && !blank(lines[start - 1]!)) {
			start -= 1;
		}
	}

	return finish(lines, start);
}

function finish(lines: string[], start: number): QuotedText | null {
	const main = paragraphsOf(lines.slice(0, start));

	if (main.length === 0) {
		return null;
	}

	return { main, quoted: paragraphsOf(lines.slice(start)) };
}

function paragraphsOf(lines: string[]): string[] {
	return lines
		.join("\n")
		.split(/\n{2,}/u)
		.map((paragraph) => paragraph.trim())
		.filter(Boolean);
}

function meaningful(node: Node): boolean {
	if ((node.textContent ?? "").replace(/[\s\u00a0\u200b]+/gu, "") !== "") {
		return true;
	}

	return node instanceof Element && (node.matches("img, video, table") || node.querySelector("img, video, table") !== null);
}

function attributionBefore(element: Element): Element | null {
	let previous = element.previousElementSibling;

	while (previous && !meaningful(previous)) {
		previous = previous.previousElementSibling;
	}

	return previous && previous.textContent && ATTRIBUTION.test(previous.textContent.trim()) ? previous : null;
}

const DIVIDERS = "#divRplyFwdMsg, #appendonsend";

function quoteStart(body: HTMLElement): { start: Element; divider: boolean } | null {
	const marked = body.querySelector(QUOTE_SELECTORS.join(","));

	if (marked) {
		const start = marked.matches(".moz-cite-prefix, blockquote[type='cite']") ? (attributionBefore(marked) ?? marked) : marked;
		const rule = start.previousElementSibling;
		return { start: rule?.tagName === "HR" ? rule : start, divider: marked.matches(DIVIDERS) };
	}

	for (const quote of body.querySelectorAll("blockquote")) {
		const attribution = attributionBefore(quote);

		if (attribution) {
			return { start: attribution, divider: false };
		}
	}

	return null;
}

export function splitQuotedHtml(html: string): string | null {
	const parsed = new DOMParser().parseFromString(html, "text/html");
	const found = quoteStart(parsed.body);

	if (!found) {
		return null;
	}

	const { start, divider } = found;

	if (!divider) {
		const after = parsed.createRange();
		after.setStartAfter(start);
		after.setEndAfter(parsed.body.lastChild ?? start);
		const trailing = after.cloneContents();

		for (const quote of trailing.querySelectorAll(QUOTE_SELECTORS.join(",") + ",blockquote")) {
			quote.remove();
		}

		if (meaningful(trailing)) {
			return null;
		}
	}

	const removal = parsed.createRange();
	removal.setStartBefore(start);
	removal.setEndAfter(parsed.body.lastChild ?? start);
	removal.deleteContents();

	if (!meaningful(parsed.body)) {
		return null;
	}

	return mailHtmlContent(parsed);
}

const PREVIEW_QUOTE = new RegExp(
	`\\s(?:on|am|le|el|il|em|dne|op|den|в)\\s[^]{4,240}?(?:${ATTRIBUTION_VERBS.map((verb) => verb.replace(/[()]/gu, "\\$&")).join("|")})(?=[\\s:])[^:]{0,80}:|\\s-{2,}\\s*original message`,
	"iu",
);

export function previewWithoutQuote(preview: string): string {
	const match = PREVIEW_QUOTE.exec(preview);
	return match && match.index > 0 ? preview.slice(0, match.index).trimEnd() : preview;
}
