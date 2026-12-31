export const languages = { en: "English", de: "Deutsch", es: "Español", fr: "Français", sl: "Slovenščina" } as const;

export type Language = keyof typeof languages;

export function isLanguage(value: unknown): value is Language {
	return typeof value === "string" && Object.hasOwn(languages, value);
}
