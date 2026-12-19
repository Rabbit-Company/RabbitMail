const KEPT = new Set([
	"P",
	"DIV",
	"SPAN",
	"FONT",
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
	"IMG",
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
	"PICTURE",
	"VIDEO",
	"AUDIO",
	"CANVAS",
]);
const BLOCKS = new Set(["P", "DIV", "UL", "OL", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "PRE", "HR", "TABLE", "TR"]);
const SAFE_STYLES = new Set([
	"background-color",
	"border",
	"border-bottom",
	"border-collapse",
	"border-color",
	"border-left",
	"border-right",
	"border-spacing",
	"border-style",
	"border-top",
	"border-width",
	"color",
	"font",
	"font-family",
	"font-size",
	"font-style",
	"font-weight",
	"height",
	"letter-spacing",
	"line-height",
	"margin",
	"margin-bottom",
	"margin-left",
	"margin-right",
	"margin-top",
	"max-width",
	"min-width",
	"padding",
	"padding-bottom",
	"padding-left",
	"padding-right",
	"padding-top",
	"text-align",
	"text-decoration",
	"text-decoration-color",
	"text-decoration-line",
	"text-transform",
	"vertical-align",
	"white-space",
	"width",
]);

function safeLink(value: string | null): string | null {
	const href = (value ?? "").trim();
	if (!href || /[\u0000-\u001f\u007f]/u.test(href)) return null;

	try {
		const url = new URL(href);
		return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:" ? url.href : null;
	} catch {
		return null;
	}
}

function safeImage(value: string | null): string | null {
	const src = (value ?? "").trim();
	if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/iu.test(src) && src.length <= 1_500_000) return src;
	const url = safeLink(src);
	return url && /^https?:/u.test(url) ? url : null;
}

function copyStyle(source: Element, target: HTMLElement): void {
	const input = (source as HTMLElement).style;

	for (let index = 0; index < input.length; index += 1) {
		const name = input.item(index).toLowerCase();
		const value = input.getPropertyValue(name).trim();
		if (!SAFE_STYLES.has(name) || !value || value.length > 200 || /(?:url|var|expression)\s*\(|[@\\\u0000-\u001f\u007f]/iu.test(value)) continue;
		target.style.setProperty(name, value);
	}
}

function copySize(source: Element, target: Element, name: "width" | "height"): void {
	const value = source.getAttribute(name)?.trim();
	if (value && /^(?:\d{1,4}|\d{1,3}%)$/u.test(value)) target.setAttribute(name, value);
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

		const copy = output.createElement(tag === "STRIKE" ? "s" : tag === "FONT" ? "span" : tag.toLowerCase());

		if (tag === "A") {
			const href = safeLink(element.getAttribute("href"));

			if (!href) {
				copyInto(element, target, output, depth + 1);
				continue;
			}

			copy.setAttribute("href", href);
		}
		if (tag === "IMG") {
			const src = safeImage(element.getAttribute("src"));
			if (!src) continue;
			copy.setAttribute("src", src);
			copy.setAttribute("alt", (element.getAttribute("alt") ?? "").slice(0, 300));
			copy.setAttribute("referrerpolicy", "no-referrer");
			copySize(element, copy, "width");
			copySize(element, copy, "height");
		}
		if (tag === "TD" || tag === "TH") {
			for (const name of ["colspan", "rowspan"] as const) {
				const value = Number(element.getAttribute(name));
				if (Number.isInteger(value) && value >= 1 && value <= 50) copy.setAttribute(name, String(value));
			}
		}
		if (tag === "IMG" || tag === "TABLE" || tag === "TD" || tag === "TH") {
			copySize(element, copy, "width");
			copySize(element, copy, "height");
		}
		const direction = element.getAttribute("dir")?.toLowerCase();
		if (direction === "ltr" || direction === "rtl" || direction === "auto") copy.setAttribute("dir", direction);
		if (tag === "TABLE") {
			for (const name of ["cellpadding", "cellspacing", "border"] as const) {
				const raw = element.getAttribute(name);
				if (raw === null) continue;
				const value = Number(raw);
				if (Number.isInteger(value) && value >= 0 && value <= 50) copy.setAttribute(name, String(value));
			}
		}
		copyStyle(element, copy as HTMLElement);
		const align = element.getAttribute("align")?.toLowerCase();
		if (align === "left" || align === "center" || align === "right") (copy as HTMLElement).style.textAlign = align;
		if (tag === "FONT") {
			const color = element.getAttribute("color");
			if (color && /^[#a-z0-9(),.%\s-]{1,60}$/iu.test(color)) (copy as HTMLElement).style.color = color;
			const face = element.getAttribute("face");
			if (face && /^[a-z0-9,\s"'-]{1,120}$/iu.test(face)) (copy as HTMLElement).style.fontFamily = face;
		}

		if (tag !== "IMG") copyInto(element, copy, output, depth + 1);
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
		if (tag === "IMG") {
			current += element.getAttribute("alt") || "[Image]";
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
	return /<\/?(?!p\b|div\b|br\b|pre\b)[a-z][a-z0-9]*\b|<[a-z][^>]*\sstyle=/iu.test(sanitizedHtml);
}

export function messageHtml(html: string): string {
	const parsed = new DOMParser().parseFromString(sanitizeComposeHtml(html), "text/html");

	for (const quote of parsed.querySelectorAll("blockquote")) {
		const style = (quote as HTMLElement).style;
		if (!style.marginLeft) style.marginLeft = "0.8ex";
		if (!style.borderLeft) style.borderLeft = "2px solid #ccc";
		if (!style.paddingLeft) style.paddingLeft = "1ex";
	}

	return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body>${parsed.body.innerHTML}</body></html>`;
}
