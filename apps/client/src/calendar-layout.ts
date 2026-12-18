import type { CalendarEvent } from "@rabbitmail/protocol";

export const HOUR_HEIGHT = 48;
const DAY_MINUTES = 1440;

type Timed = Pick<CalendarEvent, "start" | "end" | "allDay">;

export function localDay(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function localTime(date: Date): string {
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function dayDate(day: string): Date {
	return new Date(`${day}T00:00:00`);
}

export function addDays(day: string, amount: number): string {
	const date = dayDate(day);
	date.setDate(date.getDate() + amount);
	return localDay(date);
}

export function eventStart(event: Timed): Date {
	return event.allDay ? dayDate(event.start) : new Date(event.start);
}

export function eventEnd(event: Timed): Date {
	return event.allDay ? dayDate(event.end) : new Date(event.end);
}

export function firstEventDay(event: Timed): string {
	return localDay(eventStart(event));
}

export function lastEventDay(event: Timed): string {
	const start = eventStart(event).valueOf();
	return localDay(new Date(Math.max(start, eventEnd(event).valueOf() - 1)));
}

export function occursOn(event: Timed, day: string): boolean {
	return firstEventDay(event) <= day && lastEventDay(event) >= day;
}

export function spansDays(event: Timed): boolean {
	return event.allDay || eventEnd(event).valueOf() - eventStart(event).valueOf() >= 86_400_000;
}

export interface Lane<Event> {
	event: Event;
	lane: number;
	from: number;
	to: number;
	startsBefore: boolean;
	endsAfter: boolean;
}

export function eventLanes<Event extends Timed>(events: Event[], days: string[]): Lane<Event>[] {
	const first = days[0]!;
	const last = days.at(-1)!;
	const used: boolean[][] = [];
	return events
		.map((event) => ({ event, start: firstEventDay(event), end: lastEventDay(event), wide: spansDays(event) }))
		.filter((item) => item.start <= last && item.end >= first)
		.sort(
			(left, right) =>
				Number(right.wide) - Number(left.wide) ||
				(left.wide ? left.start.localeCompare(right.start) || right.end.localeCompare(left.end) : 0) ||
				eventStart(left.event).valueOf() - eventStart(right.event).valueOf(),
		)
		.map(({ event, start, end }) => {
			const from = Math.max(0, days.indexOf(start));
			const to = end > last ? days.length - 1 : days.indexOf(end);
			let lane = 0;
			while (days.some((_, index) => index >= from && index <= to && used[lane]?.[index])) lane += 1;
			used[lane] ??= [];
			for (let index = from; index <= to; index += 1) used[lane]![index] = true;
			return { event, lane, from, to, startsBefore: start < first, endsAfter: end > last };
		});
}

export interface Slot<Event> {
	event: Event;
	top: number;
	height: number;
	column: number;
	columns: number;
}

export function daySlots<Event extends Timed>(events: Event[], day: string): Slot<Event>[] {
	const minutes = (date: Date, edge: number) => (localDay(date) === day ? date.getHours() * 60 + date.getMinutes() : edge);
	const items = events
		.filter((event) => !spansDays(event) && occursOn(event, day))
		.map((event) => {
			const start = minutes(eventStart(event), 0);
			const end = minutes(eventEnd(event), DAY_MINUTES);
			return { event, start: Math.min(start, DAY_MINUTES - 25), end: Math.max(end, Math.min(start, DAY_MINUTES - 25) + 25) };
		})
		.sort((left, right) => left.start - right.start || right.end - left.end);
	const slots: Slot<Event>[] = [];
	let group: Array<{ slot: Slot<Event>; end: number }> = [];
	let columns: number[] = [];
	const close = () => {
		for (const { slot } of group) slot.columns = columns.length;
		group = [];
		columns = [];
	};

	for (const item of items) {
		if (group.length > 0 && group.every(({ end }) => end <= item.start)) close();
		const free = columns.findIndex((end) => end <= item.start);
		const column = free < 0 ? columns.length : free;
		columns[column] = item.end;
		const slot = {
			event: item.event,
			top: (item.start / 60) * HOUR_HEIGHT,
			height: ((item.end - item.start) / 60) * HOUR_HEIGHT,
			column,
			columns: 1,
		};
		group.push({ slot, end: item.end });
		slots.push(slot);
	}

	close();
	return slots;
}

export function weekNumber(day: string): number {
	const date = dayDate(day);
	const thursday = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
	thursday.setUTCDate(thursday.getUTCDate() + 4 - (thursday.getUTCDay() || 7));
	return Math.ceil(((thursday.valueOf() - Date.UTC(thursday.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
}
