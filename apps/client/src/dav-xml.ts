export interface DavResponse {
	href: string;
	status: number;
	props: string;
}

const NAME = "(?:[\\w.-]+:)?";

export function decodeXml(value: string): string {
	return value.replace(/&#(x[0-9a-f]+|\d+);|&(amp|lt|gt|quot|apos);/giu, (match, number: string | undefined, named: string | undefined) => {
		if (number) {
			const code = number[0]?.toLowerCase() === "x" ? Number.parseInt(number.slice(1), 16) : Number(number);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
		}
		return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[named?.toLowerCase() as "amp"] ?? match;
	});
}

export function escapeXml(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

function stripComments(xml: string): string {
	return xml.replace(/<!--[\s\S]*?-->/gu, "").replace(/<\?[\s\S]*?\?>/gu, "");
}

export function elements(xml: string, local: string): string[] {
	const pattern = new RegExp(`<(${NAME}${local})(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</\\1\\s*>)`, "giu");
	return [...stripComments(xml).matchAll(pattern)].map((match) => match[2] ?? "");
}

export function element(xml: string, local: string): string | undefined {
	return elements(xml, local)[0];
}

export function has(xml: string, local: string): boolean {
	return element(xml, local) !== undefined;
}

export function text(xml: string, local: string): string {
	const content = element(xml, local);
	if (content === undefined) return "";
	const trimmed = content.trim();
	const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/u.exec(trimmed);
	return cdata ? cdata[1]! : decodeXml(trimmed);
}

export function hrefIn(xml: string, local: string): string | undefined {
	const content = element(xml, local);
	if (content === undefined) return undefined;
	const href = text(content, "href");
	return href || undefined;
}

function statusOf(xml: string): number {
	const match = /HTTP\/[\d.]+\s+(\d{3})/u.exec(text(xml, "status"));
	return match ? Number(match[1]) : 0;
}

export function responses(xml: string): DavResponse[] {
	if (!new RegExp(`<${NAME}multistatus\\b`, "iu").test(xml)) throw new Error("The server sent an invalid answer");
	return elements(xml, "response").flatMap((response) => {
		const href = text(response, "href");
		if (!href) return [];
		const propstats = elements(response, "propstat");
		const props = propstats
			.filter((propstat) => {
				const status = statusOf(propstat);
				return status === 0 || (status >= 200 && status < 300);
			})
			.map((propstat) => element(propstat, "prop") ?? "")
			.join("");
		const direct = propstats.length === 0 ? statusOf(response) : 200;
		return [{ href, status: direct || 200, props }];
	});
}

export function components(props: string): string[] {
	const set = element(props, "supported-calendar-component-set");
	if (set === undefined) return [];
	return [...set.matchAll(/<(?:[\w.-]+:)?comp\b[^>]*\bname\s*=\s*["']([^"']+)["']/giu)].map((match) => match[1]!.toUpperCase());
}
