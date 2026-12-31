import { locale } from "./i18n.ts";
export type DateFormatPreference = "system" | "yyyy-mm-dd" | "dd/mm/yyyy" | "mm/dd/yyyy" | "dd.mm.yyyy";
export type TimeFormatPreference = "system" | "24-hour" | "12-hour";

const DATE_KEY = "rabbitmail.dateFormat";
const TIME_KEY = "rabbitmail.timeFormat";

function saved(key: string): string {
	try {
		return localStorage.getItem(key) ?? "";
	} catch {
		return "";
	}
}

let chosenDate: DateFormatPreference = parseDateFormat(saved(DATE_KEY));
let chosenTime: TimeFormatPreference = parseTimeFormat(saved(TIME_KEY));

function parseDateFormat(value: string): DateFormatPreference {
	return value === "yyyy-mm-dd" || value === "dd/mm/yyyy" || value === "mm/dd/yyyy" || value === "dd.mm.yyyy" ? value : "system";
}

function parseTimeFormat(value: string): TimeFormatPreference {
	return value === "24-hour" || value === "12-hour" ? value : "system";
}

export function dateFormatPreference(): DateFormatPreference {
	return chosenDate;
}

export function timeFormatPreference(): TimeFormatPreference {
	return chosenTime;
}

export function setDateFormatPreference(value: string): void {
	chosenDate = parseDateFormat(value);
	try {
		localStorage.setItem(DATE_KEY, chosenDate);
	} catch {
		// The choice still applies until the app closes.
	}
}

export function setTimeFormatPreference(value: string): void {
	chosenTime = parseTimeFormat(value);
	try {
		localStorage.setItem(TIME_KEY, chosenTime);
	} catch {
		// The choice still applies until the app closes.
	}
}

function two(value: number): string {
	return String(value).padStart(2, "0");
}

export function firstWeekday(): number {
	try {
		const locale = new Intl.Locale(navigator.language) as Intl.Locale & { weekInfo?: { firstDay: number }; getWeekInfo?: () => { firstDay: number } };
		return ((locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay ?? 1) % 7;
	} catch {
		return 1;
	}
}

export function twelveHourClock(): boolean {
	if (chosenTime !== "system") {
		return chosenTime === "12-hour";
	}

	try {
		return new Intl.DateTimeFormat(locale(), { hour: "numeric" }).resolvedOptions().hour12 === true;
	} catch {
		return false;
	}
}

export function displayDate(date: Date, options: Intl.DateTimeFormatOptions = { dateStyle: "medium" }): string {
	if (chosenDate === "system") {
		return date.toLocaleDateString(locale(), options);
	}

	const year = String(date.getFullYear()).padStart(4, "0");
	const month = two(date.getMonth() + 1);
	const day = two(date.getDate());
	const value =
		chosenDate === "yyyy-mm-dd"
			? `${year}-${month}-${day}`
			: chosenDate === "dd/mm/yyyy"
				? `${day}/${month}/${year}`
				: chosenDate === "mm/dd/yyyy"
					? `${month}/${day}/${year}`
					: `${day}.${month}.${year}`;
	const weekday = options.weekday ?? (options.dateStyle === "full" ? "long" : undefined);
	return weekday ? `${date.toLocaleDateString(locale(), { weekday })}, ${value}` : value;
}

export function displayTime(date: Date, options: Intl.DateTimeFormatOptions = { timeStyle: "short" }): string {
	if (chosenTime === "system") {
		return date.toLocaleTimeString(locale(), options);
	}

	if (chosenTime === "24-hour") {
		return `${two(date.getHours())}:${two(date.getMinutes())}`;
	}

	return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
}

export function displayDateTime(date: Date, options: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" }): string {
	if (chosenDate === "system" && chosenTime === "system") {
		return date.toLocaleString(locale(), options);
	}

	const dateOptions: Intl.DateTimeFormatOptions = options.dateStyle
		? { dateStyle: options.dateStyle }
		: { weekday: options.weekday, year: options.year, month: options.month, day: options.day };
	const timeOptions: Intl.DateTimeFormatOptions = options.timeStyle
		? { timeStyle: options.timeStyle }
		: { hour: options.hour, minute: options.minute, second: options.second };
	return `${displayDate(date, dateOptions)}, ${displayTime(date, timeOptions)}`;
}
