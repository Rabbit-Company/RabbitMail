const KEPT = new Set([
	"P",
	"DIV",
	"BR",
	"B",
	"STRONG",
	"I",
	"EM",
	"U",
	"S",
	"STRIKE",
	"A",
	"UL",
	"OL",
	"LI",
	"BLOCKQUOTE",
	"H1",
	"H2",
	"H3",
	"PRE",
	"CODE",
	"HR",
	"TABLE",
	"THEAD",
	"TBODY",
	"TR",
	"TD",
	"TH",
]);
const DROPPED = new Set([
	"SCRIPT",
	"STYLE",
	"HEAD",
	"TITLE",
	"META",
	"LINK",
	"IFRAME",
	"FRAME",
	"OBJECT",
	"EMBED",
	"SVG",
	"MATH",
	"TEMPLATE",
	"NOSCRIPT",
	"FORM",
	"INPUT",
	"BUTTON",
	"SELECT",
	"TEXTAREA",
	"IMG",
	"PICTURE",
	"VIDEO",
	"AUDIO",
	"CANVAS",
]);
const BLOCKS = new Set(["P", "DIV", "UL", "OL", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "PRE", "HR", "TABLE", "TR"]);
const QUOTE_STYLE = "margin:0 0 0 0.8ex;border-left:2px solid #ccc;padding-left:1ex";

function safeLink(value: string | null): string | null {
	const href = (value ?? "").trim();
	return /^(?:https?:|mailto:)/iu.test(href.replace(/[\u0000- ]/gu, "")) ? href : null;
}

function copyInto(source: Node, target: Node, output: Document, depth: number): void {
	if (depth > 64) {
		return;
	}

	for (const child of [...source.childNodes]) {
		if (child.nodeType === Node.TEXT_NODE) {
			target.appendChild(output.createTextNode(child.textContent ?? ""));
			continue;
		}

		if (child.nodeType !== Node.ELEMENT_NODE) {
			continue;
		}

		const element = child as Element;
		const tag = element.tagName.toUpperCase();

		if (DROPPED.has(tag)) {
			continue;
		}

		if (!KEPT.has(tag)) {
			copyInto(element, target, output, depth + 1);
			continue;
		}

		const copy = output.createElement(tag === "STRIKE" ? "s" : tag.toLowerCase());

		if (tag === "A") {
			const href = safeLink(element.getAttribute("href"));

			if (!href) {
				copyInto(element, target, output, depth + 1);
				continue;
			}

			copy.setAttribute("href", href);
		}

		copyInto(element, copy, output, depth + 1);
		target.appendChild(copy);
	}
}

export function sanitizeComposeHtml(html: string): string {
	const parsed = new DOMParser().parseFromString(html.slice(0, 4 * 1024 * 1024), "text/html");
	const output = document.implementation.createHTMLDocument("");
	const container = output.createElement("div");
	copyInto(parsed.body, container, output, 0);
	return container.innerHTML;
}

export function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);
}

export function textToHtml(text: string): string {
	return text
		.replace(/\r\n?/gu, "\n")
		.split(/\n{2,}/u)
		.map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/gu, "<br>")}</p>`)
		.join("");
}

function textOf(node: Node, lines: string[], prefix: string, listIndex: { value: number } | null): void {
	let current = "";
	const flush = () => {
		if (current.trim() || current.includes("\u0000")) {
			lines.push(
				`${prefix}${current
					.replace(/\u0000/gu, "")
					.replace(/[ \t]+/gu, " ")
					.trim()}`,
			);
		}

		current = "";
	};

	for (const child of [...node.childNodes]) {
		if (child.nodeType === Node.TEXT_NODE) {
			current += (child.textContent ?? "").replace(/\s+/gu, " ");
			continue;
		}

		if (child.nodeType !== Node.ELEMENT_NODE) {
			continue;
		}

		const element = child as Element;
		const tag = element.tagName.toUpperCase();

		if (tag === "PRE") {
			flush();
			lines.push(
				...(element.textContent ?? "")
					.replace(/\r\n?/gu, "\n")
					.split("\n")
					.map((line) => `${prefix}${line}`),
			);
			continue;
		}

		if (tag === "BR") {
			current += "\u0000";
			flush();
			continue;
		}

		if (tag === "A") {
			const label = element.textContent ?? "";
			const href = element.getAttribute("href") ?? "";
			current += href && href !== label && !href.startsWith("mailto:") ? `${label} (${href})` : label;
			continue;
		}

		if (!BLOCKS.has(tag)) {
			const inner: string[] = [];
			textOf(element, inner, "", null);
			current += inner.join(" ");
			continue;
		}

		flush();

		if (tag === "HR") {
			lines.push(`${prefix}----`);
		} else if (tag === "BLOCKQUOTE") {
			textOf(element, lines, `${prefix}> `, null);
		} else if (tag === "UL" || tag === "OL") {
			textOf(element, lines, prefix, tag === "OL" ? { value: 0 } : null);
		} else if (tag === "LI") {
			const inner: string[] = [];
			textOf(element, inner, "", null);
			const marker = listIndex ? `${(listIndex.value += 1)}. ` : "- ";
			inner.forEach((line, index) => lines.push(`${prefix}${index === 0 ? marker : "   "}${line}`));
		} else {
			textOf(element, lines, prefix, null);

			if (tag === "P" || tag === "H1" || tag === "H2" || tag === "H3" || tag === "TABLE") {
				lines.push(prefix.trimEnd());
			}
		}
	}

	flush();
}

export function htmlToText(html: string): string {
	const parsed = new DOMParser().parseFromString(html, "text/html");
	const lines: string[] = [];
	textOf(parsed.body, lines, "", null);
	return lines
		.join("\n")
		.replace(/\n{3,}/gu, "\n\n")
		.trim();
}

export function hasHtmlFormatting(sanitizedHtml: string): boolean {
	// Contenteditable uses p, div and br for line breaks. Preformatted text can also be represented in text/plain.
	return /<\/?(?!p\b|div\b|br\b|pre\b)[a-z][a-z0-9]*\b/iu.test(sanitizedHtml);
}

export function messageHtml(html: string): string {
	const parsed = new DOMParser().parseFromString(sanitizeComposeHtml(html), "text/html");

	for (const quote of parsed.querySelectorAll("blockquote")) {
		quote.setAttribute("style", QUOTE_STYLE);
	}

	return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${parsed.body.innerHTML}</body></html>`;
}
