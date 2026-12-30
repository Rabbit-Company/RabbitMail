import { icalendarToJsEvents, isTimeZone, jsAlertTime, jsEventInstance, jsEventOccurrences, jsEventRepeats, jsEventSpan } from "@rabbitmail/protocol";
import type { CalendarRepository, DueAlert, PendingAlert, StoredCalendarEvent } from "../database/calendar-repository.ts";
import { composeMessage } from "../jmap/compose.ts";
import { isObject, type Json, type JsonObject } from "../jmap/types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const BEHIND_MS = 31 * DAY_MS;
const AHEAD_MS = 400 * DAY_MS;
const LOOK_AGAIN_MS = 300 * DAY_MS;
const LATE_MS = 60 * 60 * 1000;
const INTERVAL_MS = 30 * 1000;
const BATCH = 500;
const REFRESH_BATCH = 200;

export interface CalendarAlertNotice {
	"@type": "CalendarAlert";
	accountId: string;
	calendarEventId: string;
	uid: string;
	recurrenceId: string | null;
	alertId: string;
}

export interface CalendarAlertOptions {
	calendars: CalendarRepository;
	accounts: { findById(id: string): Promise<{ id: string; email: string } | null> };
	deliver?: (recipient: string, raw: Uint8Array) => Promise<boolean>;
	push?: (accountId: string, notice: CalendarAlertNotice) => void;
	log?: (message: string) => void;
}

type Change = { kind: "k" | "v"; id: string; action: "c" | "u" | "d" };

interface Loaded {
	row: StoredCalendarEvent;
	settings: Record<string, unknown>;
	events: JsonObject[];
}

function effective(instance: JsonObject, settings: Record<string, unknown>): Array<[string, JsonObject]> {
	const own = isObject(instance.alerts) ? instance.alerts : {};

	if (instance.useDefaultAlerts !== true) {
		return Object.entries(own).filter((entry): entry is [string, JsonObject] => isObject(entry[1]));
	}

	const defaults = settings[instance.showWithoutTime === true ? "defaultAlertsWithoutTime" : "defaultAlertsWithTime"] as Json | undefined;
	const result = new Map<string, JsonObject>();

	for (const [id, alert] of Object.entries(isObject(defaults) ? defaults : {})) {
		const mine = own[id];

		if (isObject(alert)) {
			result.set(id, isObject(mine) && typeof mine.acknowledged === "string" ? { ...alert, acknowledged: mine.acknowledged } : alert);
		}
	}

	for (const [id, alert] of Object.entries(own)) {
		const related = isObject(alert) && isObject(alert.relatedTo) ? Object.entries(alert.relatedTo) : [];

		if (isObject(alert) && related.some(([target, link]) => result.has(target) && isObject(link) && isObject(link.relation) && link.relation.snooze === true)) {
			result.set(id, alert);
		}
	}

	return [...result];
}

function alerting(event: JsonObject): boolean {
	const overrides = isObject(event.recurrenceOverrides) ? Object.values(event.recurrenceOverrides) : [];
	return (
		event.useDefaultAlerts === true ||
		(isObject(event.alerts) && Object.keys(event.alerts).length > 0) ||
		overrides.some((patch) => isObject(patch) && Object.keys(patch).some((path) => /^(?:alerts|useDefaultAlerts)(?:\/|$)/u.test(path)))
	);
}

export function pendingAlerts(events: JsonObject[], settings: Record<string, unknown>, after: number): PendingAlert[] {
	if (settings.isSubscribed === false) {
		return [];
	}

	const zone = typeof settings.timeZone === "string" && isTimeZone(settings.timeZone) ? settings.timeZone : "Etc/UTC";
	const best = new Map<string, { at: number; start: number; recurrenceId: string | null; action: string }>();
	let lookAgain = false;
	const consider = (instance: JsonObject, start: number, end: number, recurrenceId: string | null): boolean => {
		let found = false;

		if (instance.status === "cancelled") {
			return found;
		}

		for (const [alertId, alert] of effective(instance, settings)) {
			const at = jsAlertTime(alert, start, end);
			const acknowledged = typeof alert.acknowledged === "string" ? Date.parse(alert.acknowledged) : Number.NaN;

			if (at === null || at <= after || (!Number.isNaN(acknowledged) && at <= acknowledged)) {
				continue;
			}

			const current = best.get(alertId);
			found = true;

			if (!current || at < current.at || (at === current.at && current.start < at && start > current.start)) {
				best.set(alertId, { at, start, recurrenceId, action: alert.action === "email" ? "email" : "display" });
			}
		}

		return found;
	};

	for (const event of events) {
		if (!jsEventRepeats(event)) {
			const span = jsEventSpan(event, zone);

			if (span) {
				consider(event, span.start, span.end, typeof event.recurrenceId === "string" ? event.recurrenceId : null);
			}

			continue;
		}

		const occurrences = alerting(event) ? jsEventOccurrences(event, after - BEHIND_MS, after + AHEAD_MS, zone, 2000) : null;
		const found = (occurrences ?? []).map((occurrence) =>
			consider(occurrence.instance as JsonObject, occurrence.start, occurrence.end, occurrence.recurrenceId),
		);

		if (occurrences && !found.includes(true) && isObject(event.recurrenceRule)) {
			lookAgain = true;
		}
	}

	const pending = [...best].map(([alertId, item]) => ({
		alertId,
		recurrenceId: item.recurrenceId,
		action: item.action,
		triggerAt: new Date(item.at).toISOString(),
	}));
	return lookAgain ? [...pending, { alertId: "", recurrenceId: null, action: "", triggerAt: new Date(after + LOOK_AGAIN_MS).toISOString() }] : pending;
}

function reminderText(event: JsonObject, zone: string): string {
	const where = Object.values(isObject(event.locations) ? event.locations : {})
		.map((place) => (isObject(place) && typeof place.name === "string" ? place.name : ""))
		.filter(Boolean);
	const start = typeof event.start === "string" ? event.start : "";
	const when =
		event.showWithoutTime === true
			? start.slice(0, 10)
			: `${start.replace("T", " ").slice(0, 16)} (${typeof event.timeZone === "string" ? event.timeZone : zone})`;
	const lines = [
		typeof event.title === "string" && event.title ? event.title : "Untitled event",
		"",
		`When: ${when}`,
		...(where.length > 0 ? [`Where: ${where.join(", ")}`] : []),
		...(typeof event.description === "string" && event.description && event.descriptionContentType !== "text/html" ? ["", event.description] : []),
	];
	return `${lines.join("\r\n")}\r\n`;
}

export class CalendarAlertService {
	readonly #options: CalendarAlertOptions;
	#timer: ReturnType<typeof setInterval> | null = null;
	#running: Promise<number> | null = null;

	constructor(options: CalendarAlertOptions) {
		this.#options = options;
	}

	start(): void {
		this.#timer ??= setInterval(() => {
			void this.runOnce().catch((error: unknown) => this.#options.log?.(`Calendar reminders could not be checked: ${String(error)}`));
		}, INTERVAL_MS);
		this.#timer.unref();
	}

	async drain(): Promise<void> {
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = null;
		}

		await this.#running?.catch(() => undefined);
	}

	async changed(accountId: string, notes: Change[], now = new Date()): Promise<void> {
		try {
			for (const note of notes) {
				if (note.kind === "v" && note.action !== "d") {
					await this.refresh(accountId, note.id, now);
				}

				if (note.kind === "k" && note.action === "u") {
					await this.#refreshAll(accountId, await this.#options.calendars.alertingEvents(accountId, note.id), now);
				}
			}
		} catch (error) {
			this.#options.log?.(`Calendar reminders could not be planned: ${String(error)}`);
		}
	}

	async refresh(accountId: string, eventId: string, now = new Date(), only: string[] | null = null): Promise<void> {
		const loaded = await this.#load(accountId, eventId);
		await this.#options.calendars.setAlerts(
			accountId,
			eventId,
			loaded ? pendingAlerts(loaded.events, loaded.settings, now.getTime()) : [],
			loaded ? only : null,
		);
	}

	async #refreshAll(accountId: string, eventIds: string[], now: Date): Promise<void> {
		const { calendars } = this.#options;
		const settings = new Map((await calendars.hosted(accountId)).map((calendar) => [calendar.id, calendar.settings]));

		for (let index = 0; index < eventIds.length; index += REFRESH_BATCH) {
			for (const row of await calendars.hostedEventsById(accountId, eventIds.slice(index, index + REFRESH_BATCH))) {
				const events = (icalendarToJsEvents(row.ical)?.events ?? []) as JsonObject[];
				await calendars.setAlerts(accountId, row.id, pendingAlerts(events, settings.get(row.calendarId) ?? {}, now.getTime()), null);
			}
		}
	}

	runOnce(now = new Date()): Promise<number> {
		this.#running ??= this.#run(now).finally(() => {
			this.#running = null;
		});
		return this.#running;
	}

	async #load(accountId: string, eventId: string): Promise<Loaded | null> {
		const { calendars } = this.#options;
		const [row] = await calendars.hostedEventsById(accountId, [eventId]);
		const calendar = row ? (await calendars.hosted(accountId)).find((item) => item.id === row.calendarId) : undefined;
		return row && calendar ? { row, settings: calendar.settings, events: (icalendarToJsEvents(row.ical)?.events ?? []) as JsonObject[] } : null;
	}

	async #run(now: Date): Promise<number> {
		const due = await this.#options.calendars.dueAlerts(now, BATCH);
		const groups = new Map<string, DueAlert[]>();
		let fired = 0;

		for (const alert of due) {
			groups.set(alert.eventId, [...(groups.get(alert.eventId) ?? []), alert]);
		}

		for (const [eventId, alerts] of groups) {
			const accountId = alerts[0]!.accountId;

			try {
				const loaded = await this.#load(accountId, eventId);

				for (const alert of loaded ? alerts : []) {
					if (alert.action !== "" && now.getTime() - Date.parse(alert.triggerAt) <= LATE_MS) {
						await this.#fire(alert, loaded!);
						fired += 1;
					}
				}
			} catch (error) {
				this.#options.log?.(`A calendar reminder could not be sent: ${String(error)}`);
			}

			const ids = alerts.map((alert) => alert.alertId);
			await this.refresh(accountId, eventId, now, ids.includes("") ? null : ids).catch((error: unknown) =>
				this.#options.log?.(`Calendar reminders could not be planned: ${String(error)}`),
			);
		}

		return fired;
	}

	async #fire(alert: DueAlert, loaded: Loaded): Promise<void> {
		const { row, events, settings } = loaded;
		this.#options.push?.(alert.accountId, {
			"@type": "CalendarAlert",
			accountId: alert.accountId,
			calendarEventId: row.id,
			uid: row.uid,
			recurrenceId: alert.recurrenceId,
			alertId: alert.alertId,
		});

		if (alert.action !== "email" || !this.#options.deliver) {
			return;
		}

		const account = await this.#options.accounts.findById(alert.accountId);
		const main = events[0];

		if (!account || !main) {
			return;
		}

		const single = alert.recurrenceId ? events.find((event) => event.recurrenceId === alert.recurrenceId) : undefined;
		const event = single ?? (alert.recurrenceId ? ((jsEventInstance(main, alert.recurrenceId) as JsonObject | null) ?? main) : main);
		const zone = typeof settings.timeZone === "string" && isTimeZone(settings.timeZone) ? settings.timeZone : "Etc/UTC";
		const raw = await composeMessage(
			{
				from: [{ name: "Calendar", email: account.email }],
				to: [{ email: account.email }],
				subject: `Reminder: ${typeof event.title === "string" && event.title ? event.title : "Untitled event"}`,
				"header:Auto-Submitted:asRaw": " auto-generated",
				textBody: [{ partId: "text" }],
				bodyValues: { text: { value: reminderText(event, zone) } },
			},
			{ blob: async () => null, now: new Date(), domain: account.email.slice(account.email.lastIndexOf("@") + 1) },
		);

		if (!(await this.#options.deliver(account.email, raw))) {
			this.#options.log?.(`A calendar reminder for ${account.email} could not be stored`);
		}
	}
}
