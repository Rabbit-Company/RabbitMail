import { t } from "./i18n.ts";
import { calendarOccurrences, icalendarToJsEvents, jsEventsToICalendar } from "@rabbitmail/protocol";
import type { CalendarEntry, CalendarSource, FoundCalendarEntry, StoredCalendarEntry } from "./api.ts";
import type { CalendarBackend } from "./backends.ts";
import { JmapFailure, pick, type Fields, type Invocation, type JmapContactLink, type JmapStore } from "./local-jmap.ts";

type Connect = (input: { name: string; url: string; username: string; password: string }) => Promise<CalendarSource>;

const DAY = 86_400_000;
const MAX_EVENTS = 5000;
const QUERY_PAGE = 1000;
const CHANGES_PAGE = 500;
const FRESH_MS = 20_000;
const STORE_KEY = "jmap-calendars";
const UNAVAILABLE = t("Connect a calendar server in Settings to see your calendars here");
const SERVER_ONLY = ["id", "baseEventId", "calendarIds", "isOrigin", "utcStart", "utcEnd"];
const NOT_SENT = new Set(["@type", "uid", "created", "updated", "prodId", "method", "iCalendar", ...SERVER_ONLY]);
const REFUSALS: Record<string, string> = {
	overQuota: t("The calendar on the server is full"),
	tooLarge: t("This event is too large for the server"),
	invalidProperties: t("The server could not read this event"),
	forbidden: t("The server does not allow changes to this event"),
	notFound: t("Event not found"),
	stateMismatch: t("This event changed on the server. It was reloaded, so try again"),
	noSupportedScheduleMethods: t("The server cannot reach one of the guests"),
};

interface Account {
	id: string;
	maxGet: number;
}

interface Calendar {
	id: string;
	name: string;
}

function isFields(value: unknown): value is Fields {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function texts(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function chunks<T>(items: T[], size: number): T[][] {
	const found: T[][] = [];
	for (let index = 0; index < items.length; index += size) found.push(items.slice(index, index + size));
	return found;
}

function equal(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((item, index) => equal(item, right[index]));
	if (!isFields(left) || !isFields(right)) return false;
	const keys = Object.keys(left);
	return keys.length === Object.keys(right).length && keys.every((key) => key in right && equal(left[key], right[key]));
}

function portable(event: Fields): Fields {
	return Object.fromEntries(Object.entries(event).filter(([key]) => !SERVER_ONLY.includes(key)));
}

type Convertible = Parameters<typeof jsEventsToICalendar>[0];

export function eventData(event: Fields): string | null {
	try {
		return jsEventsToICalendar([portable(event)] as Convertible);
	} catch {
		return null;
	}
}

function firstEvent(ical: string): Fields | null {
	try {
		return (icalendarToJsEvents(ical)?.events[0] as Fields | undefined) ?? null;
	} catch {
		return null;
	}
}

export function newEvent(calendarId: string, ical: string): Fields | null {
	const event = firstEvent(ical);
	if (!event || !text(event.uid)) return null;
	return { ...Object.fromEntries(Object.entries(event).filter(([key]) => key !== "method" && key !== "iCalendar")), calendarIds: { [calendarId]: true } };
}

export function eventPatch(current: Fields, ical: string): Fields | null {
	const data = eventData(current);
	const before = data ? firstEvent(data) : null;
	const after = firstEvent(ical);
	if (!before || !after) return null;
	const patch: Fields = {};

	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (!NOT_SENT.has(key) && !equal(before[key], after[key])) {
			patch[key] = key in after ? after[key] : null;
		}
	}

	return patch;
}

function refusal(result: Fields, key: string, id: string): void {
	const failed = isFields(result[key]) ? result[key][id] : undefined;

	if (isFields(failed)) {
		const type = text(failed.type) || "serverFail";
		throw new JmapFailure(type, REFUSALS[type] ?? (text(failed.description) || t("The server refused this event")));
	}
}

export class JmapCalendars implements CalendarBackend {
	readonly local = true;
	readonly #link: JmapContactLink;
	readonly #store: JmapStore | undefined;
	readonly #events = new Map<string, Fields>();
	readonly #data = new Map<string, string | null>();
	#calendars: Calendar[] = [];
	#state = "";
	#owner = "";
	#syncedAt: string | null = null;
	#checked = 0;
	#restored = false;
	#offered: boolean | null = null;
	#queue: Promise<unknown> = Promise.resolve();
	connector: Connect | null = null;

	constructor(link: JmapContactLink, store?: JmapStore) {
		this.#link = link;
		this.#store = store;
	}

	get offered(): boolean | null {
		return this.#offered;
	}

	#serial<T>(task: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(task, task);
		this.#queue = run.catch(() => undefined);
		return run;
	}

	changed(): void {
		this.#checked = 0;
	}

	restore(): Promise<boolean> {
		return this.#serial(async () => {
			await this.#restore();
			return this.#offered === true;
		});
	}

	probe(): Promise<boolean> {
		return this.#serial(async () => {
			await this.#restore();

			try {
				await this.#account();
			} catch {
				return this.#offered === true;
			}

			return this.#offered === true;
		});
	}

	listCalendars(): Promise<CalendarSource[]> {
		return this.#serial(async () => {
			await this.#fresh(false);
			return this.#sources();
		});
	}

	listCalendarEvents(from: string, to: string): Promise<CalendarEntry[]> {
		return this.#serial(async () => {
			await this.#fresh(false);
			const first = Date.parse(from) - DAY;
			const last = Date.parse(to) + DAY;
			const known = new Set(this.#calendars.map((calendar) => calendar.id));
			const entries: CalendarEntry[] = [];

			for (const [id, event] of this.#events) {
				const calendarId = Object.keys(isFields(event.calendarIds) ? event.calendarIds : {}).find((key) => known.has(key));
				const data = this.#dataOf(id);

				if (!calendarId || !data) {
					continue;
				}

				let occurrences: ReturnType<typeof calendarOccurrences>;

				try {
					occurrences = calendarOccurrences(data, first, last);
				} catch {
					continue;
				}

				for (const occurrence of occurrences) {
					entries.push({ ...occurrence, id, calendarId, resourceName: id, etag: "", updatedAt: text(event.updated) });
				}
			}

			return entries.sort((left, right) => left.start.localeCompare(right.start)).slice(0, MAX_EVENTS);
		});
	}

	getCalendarData(_calendarId: string, resourceName: string): Promise<string> {
		return this.#serial(async () => {
			await this.#restore();
			const data = this.#dataOf(resourceName);

			if (!data) {
				throw new Error(t("Event not found"));
			}

			return data;
		});
	}

	async connectCalendar(input: { name: string; url: string; username: string; password: string }): Promise<CalendarSource> {
		if (!this.connector) {
			throw new Error(t("The calendars of this account come from its mail server"));
		}

		return this.connector(input);
	}

	removeCalendar(): Promise<void> {
		return Promise.reject(new Error(t("The calendars of this account are managed on its mail server")));
	}

	syncCalendar(): Promise<{ count: number; skipped: number }> {
		return this.#serial(async () => {
			await this.#fresh(true);
			return { count: this.#events.size, skipped: 0 };
		});
	}

	findCalendarEvent(uid: string): Promise<FoundCalendarEntry | null> {
		return this.#serial(async () => {
			await this.#restore();
			const found = [...this.#events].find(([, known]) => known.uid === uid);
			const data = found ? this.#dataOf(found[0]) : null;
			const calendarId = found ? Object.keys(isFields(found[1].calendarIds) ? found[1].calendarIds : {})[0] : undefined;
			return found && data && calendarId ? { calendarId, resourceName: found[0], ical: data } : null;
		});
	}

	addCalendarEvent(calendarId: string, ical: string): Promise<{ event: StoredCalendarEntry; alreadyAdded?: boolean }> {
		return this.#serial(async () => {
			await this.#restore();
			const account = await this.#account();
			const event = newEvent(calendarId, ical);

			if (!event) {
				throw new Error(t("Calendar event is invalid"));
			}

			const existing = [...this.#events].find(([, known]) => known.uid === event.uid);

			if (existing && this.#dataOf(existing[0])) {
				return { event: { resourceName: existing[0], ical: this.#dataOf(existing[0])! }, alreadyAdded: true };
			}

			const result = pick(await this.#link.call([["CalendarEvent/set", { accountId: account.id, create: { e: event } }, "s"]]), "s", "CalendarEvent/set");
			const failed = isFields(result.notCreated) ? result.notCreated.e : undefined;

			if (isFields(failed) && failed.type === "alreadyExists" && text(failed.existingId)) {
				const known = await this.#refresh(account, text(failed.existingId), null);
				const data = known ? this.#dataOf(text(known.id)) : null;

				if (known && data) {
					return { event: { resourceName: text(known.id), ical: data }, alreadyAdded: true };
				}
			}

			refusal(result, "notCreated", "e");
			this.#moved(result);
			const created = isFields(result.created) && isFields(result.created.e) ? text(result.created.e.id) : "";

			if (!created) {
				throw new Error(t("The server did not confirm the new event"));
			}

			await this.#refresh(account, created, { ...event, id: created });
			return { event: { resourceName: created, ical: this.#dataOf(created) ?? ical } };
		});
	}

	updateCalendarEvent(_calendarId: string, resourceName: string, ical: string): Promise<void> {
		return this.#serial(async () => {
			await this.#restore();
			const account = await this.#account();
			const [current] = await this.#fetch(account, [resourceName]);

			if (!current) {
				this.#forget(resourceName);
				await this.#persist();
				throw new Error(t("Event not found"));
			}

			const patch = eventPatch(current, ical);

			if (!patch) {
				throw new Error(t("Calendar event is invalid"));
			}

			if (Object.keys(patch).length === 0) {
				this.#remember(current);
				return;
			}

			const result = pick(
				await this.#link.call([["CalendarEvent/set", { accountId: account.id, update: { [resourceName]: patch } }, "s"]]),
				"s",
				"CalendarEvent/set",
			);
			refusal(result, "notUpdated", resourceName);
			this.#moved(result);
			await this.#refresh(account, resourceName, current);
		});
	}

	removeCalendarEvent(_calendarId: string, resourceName: string): Promise<void> {
		return this.#serial(async () => {
			await this.#restore();
			const account = await this.#account();
			const result = pick(await this.#link.call([["CalendarEvent/set", { accountId: account.id, destroy: [resourceName] }, "s"]]), "s", "CalendarEvent/set");
			const failed = isFields(result.notDestroyed) ? result.notDestroyed[resourceName] : undefined;

			if (isFields(failed) && failed.type !== "notFound") {
				refusal(result, "notDestroyed", resourceName);
			}

			this.#moved(result);
			this.#forget(resourceName);
			await this.#persist();
		});
	}

	#sources(): CalendarSource[] {
		return this.#calendars.map((calendar) => ({
			id: calendar.id,
			name: calendar.name,
			kind: "hosted" as const,
			url: null,
			username: null,
			lastSyncedAt: this.#syncedAt,
			syncError: null,
		}));
	}

	#dataOf(id: string): string | null {
		const event = this.#events.get(id);

		if (!event) {
			return null;
		}

		if (!this.#data.has(id)) {
			this.#data.set(id, eventData(event));
		}

		return this.#data.get(id) ?? null;
	}

	#remember(event: Fields): void {
		this.#events.set(text(event.id), event);
		this.#data.delete(text(event.id));
	}

	#forget(id: string): void {
		this.#events.delete(id);
		this.#data.delete(id);
	}

	#moved(result: Fields): void {
		if (this.#state && text(result.oldState) === this.#state && text(result.newState)) {
			this.#state = text(result.newState);
		}
	}

	async #account(): Promise<Account> {
		const account = await this.#link.account();
		this.#offered = account !== null;

		if (!account) {
			throw new Error(UNAVAILABLE);
		}

		if (this.#owner && this.#owner !== account.id) {
			this.#events.clear();
			this.#data.clear();
			this.#calendars = [];
			this.#state = "";
		}

		this.#owner = account.id;
		return account;
	}

	async #restore(): Promise<void> {
		if (this.#restored) {
			return;
		}

		this.#restored = true;
		const saved = await this.#store?.get(STORE_KEY).catch(() => undefined);

		if (!isFields(saved) || saved.version !== 1 || typeof saved.account !== "string" || typeof saved.state !== "string" || !Array.isArray(saved.events)) {
			return;
		}

		this.#owner = saved.account;
		this.#state = saved.state;
		this.#offered = true;
		this.#syncedAt = text(saved.syncedAt) || null;
		this.#calendars = (Array.isArray(saved.calendars) ? saved.calendars : [])
			.filter(isFields)
			.map((calendar) => ({ id: text(calendar.id), name: text(calendar.name) }))
			.filter((calendar) => calendar.id);

		for (const event of saved.events.filter(isFields).slice(0, MAX_EVENTS)) {
			if (text(event.id)) this.#events.set(text(event.id), event);
		}
	}

	async #persist(): Promise<void> {
		await this.#store
			?.put(STORE_KEY, {
				version: 1,
				account: this.#owner,
				state: this.#state,
				syncedAt: this.#syncedAt,
				calendars: this.#calendars,
				events: [...this.#events.values()],
			})
			.catch(() => undefined);
	}

	async #fetch(account: Account, ids: string[]): Promise<Fields[]> {
		const found: Fields[] = [];

		for (const batch of chunks(ids, account.maxGet)) {
			const result = pick(await this.#link.call([["CalendarEvent/get", { accountId: account.id, ids: batch }, "g"]]), "g", "CalendarEvent/get");
			found.push(...(Array.isArray(result.list) ? result.list : []).filter(isFields).filter((event) => text(event.id)));
		}

		return found;
	}

	async #refresh(account: Account, id: string, fallback: Fields | null): Promise<Fields | null> {
		const event = (await this.#fetch(account, [id]).catch(() => []))[0] ?? fallback;

		if (event) {
			this.#remember(event);
			await this.#persist();
		}

		return event;
	}

	async #fresh(force: boolean): Promise<void> {
		await this.#restore();

		if (!force && this.#state && Date.now() - this.#checked < FRESH_MS) {
			return;
		}

		try {
			await this.#sync(await this.#account());
			this.#checked = Date.now();
		} catch (error) {
			if (error instanceof JmapFailure || this.#offered === false || !this.#state) {
				throw error;
			}
		}
	}

	async #sync(account: Account): Promise<void> {
		const listed = pick(await this.#link.call([["Calendar/get", { accountId: account.id, ids: null }, "k"]]), "k", "Calendar/get");
		const calendars = (Array.isArray(listed.list) ? listed.list : [])
			.filter(isFields)
			.filter((calendar) => text(calendar.id) && (!isFields(calendar.myRights) || calendar.myRights.mayReadItems !== false))
			.map((calendar, position) => ({
				id: text(calendar.id),
				name: text(calendar.name) || t("Calendar"),
				first: calendar.isDefault === true ? 0 : 1,
				order: typeof calendar.sortOrder === "number" ? calendar.sortOrder : 0,
				position,
			}))
			.sort((left, right) => left.first - right.first || left.order - right.order || left.position - right.position)
			.map(({ id, name }) => ({ id, name }));
		const renamed = !equal(calendars, this.#calendars);
		this.#calendars = calendars;
		let advanced = false;

		if (this.#state) {
			try {
				await this.#advance(account);
				advanced = true;
			} catch (error) {
				if (!(error instanceof JmapFailure) || error.type !== "cannotCalculateChanges") {
					throw error;
				}
			}
		}

		if (!advanced) {
			await this.#reload(account);
		}

		this.#syncedAt = new Date().toISOString();

		if (renamed && advanced) {
			await this.#persist();
		}
	}

	async #advance(account: Account): Promise<void> {
		let changed = false;

		for (let round = 0; round < 200; round += 1) {
			const result = pick(
				await this.#link.call([["CalendarEvent/changes", { accountId: account.id, sinceState: this.#state, maxChanges: CHANGES_PAGE }, "c"]]),
				"c",
				"CalendarEvent/changes",
			);
			const wanted = [...new Set([...texts(result.created), ...texts(result.updated)])];
			const removed = texts(result.destroyed);
			const events = wanted.length > 0 ? await this.#fetch(account, wanted) : [];

			for (const id of [...removed, ...wanted]) this.#forget(id);
			for (const event of events) this.#remember(event);

			changed ||= wanted.length > 0 || removed.length > 0 || text(result.newState) !== this.#state;
			this.#state = text(result.newState) || this.#state;

			if (result.hasMoreChanges !== true) {
				break;
			}
		}

		if (changed) {
			await this.#persist();
		}
	}

	async #reload(account: Account): Promise<void> {
		const query = (position: number): Invocation => ["CalendarEvent/query", { accountId: account.id, position, limit: QUERY_PAGE }, "q"];
		const first = await this.#link.call([["CalendarEvent/get", { accountId: account.id, ids: [], properties: ["id"] }, "s"], query(0)]);
		const state = text(pick(first, "s", "CalendarEvent/get").state);
		const ids: string[] = [];
		let page = texts(pick(first, "q", "CalendarEvent/query").ids);

		while (page.length > 0 && ids.length < MAX_EVENTS) {
			const known = new Set(ids);
			const added = page.filter((id) => !known.has(id));

			if (added.length === 0) {
				break;
			}

			ids.push(...added);
			page = texts(pick(await this.#link.call([query(ids.length)]), "q", "CalendarEvent/query").ids);
		}

		const events = await this.#fetch(account, ids.slice(0, MAX_EVENTS));
		this.#events.clear();
		this.#data.clear();
		for (const event of events) this.#remember(event);
		this.#state = state;
		await this.#persist();
	}
}
