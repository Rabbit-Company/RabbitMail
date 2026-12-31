import { locale, t } from "./i18n.ts";
import { dayDate, localDay } from "./calendar-layout.ts";
import { displayDate } from "./date-time-format.ts";

export type RepeatChoice = "none" | "daily" | "weekdays" | "weekly" | "fortnightly" | "monthly" | "yearly" | "custom";

export interface Repeat {
	choice: RepeatChoice;
	until: string;
}

const RULES: Record<Exclude<RepeatChoice, "none" | "custom">, string> = {
	daily: "FREQ=DAILY",
	weekdays: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
	weekly: "FREQ=WEEKLY",
	fortnightly: "FREQ=WEEKLY;INTERVAL=2",
	monthly: "FREQ=MONTHLY",
	yearly: "FREQ=YEARLY",
};
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function untilDay(value: string): string {
	const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/u.exec(value);
	if (!match) return "";
	const day = `${match[1]}-${match[2]}-${match[3]}`;
	return match[7] ? localDay(new Date(`${day}T${match[4]}:${match[5]}:${match[6]}Z`)) : day;
}

export function readRepeat(rule: string | null, startDay: string): Repeat {
	if (!rule) return { choice: "none", until: "" };
	const start = dayDate(startDay);
	let until = "";
	const parts = rule
		.toUpperCase()
		.split(";")
		.filter((part) => {
			if (part.startsWith("UNTIL=")) until = untilDay(part.slice(6));
			return (
				part !== "" &&
				!/^(?:UNTIL|WKST)=|^INTERVAL=1$/u.test(part) &&
				!(rule.toUpperCase().includes("FREQ=WEEKLY") && part === `BYDAY=${WEEKDAYS[start.getDay()]}`) &&
				!(/FREQ=(?:MONTHLY|YEARLY)/iu.test(rule) && part === `BYMONTHDAY=${start.getDate()}`) &&
				!(/FREQ=YEARLY/iu.test(rule) && part === `BYMONTH=${start.getMonth() + 1}`)
			);
		})
		.sort()
		.join(";");
	const choice = (Object.keys(RULES) as Array<keyof typeof RULES>).find((name) => RULES[name].split(";").sort().join(";") === parts);
	return { choice: choice ?? "custom", until };
}

export function writeRepeat(repeat: Repeat, allDay: boolean, original: string | null): string | null {
	if (repeat.choice === "none") return null;
	if (repeat.choice === "custom") return original;
	const end = repeat.until && new Date(`${repeat.until}T23:59:59`);
	const until = end ? (allDay ? repeat.until.replace(/-/gu, "") : `${end.toISOString().slice(0, 19).replace(/[-:]/gu, "")}Z`) : "";
	return `${RULES[repeat.choice]}${until ? `;UNTIL=${until}` : ""}`;
}

export function repeatOptions(startDay: string, includeCustom: boolean): Array<{ value: RepeatChoice; label: string }> {
	const start = dayDate(startDay);
	const weekday = start.toLocaleDateString(locale(), { weekday: "long" });
	const date = start.toLocaleDateString(locale(), { month: "long", day: "numeric" });
	return [
		{ value: "none", label: t("Does not repeat") },
		{ value: "daily", label: t("Every day") },
		{ value: "weekdays", label: t("Every weekday, Monday to Friday") },
		{ value: "weekly", label: t("Every week on {weekday}", { weekday }) },
		{ value: "fortnightly", label: t("Every 2 weeks on {weekday}", { weekday }) },
		{ value: "monthly", label: t("Every month on day {day}", { day: start.getDate() }) },
		{ value: "yearly", label: t("Every year on {date}", { date }) },
		...(includeCustom ? [{ value: "custom" as const, label: t("Custom schedule") }] : []),
	];
}

export function describeRepeat(rule: string | null, startDay: string): string {
	const repeat = readRepeat(rule, startDay);
	if (repeat.choice === "none") return "";
	const label = repeatOptions(startDay, true).find((option) => option.value === repeat.choice)!.label;
	return repeat.until ? t("{repeat}, until {date}", { repeat: label, date: displayDate(dayDate(repeat.until), { dateStyle: "medium" }) }) : label;
}
