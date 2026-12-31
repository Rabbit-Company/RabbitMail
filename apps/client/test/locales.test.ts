import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { plural, systemLanguage, t, useLanguage, type Catalog, type PluralForms } from "../src/i18n.ts";
import { languages, type Language } from "../src/languages.ts";

const sourceFolder = join(import.meta.dir, "../src");
const translated = (Object.keys(languages) as Language[]).filter((language) => language !== "en");
const categories = ["zero", "one", "two", "few", "many", "other"];
const regexBefore = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const regexAfterWord = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do"]);

interface SourceMessages {
	singles: Set<string>;
	plurals: Map<string, string>;
	dynamic: string[];
}

function unescape(body: string): string {
	return body.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, code: string) => {
		if (code.startsWith("u{")) return String.fromCodePoint(Number.parseInt(code.slice(2, -1), 16));
		if (code.startsWith("u") && code.length === 5) return String.fromCharCode(Number.parseInt(code.slice(1), 16));
		if (code.startsWith("x") && code.length === 3) return String.fromCharCode(Number.parseInt(code.slice(1), 16));
		return { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0", "\n": "" }[code] ?? code;
	});
}

function scan(code: string, file: string, found: SourceMessages): void {
	const stack: Array<"template" | "brace"> = [];
	let index = 0;
	let last = "";
	let word = "";

	const space = (): void => {
		while (index < code.length && /\s/.test(code[index]!)) index += 1;
	};

	const quoted = (): string | null => {
		const quote = code[index];
		if (quote !== '"' && quote !== "'" && quote !== "`") return null;
		let end = index + 1;

		while (end < code.length && code[end] !== quote) {
			if (quote === "`" && code[end] === "$" && code[end + 1] === "{") return null;
			end += code[end] === "\\" ? 2 : 1;
		}

		const text = unescape(code.slice(index + 1, end));
		index = end + 1;
		return text;
	};

	const skipQuoted = (quote: string): void => {
		index += 1;
		while (index < code.length && code[index] !== quote) index += code[index] === "\\" ? 2 : 1;
		index += 1;
	};

	const skipRegex = (): void => {
		let inClass = false;
		index += 1;

		while (index < code.length && (inClass || code[index] !== "/") && code[index] !== "\n") {
			if (code[index] === "\\") index += 1;
			else if (code[index] === "[") inClass = true;
			else if (code[index] === "]") inClass = false;
			index += 1;
		}

		index += 1;
	};

	const template = (): void => {
		while (index < code.length) {
			if (code[index] === "\\") {
				index += 2;
			} else if (code[index] === "`") {
				index += 1;
				stack.pop();
				last = "`";
				return;
			} else if (code[index] === "$" && code[index + 1] === "{") {
				index += 2;
				stack.push("brace");
				last = "{";
				return;
			} else {
				index += 1;
			}
		}
	};

	const literal = (name: string, line: number): string | null => {
		space();
		const text = quoted();
		const declared = /^[A-Za-z_$][\w$]*\??\s*:/.test(code.slice(index, index + 80));
		if (text === null && !declared) found.dynamic.push(`${file}:${line} ${name}`);
		return text;
	};

	const call = (name: string, line: number): void => {
		if (name === "t") {
			const key = literal(name, line);
			if (key !== null) found.singles.add(key);
			return;
		}

		let depth = 0;

		while (index < code.length && (depth > 0 || code[index] !== ",")) {
			const char = code[index]!;

			if (char === '"' || char === "'" || char === "`") {
				skipQuoted(char);
				continue;
			}

			if (char === "(" || char === "[" || char === "{") depth += 1;
			if (char === ")" || char === "]" || char === "}") depth -= 1;
			index += 1;
		}

		index += 1;
		const one = literal(name, line);
		space();
		index += 1;
		const other = one === null ? null : literal(name, line);
		if (one !== null && other !== null) found.plurals.set(other, one);
	};

	while (index < code.length) {
		const char = code[index]!;

		if (stack.at(-1) === "template") {
			template();
		} else if (char === "/" && code[index + 1] === "/") {
			while (index < code.length && code[index] !== "\n") index += 1;
		} else if (char === "/" && code[index + 1] === "*") {
			index = code.indexOf("*/", index) + 2;
		} else if (char === '"' || char === "'") {
			skipQuoted(char);
			last = char;
			word = "";
		} else if (char === "`") {
			index += 1;
			stack.push("template");
		} else if (char === "/" && (last === "" || regexBefore.has(last) || regexAfterWord.has(word))) {
			skipRegex();
			last = "/";
			word = "";
		} else if (/[A-Za-z_$]/.test(char)) {
			const start = index;
			while (index < code.length && /[\w$]/.test(code[index]!)) index += 1;
			const name = code.slice(start, index);
			const member = last === ".";
			last = "a";
			word = name;

			if (!member && (name === "t" || name === "plural") && code[index] === "(") {
				index += 1;
				call(name, code.slice(0, start).split("\n").length);
				last = '"';
				word = "";
			}
		} else {
			if (char === "{") stack.push("brace");
			if (char === "}" && stack.at(-1) === "brace") stack.pop();
			if (!/\s/.test(char)) {
				last = char;
				word = "";
			}
			index += 1;
		}
	}
}

function sourceMessages(): SourceMessages {
	const found: SourceMessages = { singles: new Set(), plurals: new Map(), dynamic: [] };

	for (const file of readdirSync(sourceFolder)
		.filter((name) => name.endsWith(".ts"))
		.sort()) {
		scan(readFileSync(join(sourceFolder, file), "utf8"), file, found);
	}

	return found;
}

function catalog(language: Language): Catalog["messages"] {
	return (JSON.parse(readFileSync(join(sourceFolder, "locales", `${language}.json`), "utf8")) as Catalog).messages;
}

function placeholders(text: string): string[] {
	return [...new Set(text.match(/\{\w+\}/g) ?? [])].sort();
}

function tags(text: string): string[] {
	return (text.match(/<\/?[a-zA-Z][^>]*>/g) ?? []).sort();
}

function markupProblem(source: string, text: string): string | null {
	if (text.trim() === "") return "is empty";
	if (tags(source).join() !== tags(text).join()) return "changes the HTML tags";

	for (const char of ['"', "<", ">", "&"]) {
		if (text.includes(char) && !source.includes(char)) return `adds ${char}`;
	}

	return null;
}

const source = sourceMessages();

describe("messages in the source", () => {
	test("are written as plain text the catalogues can use as keys", () => {
		expect(source.dynamic).toEqual([]);
		expect(source.singles.size).toBeGreaterThan(1500);
		expect(source.plurals.size).toBeGreaterThan(30);
		expect([...source.singles].filter((key) => source.plurals.has(key))).toEqual([]);
	});
});

describe.each(translated)("the %s catalogue", (language) => {
	const messages = catalog(language);
	const keys = Object.keys(messages);

	test("has every message of the source and nothing else", () => {
		expect([...source.singles, ...source.plurals.keys()].filter((key) => messages[key] === undefined)).toEqual([]);
		expect(keys.filter((key) => !source.singles.has(key) && !source.plurals.has(key))).toEqual([]);
	});

	test("keeps placeholders and markup in single messages", () => {
		const problems: string[] = [];

		for (const key of source.singles) {
			const text = messages[key];

			if (typeof text !== "string") {
				problems.push(`${key}: is not text`);
				continue;
			}

			if (text.trim() !== text && key.trim() === key) problems.push(`${key}: has outer spaces`);
			if (placeholders(key).join() !== placeholders(text).join()) problems.push(`${key}: changes the placeholders`);
			const markup = markupProblem(key, text);
			if (markup) problems.push(`${key}: ${markup}`);
		}

		expect(problems).toEqual([]);
	});

	test("has the plural forms the language needs", () => {
		const needed = new Intl.PluralRules(language).resolvedOptions().pluralCategories;
		const problems: string[] = [];

		for (const key of source.plurals.keys()) {
			const forms = messages[key];

			if (typeof forms !== "object") {
				problems.push(`${key}: has no plural forms`);
				continue;
			}

			const allowed = placeholders(key);

			for (const category of needed) {
				if (typeof (forms as PluralForms)[category] !== "string") problems.push(`${key}: misses ${category}`);
			}

			for (const [category, text] of Object.entries(forms)) {
				if (!categories.includes(category)) problems.push(`${key}: unknown form ${category}`);
				if (placeholders(text).some((name) => !allowed.includes(name))) problems.push(`${key}: ${category} adds a placeholder`);
				if (allowed.some((name) => name !== "{count}" && !text.includes(name))) problems.push(`${key}: ${category} drops a placeholder`);
				const markup = markupProblem(key, text);
				if (markup) problems.push(`${key}: ${category} ${markup}`);
			}
		}

		expect(problems).toEqual([]);
	});
});

describe("translating", () => {
	afterEach(() => useLanguage("en"));

	test("English uses the text in the source", () => {
		expect(t("Send")).toBe("Send");
		expect(t("Delete {name}?", { name: "Notes" })).toBe("Delete Notes?");
		expect(t("Delete {name}?")).toBe("Delete {name}?");
		expect(plural(1, "{count} message", "{count} messages")).toBe("1 message");
		expect(plural(0, "{count} message", "{count} messages")).toBe("0 messages");
		expect(plural(1234, "{count} message", "{count} messages")).toBe("1,234 messages");
	});

	test("a catalogue replaces the text and keeps what it does not know", () => {
		useLanguage("de", { messages: { "Delete {name}?": "{name} löschen?", "{count} messages": { one: "{count} Nachricht", other: "{count} Nachrichten" } } });
		expect(t("Delete {name}?", { name: "Notizen" })).toBe("Notizen löschen?");
		expect(t("Not in the catalogue")).toBe("Not in the catalogue");
		expect(plural(1, "{count} message", "{count} messages")).toBe("1 Nachricht");
		expect(plural(5, "{count} message", "{count} messages")).toBe("5 Nachrichten");
		expect(plural(2, "{count} reply", "{count} replies")).toBe("2 replies");
	});

	test("Slovenian picks between its four plural forms", () => {
		useLanguage("sl", { messages: catalog("sl") });
		expect(plural(1, "{count} message", "{count} messages")).toBe("1 sporočilo");
		expect(plural(2, "{count} message", "{count} messages")).toBe("2 sporočili");
		expect(plural(3, "{count} message", "{count} messages")).toBe("3 sporočila");
		expect(plural(5, "{count} message", "{count} messages")).toBe("5 sporočil");
		expect(plural(101, "{count} message", "{count} messages")).toBe("101 sporočilo");
	});

	test("the device language decides when nothing was chosen", () => {
		expect(systemLanguage(["sl-SI", "en-US"])).toBe("sl");
		expect(systemLanguage(["it-IT", "de-AT", "fr"])).toBe("de");
		expect(systemLanguage(["ES"])).toBe("es");
		expect(systemLanguage(["ja-JP"])).toBe("en");
		expect(systemLanguage([])).toBe("en");
	});
});
