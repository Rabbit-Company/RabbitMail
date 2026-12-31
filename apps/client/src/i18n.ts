import { isLanguage, languages, type Language } from "./languages.ts";

export type PluralForms = Partial<Record<Intl.LDMLPluralRule, string>> & { other: string };

export interface Catalog {
	messages: Partial<Record<string, string | PluralForms>>;
}

export type Values = Record<string, string | number>;

export { isLanguage, languages, type Language };

const LANGUAGE_KEY = "rabbitmail.language";

const loaders: Record<Exclude<Language, "en">, () => Promise<{ default: unknown }>> = {
	de: () => import("./locales/de.json"),
	es: () => import("./locales/es.json"),
	fr: () => import("./locales/fr.json"),
	sl: () => import("./locales/sl.json"),
};

let current: Language = "en";
let messages: Catalog["messages"] = {};
let tag = "en";
let rules = new Intl.PluralRules("en");
let numbers = new Intl.NumberFormat("en");

function preferred(): readonly string[] {
	if (typeof navigator === "undefined") {
		return [];
	}

	return (navigator.languages ?? [navigator.language]).filter((item) => typeof item === "string" && item !== "");
}

function regional(language: Language): string {
	try {
		const region = new Intl.Locale(preferred()[0] ?? "").region;
		return region ? `${language}-${region}` : language;
	} catch {
		return language;
	}
}

export function systemLanguage(tags: readonly string[] = preferred()): Language {
	for (const item of tags) {
		const base = item.toLowerCase().split("-")[0];

		if (isLanguage(base)) {
			return base;
		}
	}

	return "en";
}

export function languageChoice(): Language | "system" {
	const stored = typeof localStorage === "undefined" ? null : localStorage.getItem(LANGUAGE_KEY);
	return isLanguage(stored) ? stored : "system";
}

export function chooseLanguage(choice: string): void {
	if (isLanguage(choice)) {
		localStorage.setItem(LANGUAGE_KEY, choice);
	} else {
		localStorage.removeItem(LANGUAGE_KEY);
	}
}

export function resolveLanguage(choice: string): Language {
	return isLanguage(choice) ? choice : systemLanguage();
}

export function useLanguage(language: Language, catalog: Catalog = { messages: {} }): void {
	current = language;
	messages = language === "en" ? {} : catalog.messages;
	tag = preferred().find((item) => item.toLowerCase().split("-")[0] === language) ?? regional(language);
	rules = new Intl.PluralRules(language);
	numbers = new Intl.NumberFormat(tag);

	if (typeof document !== "undefined") {
		document.documentElement.lang = language;
	}
}

export async function loadLanguage(choice: string = languageChoice()): Promise<void> {
	const language = resolveLanguage(choice);

	if (language === "en") {
		useLanguage("en");
		return;
	}

	try {
		useLanguage(language, (await loaders[language]()).default as Catalog);
	} catch {
		useLanguage("en");
	}
}

export function currentLanguage(): Language {
	return current;
}

export function locale(): string {
	return tag;
}

function fill(text: string, values: Values): string {
	return text.replace(/\{(\w+)\}/g, (match, name: string) => (Object.hasOwn(values, name) ? String(values[name]) : match));
}

export function t(source: string, values?: Values): string {
	const found = messages[source];
	const text = found === undefined ? source : typeof found === "string" ? found : found.other;
	return values ? fill(text, values) : text;
}

export function plural(count: number, one: string, other: string, values: Values = {}): string {
	const category = rules.select(count);
	const found = messages[other];
	const text = found === undefined ? (category === "one" ? one : other) : typeof found === "string" ? found : (found[category] ?? found.other);
	return fill(text, { count: numbers.format(count), ...values });
}

export function formatNumber(value: number): string {
	return numbers.format(value);
}
