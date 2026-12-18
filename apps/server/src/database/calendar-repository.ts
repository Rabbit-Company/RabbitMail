import type { SQL } from "bun";
import { calendarEventUids, parseCalendarEvent, type CalendarEvent } from "@rabbitmail/protocol";
import type { SecretCipher } from "../auth/secret-cipher.ts";

export interface Calendar {
	id: string;
	name: string;
	kind: "hosted" | "external";
	url: string | null;
	username: string | null;
	lastSyncedAt: string | null;
	syncError: string | null;
}

export interface StoredCalendarEvent extends CalendarEvent {
	id: string;
	calendarId: string;
	resourceName: string;
	remoteHref: string | null;
	remoteEtag: string | null;
	ical: string;
	etag: string;
	updatedAt: string;
}

interface CalendarRow {
	id: string;
	name: string;
	kind: string;
	url: string | null;
	username: string | null;
	encrypted_password: string | null;
	last_synced_at: string | null;
	sync_error: string | null;
}

interface EventRow {
	id: string;
	calendar_id: string;
	resource_name: string;
	remote_href: string | null;
	remote_etag: string | null;
	uid: string;
	ical: string;
	summary: string;
	starts_at: string;
	ends_at: string;
	all_day: number | bigint | string;
	location: string;
	description: string;
	etag: string;
	updated_at: string;
}

interface DueRow {
	account_id: string;
	id: string;
}

function calendarFromRow(row: CalendarRow): Calendar {
	return {
		id: row.id,
		name: row.name,
		kind: row.kind === "external" ? "external" : "hosted",
		url: row.url,
		username: row.username,
		lastSyncedAt: row.last_synced_at,
		syncError: row.sync_error,
	};
}

function eventFromRow(row: EventRow): StoredCalendarEvent {
	const parsed = parseCalendarEvent(row.ical);
	return {
		id: row.id,
		calendarId: row.calendar_id,
		resourceName: row.resource_name,
		remoteHref: row.remote_href,
		remoteEtag: row.remote_etag,
		uid: row.uid,
		summary: row.summary,
		start: row.starts_at,
		end: row.ends_at,
		allDay: Number(row.all_day) === 1,
		location: row.location,
		description: row.description,
		status: parsed?.status ?? "CONFIRMED",
		organizer: parsed?.organizer ?? "",
		ical: row.ical,
		etag: row.etag,
		updatedAt: row.updated_at,
	};
}

export class CalendarRepository {
	readonly #database: SQL;
	readonly #cipher: SecretCipher;

	constructor(database: SQL, cipher: SecretCipher) {
		this.#database = database;
		this.#cipher = cipher;
	}

	async ensureHosted(accountId: string): Promise<Calendar> {
		const existing = await this.get(accountId, accountId);
		if (existing) return existing;
		const now = new Date().toISOString();
		try {
			await this.#database`
        INSERT INTO rabbitmail_calendars (id, account_id, name, kind, created_at, updated_at)
        VALUES (${accountId}, ${accountId}, ${"Calendar"}, ${"hosted"}, ${now}, ${now})
      `;
		} catch (error) {
			const created = await this.get(accountId, accountId);
			if (created) return created;
			throw error;
		}
		return (await this.get(accountId, accountId))!;
	}

	async list(accountId: string): Promise<Calendar[]> {
		await this.ensureHosted(accountId);
		const rows = await this.#database<CalendarRow[]>`
      SELECT * FROM rabbitmail_calendars WHERE account_id = ${accountId}
      ORDER BY kind DESC, created_at ASC
    `;
		return rows.map(calendarFromRow);
	}

	async get(accountId: string, id: string): Promise<Calendar | null> {
		const rows = await this.#database<CalendarRow[]>`
      SELECT * FROM rabbitmail_calendars WHERE account_id = ${accountId} AND id = ${id} LIMIT 1
    `;
		return rows[0] ? calendarFromRow(rows[0]) : null;
	}

	async credentials(accountId: string, id: string): Promise<{ url: string; username: string; password: string } | null> {
		const rows = await this.#database<CalendarRow[]>`
      SELECT * FROM rabbitmail_calendars WHERE account_id = ${accountId} AND id = ${id} AND kind = ${"external"} LIMIT 1
    `;
		const row = rows[0];
		if (!row?.url || !row.username || !row.encrypted_password) return null;
		const encrypted = Buffer.from(row.encrypted_password, "base64url");
		const password = await this.#cipher.decrypt(`calendar:${accountId}:${id}`, encrypted);
		try {
			return { url: row.url, username: row.username, password: new TextDecoder().decode(password) };
		} finally {
			password.fill(0);
		}
	}

	async addExternal(accountId: string, name: string, url: string, username: string, password: string): Promise<Calendar> {
		const id = crypto.randomUUID();
		const now = new Date().toISOString();
		const encoded = new TextEncoder().encode(password);
		try {
			const encrypted = Buffer.from(await this.#cipher.encrypt(`calendar:${accountId}:${id}`, encoded)).toString("base64url");
			await this.#database`
        INSERT INTO rabbitmail_calendars (id, account_id, name, kind, url, username, encrypted_password, created_at, updated_at)
        VALUES (${id}, ${accountId}, ${name}, ${"external"}, ${url}, ${username}, ${encrypted}, ${now}, ${now})
      `;
		} finally {
			encoded.fill(0);
		}
		return (await this.get(accountId, id))!;
	}

	async remove(accountId: string, id: string): Promise<boolean> {
		const calendar = await this.get(accountId, id);
		if (!calendar || calendar.kind !== "external") return false;
		await this.#database`DELETE FROM rabbitmail_calendars WHERE account_id = ${accountId} AND id = ${id}`;
		return true;
	}

	async syncStatus(accountId: string, id: string, error: string | null): Promise<void> {
		const now = new Date().toISOString();
		if (error) {
			await this.#database`
        UPDATE rabbitmail_calendars SET sync_error = ${error}, updated_at = ${now}
        WHERE account_id = ${accountId} AND id = ${id}
      `;
			return;
		}
		await this.#database`
      UPDATE rabbitmail_calendars SET last_synced_at = ${now}, sync_error = NULL, updated_at = ${now}
      WHERE account_id = ${accountId} AND id = ${id}
    `;
	}

	async due(before: Date): Promise<Array<{ accountId: string; calendarId: string }>> {
		const rows = await this.#database<DueRow[]>`
      SELECT account_id, id FROM rabbitmail_calendars
      WHERE kind = ${"external"} AND updated_at < ${before.toISOString()}
      ORDER BY updated_at ASC LIMIT 20
    `;
		return rows.map((row) => ({ accountId: row.account_id, calendarId: row.id }));
	}

	async events(accountId: string, calendarId: string): Promise<StoredCalendarEvent[]> {
		const rows = await this.#database<EventRow[]>`
      SELECT * FROM rabbitmail_calendar_events
      WHERE account_id = ${accountId} AND calendar_id = ${calendarId}
      ORDER BY starts_at ASC LIMIT 5000
    `;
		return rows.map(eventFromRow);
	}

	async eventsInRange(accountId: string, from: string, to: string): Promise<StoredCalendarEvent[]> {
		const rows = await this.#database<EventRow[]>`
      SELECT * FROM rabbitmail_calendar_events
      WHERE account_id = ${accountId}
        AND ((starts_at < ${to} AND ends_at >= ${from}) OR ical LIKE ${"%RRULE%"} OR ical LIKE ${"%RDATE%"})
      ORDER BY starts_at ASC LIMIT 5000
    `;
		return rows.map(eventFromRow);
	}

	async event(accountId: string, calendarId: string, resourceName: string): Promise<StoredCalendarEvent | null> {
		const rows = await this.#database<EventRow[]>`
      SELECT * FROM rabbitmail_calendar_events
      WHERE account_id = ${accountId} AND calendar_id = ${calendarId} AND resource_name = ${resourceName}
      LIMIT 1
    `;
		return rows[0] ? eventFromRow(rows[0]) : null;
	}

	async byUid(accountId: string, calendarId: string, uid: string): Promise<StoredCalendarEvent | null> {
		const rows = await this.#database<EventRow[]>`
      SELECT * FROM rabbitmail_calendar_events
      WHERE account_id = ${accountId} AND calendar_id = ${calendarId} AND uid = ${uid}
      LIMIT 1
    `;
		return rows[0] ? eventFromRow(rows[0]) : null;
	}

	async put(
		accountId: string,
		calendarId: string,
		resourceName: string,
		ical: string,
		remoteHref: string | null = null,
		remoteEtag: string | null = null,
	): Promise<StoredCalendarEvent> {
		const calendar = await this.get(accountId, calendarId);
		const parsed = parseCalendarEvent(ical);
		if (!calendar || !parsed || !/^[A-Za-z0-9._-]{1,250}\.ics$/u.test(resourceName)) {
			throw new TypeError("Calendar event is invalid");
		}
		const uids = calendarEventUids(ical);
		if (
			uids.length === 0 ||
			uids.some((uid) => uid !== parsed.uid) ||
			/(?:^|\r?\n)BEGIN:(?:VTODO|VJOURNAL|VFREEBUSY)/imu.test(ical) ||
			/(?:^|\r?\n)METHOD(?:;[^:]*)?:/imu.test(ical)
		) {
			throw new TypeError("Calendar event is invalid");
		}
		const existing = await this.event(accountId, calendarId, resourceName);
		if (existing && existing.uid !== parsed.uid) throw new TypeError("Event UID cannot change");
		const duplicate = await this.byUid(accountId, calendarId, parsed.uid);
		if (duplicate && duplicate.resourceName !== resourceName) throw new TypeError("Event UID is already in this calendar");
		const updatedAt = new Date().toISOString();
		const etag = `"${Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ical))).toString("hex")}"`;
		if (existing) {
			await this.#database`
        UPDATE rabbitmail_calendar_events
        SET remote_href = ${remoteHref}, remote_etag = ${remoteEtag}, ical = ${ical}, summary = ${parsed.summary},
          starts_at = ${parsed.start}, ends_at = ${parsed.end}, all_day = ${parsed.allDay ? 1 : 0},
          location = ${parsed.location}, description = ${parsed.description}, etag = ${etag}, updated_at = ${updatedAt}
        WHERE id = ${existing.id}
      `;
		} else {
			await this.#database`
        INSERT INTO rabbitmail_calendar_events
        (id, account_id, calendar_id, resource_name, remote_href, remote_etag, uid, ical, summary, starts_at, ends_at, all_day, location, description, etag, updated_at)
        VALUES
        (${crypto.randomUUID()}, ${accountId}, ${calendarId}, ${resourceName}, ${remoteHref}, ${remoteEtag}, ${parsed.uid}, ${ical}, ${parsed.summary}, ${parsed.start}, ${parsed.end}, ${parsed.allDay ? 1 : 0}, ${parsed.location}, ${parsed.description}, ${etag}, ${updatedAt})
      `;
		}
		return (await this.event(accountId, calendarId, resourceName))!;
	}

	async deleteEvent(accountId: string, calendarId: string, resourceName: string): Promise<boolean> {
		const existing = await this.event(accountId, calendarId, resourceName);
		if (!existing) return false;
		await this.#database`
      DELETE FROM rabbitmail_calendar_events WHERE account_id = ${accountId} AND calendar_id = ${calendarId} AND resource_name = ${resourceName}
    `;
		return true;
	}

	async replaceExternal(
		accountId: string,
		calendarId: string,
		entries: Array<{ href: string; ical: string; etag: string | null }>,
	): Promise<{ count: number; skipped: number }> {
		const stored = new Map((await this.events(accountId, calendarId)).map((event) => [event.resourceName, event]));
		const readable = new Map<string, { href: string; ical: string; etag: string | null }>();
		const uids = new Set<string>();

		for (const entry of entries) {
			const parsed = parseCalendarEvent(entry.ical);
			if (!parsed || uids.has(parsed.uid)) continue;
			uids.add(parsed.uid);
			readable.set(`${Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(entry.href))).toString("hex")}.ics`, entry);
		}

		for (const [name, event] of stored) {
			if (event.remoteHref && !readable.has(name)) await this.deleteEvent(accountId, calendarId, name);
		}

		let count = 0;
		for (const [name, entry] of readable) {
			const current = stored.get(name);
			if (current?.ical === entry.ical && current.remoteEtag === entry.etag) {
				count += 1;
				continue;
			}
			if (current && current.uid !== parseCalendarEvent(entry.ical)?.uid) await this.deleteEvent(accountId, calendarId, name);
			try {
				await this.put(accountId, calendarId, name, entry.ical, entry.href, entry.etag);
				count += 1;
			} catch (error) {
				if (!(error instanceof TypeError)) throw error;
				await this.deleteEvent(accountId, calendarId, name);
			}
		}
		return { count, skipped: entries.length - count };
	}
}
