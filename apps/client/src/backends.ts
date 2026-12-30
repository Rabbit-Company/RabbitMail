import * as api from "./api.ts";
import type { CalendarEntry, CalendarSource, ContactInput, FoundCalendarEntry, ServerContact, StoredCalendarEntry } from "./api.ts";

export interface CalendarBackend {
	readonly local: boolean;
	listCalendars(): Promise<CalendarSource[]>;
	listCalendarEvents(from: string, to: string): Promise<CalendarEntry[]>;
	getCalendarData(calendarId: string, resourceName: string): Promise<string>;
	findCalendarEvent(uid: string): Promise<FoundCalendarEntry | null>;
	connectCalendar(input: { name: string; url: string; username: string; password: string }): Promise<CalendarSource>;
	removeCalendar(calendarId: string): Promise<void>;
	syncCalendar(calendarId: string): Promise<{ count: number; skipped: number }>;
	addCalendarEvent(calendarId: string, ical: string): Promise<{ event: StoredCalendarEntry; alreadyAdded?: boolean }>;
	updateCalendarEvent(calendarId: string, resourceName: string, ical: string): Promise<void>;
	removeCalendarEvent(calendarId: string, resourceName: string): Promise<void>;
}

export interface ContactBackend {
	listContacts(): Promise<ServerContact[]>;
	saveContact(id: string, input: ContactInput): Promise<ServerContact>;
	deleteContact(id: string): Promise<void>;
}

let calendars: CalendarBackend | null = null;
let contacts: ContactBackend | null = null;

export function useBackends(calendar: CalendarBackend | null, contact: ContactBackend | null): void {
	calendars = calendar;
	contacts = contact;
}

export function localCalendars(): boolean {
	return Boolean(calendars?.local);
}

export const listCalendars = (serverUrl: string) => (calendars ? calendars.listCalendars() : api.listCalendars(serverUrl));
export const listCalendarEvents = (serverUrl: string, from: string, to: string) =>
	calendars ? calendars.listCalendarEvents(from, to) : api.listCalendarEvents(serverUrl, from, to);
export const getCalendarData = (serverUrl: string, calendarId: string, resourceName: string) =>
	calendars ? calendars.getCalendarData(calendarId, resourceName) : api.getCalendarData(serverUrl, calendarId, resourceName);
export const findCalendarEvent = (serverUrl: string, uid: string) => (calendars ? calendars.findCalendarEvent(uid) : api.findCalendarEvent(serverUrl, uid));
export const connectCalendar = (serverUrl: string, input: { name: string; url: string; username: string; password: string }) =>
	calendars ? calendars.connectCalendar(input) : api.connectCalendar(serverUrl, input);
export const removeCalendar = (serverUrl: string, calendarId: string) =>
	calendars ? calendars.removeCalendar(calendarId) : api.removeCalendar(serverUrl, calendarId);
export const syncCalendar = (serverUrl: string, calendarId: string) =>
	calendars ? calendars.syncCalendar(calendarId) : api.syncCalendar(serverUrl, calendarId);
export const addCalendarEvent = (serverUrl: string, calendarId: string, ical: string) =>
	calendars ? calendars.addCalendarEvent(calendarId, ical) : api.addCalendarEvent(serverUrl, calendarId, ical);
export const updateCalendarEvent = (serverUrl: string, calendarId: string, resourceName: string, ical: string) =>
	calendars ? calendars.updateCalendarEvent(calendarId, resourceName, ical) : api.updateCalendarEvent(serverUrl, calendarId, resourceName, ical);
export const removeCalendarEvent = (serverUrl: string, calendarId: string, resourceName: string) =>
	calendars ? calendars.removeCalendarEvent(calendarId, resourceName) : api.removeCalendarEvent(serverUrl, calendarId, resourceName);

export const listContacts = (serverUrl: string) => (contacts ? contacts.listContacts() : api.listContacts(serverUrl));
export const saveContact = (serverUrl: string, id: string, input: ContactInput) =>
	contacts ? contacts.saveContact(id, input) : api.saveContact(serverUrl, id, input);
export const deleteContact = (serverUrl: string, id: string) => (contacts ? contacts.deleteContact(id) : api.deleteContact(serverUrl, id));
