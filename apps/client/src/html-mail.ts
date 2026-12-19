const REMOVED_ELEMENTS = [
	"script",
	"iframe",
	"frame",
	"frameset",
	"object",
	"embed",
	"applet",
	"form",
	"input",
	"button",
	"select",
	"textarea",
	"link",
	"meta",
	"base",
	"noscript",
	"template",
	"svg",
	"math",
	"audio",
	"video",
	"source",
	"track",
].join(",");

export function sanitizeMailHtml(html: string): string {
	const parsed = new DOMParser().parseFromString(html, "text/html");
	parsed.querySelectorAll(REMOVED_ELEMENTS).forEach((node) => node.remove());

	for (const element of parsed.querySelectorAll("*")) {
		for (const attribute of [...element.attributes]) {
			const name = attribute.name.toLowerCase();
			const value = attribute.value.replace(/[\u0000- ]/gu, "").toLowerCase();

			if (
				name.startsWith("on") ||
				name === "srcdoc" ||
				name === "formaction" ||
				name === "ping" ||
				((name === "href" || name === "src" || name === "xlink:href" || name === "action") && !/^(?:https?:|mailto:|cid:|data:image\/|#)/u.test(value))
			) {
				element.removeAttribute(attribute.name);
			}
		}
	}

	for (const image of parsed.querySelectorAll("img")) {
		if (trackingPixel(image)) {
			image.remove();
		} else {
			image.setAttribute("referrerpolicy", "no-referrer");
		}
	}

	for (const anchor of parsed.querySelectorAll("a[href]")) {
		anchor.setAttribute("target", "_blank");
		anchor.setAttribute("rel", "noopener noreferrer nofollow");
	}

	return parsed.body.innerHTML;
}

function pixels(value: string | null): number | null {
	const match = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/iu.exec(value ?? "");
	return match ? Number(match[1]) : null;
}

function styleSize(style: string, property: "width" | "height"): number | null {
	const match = new RegExp(`(?:^|;)\\s*(?:max-)?${property}\\s*:\\s*(\\d+(?:\\.\\d+)?)\\s*px`, "iu").exec(style);
	return match ? Number(match[1]) : null;
}

function trackingPixel(image: Element): boolean {
	const source = image.getAttribute("src") ?? "";

	if (!/^\s*(?:https?:)?\/\//iu.test(source)) {
		return false;
	}

	const style = (image.getAttribute("style") ?? "").toLowerCase();
	const width = pixels(image.getAttribute("width")) ?? styleSize(style, "width");
	const height = pixels(image.getAttribute("height")) ?? styleSize(style, "height");

	return (
		(width !== null && width <= 2) ||
		(height !== null && height <= 2) ||
		/(?:^|;)\s*display\s*:\s*none/u.test(style) ||
		/(?:^|;)\s*visibility\s*:\s*hidden/u.test(style) ||
		/(?:^|;)\s*opacity\s*:\s*0(?:\.0*)?\s*(?:;|$)/u.test(style)
	);
}

export function hasRemoteContent(html: string): boolean {
	return (
		/<(?:img|input|source|video|table|td|th|body)\b[^>]*\b(?:src|srcset|background|poster)\s*=\s*["']?\s*(?:https?:)?\/\//iu.test(html) ||
		/url\(\s*["']?(?:https?:)?\/\//iu.test(html)
	);
}

const REMOTE_URL = /url\(\s*["']?(?:https?:)?\/\/[^)]*\)/giu;
const blockedCache = new Map<string, string>();

function withoutRemoteContent(html: string): string {
	const cached = blockedCache.get(html);

	if (cached !== undefined) {
		return cached;
	}

	const parsed = new DOMParser().parseFromString(html, "text/html");

	for (const element of parsed.querySelectorAll("[src], [srcset], [background], [poster]")) {
		for (const name of ["src", "background", "poster"]) {
			if (/^\s*(?:https?:)?\/\//iu.test(element.getAttribute(name) ?? "")) {
				element.removeAttribute(name);
			}
		}

		element.removeAttribute("srcset");
	}

	for (const element of parsed.querySelectorAll("[style]")) {
		element.setAttribute("style", (element.getAttribute("style") ?? "").replace(REMOTE_URL, "none"));
	}

	for (const style of parsed.querySelectorAll("style")) {
		style.textContent = (style.textContent ?? "").replace(/@import[^;]*;?/giu, "").replace(REMOTE_URL, "none");
	}

	const result = parsed.body.innerHTML;

	if (blockedCache.size >= 30) {
		blockedCache.clear();
	}

	blockedCache.set(html, result);
	return result;
}

export function mailFrameDocument(source: string, allowRemoteImages: boolean, wrapText = true): string {
	const clean = sanitizeMailHtml(source);
	const html = allowRemoteImages ? clean : withoutRemoteContent(clean);
	const images = allowRemoteImages ? "data: https: http:" : "data:";
	const wrapping = wrapText
		? "html,body{overflow-wrap:anywhere}body *{overflow-wrap:anywhere!important}pre{white-space:pre-wrap!important}img,table{max-width:100%!important}img{height:auto}td,th{overflow-wrap:anywhere!important}"
		: "html{overflow-x:auto}";
	return (
		`<!doctype html><html><head><meta charset="utf-8">` +
		`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${images}; style-src 'unsafe-inline'; font-src data:">` +
		`<meta name="referrer" content="no-referrer">` +
		`<base target="_blank">` +
		`<style>html,body{margin:0;padding:0;background:#fff;color:#131c2c;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}body{padding:2px}blockquote{margin:0 0 0 12px;padding-left:12px;border-left:3px solid #d9dde4;color:#5b626d}a{color:#2459c9}${wrapping}</style>` +
		`</head><body>${html}</body></html>`
	);
}
