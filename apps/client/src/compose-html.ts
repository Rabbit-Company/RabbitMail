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

function safeClassList(value: string | null): string {
	return (value ?? "")
		.split(/\s+/u)
		.filter((name) => /^[a-z0-9_-]{1,80}$/iu.test(name))
		.slice(0, 20)
		.join(" ");
}

function safeCssValue(value: string): boolean {
	return value.length <= 500 && !/(?:url|var|expression)\s*\(|[@\\<>\u0000-\u001f\u007f]/iu.test(value);
}

function safeCssRules(rules: CSSRuleList): string {
	const output: string[] = [];

	for (const rule of rules) {
		if (rule instanceof CSSStyleRule) {
			const selector = rule.selectorText;
			if (selector.length > 500 || /[<>@\\\u0000-\u001f\u007f]/u.test(selector)) continue;
			const declarations: string[] = [];

			for (let index = 0; index < rule.style.length; index += 1) {
				const name = rule.style.item(index).toLowerCase();
				const value = rule.style.getPropertyValue(name).trim();
				if (!/^-?[a-z][a-z0-9-]*$/u.test(name) || name.startsWith("--") || name === "behavior" || name === "-moz-binding" || !safeCssValue(value)) continue;
				declarations.push(`${name}:${value}${rule.style.getPropertyPriority(name) === "important" ? "!important" : ""}`);
			}

			if (declarations.length > 0) output.push(`${selector}{${declarations.join(";")}}`);
		} else if (rule instanceof CSSMediaRule) {
			const condition = rule.conditionText;
			if (condition.length > 200 || /[<>@\\\u0000-\u001f\u007f]/u.test(condition)) continue;
			const nested = safeCssRules(rule.cssRules);
			if (nested) output.push(`@media ${condition}{${nested}}`);
		}
	}

	return output.join("\n");
}

function safeStylesheet(css: string): string {
	if (css.length > 500_000) return "";

	try {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(css);
		return safeCssRules(sheet.cssRules);
	} catch {
		return "";
	}
}

function copySize(source: Element, target: Element, name: "width" | "height"): void {
	const value = source.getAttribute(name)?.trim();
	if (value && /^(?:\d{1,4}|\d{1,3}%)$/u.test(value)) target.setAttribute(name, value);
}

function copyInto(source: Node, target: Node, output: Document, depth: number, preserveClasses = false): void {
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
			copyInto(element, target, output, depth + 1, preserveClasses);
			continue;
		}

		const copy = output.createElement(tag === "STRIKE" ? "s" : tag === "FONT" ? "span" : tag.toLowerCase());
		if (preserveClasses) {
			const classes = safeClassList(element.getAttribute("class"));
			if (classes) copy.setAttribute("class", classes);
			const id = element.getAttribute("id");
			if (id && /^[a-z][a-z0-9_-]{0,79}$/iu.test(id)) copy.setAttribute("id", id);
		}

		if (tag === "A") {
			const href = safeLink(element.getAttribute("href"));

			if (!href) {
				copyInto(element, target, output, depth + 1, preserveClasses);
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
			const sizes = ["", "10px", "13px", "16px", "18px", "24px", "32px", "48px"];
			const size = Number(element.getAttribute("size"));
			if (!copy.style.fontSize && Number.isInteger(size) && size >= 1 && size <= 7) copy.style.fontSize = sizes[size] ?? "";
		}

		if (tag !== "IMG") copyInto(element, copy, output, depth + 1, preserveClasses);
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

export function isHtmlDocument(html: string): boolean {
	return /<!doctype\s+html\b|<html\b|<head\b|<style\b/iu.test(html);
}

export function isVisualEditorDocument(html: string): boolean {
	// messageHtml wraps visual-editor fragments in this minimal document for MIME storage.
	// Keep recognizing existing saved drafts, which have no explicit editor marker.
	return /^\s*(?:<!doctype\s+html\s*>\s*)?<html\s*>\s*<head\s*>\s*<meta\s+charset\s*=\s*["']?utf-8["']?\s*\/?>\s*<\/head\s*>\s*<body\s*>[\s\S]*<\/body\s*>\s*<\/html\s*>\s*$/iu.test(
		html,
	);
}

export function sanitizeEmailDocument(html: string): string {
	const parsed = new DOMParser().parseFromString(html.slice(0, 4 * 1024 * 1024), "text/html");
	const output = document.implementation.createHTMLDocument("");
	copyInto(parsed.body, output.body, output, 0, true);
	copyStyle(parsed.body, output.body);
	const bodyClass = safeClassList(parsed.body.getAttribute("class"));
	if (bodyClass) output.body.className = bodyClass;
	const css = [...parsed.querySelectorAll("style")]
		.map((style) => safeStylesheet(style.textContent ?? ""))
		.filter(Boolean)
		.join("\n");
	const style = css ? `<style>${css}</style>` : "";
	return `<!doctype html><html><head><meta charset="utf-8">${style}</head><body${output.body.className ? ` class="${output.body.className}"` : ""}${output.body.getAttribute("style") ? ` style="${escapeHtml(output.body.getAttribute("style") ?? "")}"` : ""}>${output.body.innerHTML}</body></html>`;
}

export function emailDocumentFragment(html: string): string {
	const parsed = new DOMParser().parseFromString(sanitizeEmailDocument(html), "text/html");
	const stylesheet = parsed.head.querySelector("style")?.textContent ?? "";
	const originalStyles = new Map<HTMLElement, string>();

	for (const element of [parsed.body, ...parsed.body.querySelectorAll<HTMLElement>("*")]) {
		originalStyles.set(element, element.getAttribute("style") ?? "");
		element.removeAttribute("style");
	}

	if (stylesheet) {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(stylesheet);

		for (const rule of sheet.cssRules) {
			if (!(rule instanceof CSSStyleRule)) continue;
			try {
				for (const element of parsed.querySelectorAll<HTMLElement>(rule.selectorText)) {
					for (let index = 0; index < rule.style.length; index += 1) {
						const name = rule.style.item(index);
						element.style.setProperty(name, rule.style.getPropertyValue(name), rule.style.getPropertyPriority(name));
					}
				}
			} catch {
				continue;
			}
		}
	}

	for (const [element, style] of originalStyles) {
		if (style) element.style.cssText += `;${style}`;
	}

	return sanitizeComposeHtml(`<div style="${escapeHtml(parsed.body.getAttribute("style") ?? "")}">${parsed.body.innerHTML}</div>`);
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
