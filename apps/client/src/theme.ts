import { setAndroidBars } from "./native.ts";

export type ThemePreference = "system" | "light" | "dark";

const STORAGE_KEY = "rabbitmail.theme";
const darkQuery = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
let preference: ThemePreference = readPreference();

function readPreference(): ThemePreference {
	try {
		const stored = localStorage.getItem(STORAGE_KEY);
		return stored === "light" || stored === "dark" ? stored : "system";
	} catch {
		return "system";
	}
}

function apply(): void {
	const dark = preference === "dark" || (preference === "system" && Boolean(darkQuery?.matches));
	const root = document.documentElement;
	root.dataset.theme = dark ? "dark" : "light";
	const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
	const background = getComputedStyle(root).getPropertyValue("--theme-color").trim();

	if (meta && background) {
		meta.content = background;
	}
	setAndroidBars(dark, background);
}

export function themePreference(): ThemePreference {
	return preference;
}

export function setThemePreference(value: ThemePreference): void {
	preference = value;

	try {
		if (value === "system") {
			localStorage.removeItem(STORAGE_KEY);
		} else {
			localStorage.setItem(STORAGE_KEY, value);
		}
	} catch {
		return apply();
	}

	apply();
}

export function startTheme(): void {
	apply();
	darkQuery?.addEventListener("change", () => {
		if (preference === "system") {
			apply();
		}
	});
}
