import {
	calendarRule,
	calendarSequence,
	changeCalendarOccurrence,
	createCalendarData,
	parseCalendarEvent,
	calendarOccurrences,
	removeCalendarOccurrence,
	updateCalendarData,
	type CalendarEvent,
} from "@rabbitmail/protocol";
import type { CalendarEntry, CalendarSource } from "./api.ts";
import {
	addCalendarEvent,
	connectCalendar,
	getCalendarData,
	listCalendarEvents,
	listCalendars,
	localCalendars,
	removeCalendar,
	removeCalendarEvent,
	syncCalendar,
	updateCalendarEvent,
} from "./backends.ts";
import {
	addDays,
	dayDate,
	daySlots,
	eventEnd,
	eventLanes,
	eventStart,
	firstEventDay,
	HOUR_HEIGHT,
	lastEventDay,
	localDay,
	localTime,
	occursOn,
	spansDays,
	weekNumber,
	type Lane,
} from "./calendar-layout.ts";
import { describeRepeat, readRepeat, repeatOptions, writeRepeat, type RepeatChoice } from "./calendar-repeat.ts";
import { displayDate, displayDateTime, displayTime } from "./date-time-format.ts";
import { icon } from "./icons.ts";

type CalendarView = "month" | "week" | "day";
type EditScope = "new" | "all" | "occurrence";

interface Draft {
	title: string;
	startDate: string;
	startTime: string;
	endDate: string;
	endTime: string;
	allDay: boolean;
	repeat: RepeatChoice;
	until: string;
	source: string;
	location: string;
	description: string;
}

interface Editor {
	scope: EditScope;
	entry: CalendarEntry | null;
	rule: string | null;
	initial: Draft;
	draft: Draft;
	length: number;
}

interface Connection {
	name: string;
	url: string;
	username: string;
	password: string;
}

const VIEW_KEY = "rabbitmail.calendar.view";
const HIDDEN_KEY = "rabbitmail.calendar.hidden";
const COLORS = ["#2f6fec", "#2e9468", "#d9822b", "#8a5cd6", "#d14d4d", "#1f93a3", "#c9518f", "#8b6f47"];
const demoSource: CalendarSource = { id: "demo", name: "Calendar", kind: "hosted", url: null, username: null, lastSyncedAt: null, syncError: null };
const demoData = new Map<string, string>();
const eventData = new Map<string, string>();
let loadSequence = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let heldFocus: { field: string; start: number | null; end: number | null } | null = null;
let heldScroll: number | null = null;
let heldDialogScroll = 0;

function stored(key: string): string {
	try {
		return localStorage.getItem(key) ?? "";
	} catch {
		return "";
	}
}

function remember(key: string, value: string): void {
	try {
		localStorage.setItem(key, value);
	} catch {
		return;
	}
}

function initialView(): CalendarView {
	const view = stored(VIEW_KEY);
	return view === "week" || view === "day" ? view : "month";
}

const calendarState = {
	view: initialView(),
	day: localDay(new Date()),
	calendars: [] as CalendarSource[],
	hidden: new Set(stored(HIDDEN_KEY).split(",").filter(Boolean)),
	events: [] as CalendarEntry[],
	loaded: false,
	loading: false,
	busy: false,
	syncing: "",
	error: "",
	dialogError: "",
	message: "",
	selected: null as CalendarEntry | null,
	editor: null as Editor | null,
	connection: null as Connection | null,
	focusTitle: false,
};

function escape(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

function narrow(): boolean {
	return typeof matchMedia === "function" && matchMedia("(max-width: 680px)").matches;
}

function activeView(): CalendarView {
	return calendarState.view === "week" && narrow() ? "day" : calendarState.view;
}

function weekStart(): number {
	try {
		const locale = new Intl.Locale(navigator.language) as Intl.Locale & { weekInfo?: { firstDay: number }; getWeekInfo?: () => { firstDay: number } };
		return (locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay ?? 1;
	} catch {
		return 1;
	}
}

function weekOf(day: string): string[] {
	const first = addDays(day, -((dayDate(day).getDay() - weekStart() + 7) % 7));
	return Array.from({ length: 7 }, (_, index) => addDays(first, index));
}

function monthWeeks(day: string): string[][] {
	const month = day.slice(0, 7);
	const weeks: string[][] = [];
	let week = weekOf(`${month}-01`);
	while (week[0]!.slice(0, 7) <= month) {
		weeks.push(week);
		week = weekOf(addDays(week[0]!, 7));
	}
	return weeks;
}

function visibleDays(): string[] {
	const view = activeView();
	return view === "month" ? monthWeeks(calendarState.day).flat() : view === "week" ? weekOf(calendarState.day) : [calendarState.day];
}

function clock(date: Date): string {
	return displayTime(date, { hour: "numeric", minute: "2-digit" });
}

export function eventSchedule(event: Pick<CalendarEvent, "start" | "end" | "allDay">): string {
	const label = (day: string) => displayDate(dayDate(day), { weekday: "short", month: "short", day: "numeric", year: "numeric" });
	const first = firstEventDay(event);
	const last = lastEventDay(event);
	if (event.allDay) return first === last ? label(first) : `${label(first)} to ${label(last)}`;
	const start = eventStart(event);
	const end = eventEnd(event);
	if (start.valueOf() === end.valueOf()) return `${label(first)}, ${clock(start)}`;
	return first === last ? `${label(first)}, ${clock(start)} to ${clock(end)}` : `${label(first)}, ${clock(start)} to ${label(localDay(end))}, ${clock(end)}`;
}

function colorOf(calendarId: string): string {
	return COLORS[
		Math.max(
			0,
			calendarState.calendars.findIndex((source) => source.id === calendarId),
		) % COLORS.length
	]!;
}

function eventKey(event: CalendarEntry): string {
	return `${event.id}|${event.recurrenceId}`;
}

function shownEvents(): CalendarEntry[] {
	return calendarState.events.filter((event) => !calendarState.hidden.has(event.calendarId) && event.status !== "CANCELLED");
}

function eventAttributes(event: CalendarEntry): string {
	return `data-action="calendar-event" data-event="${escape(eventKey(event))}" title="${escape(`${event.summary}, ${event.allDay ? "all day" : clock(eventStart(event))}`)}"`;
}

function laneButton(item: Lane<CalendarEntry>, row: number): string {
	const { event } = item;
	const bar = spansDays(event);
	const classes = [
		"calendar-chip",
		bar ? "bar" : "",
		item.startsBefore ? "starts-before" : "",
		item.endsAfter ? "ends-after" : "",
		event.status === "TENTATIVE" ? "tentative" : "",
	];
	return `<button type="button" class="${classes.filter(Boolean).join(" ")}" style="grid-column:${item.from + 1}/${(bar ? item.to : item.from) + 2};grid-row:${item.lane + row};--event:${colorOf(event.calendarId)}" ${eventAttributes(event)}>${bar ? "" : `<i></i><time>${escape(clock(eventStart(event)))}</time>`}<span>${escape(event.summary)}</span></button>`;
}

function monthLanes(weeks: number): number {
	const height = (window.innerWidth > 960 ? window.innerHeight - 110 : 590) / weeks;
	return Math.max(3, Math.min(10, Math.floor((height - 52) / 21)));
}

function monthView(): string {
	const today = localDay(new Date());
	const events = shownEvents();
	const weeks = monthWeeks(calendarState.day);
	const limit = monthLanes(weeks.length);
	const names = weeks[0]!.map((day) => {
		const date = dayDate(day);
		return `<span><b>${escape(date.toLocaleDateString([], { weekday: "short" }))}</b></span>`;
	});
	const rows = weeks.map((days) => {
		const lanes = eventLanes(events, days);
		const cells = days.map((day, index) => {
			const classes = [
				"calendar-cell",
				day.slice(0, 7) === calendarState.day.slice(0, 7) ? "" : "outside",
				day === today ? "today" : "",
				day === calendarState.day ? "selected" : "",
			];
			const here = lanes.filter((item) => item.from <= index && item.to >= index);
			const hidden = here.filter((item) => item.lane >= limit).length;
			const label = displayDate(dayDate(day), { dateStyle: "full" });
			const dots = here
				.slice(0, 4)
				.map((item) => `<i style="--event:${colorOf(item.event.calendarId)}"></i>`)
				.join("");
			return `<button type="button" class="${classes.filter(Boolean).join(" ")}" style="grid-column:${index + 1}" data-action="calendar-day" data-day="${day}" aria-label="${escape(label)}, ${here.length} ${here.length === 1 ? "event" : "events"}" title="${day === calendarState.day ? "Click again to add an event" : ""}"><span>${Number(day.slice(8))}</span><em>${dots}</em></button>${hidden ? `<button type="button" class="calendar-more" style="grid-column:${index + 1}" data-action="calendar-open-day" data-day="${day}">${hidden} more</button>` : ""}`;
		});
		return `<div class="calendar-week">${cells.join("")}${lanes
			.filter((item) => item.lane < limit && (spansDays(item.event) || !item.startsBefore))
			.map((item) => laneButton(item, 2))
			.join("")}</div>`;
	});
	return `<div class="calendar-month" style="--lanes:${limit}"><div class="calendar-weekdays">${names.join("")}</div><div class="calendar-weeks">${rows.join("")}</div></div>`;
}

function timeView(days: string[]): string {
	const now = new Date();
	const today = localDay(now);
	const events = shownEvents();
	const lanes = eventLanes(events.filter(spansDays), days);
	const columns = `--days:${days.length}`;
	const header = days
		.map((day) => {
			const date = dayDate(day);
			return `<button type="button" class="${day === today ? "today" : ""}" data-action="calendar-open-day" data-day="${day}"><small>${escape(date.toLocaleDateString([], { weekday: "short" }))}</small><strong>${date.getDate()}</strong></button>`;
		})
		.join("");
	const hours = Array.from(
		{ length: 24 },
		(_, hour) => `<span style="top:${hour * HOUR_HEIGHT}px">${hour === 0 ? "" : escape(clock(new Date(2026, 0, 1, hour)))}</span>`,
	);
	const body = days
		.map((day) => {
			const slots = Array.from({ length: 48 }, (_, index) => `<div data-action="calendar-slot" data-day="${day}" data-minute="${index * 30}"></div>`).join("");
			const blocks = daySlots(events, day)
				.map(({ event, top, height, column, columns: total }) => {
					const classes = `calendar-block${height < 40 ? " short" : ""}${event.status === "TENTATIVE" ? " tentative" : ""}`;
					const time = height < 40 ? clock(eventStart(event)) : `${clock(eventStart(event))} to ${clock(eventEnd(event))}`;
					return `<button type="button" class="${classes}" style="top:${top}px;height:${height - 2}px;left:${(column / total) * 100}%;width:calc(${100 / total}% - 4px);--event:${colorOf(event.calendarId)}" ${eventAttributes(event)}><strong>${escape(event.summary)}</strong><time>${escape(time)}</time>${event.location ? `<small>${escape(event.location)}</small>` : ""}</button>`;
				})
				.join("");
			const line = day === today ? `<div class="calendar-now" style="top:${((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_HEIGHT}px"></div>` : "";
			return `<div class="calendar-column${day === today ? " today" : ""}">${slots}${blocks}${line}</div>`;
		})
		.join("");
	return `<div class="calendar-time" style="${columns}">
    <div class="calendar-time-header"><span></span>${header}</div>
    ${lanes.length > 0 ? `<div class="calendar-all-day"><span>All day</span><div>${lanes.map((item) => laneButton(item, 1)).join("")}</div></div>` : ""}
    <div class="calendar-scroll"><div class="calendar-hours">${hours.join("")}</div>${body}</div>
  </div>`;
}

function agenda(): string {
	const events = shownEvents()
		.filter((event) => occursOn(event, calendarState.day))
		.sort((left, right) => Number(spansDays(right)) - Number(spansDays(left)) || eventStart(left).valueOf() - eventStart(right).valueOf());
	const items = events
		.map((event) => {
			const time = event.allDay ? "All day" : spansDays(event) ? eventSchedule(event) : `${clock(eventStart(event))} to ${clock(eventEnd(event))}`;
			return `<button type="button" class="calendar-agenda-event" style="--event:${colorOf(event.calendarId)}" ${eventAttributes(event)}><strong>${escape(event.summary)}</strong><time>${escape(time)}</time>${event.location ? `<small>${escape(event.location)}</small>` : ""}</button>`;
		})
		.join("");
	const heading = displayDate(dayDate(calendarState.day), { weekday: "long", month: "long", day: "numeric" });
	const empty = calendarState.loading && !calendarState.loaded ? "Loading events" : "Nothing planned";
	return `<section class="calendar-agenda"><h3>${escape(heading)}</h3>${items || `<p>${empty}</p>`}<button type="button" class="calendar-add" data-action="calendar-new">${icon("plus", 14)}Add event</button></section>`;
}

function miniMonth(): string {
	const today = localDay(new Date());
	const shown = new Set(visibleDays());
	const weeks = monthWeeks(calendarState.day);
	const names = weeks[0]!.map((day) => `<span>${escape(dayDate(day).toLocaleDateString([], { weekday: "narrow" }))}</span>`).join("");
	const days = weeks
		.flat()
		.map((day) => {
			const classes = [day.slice(0, 7) === calendarState.day.slice(0, 7) ? "" : "outside", day === today ? "today" : "", shown.has(day) ? "shown" : ""];
			return `<button type="button" class="${classes.filter(Boolean).join(" ")}" data-action="calendar-go" data-day="${day}" aria-label="${escape(displayDate(dayDate(day), { dateStyle: "full" }))}">${Number(day.slice(8))}</button>`;
		})
		.join("");
	return `<section class="calendar-mini"><h3>${escape(monthName(calendarState.day))}</h3><div>${names}${days}</div></section>`;
}

function monthName(day: string): string {
	return dayDate(day).toLocaleDateString([], { month: "long", year: "numeric" });
}

function syncLabel(source: CalendarSource): string {
	if (source.kind === "hosted") return "RabbitMail";
	if (calendarState.syncing === source.id) return "Syncing";
	if (!source.lastSyncedAt) return "Not synced yet";
	const minutes = Math.max(0, Math.round((Date.now() - Date.parse(source.lastSyncedAt)) / 60_000));
	return minutes < 1
		? "Synced just now"
		: minutes < 60
			? `Synced ${minutes} min ago`
			: `Synced ${displayDateTime(new Date(source.lastSyncedAt), { dateStyle: "short", timeStyle: "short" })}`;
}

function sourceList(demo: boolean): string {
	const items = calendarState.calendars
		.map((source) => {
			const actions =
				source.kind === "external"
					? `<button type="button" class="icon-button${calendarState.syncing === source.id ? " spinning" : ""}" data-action="calendar-sync" data-calendar="${escape(source.id)}" title="Sync now" aria-label="Sync ${escape(source.name)}">${icon("refresh", 14)}</button><button type="button" class="icon-button" data-action="calendar-remove" data-calendar="${escape(source.id)}" title="Disconnect" aria-label="Disconnect ${escape(source.name)}">${icon("x", 14)}</button>`
					: "";
			const shown = !calendarState.hidden.has(source.id);
			return `<li style="--event:${colorOf(source.id)}"><button type="button" class="calendar-toggle" role="checkbox" aria-checked="${shown}" data-action="calendar-toggle" data-calendar="${escape(source.id)}"><i>${shown ? icon("check", 11) : ""}</i><span><strong>${escape(source.name)}</strong><small class="${source.syncError ? "failed" : ""}">${escape(source.syncError ?? syncLabel(source))}</small></span></button>${actions}</li>`;
		})
		.join("");
	return `<section class="calendar-sources"><div><h3>Calendars</h3>${demo ? "" : `<button type="button" class="icon-button" data-action="calendar-connect" title="Connect a calendar" aria-label="Connect a calendar">${icon("plus", 15)}</button>`}</div><ul>${items}</ul>${demo ? "" : `<p>${icon("info", 13)}<span>${localCalendars() ? (calendarState.calendars.length ? "Calendars sync straight between this device and your calendar server." : "Connect your CalDAV server with the plus button.") : "Calendars are not end-to-end encrypted. The server can read them."}</span></p>`}</section>`;
}

function dialog(label: string, content: string): string {
	return `<div class="calendar-overlay"><section class="calendar-dialog" role="dialog" aria-modal="true" aria-label="${escape(label)}">${content}</section></div>`;
}

function dialogHeader(title: string, before = ""): string {
	return `<header>${before}<h2>${escape(title)}</h2><button type="button" class="icon-button" data-action="calendar-close" aria-label="Close">${icon("x", 18)}</button></header>`;
}

function dialogError(): string {
	return calendarState.dialogError ? `<p class="calendar-error" role="alert">${escape(calendarState.dialogError)}</p>` : "";
}

function editorDialog(): string {
	const editor = calendarState.editor;
	if (!editor) return "";
	const { draft, scope } = editor;
	const title = scope === "new" ? "New event" : scope === "occurrence" ? "Edit this event" : editor.rule ? "Edit the whole series" : "Edit event";
	const option = (value: string, label: string, selected: boolean) =>
		`<option value="${escape(value)}" ${selected ? "selected" : ""}>${escape(label)}</option>`;
	const sources = calendarState.calendars.map((source) => option(source.id, source.name, source.id === draft.source)).join("");
	const repeats = repeatOptions(draft.startDate || calendarState.day, editor.initial.repeat === "custom")
		.map(({ value, label }) => option(value, label, value === draft.repeat))
		.join("");
	const moment = (label: string, name: "start" | "end") =>
		`<div class="calendar-moment"><label for="calendar-${name}Date">${label}</label><input id="calendar-${name}Date" type="date" data-calendar-field="${name}Date" value="${escape(draft[`${name}Date`])}" required>${draft.allDay ? "" : `<input type="time" data-calendar-field="${name}Time" value="${escape(draft[`${name}Time`])}" aria-label="${label} time" required>`}</div>`;
	return dialog(
		title,
		`<form data-form="calendar-event" novalidate>${dialogHeader(title)}
      <div class="calendar-dialog-body">
        ${dialogError()}
        <input class="calendar-title-input" data-calendar-field="title" maxlength="500" value="${escape(draft.title)}" placeholder="Add a title" aria-label="Title">
        <label class="calendar-switch"><input type="checkbox" data-calendar-field="allDay" ${draft.allDay ? "checked" : ""}><span>All day</span></label>
        <div class="calendar-moments">${moment("Starts", "start")}${moment("Ends", "end")}</div>
        ${
					scope === "occurrence"
						? ""
						: `<div class="calendar-form-row"><label>Repeats<select data-calendar-field="repeat">${repeats}</select></label>${draft.repeat === "none" || draft.repeat === "custom" ? "" : `<label>Until, optional<input type="date" data-calendar-field="until" value="${escape(draft.until)}" min="${escape(draft.startDate)}"></label>`}</div>`
				}
        ${calendarState.calendars.length > 1 ? `<label>Calendar<select data-calendar-field="source" ${scope === "new" ? "" : "disabled"}>${sources}</select></label>` : ""}
        <label>Location<input data-calendar-field="location" maxlength="500" value="${escape(draft.location)}" placeholder="Room, address or meeting link"></label>
        <label>Notes<textarea data-calendar-field="description" maxlength="10000" rows="3">${escape(draft.description)}</textarea></label>
      </div>
      <footer><button type="button" class="secondary-button" data-action="calendar-close">Cancel</button><button type="submit" class="primary-button" ${calendarState.busy ? "disabled" : ""}>${calendarState.busy ? "Saving" : "Save"}</button></footer>
    </form>`,
	);
}

function connectionDialog(): string {
	const draft = calendarState.connection;
	if (!draft) return "";
	if (localCalendars()) {
		return dialog(
			"Connect calendars and contacts",
			`<form data-form="calendar-connect" novalidate>${dialogHeader("Connect calendars and contacts")}
      <div class="calendar-dialog-body">
        <p>RabbitMail finds the CalDAV and CardDAV addresses of most mail servers on its own. Leave the address empty to try, or copy it from your provider's settings.</p>
        ${dialogError()}
        <label>Server address, optional<input data-calendar-field="url" type="url" value="${escape(draft.url)}" placeholder="https://dav.example.com/"></label>
        <div class="calendar-form-row"><label>User name<input data-calendar-field="username" value="${escape(draft.username)}" autocomplete="off"></label><label>Password, optional<input data-calendar-field="password" type="password" value="${escape(draft.password)}" autocomplete="new-password" placeholder="Same as your mail"></label></div>
      </div>
      <footer><button type="button" class="secondary-button" data-action="calendar-close">Cancel</button><button type="submit" class="primary-button" ${calendarState.busy ? "disabled" : ""}>${calendarState.busy ? "Connecting" : "Connect"}</button></footer>
    </form>`,
		);
	}
	return dialog(
		"Connect a calendar",
		`<form data-form="calendar-connect" novalidate>${dialogHeader("Connect a calendar")}
      <div class="calendar-dialog-body">
        <p>Show a CalDAV calendar from another provider here. Copy the calendar's own CalDAV address from the provider's settings, and use an app password if it offers one.</p>
        ${dialogError()}
        <label>Calendar address<input data-calendar-field="url" type="url" value="${escape(draft.url)}" placeholder="https://cloud.example.com/remote.php/dav/calendars/me/personal/"></label>
        <div class="calendar-form-row"><label>User name<input data-calendar-field="username" value="${escape(draft.username)}" autocomplete="off"></label><label>Password<input data-calendar-field="password" type="password" value="${escape(draft.password)}" autocomplete="new-password"></label></div>
        <label>Name in RabbitMail<input data-calendar-field="name" maxlength="100" value="${escape(draft.name)}" placeholder="Work"></label>
      </div>
      <footer><button type="button" class="secondary-button" data-action="calendar-close">Cancel</button><button type="submit" class="primary-button" ${calendarState.busy ? "disabled" : ""}>${calendarState.busy ? "Connecting" : "Connect"}</button></footer>
    </form>`,
	);
}

function linked(text: string): string {
	return text
		.split(/(https?:\/\/[^\s<>"']+)/gu)
		.map((part, index) => (index % 2 ? `<a href="${escape(part)}" target="_blank" rel="noopener noreferrer">${escape(part)}</a>` : escape(part)))
		.join("")
		.replace(/\n/gu, "<br>");
}

function detailsDialog(): string {
	const event = calendarState.selected;
	if (!event) return "";
	const source = calendarState.calendars.find((item) => item.id === event.calendarId);
	const data = eventData.get(event.id);
	const repeat = data && event.recurring ? describeRepeat(calendarRule(data), firstEventDay(parseCalendarEvent(data) ?? event)) : "";
	const disabled = calendarState.busy || !data ? "disabled" : "";
	const line = (name: string, content: string) => (content ? `<div>${icon(name, 16)}<p>${content}</p></div>` : "");
	const button = (action: string, scope: EditScope, label: string, style: string) =>
		`<button type="button" class="${style}" data-action="${action}" data-scope="${scope}" ${disabled}>${label}</button>`;
	return dialog(
		event.summary,
		`${dialogHeader(event.summary, `<i class="calendar-dot" style="--event:${colorOf(event.calendarId)}"></i>`)}
    <div class="calendar-dialog-body calendar-details">
      ${dialogError()}
      ${line("clock", escape(eventSchedule(event)))}
      ${line("repeat", event.recurring ? escape(repeat || "Repeats") : "")}
      ${line("pin", linked(event.location))}
      ${line("notes", linked(event.description))}
      ${line("calendar", escape(source?.name ?? "Calendar"))}
    </div>
    <footer>${
			event.recurring
				? `${button("calendar-delete", "occurrence", "Delete this", "calendar-delete")}${button("calendar-delete", "all", "Delete series", "calendar-delete")}<span></span>${button("calendar-edit", "all", "Edit series", "secondary-button")}${button("calendar-edit", "occurrence", "Edit this", "primary-button")}`
				: `${button("calendar-delete", "all", "Delete", "calendar-delete")}<span></span>${button("calendar-edit", "all", "Edit", "primary-button")}`
		}</footer>`,
	);
}

let connectionUser = () => "";

export function setConnectionUser(user: () => string): void {
	connectionUser = user;
}

export function calendarScreen(demo: boolean): string {
	const view = activeView();
	const day = calendarState.day;
	const title = view === "day" ? displayDate(dayDate(day), { month: "long", day: "numeric", year: "numeric" }) : monthName(day);
	const shortTitle =
		view === "day" ? displayDate(dayDate(day), { month: "short", day: "numeric" }) : dayDate(day).toLocaleDateString([], { month: "short", year: "numeric" });
	const hint =
		view === "day"
			? dayDate(day).toLocaleDateString([], { weekday: "long" })
			: view === "week"
				? `Week ${weekNumber(addDays(weekOf(day)[0]!, 3))}`
				: "Calendar";
	const views = (["month", "week", "day"] as const)
		.map(
			(item) =>
				`<button type="button" class="${item}${item === view ? " active" : ""}" aria-pressed="${item === view}" data-action="calendar-view" data-view="${item}">${{ month: "Month", week: "Week", day: "Day" }[item]}</button>`,
		)
		.join("");
	return `<section class="calendar-pane">
    <header class="calendar-toolbar">
      <button type="button" class="mobile-menu icon-button" data-action="mobile-navigation" aria-label="Open navigation">${icon("menu", 20)}</button>
      <div class="calendar-heading"><span class="eyebrow">${escape(hint)}</span><h2 aria-label="${escape(title)}"><span class="full">${escape(title)}</span><span class="short">${escape(shortTitle)}</span></h2></div>
      <div class="calendar-steps"><button type="button" class="icon-button" data-action="calendar-step" data-step="-1" aria-label="Previous ${view}">${icon("chevronLeft", 18)}</button><button type="button" class="secondary-button" data-action="calendar-today">Today</button><button type="button" class="icon-button" data-action="calendar-step" data-step="1" aria-label="Next ${view}">${icon("chevronRight", 18)}</button></div>
      <div class="calendar-views" role="group" aria-label="View">${views}</div>
      <button type="button" class="primary-button calendar-new" data-action="calendar-new">${icon("plus", 15)}<span>New event</span></button>
    </header>
    ${calendarState.error ? `<p class="calendar-error" role="alert">${escape(calendarState.error)}</p>` : ""}
    <div class="calendar-layout ${view}">
      <div class="calendar-main${calendarState.loading ? " loading" : ""}">${view === "month" ? monthView() : timeView(visibleDays())}</div>
      <aside class="calendar-sidebar">${view === "month" ? agenda() : miniMonth()}${sourceList(demo)}</aside>
    </div>
    ${editorDialog()}${connectionDialog()}${detailsDialog()}
    ${calendarState.message ? `<p class="calendar-toast" role="status">${icon("check", 15)}${escape(calendarState.message)}</p>` : ""}
  </section>`;
}

function notify(message: string): void {
	calendarState.message = message;
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => {
		calendarState.message = "";
		document.querySelector(".calendar-toast")?.remove();
	}, 4000);
}

function text(error: unknown, fallback: string): string {
	return error instanceof Error ? error.message : fallback;
}

export function resetCalendar(): void {
	loadSequence += 1;
	eventData.clear();
	demoData.clear();
	clearTimeout(toastTimer);
	Object.assign(calendarState, {
		day: localDay(new Date()),
		calendars: [],
		events: [],
		loaded: false,
		loading: false,
		busy: false,
		syncing: "",
		error: "",
		dialogError: "",
		message: "",
		selected: null,
		editor: null,
		connection: null,
	});
}

export function showCalendarDay(day: string | undefined): void {
	if (day && /^\d{4}-\d{2}-\d{2}$/u.test(day)) calendarState.day = day;
}

function range(): { from: string; to: string } {
	const days = visibleDays();
	const month = monthWeeks(calendarState.day).flat();
	return { from: [days[0]!, month[0]!].sort()[0]!, to: addDays([days.at(-1)!, month.at(-1)!].sort()[1]!, 1) };
}

function demoEvents(): CalendarEntry[] {
	if (demoData.size === 0) {
		const monday = weekOf(localDay(new Date()))[0]!;
		const at = (offset: number, time: string) => new Date(`${addDays(monday, offset)}T${time}:00`).toISOString();
		const add = (event: Partial<CalendarEvent>, rule: string | null = null) => {
			const id = crypto.randomUUID();
			const base = { uid: id, summary: "", start: "", end: "", allDay: false, location: "", description: "", status: "CONFIRMED", organizer: "" };
			demoData.set(id, createCalendarData({ ...base, ...event }, { rule, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }));
		};
		add({ summary: "Team standup", start: at(0, "09:00"), end: at(0, "09:15") }, "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR");
		add({ summary: "Design review", start: at(2, "13:00"), end: at(2, "14:30"), location: "Meeting room 2" });
		add({ summary: "Lunch with Maya", start: at(3, "12:30"), end: at(3, "13:30") });
		add({ summary: "Conference", start: addDays(monday, 8), end: addDays(monday, 11), allDay: true, location: "Vienna" });
	}
	const { from, to } = range();
	for (const [id, ical] of demoData) eventData.set(id, ical);
	return [...demoData].flatMap(([id, ical]) =>
		calendarOccurrences(ical, Date.parse(from) - 86_400_000, Date.parse(to) + 86_400_000).map((event) => ({
			...event,
			id,
			calendarId: "demo",
			resourceName: id,
			etag: "",
			updatedAt: "",
		})),
	);
}

async function fetchCalendar(serverUrl: string): Promise<{ calendars: CalendarSource[]; events: CalendarEntry[] }> {
	const { from, to } = range();
	const [calendars, events] = await Promise.all([listCalendars(serverUrl), listCalendarEvents(serverUrl, from, to)]);
	return { calendars, events };
}

function applyCalendar(next: { calendars: CalendarSource[]; events: CalendarEntry[] }): void {
	const etags = new Map(calendarState.events.map((event) => [event.id, event.etag]));
	for (const event of next.events) {
		if (etags.get(event.id) !== event.etag) eventData.delete(event.id);
	}
	calendarState.calendars = next.calendars;
	calendarState.events = next.events;
	calendarState.loaded = true;
}

export async function loadCalendar(serverUrl: string, demo: boolean, repaint: () => void): Promise<void> {
	const sequence = ++loadSequence;
	if (demo) {
		applyCalendar({ calendars: [demoSource], events: demoEvents() });
		repaint();
		return;
	}
	calendarState.loading = true;
	calendarState.error = "";
	repaint();
	try {
		const next = await fetchCalendar(serverUrl);
		if (sequence === loadSequence) applyCalendar(next);
	} catch (error) {
		if (sequence === loadSequence) calendarState.error = text(error, "Calendar could not be loaded");
	} finally {
		if (sequence === loadSequence) {
			calendarState.loading = false;
			repaint();
		}
	}
}

export async function refreshCalendarQuietly(serverUrl: string, demo: boolean, repaint: () => void): Promise<void> {
	const line = document.querySelector<HTMLElement>(".calendar-now");
	const now = new Date();
	if (line) line.style.top = `${((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_HEIGHT}px`;
	if (demo || !calendarState.loaded || calendarState.loading || calendarState.busy || calendarState.editor || calendarState.connection) return;
	const sequence = loadSequence;
	try {
		const next = await fetchCalendar(serverUrl);
		const { calendars, events } = calendarState;
		if (sequence !== loadSequence || calendarState.busy || JSON.stringify(next) === JSON.stringify({ calendars, events })) return;
		applyCalendar(next);
		repaint();
	} catch {
		return;
	}
}

export function captureCalendarView(root: HTMLElement): void {
	const active = document.activeElement;
	const field = active instanceof HTMLElement && root.contains(active) ? active.dataset.calendarField : undefined;
	const input = active as HTMLInputElement;
	const textual = field && (input.tagName === "TEXTAREA" || ["text", "url", "password"].includes(input.type));
	heldFocus = field ? { field, start: textual ? input.selectionStart : null, end: textual ? input.selectionEnd : null } : null;
	heldScroll = root.querySelector(".calendar-scroll")?.scrollTop ?? null;
	heldDialogScroll = root.querySelector(".calendar-dialog-body")?.scrollTop ?? 0;
}

export function restoreCalendarView(root: HTMLElement): void {
	const scroll = root.querySelector(".calendar-scroll");
	const body = root.querySelector(".calendar-dialog-body");
	if (scroll) scroll.scrollTop = heldScroll ?? Math.max(0, Math.min(new Date().getHours() - 1, 8) * HOUR_HEIGHT - 12);
	if (body) body.scrollTop = heldDialogScroll;
	if (calendarState.focusTitle) {
		calendarState.focusTitle = false;
		root.querySelector<HTMLInputElement>(`[data-calendar-field="${calendarState.connection ? "url" : "title"}"]`)?.focus();
	} else if (heldFocus) {
		const input = root.querySelector<HTMLInputElement>(`[data-calendar-field="${heldFocus.field}"]`);
		input?.focus({ preventScroll: true });
		if (input && heldFocus.start !== null) input.setSelectionRange(heldFocus.start, heldFocus.end);
	}
}

function draftMoment(draft: Draft, name: "start" | "end"): number {
	return new Date(`${draft[`${name}Date`]}T${draft.allDay ? "00:00" : draft[`${name}Time`]}`).valueOf();
}

export function rememberCalendarFields(root: HTMLElement, target: EventTarget | null): boolean {
	const name = target instanceof HTMLElement ? target.dataset.calendarField : undefined;
	if (!name) return false;
	const input = target as HTMLInputElement;
	const { editor, connection } = calendarState;
	if (connection) {
		connection[name as keyof Connection] = input.value;
		return false;
	}
	if (!editor) return false;
	const { draft } = editor;
	if (name === "allDay") {
		if (draft.allDay === input.checked) return false;
		draft.allDay = input.checked;
		editor.length = draftMoment(draft, "end") - draftMoment(draft, "start");
		if (!draft.allDay && !(editor.length > 0)) {
			editor.length = 3_600_000;
			moveEnd(draft, editor.length);
		}
		return true;
	}
	const before = draft[name as Exclude<keyof Draft, "allDay">];
	(draft as unknown as Record<string, string>)[name] = input.value;
	if (name === "startDate" || name === "startTime") {
		if (Number.isFinite(draftMoment(draft, "start")) && editor.length >= 0) {
			moveEnd(draft, editor.length);
			for (const field of ["endDate", "endTime"] as const) {
				const end = root.querySelector<HTMLInputElement>(`[data-calendar-field="${field}"]`);
				if (end) end.value = draft[field];
			}
		}
	} else if (name === "endDate" || name === "endTime") {
		const length = draftMoment(draft, "end") - draftMoment(draft, "start");
		if (length >= 0) editor.length = length;
	}
	return name === "repeat" && before !== input.value;
}

function moveEnd(draft: Draft, length: number): void {
	const start = draftMoment(draft, "start");
	if (!Number.isFinite(start)) return;
	if (draft.allDay) {
		draft.endDate = addDays(draft.startDate, Math.round(length / 86_400_000));
		return;
	}
	const end = new Date(start + length);
	draft.endDate = localDay(end);
	draft.endTime = localTime(end);
}

function openEditor(scope: EditScope, draft: Draft, entry: CalendarEntry | null = null, rule: string | null = null): void {
	calendarState.selected = null;
	calendarState.connection = null;
	calendarState.dialogError = "";
	calendarState.focusTitle = true;
	calendarState.editor = { scope, entry, rule, initial: { ...draft }, draft, length: draftMoment(draft, "end") - draftMoment(draft, "start") };
}

function newEvent(day: string, minute?: number): void {
	const start = dayDate(day);
	const now = new Date();
	const hour = day === localDay(now) ? Math.min(now.getHours() + 1, 23) : 9;
	start.setHours(0, minute ?? hour * 60);
	const end = new Date(start.valueOf() + 3_600_000);
	const visible = calendarState.calendars.find((source) => !calendarState.hidden.has(source.id)) ?? calendarState.calendars[0];
	openEditor("new", {
		title: "",
		startDate: localDay(start),
		startTime: localTime(start),
		endDate: localDay(end),
		endTime: localTime(end),
		allDay: false,
		repeat: "none",
		until: "",
		source: visible?.id ?? "",
		location: "",
		description: "",
	});
}

function editEvent(entry: CalendarEntry, scope: EditScope): void {
	const data = eventData.get(entry.id);
	const event = scope === "occurrence" ? entry : data && parseCalendarEvent(data);
	if (!data || !event) return;
	const rule = scope === "occurrence" ? null : calendarRule(data);
	const start = eventStart(event);
	const end = eventEnd(event);
	const repeat = readRepeat(rule, localDay(start));
	openEditor(
		scope,
		{
			title: event.summary,
			startDate: localDay(start),
			startTime: event.allDay ? "09:00" : localTime(start),
			endDate: event.allDay ? lastEventDay(event) : localDay(end),
			endTime: event.allDay ? "10:00" : localTime(end),
			allDay: event.allDay,
			repeat: repeat.choice,
			until: repeat.until,
			source: entry.calendarId,
			location: event.location,
			description: event.description,
		},
		entry,
		rule,
	);
}

function editorDirty(): boolean {
	const { editor, connection } = calendarState;
	if (connection) return Object.values(connection).some(Boolean);
	return Boolean(editor && JSON.stringify(editor.draft) !== JSON.stringify(editor.initial));
}

export function closeCalendarDialog(ask = true): boolean {
	if (!calendarState.editor && !calendarState.connection && !calendarState.selected) return false;
	if (ask && editorDirty() && !window.confirm("Discard what you entered?")) return false;
	calendarState.editor = null;
	calendarState.connection = null;
	calendarState.selected = null;
	calendarState.dialogError = "";
	return true;
}

async function storeEvent(serverUrl: string, demo: boolean, entry: CalendarEntry, ical: string): Promise<void> {
	if (demo) demoData.set(entry.id, ical);
	else await updateCalendarEvent(serverUrl, entry.calendarId, entry.resourceName, ical);
	eventData.delete(entry.id);
}

async function work(repaint: () => void, fallback: string, task: () => Promise<void>): Promise<void> {
	if (calendarState.busy) return;
	calendarState.busy = true;
	calendarState.dialogError = "";
	repaint();
	try {
		await task();
	} catch (error) {
		calendarState.dialogError = text(error, fallback);
	} finally {
		calendarState.busy = false;
		repaint();
	}
}

function draftProblem(draft: Draft): string {
	const start = draftMoment(draft, "start");
	const end = draftMoment(draft, "end");
	if (!draft.title.trim()) return "Add a title";
	if (!Number.isFinite(start) || !Number.isFinite(end)) return "Choose when the event starts and ends";
	if (draft.allDay ? end < start : end <= start) return "The event has to end after it starts";
	if (draft.repeat !== "none" && draft.until && draft.until < draft.startDate) return "The last repeat has to be on or after the start date";
	return draft.source ? "" : "Choose a calendar";
}

async function saveEvent(serverUrl: string, demo: boolean, repaint: () => void): Promise<void> {
	const { editor } = calendarState;
	if (!editor || calendarState.busy) return;
	const { draft, scope, entry, initial } = editor;
	const problem = draftProblem(draft);
	if (problem) {
		calendarState.dialogError = problem;
		repaint();
		return;
	}
	const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	await work(repaint, "Event could not be saved", async () => {
		const event: CalendarEvent = {
			uid: entry?.uid ?? `${crypto.randomUUID()}@rabbitmail`,
			summary: draft.title.trim(),
			start: draft.allDay ? draft.startDate : new Date(draftMoment(draft, "start")).toISOString(),
			end: draft.allDay ? addDays(draft.endDate, 1) : new Date(draftMoment(draft, "end")).toISOString(),
			allDay: draft.allDay,
			location: draft.location.trim(),
			description: draft.description.trim(),
			status: "CONFIRMED",
			organizer: "",
		};
		const rule = writeRepeat({ choice: draft.repeat, until: draft.until }, draft.allDay, editor.rule);
		if (!entry) {
			const ical = createCalendarData(event, { rule, timeZone });
			if (demo) demoData.set(crypto.randomUUID(), ical);
			else await addCalendarEvent(serverUrl, draft.source, ical);
		} else {
			const data = eventData.get(entry.id)!;
			const keepRule =
				draft.repeat === initial.repeat && draft.until === initial.until && draft.startDate === initial.startDate && draft.allDay === initial.allDay;
			await storeEvent(
				serverUrl,
				demo,
				entry,
				scope === "occurrence"
					? changeCalendarOccurrence(data, entry.recurrenceId, event)
					: updateCalendarData(data, event, keepRule ? undefined : { rule, timeZone }),
			);
		}
		calendarState.hidden.delete(draft.source);
		calendarState.editor = null;
		if (!entry || draft.startDate !== initial.startDate) calendarState.day = draft.startDate;
		notify("Event saved");
		await loadCalendar(serverUrl, demo, repaint);
	});
}

async function deleteEvent(entry: CalendarEntry, scope: EditScope, serverUrl: string, demo: boolean, repaint: () => void): Promise<void> {
	const question = !entry.recurring
		? `Delete ${entry.summary}?`
		: scope === "occurrence"
			? `Delete only this ${entry.summary}?`
			: `Delete every ${entry.summary} in the series?`;
	if (!window.confirm(question)) return;
	await work(repaint, "Event could not be deleted", async () => {
		if (scope === "occurrence") await storeEvent(serverUrl, demo, entry, removeCalendarOccurrence(eventData.get(entry.id)!, entry.recurrenceId));
		else if (demo) demoData.delete(entry.id);
		else await removeCalendarEvent(serverUrl, entry.calendarId, entry.resourceName);
		calendarState.selected = null;
		notify("Event deleted");
		await loadCalendar(serverUrl, demo, repaint);
	});
}

async function connect(serverUrl: string, demo: boolean, repaint: () => void): Promise<void> {
	const { connection } = calendarState;
	if (!connection || calendarState.busy) return;
	const input = { ...connection, url: connection.url.trim(), username: connection.username.trim(), name: connection.name.trim() };
	if (localCalendars() ? !input.username : !input.url || !input.username || !input.password) {
		calendarState.dialogError = "Enter the calendar address, user name and password";
		repaint();
		return;
	}
	await work(repaint, "Calendar could not be connected", async () => {
		await connectCalendar(serverUrl, { ...input, name: input.name || (URL.canParse(input.url) ? new URL(input.url).hostname : "Calendar") });
		calendarState.connection = null;
		notify("Calendar connected");
		await loadCalendar(serverUrl, demo, repaint);
	});
}

export function submitCalendarForm(form: string, serverUrl: string, demo: boolean, repaint: () => void): boolean {
	if (form === "calendar-event") void saveEvent(serverUrl, demo, repaint);
	else if (form === "calendar-connect") void connect(serverUrl, demo, repaint);
	else return false;
	return true;
}

export async function addInvitation(serverUrl: string, ical: string, repaint: () => void): Promise<string> {
	const calendars = await listCalendars(serverUrl);
	const hosted = calendars.find((calendar) => calendar.kind === "hosted") ?? (localCalendars() ? calendars.find((calendar) => !calendar.syncError) : undefined);
	if (!hosted) throw new Error(localCalendars() ? "Connect a calendar first" : "RabbitMail calendar is unavailable");
	const result = await addCalendarEvent(serverUrl, hosted.id, ical);
	if (!result.alreadyAdded) return "Added to your calendar";
	const current = parseCalendarEvent(result.event.ical);
	const next = parseCalendarEvent(ical);
	const details = (event: CalendarEvent | null) => JSON.stringify([event?.summary, event?.start, event?.end, event?.location, event?.description]);
	if (details(current) === details(next) && calendarRule(result.event.ical) === calendarRule(ical)) return "Already in your calendar";
	if (calendarSequence(ical) <= calendarSequence(result.event.ical)) return "Your calendar has a newer version of this event";
	await updateCalendarEvent(serverUrl, hosted.id, result.event.resourceName, ical);
	repaint();
	return "Updated in your calendar";
}

function openDetails(key: string, serverUrl: string, repaint: () => void): void {
	const event = calendarState.events.find((item) => eventKey(item) === key);
	if (!event) return;
	calendarState.selected = event;
	calendarState.dialogError = "";
	if (eventData.has(event.id)) return;
	void getCalendarData(serverUrl, event.calendarId, event.resourceName)
		.then((ical) => void eventData.set(event.id, ical))
		.catch((error: unknown) => {
			calendarState.dialogError = text(error, "Event details could not be loaded");
		})
		.finally(repaint);
}

function goTo(day: string, serverUrl: string, demo: boolean, repaint: () => void): void {
	const before = range();
	calendarState.day = day;
	const after = range();
	if (before.from !== after.from || before.to !== after.to || !calendarState.loaded) void loadCalendar(serverUrl, demo, repaint);
	else repaint();
}

function setView(view: CalendarView): void {
	calendarState.view = view;
	remember(VIEW_KEY, view);
}

export function handleCalendarAction(action: string, target: HTMLElement, serverUrl: string, demo: boolean, repaint: () => void): boolean {
	if (!action.startsWith("calendar-")) return false;
	const go = (day: string) => goTo(day, serverUrl, demo, repaint);
	const day = target.dataset.day ?? calendarState.day;
	const source = calendarState.calendars.find((item) => item.id === target.dataset.calendar);
	const scope: EditScope = target.dataset.scope === "occurrence" ? "occurrence" : "all";

	switch (action) {
		case "calendar-step": {
			const step = Number(target.dataset.step);
			const view = activeView();
			if (view !== "month") {
				go(addDays(calendarState.day, step * (view === "week" ? 7 : 1)));
				return true;
			}
			const date = dayDate(`${calendarState.day.slice(0, 7)}-01`);
			date.setMonth(date.getMonth() + step);
			const month = localDay(date);
			const today = localDay(new Date());
			go(month.slice(0, 7) === today.slice(0, 7) ? today : month);
			return true;
		}
		case "calendar-today":
			go(localDay(new Date()));
			return true;
		case "calendar-view":
			setView(target.dataset.view as CalendarView);
			go(calendarState.day);
			return true;
		case "calendar-open-day":
			setView("day");
			go(day);
			return true;
		case "calendar-go":
			go(day);
			return true;
		case "calendar-day":
			if (day === calendarState.day && !narrow()) newEvent(day);
			else {
				go(day);
				return true;
			}
			break;
		case "calendar-slot":
			newEvent(day, Number(target.dataset.minute));
			break;
		case "calendar-new":
			newEvent(calendarState.day);
			break;
		case "calendar-event":
			openDetails(target.dataset.event ?? "", serverUrl, repaint);
			break;
		case "calendar-edit":
			if (calendarState.selected) editEvent(calendarState.selected, scope);
			break;
		case "calendar-delete":
			if (calendarState.selected) void deleteEvent(calendarState.selected, scope, serverUrl, demo, repaint);
			return true;
		case "calendar-close":
			closeCalendarDialog(false);
			break;
		case "calendar-connect":
			calendarState.connection = { name: "", url: "", username: connectionUser(), password: "" };
			calendarState.dialogError = "";
			calendarState.focusTitle = true;
			break;
		case "calendar-toggle":
			if (!source) return true;
			if (!calendarState.hidden.delete(source.id)) calendarState.hidden.add(source.id);
			remember(HIDDEN_KEY, [...calendarState.hidden].join(","));
			break;
		case "calendar-sync":
			if (!source || calendarState.syncing) return true;
			calendarState.syncing = source.id;
			void syncCalendar(serverUrl, source.id)
				.then(({ skipped }) => notify(skipped ? `Synced, ${skipped} ${skipped === 1 ? "event" : "events"} could not be read` : "Calendar synced"))
				.catch(() => undefined)
				.finally(() => {
					calendarState.syncing = "";
					void loadCalendar(serverUrl, demo, repaint);
				});
			break;
		case "calendar-remove":
			if (!source || !window.confirm(`Disconnect ${source.name}? Its events stay with the provider.`)) return true;
			void removeCalendar(serverUrl, source.id)
				.then(() => notify("Calendar disconnected"))
				.catch((error: unknown) => {
					calendarState.error = text(error, "Calendar could not be disconnected");
				})
				.finally(() => void loadCalendar(serverUrl, demo, repaint));
			return true;
	}
	repaint();
	return true;
}
