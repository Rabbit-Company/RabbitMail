export interface MailLabel {
	keyword: string;
	name: string;
	color: string;
}

export const MAX_LABELS = 100;
export const MAX_LABEL_NAME_LENGTH = 40;
export const MAX_KEYWORD_LENGTH = 64;
export const LABEL_COLORS = ["#d93f3f", "#e8833a", "#d4a514", "#3c9a5f", "#2f9db5", "#2f6fec", "#7d55d6", "#c2459a", "#6b7280"] as const;
export const DEFAULT_LABEL_COLOR = "#6b7280";

const KEYWORD = /^[A-Za-z0-9$_.&+,-]{1,64}$/u;
const FLAG = /^\\?[A-Za-z0-9$_.&+,-]{1,64}$/u;
const COLOR = /^#[0-9a-f]{6}$/u;
const NOT_LABELS = new Set(["junk", "nonjunk", "notjunk", "forwarded", "redirected"]);
const THUNDERBIRD: Record<string, MailLabel> = {
	$label1: { keyword: "$label1", name: "Important", color: "#d93f3f" },
	$label2: { keyword: "$label2", name: "Work", color: "#e8833a" },
	$label3: { keyword: "$label3", name: "Personal", color: "#3c9a5f" },
	$label4: { keyword: "$label4", name: "To do", color: "#2f6fec" },
	$label5: { keyword: "$label5", name: "Later", color: "#7d55d6" },
};

export function isKeyword(value: string): boolean {
	return KEYWORD.test(value);
}

export function isFlag(value: string): boolean {
	return FLAG.test(value);
}

export function isLabelKeyword(value: string): boolean {
	if (!isKeyword(value)) {
		return false;
	}

	const lower = value.toLowerCase();
	return lower in THUNDERBIRD || (!lower.startsWith("$") && !NOT_LABELS.has(lower));
}

export function labelKeywords(flags: readonly string[]): string[] {
	return flags.filter(isLabelKeyword);
}

export function validLabelColor(value: unknown): value is string {
	return typeof value === "string" && COLOR.test(value);
}

function base64(bytes: number[]): string {
	return btoa(String.fromCharCode(...bytes))
		.replace(/=+$/u, "")
		.replaceAll("/", ",");
}

export function encodeModifiedUtf7(value: string): string {
	let output = "";
	let pending: number[] = [];
	const flush = () => {
		if (pending.length > 0) {
			output += `&${base64(pending)}-`;
			pending = [];
		}
	};

	for (const char of value) {
		const code = char.codePointAt(0)!;

		if (code >= 0x20 && code <= 0x7e) {
			flush();
			output += char === "&" ? "&-" : char;
			continue;
		}

		for (let index = 0; index < char.length; index += 1) {
			const unit = char.charCodeAt(index);
			pending.push(unit >> 8, unit & 0xff);
		}
	}

	flush();
	return output;
}

export function decodeModifiedUtf7(value: string): string {
	return value.replace(/&([A-Za-z0-9+,]*)-/gu, (_, encoded: string) => {
		if (encoded === "") {
			return "&";
		}

		try {
			const binary = atob(encoded.replaceAll(",", "/") + "=".repeat((4 - (encoded.length % 4)) % 4));
			let text = "";

			for (let index = 0; index + 1 < binary.length; index += 2) {
				text += String.fromCharCode((binary.charCodeAt(index) << 8) | binary.charCodeAt(index + 1));
			}

			return text;
		} catch {
			return `&${encoded}-`;
		}
	});
}

export function cleanLabelName(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}

	const name = value.replace(/\s+/gu, " ").trim();
	return name.length > 0 && name.length <= MAX_LABEL_NAME_LENGTH && !/[\0-\x1f\x7f]/u.test(name) ? name : null;
}

export function keywordForLabel(name: string): string | null {
	const keyword = encodeModifiedUtf7(name.toLowerCase()).replace(/[^A-Za-z0-9$_.&+,-]/gu, "_");
	return keyword.length <= MAX_KEYWORD_LENGTH && isLabelKeyword(keyword) ? keyword : null;
}

export function fallbackLabel(keyword: string): MailLabel {
	const known = THUNDERBIRD[keyword.toLowerCase()];

	if (known) {
		return { ...known, keyword };
	}

	const name = decodeModifiedUtf7(keyword).replaceAll("_", " ").trim() || keyword;
	return { keyword, name: name.charAt(0).toUpperCase() + name.slice(1), color: DEFAULT_LABEL_COLOR };
}
