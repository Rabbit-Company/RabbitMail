import { DAY_MS, momentInstant, readMoment, type CalendarMoment } from "./calendar-time.ts";

interface Rule {
	frequency: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
	interval: number;
	count: number | null;
	until: CalendarMoment | null;
	days: Array<{ order: number; day: number }>;
	monthDays: number[];
	months: number[];
	positions: number[];
	weekStart: number;
}

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const MAX_PERIODS = 5000;
const SUPPORTED = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS", "WKST"]);

function numbers(value: string | undefined, limit: number): number[] | null {
	if (value === undefined) return [];
	const list = value.split(",").map(Number);
	return list.every((item) => Number.isInteger(item) && item !== 0 && Math.abs(item) <= limit) ? list : null;
}

export function readRule(value: string): Rule | null {
	const fields = new Map<string, string>();
	for (const part of value.trim().toUpperCase().split(";").filter(Boolean)) {
		const equals = part.indexOf("=");
		const name = part.slice(0, equals);
		if (equals < 1 || !SUPPORTED.has(name)) return null;
		fields.set(name, part.slice(equals + 1));
	}
	const frequency = fields.get("FREQ");
	if (frequency !== "DAILY" && frequency !== "WEEKLY" && frequency !== "MONTHLY" && frequency !== "YEARLY") return null;
	const interval = Number(fields.get("INTERVAL") ?? 1);
	const count = fields.has("COUNT") ? Number(fields.get("COUNT")) : null;
	const until = fields.has("UNTIL") ? readMoment(fields.get("UNTIL")!, new Map(), []) : null;
	const monthDays = numbers(fields.get("BYMONTHDAY"), 31);
	const months = numbers(fields.get("BYMONTH"), 12);
	const positions = numbers(fields.get("BYSETPOS"), 366);
	const days: Rule["days"] = [];
	for (const item of fields.get("BYDAY")?.split(",") ?? []) {
		const match = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/u.exec(item);
		if (!match) return null;
		days.push({ order: Number(match[1] ?? 0), day: WEEKDAYS.indexOf(match[2]!) });
	}
	if (!Number.isInteger(interval) || interval < 1 || interval > 10_000) return null;
	if (count !== null && (!Number.isInteger(count) || count < 1)) return null;
	if ((fields.has("UNTIL") && !until) || !monthDays || !months || !positions) return null;
	return {
		frequency,
		interval,
		count,
		until,
		days,
		monthDays,
		months,
		positions,
		weekStart: Math.max(0, WEEKDAYS.indexOf(fields.get("WKST") ?? "MO")),
	};
}

function daysBetween(first: number, last: number): number[] {
	return Array.from({ length: Math.round((last - first) / DAY_MS) + 1 }, (_, index) => first + index * DAY_MS);
}

function matchesMonthDay(rule: Rule, day: number): boolean {
	if (rule.monthDays.length === 0) return true;
	const date = new Date(day);
	const length = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
	return rule.monthDays.some((item) => (item > 0 ? item : length + item + 1) === date.getUTCDate());
}

function matchesWeekday(rule: Rule, day: number, first: number, last: number): boolean {
	if (rule.days.length === 0) return true;
	const weekday = new Date(day).getUTCDay();
	return rule.days.some((item) => {
		if (item.day !== weekday) return false;
		if (item.order === 0) return true;
		const fromStart = Math.floor((day - first) / DAY_MS / 7) + 1;
		const fromEnd = -(Math.floor((last - day) / DAY_MS / 7) + 1);
		return item.order === fromStart || item.order === fromEnd;
	});
}

function monthDays(rule: Rule, year: number, month: number, startDay: number): number[] {
	const first = Date.UTC(year, month, 1);
	const last = Date.UTC(year, month + 1, 0);
	const matches = daysBetween(first, last).filter((day) => matchesMonthDay(rule, day) && matchesWeekday(rule, day, first, last));
	return rule.days.length > 0 || rule.monthDays.length > 0 ? matches : matches.filter((day) => new Date(day).getUTCDate() === startDay);
}

function periodDays(rule: Rule, startDay: number, index: number): { first: number; days: number[] } {
	const start = new Date(startDay);
	const inMonth = (day: number) => rule.months.length === 0 || rule.months.includes(new Date(day).getUTCMonth() + 1);
	if (rule.frequency === "DAILY") {
		const day = startDay + index * rule.interval * DAY_MS;
		const keep = inMonth(day) && matchesMonthDay(rule, day) && (rule.days.length === 0 || rule.days.some((item) => item.day === new Date(day).getUTCDay()));
		return { first: day, days: keep ? [day] : [] };
	}
	if (rule.frequency === "WEEKLY") {
		const first = startDay - ((start.getUTCDay() - rule.weekStart + 7) % 7) * DAY_MS + index * rule.interval * 7 * DAY_MS;
		const wanted = rule.days.length > 0 ? rule.days.map((item) => item.day) : [start.getUTCDay()];
		return { first, days: daysBetween(first, first + 6 * DAY_MS).filter((day) => wanted.includes(new Date(day).getUTCDay()) && inMonth(day)) };
	}
	if (rule.frequency === "MONTHLY") {
		const first = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + index * rule.interval, 1);
		const date = new Date(first);
		return { first, days: inMonth(first) ? monthDays(rule, date.getUTCFullYear(), date.getUTCMonth(), start.getUTCDate()) : [] };
	}
	const year = start.getUTCFullYear() + index * rule.interval;
	const first = Date.UTC(year, 0, 1);
	if (rule.days.length > 0 && rule.months.length === 0 && rule.monthDays.length === 0) {
		const last = Date.UTC(year, 11, 31);
		return { first, days: daysBetween(first, last).filter((day) => matchesWeekday(rule, day, first, last)) };
	}
	const months =
		rule.months.length > 0
			? [...rule.months].sort((left, right) => left - right).map((month) => month - 1)
			: rule.monthDays.length > 0
				? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
				: [start.getUTCMonth()];
	return { first, days: months.flatMap((month) => monthDays(rule, year, month, start.getUTCDate())) };
}

function firstPeriod(rule: Rule, startDay: number, from: number): number {
	if (rule.count !== null || from <= startDay) return 0;
	const start = new Date(startDay);
	const target = new Date(from);
	const months = (target.getUTCFullYear() - start.getUTCFullYear()) * 12 + target.getUTCMonth() - start.getUTCMonth();
	const periods = {
		DAILY: (from - startDay) / DAY_MS,
		WEEKLY: (from - startDay) / DAY_MS / 7,
		MONTHLY: months,
		YEARLY: months / 12,
	}[rule.frequency];
	return Math.max(0, Math.floor(periods / rule.interval) - 1);
}

export function ruleWalls(rule: Rule, start: CalendarMoment, from: number, to: number): number[] {
	const startDay = Math.floor(start.wall / DAY_MS) * DAY_MS;
	const time = start.wall - startDay;
	const found: number[] = [];
	const past = (wall: number) => {
		if (!rule.until) return false;
		return rule.until.allDay ? wall >= rule.until.wall + DAY_MS : momentInstant({ ...start, wall }) > momentInstant(rule.until);
	};
	let seen = 0;
	const initial = firstPeriod(rule, startDay, from);
	for (let index = initial; index < initial + MAX_PERIODS; index += 1) {
		const period = periodDays(rule, startDay, index);
		if (period.first > to || !Number.isFinite(period.first)) break;
		let days = period.days;
		if (rule.positions.length > 0) {
			days = days.filter((_, position) => rule.positions.includes(position + 1) || rule.positions.includes(position - period.days.length));
		}
		if (index === 0 && !days.includes(startDay)) days = [startDay, ...days];
		for (const day of days) {
			const wall = day + time;
			if (wall < start.wall) continue;
			if (past(wall)) return found;
			seen += 1;
			if (wall >= from && wall <= to) found.push(wall);
			if (rule.count !== null && seen >= rule.count) return found;
		}
	}
	return found;
}
