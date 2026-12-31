import { locale, plural, t } from "./i18n.ts";
import {
	answerCalendarInvitation,
	applyCalendarCancel,
	applyCalendarReply,
	calendarInvitationView,
	calendarOccurrences,
	calendarPeople,
	calendarRule,
	calendarSequence,
	changeCalendarOccurrence,
	createCalendarData,
	MAX_GUESTS,
	parseCalendarEvent,
	planCalendarChange,
	removeCalendarOccurrence,
	updateCalendarData,
	validGuestAddress,
	type CalendarEvent,
	type CalendarIdentity,
	type CalendarInvitationView,
	type CalendarPeople,
	type CalendarPerson,
	type GuestAnswer,
	type GuestStatus,
	type SchedulingMessage,
} from "@rabbitmail/protocol";
import type { CalendarEntry, CalendarSource } from "./api.ts";
import {
	addCalendarEvent,
	connectCalendar,
	findCalendarEvent,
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
import { displayDate, displayDateTime, displayTime, firstWeekday } from "./date-time-format.ts";
import { icon } from "./icons.ts";
import { confirmDialog } from "./dialog.ts";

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
	organizer: string;
	guests: CalendarPerson[];
	invited: string;
	answers: Record<string, GuestStatus>;
	guestInput: string;
}

export interface CalendarMailer {
	identity(): { addresses: string[]; primary: string; name: string } | null;
	send(message: SchedulingMessage): Promise<void>;
	suggestions?(): CalendarPerson[];
}

export interface InvitationInfo {
	kind: "event" | "request" | "outdated" | "reply" | "cancel";
	answer: GuestStatus | null;
	note: string;
	action: "" | "record" | "remove" | "update";
}

interface Connection {
	name: string;
	url: string;
	username: string;
	password: string;
}

const VIEW_KEY = "rabbitmail.calendar.view";
const CANCELLED_KEY = "rabbitmail.calendar.cancelled";
const HIDDEN_KEY = "rabbitmail.calendar.hidden";
const COLORS = ["#2f6fec", "#2e9468", "#d9822b", "#8a5cd6", "#d14d4d", "#1f93a3", "#c9518f", "#8b6f47"];
const ANSWERS: Record<GuestStatus, string> = {
	"needs-action": t("No answer yet"),
	accepted: t("Accepted"),
	declined: t("Declined"),
	tentative: t("Maybe"),
	delegated: t("Sent someone else"),
};
const eventData = new Map<string, string>();
let mailer: CalendarMailer | null = null;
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

function cancelled(): Array<[string, number]> {
	try {
		const list: unknown = JSON.parse(stored(CANCELLED_KEY) || "[]");
		return Array.isArray(list)
			? list.filter((item): item is [string, number] => Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "number")
			: [];
	} catch {
		return [];
	}
}

function rememberCancelled(uid: string, sequence: number): void {
	remember(CANCELLED_KEY, JSON.stringify([...cancelled().filter(([known]) => known !== uid), [uid, sequence]].slice(-300)));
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

export function setCalendarMailer(next: CalendarMailer | null): void {
	mailer = next;
}

function identity(): CalendarIdentity | null {
	const found = mailer?.identity();
	return found ? { ...found, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } : null;
}

function invitable(calendarId: string): boolean {
	const source = calendarState.calendars.find((item) => item.id === calendarId);
	return Boolean(source && (localCalendars() || source.kind === "hosted"));
}

function guestsOffered(editor: Editor): boolean {
	const me = identity();
	return Boolean(me && editor.scope !== "occurrence" && invitable(editor.draft.source) && (!editor.organizer || me.addresses.includes(editor.organizer)));
}

function escape(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

function narrow(): boolean {
	return typeof matchMedia === "function" && matchMedia("(max-width: 680px)").matches;
}

function activeView(): CalendarView {
	return calendarState.view === "week" && narrow() ? "day" : calendarState.view;
}

function weekOf(day: string): string[] {
	const first = addDays(day, -((dayDate(day).getDay() - firstWeekday() + 7) % 7));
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
	if (event.allDay) return first === last ? label(first) : t("{from} to {until}", { from: label(first), until: label(last) });
	const start = eventStart(event);
	const end = eventEnd(event);
	if (start.valueOf() === end.valueOf()) return `${label(first)}, ${clock(start)}`;
	return first === last
		? t("{day}, {start} to {end}", { day: label(first), start: clock(start), end: clock(end) })
		: t("{day}, {start} to {endDay}, {end}", { day: label(first), start: clock(start), endDay: label(localDay(end)), end: clock(end) });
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
	return `data-action="calendar-event" data-event="${escape(eventKey(event))}" title="${escape(`${event.summary}, ${event.allDay ? t("all day") : clock(eventStart(event))}`)}"`;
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
		return `<span><b>${escape(date.toLocaleDateString(locale(), { weekday: "short" }))}</b></span>`;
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
			return `<button type="button" class="${classes.filter(Boolean).join(" ")}" style="grid-column:${index + 1}" data-action="calendar-day" data-day="${day}" aria-label="${escape(label)}, ${plural(here.length, "{count} event", "{count} events")}" title="${day === calendarState.day ? t("Click again to add an event") : ""}"><span>${Number(day.slice(8))}</span><em>${dots}</em></button>${hidden ? `<button type="button" class="calendar-more" style="grid-column:${index + 1}" data-action="calendar-open-day" data-day="${day}">${t("{hidden} more", { hidden })}</button>` : ""}`;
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
			return `<button type="button" class="${day === today ? "today" : ""}" data-action="calendar-open-day" data-day="${day}"><small>${escape(date.toLocaleDateString(locale(), { weekday: "short" }))}</small><strong>${date.getDate()}</strong></button>`;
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
					const time = height < 40 ? clock(eventStart(event)) : t("{from} to {until}", { from: clock(eventStart(event)), until: clock(eventEnd(event)) });
					return `<button type="button" class="${classes}" style="top:${top}px;height:${height - 2}px;left:${(column / total) * 100}%;width:calc(${100 / total}% - 4px);--event:${colorOf(event.calendarId)}" ${eventAttributes(event)}><strong>${escape(event.summary)}</strong><time>${escape(time)}</time>${event.location ? `<small>${escape(event.location)}</small>` : ""}</button>`;
				})
				.join("");
			const line = day === today ? `<div class="calendar-now" style="top:${((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_HEIGHT}px"></div>` : "";
			return `<div class="calendar-column${day === today ? " today" : ""}">${slots}${blocks}${line}</div>`;
		})
		.join("");
	return `<div class="calendar-time" style="${columns}">
    <div class="calendar-time-header"><span></span>${header}</div>
    ${lanes.length > 0 ? `<div class="calendar-all-day"><span>${t("All day")}</span><div>${lanes.map((item) => laneButton(item, 1)).join("")}</div></div>` : ""}
    <div class="calendar-scroll"><div class="calendar-hours">${hours.join("")}</div>${body}</div>
  </div>`;
}

function agenda(): string {
	const events = shownEvents()
		.filter((event) => occursOn(event, calendarState.day))
		.sort((left, right) => Number(spansDays(right)) - Number(spansDays(left)) || eventStart(left).valueOf() - eventStart(right).valueOf());
	const items = events
		.map((event) => {
			const time = event.allDay
				? t("All day")
				: spansDays(event)
					? eventSchedule(event)
					: t("{from} to {until}", { from: clock(eventStart(event)), until: clock(eventEnd(event)) });
			return `<button type="button" class="calendar-agenda-event" style="--event:${colorOf(event.calendarId)}" ${eventAttributes(event)}><strong>${escape(event.summary)}</strong><time>${escape(time)}</time>${event.location ? `<small>${escape(event.location)}</small>` : ""}</button>`;
		})
		.join("");
	const heading = displayDate(dayDate(calendarState.day), { weekday: "long", month: "long", day: "numeric" });
	const empty = calendarState.loading && !calendarState.loaded ? t("Loading events") : t("Nothing planned");
	return `<section class="calendar-agenda"><h3>${escape(heading)}</h3>${items || `<p>${empty}</p>`}<button type="button" class="calendar-add" data-action="calendar-new">${icon("plus", 14)}${t("Add event")}</button></section>`;
}

function miniMonth(): string {
	const today = localDay(new Date());
	const shown = new Set(visibleDays());
	const weeks = monthWeeks(calendarState.day);
	const names = weeks[0]!.map((day) => `<span>${escape(dayDate(day).toLocaleDateString(locale(), { weekday: "narrow" }))}</span>`).join("");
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
	return dayDate(day).toLocaleDateString(locale(), { month: "long", year: "numeric" });
}

function syncLabel(source: CalendarSource): string {
	if (source.kind === "hosted") return localCalendars() ? t("On your mail server") : "RabbitMail";
	if (calendarState.syncing === source.id) return t("Syncing");
	if (!source.lastSyncedAt) return t("Not synced yet");
	const minutes = Math.max(0, Math.round((Date.now() - Date.parse(source.lastSyncedAt)) / 60_000));
	return minutes < 1
		? t("Synced just now")
		: minutes < 60
			? t("Synced {minutes} min ago", { minutes })
			: t("Synced {dateTime}", { dateTime: displayDateTime(new Date(source.lastSyncedAt), { dateStyle: "short", timeStyle: "short" }) });
}

function sourceList(): string {
	const items = calendarState.calendars
		.map((source) => {
			const actions =
				source.kind === "external"
					? `<button type="button" class="icon-button${calendarState.syncing === source.id ? " spinning" : ""}" data-action="calendar-sync" data-calendar="${escape(source.id)}" title="${t("Sync now")}" aria-label="${t("Sync {name}", { name: escape(source.name) })}">${icon("refresh", 14)}</button><button type="button" class="icon-button" data-action="calendar-remove" data-calendar="${escape(source.id)}" title="${t("Disconnect")}" aria-label="${t("Disconnect {name}", { name: escape(source.name) })}">${icon("x", 14)}</button>`
					: "";
			const shown = !calendarState.hidden.has(source.id);
			return `<li style="--event:${colorOf(source.id)}"><button type="button" class="calendar-toggle" role="checkbox" aria-checked="${shown}" data-action="calendar-toggle" data-calendar="${escape(source.id)}"><i>${shown ? icon("check", 11) : ""}</i><span><strong>${escape(source.name)}</strong><small class="${source.syncError ? "failed" : ""}">${escape(source.syncError ?? syncLabel(source))}</small></span></button>${actions}</li>`;
		})
		.join("");
	return `<section class="calendar-sources"><div><h3>${t("Calendars")}</h3><button type="button" class="icon-button" data-action="calendar-connect" title="${t("Connect a calendar")}" aria-label="${t("Connect a calendar")}">${icon("plus", 15)}</button></div><ul>${items}</ul><p>${icon("info", 13)}<span>${localCalendars() ? (calendarState.calendars.length ? t("Calendars sync straight between this device and your calendar server.") : t("Connect your CalDAV server with the plus button.")) : t("Calendars are not end-to-end encrypted. The server can read them.")}</span></p></section>`;
}

function dialog(label: string, content: string): string {
	return `<div class="calendar-overlay"><section class="calendar-dialog" role="dialog" aria-modal="true" aria-label="${escape(label)}">${content}</section></div>`;
}

function dialogHeader(title: string, before = ""): string {
	return `<header>${before}<h2>${escape(title)}</h2><button type="button" class="icon-button" data-action="calendar-close" aria-label="${t("Close")}">${icon("x", 18)}</button></header>`;
}

function dialogError(): string {
	return calendarState.dialogError ? `<p class="calendar-error" role="alert">${escape(calendarState.dialogError)}</p>` : "";
}

function guestField(editor: Editor): string {
	const me = identity();
	if (!me || !guestsOffered(editor)) return "";
	const chips = editor.guests
		.map((guest) => {
			const answer = editor.answers[guest.email];
			return `<li><span title="${escape(guest.email)}">${escape(guest.name || guest.email)}</span>${answer ? `<small class="${answer}">${escape(ANSWERS[answer])}</small>` : ""}<button type="button" data-action="calendar-guest-remove" data-guest="${escape(guest.email)}" aria-label="${t("Remove {email}", { email: escape(guest.email) })}">${icon("x", 13)}</button></li>`;
		})
		.join("");
	const taken = new Set([...me.addresses, ...editor.guests.map((guest) => guest.email)]);
	const known = (mailer?.suggestions?.() ?? [])
		.filter((person) => !taken.has(person.email.toLowerCase()))
		.slice(0, 200)
		.map((person) => `<option value="${escape(person.email)}">${escape(person.name)}</option>`)
		.join("");
	const hint =
		editor.guests.length > 0 || editor.invited !== "[]"
			? t("Guests are emailed from {primary} when you save, and their answers show up here.", { primary: me.primary })
			: t("Guests get an invitation by email from {primary}.", { primary: me.primary });
	return `<div class="calendar-guests"><label for="calendar-guest">${t("Guests")}</label>${chips ? `<ul>${chips}</ul>` : ""}<input id="calendar-guest" data-calendar-field="guest" type="text" inputmode="email" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="2000" list="calendar-guest-known" value="${escape(editor.guestInput)}" placeholder="${t("Add an email address")}"><datalist id="calendar-guest-known">${known}</datalist><small>${icon("mail", 13)}<span>${escape(hint)}</span></small></div>`;
}

function editorDialog(): string {
	const editor = calendarState.editor;
	if (!editor) return "";
	const { draft, scope } = editor;
	const title = scope === "new" ? t("New event") : scope === "occurrence" ? t("Edit this event") : editor.rule ? t("Edit the whole series") : t("Edit event");
	const option = (value: string, label: string, selected: boolean) =>
		`<option value="${escape(value)}" ${selected ? "selected" : ""}>${escape(label)}</option>`;
	const sources = calendarState.calendars.map((source) => option(source.id, source.name, source.id === draft.source)).join("");
	const repeats = repeatOptions(draft.startDate || calendarState.day, editor.initial.repeat === "custom")
		.map(({ value, label }) => option(value, label, value === draft.repeat))
		.join("");
	const moment = (label: string, name: "start" | "end") =>
		`<div class="calendar-moment"><label for="calendar-${name}Date">${label}</label><input id="calendar-${name}Date" type="date" data-calendar-field="${name}Date" value="${escape(draft[`${name}Date`])}" required>${draft.allDay ? "" : `<input type="time" data-calendar-field="${name}Time" value="${escape(draft[`${name}Time`])}" aria-label="${t("{label} time", { label })}" required>`}</div>`;
	return dialog(
		title,
		`<form data-form="calendar-event" novalidate>${dialogHeader(title)}
      <div class="calendar-dialog-body">
        ${dialogError()}
        <input class="calendar-title-input" data-calendar-field="title" maxlength="500" value="${escape(draft.title)}" placeholder="${t("Add a title")}" aria-label="${t("Title")}">
        <label class="calendar-switch"><input type="checkbox" role="switch" data-calendar-field="allDay" ${draft.allDay ? "checked" : ""}><span>${t("All day")}</span></label>
        <div class="calendar-moments">${moment(t("Starts"), "start")}${moment(t("Ends"), "end")}</div>
        ${
					scope === "occurrence"
						? ""
						: `<div class="calendar-form-row"><label>${t("Repeats")}<select data-calendar-field="repeat">${repeats}</select></label>${draft.repeat === "none" || draft.repeat === "custom" ? "" : `<label>${t("Until, optional")}<input type="date" data-calendar-field="until" value="${escape(draft.until)}" min="${escape(draft.startDate)}"></label>`}</div>`
				}
        ${calendarState.calendars.length > 1 ? `<label>${t("Calendar")}<select data-calendar-field="source" ${scope === "new" ? "" : "disabled"}>${sources}</select></label>` : ""}
        <label>${t("Location")}<input data-calendar-field="location" maxlength="500" value="${escape(draft.location)}" placeholder="${t("Room, address or meeting link")}"></label>
        ${guestField(editor)}
        <label>${t("Notes")}<textarea data-calendar-field="description" maxlength="10000" rows="3">${escape(draft.description)}</textarea></label>
      </div>
      <footer><button type="button" class="secondary-button" data-action="calendar-close">${t("Cancel")}</button><button type="submit" class="primary-button" ${calendarState.busy ? "disabled" : ""}>${calendarState.busy ? t("Saving") : t("Save")}</button></footer>
    </form>`,
	);
}

function connectionDialog(): string {
	const draft = calendarState.connection;
	if (!draft) return "";
	if (localCalendars()) {
		return dialog(
			t("Connect calendars and contacts"),
			`<form data-form="calendar-connect" novalidate>${dialogHeader(t("Connect calendars and contacts"))}
      <div class="calendar-dialog-body">
        <p>${t("RabbitMail finds the CalDAV and CardDAV addresses of most mail servers on its own. Leave the address empty to try, or copy it from your provider's settings.")}</p>
        ${dialogError()}
        <label>${t("Server address, optional")}<input data-calendar-field="url" type="url" value="${escape(draft.url)}" placeholder="https://dav.example.com/"></label>
        <div class="calendar-form-row"><label>${t("User name")}<input data-calendar-field="username" value="${escape(draft.username)}" autocomplete="off"></label><label>${t("Password, optional")}<input data-calendar-field="password" type="password" value="${escape(draft.password)}" autocomplete="new-password" placeholder="${t("Same as your mail")}"></label></div>
      </div>
      <footer><button type="button" class="secondary-button" data-action="calendar-close">${t("Cancel")}</button><button type="submit" class="primary-button" ${calendarState.busy ? "disabled" : ""}>${calendarState.busy ? t("Connecting") : t("Connect")}</button></footer>
    </form>`,
		);
	}
	return dialog(
		t("Connect a calendar"),
		`<form data-form="calendar-connect" novalidate>${dialogHeader(t("Connect a calendar"))}
      <div class="calendar-dialog-body">
        <p>${t("Show a CalDAV calendar from another provider here. Copy the calendar's own CalDAV address from the provider's settings, and use an app password if it offers one.")}</p>
        ${dialogError()}
        <label>${t("Calendar address")}<input data-calendar-field="url" type="url" value="${escape(draft.url)}" placeholder="https://cloud.example.com/remote.php/dav/calendars/me/personal/"></label>
        <div class="calendar-form-row"><label>${t("User name")}<input data-calendar-field="username" value="${escape(draft.username)}" autocomplete="off"></label><label>${t("Password")}<input data-calendar-field="password" type="password" value="${escape(draft.password)}" autocomplete="new-password"></label></div>
        <label>${t("Name in RabbitMail")}<input data-calendar-field="name" maxlength="100" value="${escape(draft.name)}" placeholder="${t("Work")}"></label>
      </div>
      <footer><button type="button" class="secondary-button" data-action="calendar-close">${t("Cancel")}</button><button type="submit" class="primary-button" ${calendarState.busy ? "disabled" : ""}>${calendarState.busy ? t("Connecting") : t("Connect")}</button></footer>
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
	const me = identity();
	const people = data ? calendarPeople(data) : { organizer: null, guests: [] };
	const own = !people.organizer || Boolean(me?.addresses.includes(people.organizer.email));
	const mine = own ? undefined : people.guests.find((guest) => me?.addresses.includes(guest.email));
	const guests = people.guests
		.map(
			(guest) =>
				`<li><span title="${escape(guest.email)}">${escape(guest.name || guest.email)}${guest === mine ? ` ${t("(you)")}` : ""}</span><small class="${guest.status}">${escape(ANSWERS[guest.status])}</small></li>`,
		)
		.join("");
	const answer = (value: GuestAnswer, label: string) =>
		`<button type="button" class="${mine?.status === value ? "primary-button" : "secondary-button"}" data-action="calendar-answer" data-answer="${value}" aria-pressed="${mine?.status === value}" ${disabled}>${label}</button>`;
	const button = (action: string, scope: EditScope, label: string, style: string) =>
		`<button type="button" class="${style}" data-action="${action}" data-scope="${scope}" ${disabled}>${label}</button>`;
	return dialog(
		event.summary,
		`${dialogHeader(event.summary, `<i class="calendar-dot" style="--event:${colorOf(event.calendarId)}"></i>`)}
    <div class="calendar-dialog-body calendar-details">
      ${dialogError()}
      ${line("clock", escape(eventSchedule(event)))}
      ${line("repeat", event.recurring ? escape(repeat || t("Repeats")) : "")}
      ${line("pin", linked(event.location))}
      ${line("notes", linked(event.description))}
      ${people.organizer && !own ? line("user", t("Organized by {name}", { name: escape(people.organizer.name || people.organizer.email) })) : ""}
      ${guests ? `<div>${icon("mail", 16)}<ul class="calendar-guest-list">${guests}</ul></div>` : ""}
      ${line("calendar", escape(source?.name ?? t("Calendar")))}
      ${mine && invitable(event.calendarId) ? `<div class="calendar-answer"><span>${t("Your answer")}</span>${answer("accepted", t("Accept"))}${answer("tentative", t("Maybe"))}${answer("declined", t("Decline"))}</div>` : ""}
    </div>
    <footer>${
			event.recurring
				? `${button("calendar-delete", "occurrence", t("Delete this"), "calendar-delete")}${button("calendar-delete", "all", t("Delete series"), "calendar-delete")}<span></span>${button("calendar-edit", "all", t("Edit series"), "secondary-button")}${button("calendar-edit", "occurrence", t("Edit this"), "primary-button")}`
				: `${button("calendar-delete", "all", t("Delete"), "calendar-delete")}<span></span>${button("calendar-edit", "all", t("Edit"), "primary-button")}`
		}</footer>`,
	);
}

let connectionUser = () => "";

export function setConnectionUser(user: () => string): void {
	connectionUser = user;
}

export function calendarScreen(): string {
	const view = activeView();
	const day = calendarState.day;
	const title = view === "day" ? displayDate(dayDate(day), { month: "long", day: "numeric", year: "numeric" }) : monthName(day);
	const shortTitle =
		view === "day"
			? displayDate(dayDate(day), { month: "short", day: "numeric" })
			: dayDate(day).toLocaleDateString(locale(), { month: "short", year: "numeric" });
	const hint =
		view === "day"
			? dayDate(day).toLocaleDateString(locale(), { weekday: "long" })
			: view === "week"
				? `${t("Week")} ${weekNumber(addDays(weekOf(day)[0]!, 3))}`
				: t("Calendar");
	const views = (["month", "week", "day"] as const)
		.map(
			(item) =>
				`<button type="button" class="${item}${item === view ? " active" : ""}" aria-pressed="${item === view}" data-action="calendar-view" data-view="${item}">${{ month: t("Month"), week: t("Week"), day: t("Day") }[item]}</button>`,
		)
		.join("");
	return `<section class="calendar-pane">
    <header class="calendar-toolbar">
      <button type="button" class="mobile-menu icon-button" data-action="mobile-navigation" aria-label="${t("Open navigation")}">${icon("menu", 20)}</button>
      <div class="calendar-heading"><span class="eyebrow">${escape(hint)}</span><h2 aria-label="${escape(title)}"><span class="full">${escape(title)}</span><span class="short">${escape(shortTitle)}</span></h2></div>
      <div class="calendar-steps"><button type="button" class="icon-button" data-action="calendar-step" data-step="-1" aria-label="${view === "day" ? t("Previous day") : view === "week" ? t("Previous week") : t("Previous month")}">${icon("chevronLeft", 18)}</button><button type="button" class="secondary-button" data-action="calendar-today">${t("Today")}</button><button type="button" class="icon-button" data-action="calendar-step" data-step="1" aria-label="${view === "day" ? t("Next day") : view === "week" ? t("Next week") : t("Next month")}">${icon("chevronRight", 18)}</button></div>
      <div class="calendar-views" role="group" aria-label="${t("View")}">${views}</div>
      <button type="button" class="primary-button calendar-new" data-action="calendar-new">${icon("plus", 15)}<span>${t("New event")}</span></button>
    </header>
    ${calendarState.error ? `<p class="calendar-error" role="alert">${escape(calendarState.error)}</p>` : ""}
    <div class="calendar-layout ${view}">
      <div class="calendar-main${calendarState.loading ? " loading" : ""}">${view === "month" ? monthView() : timeView(visibleDays())}</div>
      <aside class="calendar-sidebar">${view === "month" ? agenda() : miniMonth()}${sourceList()}</aside>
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

export async function loadCalendar(serverUrl: string, repaint: () => void): Promise<void> {
	const sequence = ++loadSequence;
	calendarState.loading = true;
	calendarState.error = "";
	repaint();
	try {
		const next = await fetchCalendar(serverUrl);
		if (sequence === loadSequence) applyCalendar(next);
	} catch (error) {
		if (sequence === loadSequence) calendarState.error = text(error, t("Calendar could not be loaded"));
	} finally {
		if (sequence === loadSequence) {
			calendarState.loading = false;
			repaint();
		}
	}
}

export async function refreshCalendarQuietly(serverUrl: string, repaint: () => void): Promise<void> {
	const line = document.querySelector<HTMLElement>(".calendar-now");
	const now = new Date();
	if (line) line.style.top = `${((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_HEIGHT}px`;
	if (!calendarState.loaded || calendarState.loading || calendarState.busy || calendarState.editor || calendarState.connection) return;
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
	const textual = field && !input.readOnly && (input.tagName === "TEXTAREA" || ["text", "url", "password"].includes(input.type));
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

function addGuests(editor: Editor): string {
	const me = identity();
	const entries = editor.guestInput
		.split(/[,;]+/u)
		.flatMap((part) => {
			const bracketed = /^([^<>]*)<([^<>]+)>/u.exec(part);
			return bracketed
				? [{ entry: bracketed[2]!.trim(), name: bracketed[1]!.replace(/["']/gu, "").trim() }]
				: part.split(/\s+/u).map((entry) => ({ entry, name: "" }));
		})
		.filter(({ entry }) => entry);
	for (const { entry, name } of entries) {
		const email = entry.toLowerCase();
		if (!validGuestAddress(email)) return t("{entry} is not an email address", { entry });
		if (me?.addresses.includes(email)) return t("You are the organizer, so you are already on the list");
		if (editor.guests.some((guest) => guest.email === email)) continue;
		if (editor.guests.length >= MAX_GUESTS) return t("An event can have at most {limit} guests", { limit: MAX_GUESTS });
		const known = mailer?.suggestions?.().find((person) => person.email.toLowerCase() === email);
		editor.guests.push({ email, name: (name || known?.name || "").slice(0, 200) });
	}
	editor.guestInput = "";
	return "";
}

export function rememberCalendarFields(root: HTMLElement, target: EventTarget | null, settled = false): boolean {
	const name = target instanceof HTMLElement ? target.dataset.calendarField : undefined;
	if (!name) return false;
	const input = target as HTMLInputElement;
	const { editor, connection } = calendarState;
	if (connection) {
		connection[name as keyof Connection] = input.value;
		return false;
	}
	if (!editor) return false;
	if (name === "guest") {
		editor.guestInput = input.value;
		if (!input.value.trim() || !(settled || /[,;\s]$/u.test(input.value))) return false;
		calendarState.dialogError = addGuests(editor);
		return true;
	}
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

function openEditor(
	scope: EditScope,
	draft: Draft,
	entry: CalendarEntry | null = null,
	rule: string | null = null,
	people: CalendarPeople = { organizer: null, guests: [] },
): void {
	const guests = people.guests.map(({ email, name }) => ({ email, name }));
	calendarState.selected = null;
	calendarState.connection = null;
	calendarState.dialogError = "";
	calendarState.focusTitle = true;
	calendarState.editor = {
		scope,
		entry,
		rule,
		initial: { ...draft },
		draft,
		length: draftMoment(draft, "end") - draftMoment(draft, "start"),
		organizer: people.organizer?.email ?? "",
		guests,
		invited: JSON.stringify(guests),
		answers: Object.fromEntries(people.guests.map((guest) => [guest.email, guest.status])),
		guestInput: "",
	};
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
		calendarPeople(data),
	);
}

function editorDirty(): boolean {
	const { editor, connection } = calendarState;
	if (connection) return Object.values(connection).some(Boolean);
	return Boolean(
		editor && (JSON.stringify(editor.draft) !== JSON.stringify(editor.initial) || JSON.stringify(editor.guests) !== editor.invited || editor.guestInput.trim()),
	);
}

function clearCalendarDialog(): void {
	calendarState.editor = null;
	calendarState.connection = null;
	calendarState.selected = null;
	calendarState.dialogError = "";
}

export function closeCalendarDialog(ask = true, repaint?: () => void): boolean {
	if (!calendarState.editor && !calendarState.connection && !calendarState.selected) return false;
	if (ask && editorDirty()) {
		void confirmDialog({ title: t("Discard what you entered?"), confirm: t("Discard"), cancel: t("Keep editing"), danger: true }).then((discard) => {
			if (!discard) return;
			clearCalendarDialog();
			repaint?.();
		});
		return true;
	}
	clearCalendarDialog();
	return true;
}

async function storeEvent(serverUrl: string, entry: CalendarEntry, ical: string): Promise<void> {
	await updateCalendarEvent(serverUrl, entry.calendarId, entry.resourceName, ical);
	eventData.delete(entry.id);
}

function planned(
	before: string | null,
	after: string | null,
	calendarId: string,
	guests: CalendarPerson[] | null,
): { ical: string | null; messages: SchedulingMessage[] } {
	const me = identity();
	return me && invitable(calendarId) ? planCalendarChange(before, after, me, guests) : { ical: after, messages: [] };
}

async function deliver(messages: SchedulingMessage[]): Promise<void> {
	for (const message of messages) {
		if (!mailer) throw new Error(t("This mailbox cannot send mail"));
		await mailer.send(message);
	}
}

async function told(messages: SchedulingMessage[], undo: () => Promise<unknown>, what: string): Promise<void> {
	try {
		await deliver(messages);
	} catch (error) {
		await undo().catch(() => undefined);
		throw new Error(`${what} ${text(error, t("The mail could not be sent"))}`);
	}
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
	if (!draft.title.trim()) return t("Add a title");
	if (!Number.isFinite(start) || !Number.isFinite(end)) return t("Choose when the event starts and ends");
	if (draft.allDay ? end < start : end <= start) return t("The event has to end after it starts");
	if (draft.repeat !== "none" && draft.until && draft.until < draft.startDate) return t("The last repeat has to be on or after the start date");
	return draft.source ? "" : t("Choose a calendar");
}

async function saveEvent(serverUrl: string, repaint: () => void): Promise<void> {
	const { editor } = calendarState;
	if (!editor || calendarState.busy) return;
	const { draft, scope, entry, initial } = editor;
	const invites = guestsOffered(editor);
	const guestProblem = invites && editor.guestInput.trim() !== "" ? addGuests(editor) : "";
	if (guestProblem) {
		calendarState.dialogError = guestProblem;
		repaint();
		return;
	}
	const problem = draftProblem(draft);
	if (problem) {
		calendarState.dialogError = problem;
		repaint();
		return;
	}
	const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	await work(repaint, t("Event could not be saved"), async () => {
		const event: CalendarEvent = {
			uid: entry?.uid ?? `${crypto.randomUUID()}@rabbitmail`,
			summary: draft.title.trim(),
			start: draft.allDay ? draft.startDate : new Date(draftMoment(draft, "start")).toISOString(),
			end: draft.allDay ? addDays(draft.endDate, 1) : new Date(draftMoment(draft, "end")).toISOString(),
			allDay: draft.allDay,
			location: draft.location.trim(),
			description: draft.description.trim(),
			status: "CONFIRMED",
			organizer: editor.organizer ? `mailto:${editor.organizer}` : "",
		};
		const rule = writeRepeat({ choice: draft.repeat, until: draft.until }, draft.allDay, editor.rule);
		const guests = invites ? editor.guests : null;
		const unsaved = t("The guests could not be emailed, so the event was not saved.");
		let mailed = 0;
		if (!entry) {
			const plan = planned(null, createCalendarData(event, { rule, timeZone }), draft.source, guests);
			const added = await addCalendarEvent(serverUrl, draft.source, plan.ical!);
			await told(plan.messages, () => removeCalendarEvent(serverUrl, draft.source, added.event.resourceName), unsaved);
			mailed = plan.messages.length;
		} else {
			const data = eventData.get(entry.id)!;
			const keepRule =
				draft.repeat === initial.repeat && draft.until === initial.until && draft.startDate === initial.startDate && draft.allDay === initial.allDay;
			const next =
				scope === "occurrence"
					? changeCalendarOccurrence(data, entry.recurrenceId, event)
					: updateCalendarData(data, event, keepRule ? undefined : { rule, timeZone });
			const plan = planned(data, next, entry.calendarId, guests);
			await storeEvent(serverUrl, entry, plan.ical!);
			await told(plan.messages, () => storeEvent(serverUrl, entry, data), unsaved);
			mailed = plan.messages.length;
		}
		calendarState.hidden.delete(draft.source);
		calendarState.editor = null;
		if (!entry || draft.startDate !== initial.startDate) calendarState.day = draft.startDate;
		notify(mailed > 0 ? t("Event saved and guests emailed") : t("Event saved"));
		await loadCalendar(serverUrl, repaint);
	});
}

async function deleteEvent(entry: CalendarEntry, scope: EditScope, serverUrl: string, repaint: () => void): Promise<void> {
	const question = !entry.recurring
		? t("Delete {name}?", { name: entry.summary })
		: scope === "occurrence"
			? t("Delete only this {summary}?", { summary: entry.summary })
			: t("Delete every {summary} in the series?", { summary: entry.summary });
	const data = eventData.get(entry.id);
	if (!data) return;
	let plan: ReturnType<typeof planned>;
	try {
		plan = planned(data, scope === "occurrence" ? removeCalendarOccurrence(data, entry.recurrenceId) : null, entry.calendarId, null);
	} catch (error) {
		calendarState.dialogError = text(error, t("Event could not be deleted"));
		repaint();
		return;
	}
	const organizer = calendarPeople(data).organizer;
	const own = !organizer || Boolean(identity()?.addresses.includes(organizer.email));
	const message =
		plan.messages.length === 0
			? undefined
			: own
				? t("The guests are told by email that it is cancelled.")
				: t("The organizer is told by email that you are not coming.");
	if (!(await confirmDialog({ title: question, ...(message && { message }), confirm: t("Delete"), danger: true }))) return;
	await work(repaint, t("Event could not be deleted"), async () => {
		const untold = own ? t("The guests could not be told, so nothing was deleted.") : t("The organizer could not be told, so nothing was deleted.");
		await told(plan.messages, async () => undefined, untold);
		if (scope === "occurrence") await storeEvent(serverUrl, entry, plan.ical!);
		else await removeCalendarEvent(serverUrl, entry.calendarId, entry.resourceName);
		calendarState.selected = null;
		notify(plan.messages.length > 0 ? (own ? t("Event deleted and guests told") : t("Event deleted and organizer told")) : t("Event deleted"));
		await loadCalendar(serverUrl, repaint);
	});
}

async function answerEvent(entry: CalendarEntry, answer: GuestAnswer, serverUrl: string, repaint: () => void): Promise<void> {
	const data = eventData.get(entry.id);
	const me = identity();
	if (!data || !me) return;
	const sure =
		answer !== "declined" ||
		(await confirmDialog({
			title: t("Decline {summary}?", { summary: entry.summary }),
			message: t("The organizer is told by email and the event is removed from your calendar."),
			confirm: t("Decline"),
			danger: true,
		}));
	if (!sure) return;
	await work(repaint, t("Your answer could not be saved"), async () => {
		const result = answerCalendarInvitation(data, data, me, answer);
		if (!result) throw new Error(t("You are not on the guest list of this event"));
		const unsent = t("The organizer could not be told, so your answer was not saved.");
		if (answer === "declined") {
			await told(result.messages, async () => undefined, unsent);
			await removeCalendarEvent(serverUrl, entry.calendarId, entry.resourceName);
			calendarState.selected = null;
		} else {
			await storeEvent(serverUrl, entry, result.ical);
			await told(result.messages, () => storeEvent(serverUrl, entry, data), unsent);
			eventData.set(entry.id, result.ical);
		}
		notify(result.messages.length > 0 ? t("The organizer was told") : t("Answer saved"));
		await loadCalendar(serverUrl, repaint);
	});
}

async function connect(serverUrl: string, repaint: () => void): Promise<void> {
	const { connection } = calendarState;
	if (!connection || calendarState.busy) return;
	const input = { ...connection, url: connection.url.trim(), username: connection.username.trim(), name: connection.name.trim() };
	if (localCalendars() ? !input.username : !input.url || !input.username || !input.password) {
		calendarState.dialogError = t("Enter the calendar address, user name and password");
		repaint();
		return;
	}
	await work(repaint, t("Calendar could not be connected"), async () => {
		await connectCalendar(serverUrl, { ...input, name: input.name || (URL.canParse(input.url) ? new URL(input.url).hostname : t("Calendar")) });
		calendarState.connection = null;
		notify(t("Calendar connected"));
		await loadCalendar(serverUrl, repaint);
	});
}

export function submitCalendarForm(form: string, serverUrl: string, repaint: () => void): boolean {
	if (form === "calendar-event") void saveEvent(serverUrl, repaint);
	else if (form === "calendar-connect") void connect(serverUrl, repaint);
	else return false;
	return true;
}

export async function addInvitation(serverUrl: string, ical: string, repaint: () => void): Promise<string> {
	const hosted = invitationCalendar(await listCalendars(serverUrl));
	const result = await addCalendarEvent(serverUrl, hosted.id, ical);
	if (!result.alreadyAdded) return t("Added to your calendar");
	const current = parseCalendarEvent(result.event.ical);
	const next = parseCalendarEvent(ical);
	const details = (event: CalendarEvent | null) => JSON.stringify([event?.summary, event?.start, event?.end, event?.location, event?.description]);
	if (details(current) === details(next) && calendarRule(result.event.ical) === calendarRule(ical)) return t("Already in your calendar");
	if (foreign(result.event.ical, ical)) throw new Error(t("Your calendar has an event with the same id from another organizer"));
	if (calendarSequence(ical) <= calendarSequence(result.event.ical)) return t("Your calendar has a newer version of this event");
	await updateCalendarEvent(serverUrl, hosted.id, result.event.resourceName, ical);
	repaint();
	return t("Updated in your calendar");
}

function foreign(stored: string, incoming: string): boolean {
	const organizer = calendarPeople(stored).organizer?.email;
	return Boolean(organizer && organizer !== calendarPeople(incoming).organizer?.email);
}

function invitationCalendar(calendars: CalendarSource[]): CalendarSource {
	const found = calendars.find((calendar) => calendar.kind === "hosted") ?? (localCalendars() ? calendars.find((calendar) => !calendar.syncError) : undefined);
	if (!found) throw new Error(localCalendars() ? t("Connect a calendar first") : t("RabbitMail calendar is unavailable"));
	return found;
}

function newer(held: CalendarInvitationView, view: CalendarInvitationView): boolean {
	return held.sequence > view.sequence || (held.sequence === view.sequence && held.updated > view.updated);
}

export async function inspectInvitation(serverUrl: string, ical: string, sender: string, forged = false): Promise<InvitationInfo> {
	const me = identity();
	const doubt = forged ? `${t("The sender of this message could not be confirmed.")} ` : "";
	const view = calendarInvitationView(ical, me?.addresses ?? []);
	const kind = view?.method === "reply" ? "reply" : view?.method === "cancel" ? "cancel" : view?.mine && me ? "request" : "event";
	if (!view || kind === "event") return { kind: "event", answer: null, note: "", action: "" };
	const found = await findCalendarEvent(serverUrl, view.uid).catch(() => null);
	if (kind === "request") {
		const held = found ? calendarInvitationView(found.ical, me!.addresses) : null;
		const called = cancelled().find(([uid]) => uid === view.uid);
		if (!found && called && called[1] >= view.sequence) return { kind: "cancel", answer: null, note: "", action: "" };
		if (!found || !held) return { kind, answer: null, note: "", action: "" };
		if (foreign(found.ical, ical)) {
			return { kind: "outdated", answer: null, note: t("Your calendar has an event with the same id from another organizer"), action: "" };
		}
		const status = held.mine?.status ?? null;
		if (newer(held, view)) {
			return { kind: "outdated", answer: status, note: t("Your calendar has a newer version of this event"), action: "" };
		}
		if (held.sequence < view.sequence) {
			return { kind, answer: null, note: `${doubt}${t("The time of this event changed. Answer again to update your calendar")}`, action: "" };
		}
		if (view.updated > held.updated && (status === "accepted" || status === "tentative")) {
			return { kind, answer: status, note: `${doubt}${t("The details of this event changed")}`, action: "update" };
		}
		return { kind, answer: status, note: "", action: "" };
	}
	const answer = view.answer?.status ?? null;
	if (!found) return { kind, answer, note: t("This event is not in your calendar"), action: "" };
	if (kind === "cancel") {
		const outcome = applyCalendarCancel(found.ical, ical);
		const notes = {
			remove: "",
			update: "",
			refused: t("This does not come from the organizer of the event in your calendar"),
			outdated: t("Your calendar has a newer version of this event"),
			gone: t("This date is no longer in your calendar"),
		};
		const removable = outcome.kind === "remove" || outcome.kind === "update";
		return {
			kind,
			answer,
			note: removable && forged ? `${doubt}${t("Remove the event only if you trust this message")}` : notes[outcome.kind],
			action: removable ? "remove" : "",
		};
	}
	const outcome = applyCalendarReply(found.ical, ical, forged ? "" : sender.trim().toLowerCase());
	if (!outcome) return { kind, answer, note: "", action: "" };
	if (outcome.kind === "applied") {
		try {
			await updateCalendarEvent(serverUrl, found.calendarId, found.resourceName, outcome.ical);
			eventData.clear();
			return { kind, answer, note: t("Marked on the event in your calendar"), action: "" };
		} catch {
			return { kind, answer, note: t("The answer could not be saved on the event in your calendar"), action: "" };
		}
	}
	const notes = {
		current: t("The event in your calendar already has this answer or a newer one"),
		outdated: t("This answers an earlier time of the event, so it was not recorded"),
		stranger: t("The sender is not a guest of the event in your calendar"),
		sender: t("This could not be confirmed to come from {email}. Record it only if you trust the sender", { email: outcome.guest.email }),
	};
	return { kind, answer, note: notes[outcome.kind], action: outcome.kind === "sender" ? "record" : "" };
}

export async function answerInvitation(serverUrl: string, ical: string, answer: GuestAnswer): Promise<string> {
	const me = identity();
	const view = calendarInvitationView(ical, me?.addresses ?? []);
	if (!me || !view?.mine) throw new Error(t("You are not on the guest list of this event"));
	const found = await findCalendarEvent(serverUrl, view.uid);
	if (found && foreign(found.ical, ical)) throw new Error(t("Your calendar has an event with the same id from another organizer"));
	const held = found ? calendarInvitationView(found.ical, me.addresses) : null;
	if (held && newer(held, view)) throw new Error(t("Your calendar has a newer version of this event"));
	const result = answerCalendarInvitation(found?.ical ?? null, ical, me, answer);
	if (!result) throw new Error(t("You are not on the guest list of this event"));
	const unsent = t("The organizer could not be told, so your answer was not saved.");
	const organizerTold = result.messages.length > 0;
	eventData.clear();
	if (answer === "declined") {
		await told(result.messages, async () => undefined, unsent);
		if (found) await removeCalendarEvent(serverUrl, found.calendarId, found.resourceName);
		return organizerTold ? t("Declined. The organizer was told") : t("Declined");
	}
	if (found) {
		await updateCalendarEvent(serverUrl, found.calendarId, found.resourceName, result.ical);
		await told(result.messages, () => updateCalendarEvent(serverUrl, found.calendarId, found.resourceName, found.ical), unsent);
	} else {
		const calendar = invitationCalendar(await listCalendars(serverUrl));
		const added = await addCalendarEvent(serverUrl, calendar.id, result.ical);
		if (added.alreadyAdded) throw new Error(t("Your calendar already has this event"));
		await told(result.messages, () => removeCalendarEvent(serverUrl, calendar.id, added.event.resourceName), unsent);
	}
	if (answer === "accepted") return organizerTold ? t("Accepted. The organizer was told") : t("Accepted");
	return organizerTold ? t("Answered maybe. The organizer was told") : t("Answered maybe");
}

export async function updateInvitedEvent(serverUrl: string, ical: string): Promise<string> {
	const me = identity();
	const found = await findCalendarEvent(serverUrl, calendarInvitationView(ical, [])?.uid ?? "");
	const status = found && me ? calendarInvitationView(found.ical, me.addresses)?.mine?.status : undefined;
	if (status !== "accepted" && status !== "tentative") throw new Error(t("The event could not be updated"));
	await answerInvitation(serverUrl, ical, status);
	return t("Updated in your calendar");
}

export async function recordInvitationReply(serverUrl: string, ical: string): Promise<string> {
	const uid = calendarInvitationView(ical, [])?.uid ?? "";
	const found = await findCalendarEvent(serverUrl, uid);
	const outcome = found ? applyCalendarReply(found.ical, ical, null) : null;
	if (!found || outcome?.kind !== "applied") throw new Error(t("The answer could not be recorded"));
	await updateCalendarEvent(serverUrl, found.calendarId, found.resourceName, outcome.ical);
	eventData.clear();
	return t("Marked on the event in your calendar");
}

export async function removeCancelledEvent(serverUrl: string, ical: string): Promise<string> {
	const uid = calendarInvitationView(ical, [])?.uid ?? "";
	const found = await findCalendarEvent(serverUrl, uid);
	const outcome = found ? applyCalendarCancel(found.ical, ical) : null;
	if (!found || !outcome || (outcome.kind !== "remove" && outcome.kind !== "update")) throw new Error(t("The event could not be removed"));
	if (outcome.kind === "remove") {
		await removeCalendarEvent(serverUrl, found.calendarId, found.resourceName);
		rememberCancelled(uid, calendarInvitationView(ical, [])?.sequence ?? 0);
	} else {
		await updateCalendarEvent(serverUrl, found.calendarId, found.resourceName, outcome.ical);
	}
	eventData.clear();
	return outcome.kind === "remove" ? t("Removed from your calendar") : t("The cancelled date was removed from your calendar");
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
			calendarState.dialogError = text(error, t("Event details could not be loaded"));
		})
		.finally(repaint);
}

function goTo(day: string, serverUrl: string, repaint: () => void): void {
	const before = range();
	calendarState.day = day;
	const after = range();
	if (before.from !== after.from || before.to !== after.to || !calendarState.loaded) void loadCalendar(serverUrl, repaint);
	else repaint();
}

function setView(view: CalendarView): void {
	calendarState.view = view;
	remember(VIEW_KEY, view);
}

export function handleCalendarAction(action: string, target: HTMLElement, serverUrl: string, repaint: () => void): boolean {
	if (!action.startsWith("calendar-")) return false;
	const go = (day: string) => goTo(day, serverUrl, repaint);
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
			if (calendarState.selected) void deleteEvent(calendarState.selected, scope, serverUrl, repaint);
			return true;
		case "calendar-answer": {
			const answer = target.dataset.answer;
			if (calendarState.selected && (answer === "accepted" || answer === "tentative" || answer === "declined")) {
				void answerEvent(calendarState.selected, answer, serverUrl, repaint);
			}
			return true;
		}
		case "calendar-guest-remove":
			if (calendarState.editor) {
				calendarState.editor.guests = calendarState.editor.guests.filter((guest) => guest.email !== target.dataset.guest);
			}
			break;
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
				.then(({ skipped }) =>
					notify(skipped ? plural(skipped, "Synced, {count} event could not be read", "Synced, {count} events could not be read") : t("Calendar synced")),
				)
				.catch(() => undefined)
				.finally(() => {
					calendarState.syncing = "";
					void loadCalendar(serverUrl, repaint);
				});
			break;
		case "calendar-remove":
			if (!source) return true;
			void confirmDialog({
				title: t("Disconnect {name}?", { name: source.name }),
				message: t("Its events stay with the provider."),
				confirm: t("Disconnect"),
			}).then((disconnect) => {
				if (!disconnect) return;
				void removeCalendar(serverUrl, source.id)
					.then(() => notify(t("Calendar disconnected")))
					.catch((error: unknown) => {
						calendarState.error = text(error, t("Calendar could not be disconnected"));
					})
					.finally(() => void loadCalendar(serverUrl, repaint));
			});
			return true;
	}
	repaint();
	return true;
}
