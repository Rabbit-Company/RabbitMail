import type { MailLabel } from "@rabbitmail/protocol";
import type { MailAnalysis, VaultRegistration } from "@rabbitmail/protocol";
import type { FilterRule, ProtectedMessageSummary, ScheduledMessage, ScheduledMessageContent, ServerContact, SharedActivityEntry } from "./api.ts";
import type { DemoEvent } from "./demo-pim.ts";
import type { DemoSettings } from "./demo-settings.ts";
import { parseAddress } from "./mime-compose.ts";

const RECORD_ID = /^[a-zA-Z0-9_-]{43}$/u;

export interface StoredMessage {
	id: string;
	objectId: string;
	folder: string;
	flags: string[];
	internalDate: string;
	uid: number;
	raw: string;
	analysis?: MailAnalysis;
}

export interface DemoAccount {
	id: string;
	slot: string;
	email: string;
	displayName: string;
	createdAt: string;
	shared?: { role: "read" | "reply" | "manage"; memberSlot: string };
	folders: string[];
	messages: StoredMessage[];
	snoozed: Array<{ id: string; wakeAt: string; wokeAt: string | null; returnMailbox: string }>;
	followUps: Array<{ hash: string; remindAt: string; dueAt: string | null }>;
	scheduled: Array<{ item: ScheduledMessage; message: ScheduledMessageContent }>;
	protected: ProtectedMessageSummary[];
	activity: SharedActivityEntry[];
	signature: string;
	rules: FilterRule[];
	contacts: ServerContact[];
	events: DemoEvent[];
	labels: MailLabel[];
	settings: DemoSettings;
	uid: number;
}

export interface PendingMail {
	at: number;
	account: string;
	raw: string;
	analysis?: MailAnalysis;
}

export interface DemoState {
	version: number;
	vault: { registration: VaultRegistration; vaultKey: string };
	accounts: DemoAccount[];
	pending: PendingMail[];
}

export interface Context {
	request: Request;
	url: URL;
	params: Record<string, string>;
	account: DemoAccount;
	state: DemoState;
	me: () => unknown;
	notice: (target: string, subject: string, lines: string[]) => Promise<void>;
	importSample: (host: string) => Promise<void>;
}

export type Handler = (context: Context) => Promise<Response> | Response;

export function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

export function failure(status: number, error: string): Response {
	return json({ error }, status);
}

export async function body(context: Context): Promise<Record<string, unknown> | null> {
	try {
		const value = (await context.request.json()) as unknown;
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

export function ids(value: unknown): string[] | null {
	return Array.isArray(value) && value.length >= 1 && value.length <= 1000 && value.every((id) => typeof id === "string" && RECORD_ID.test(id))
		? [...new Set(value as string[])]
		: null;
}

export function strings(value: unknown, maximum = 50): string[] | null {
	return Array.isArray(value) && value.length <= maximum && value.every((item) => typeof item === "string") ? (value as string[]) : null;
}

export function addresses(value: unknown): string[] | null {
	const list = value === undefined ? [] : strings(value, 100);
	return list && list.every((item) => parseAddress(item) !== null) ? list : null;
}

export const routes: Array<[string, RegExp, string[], Handler]> = [];

export function on(method: string, path: string, handler: Handler): void {
	const keys: string[] = [];
	const pattern = new RegExp(
		`^${path.replace(/:([a-zA-Z]+)/gu, (_, key: string) => {
			keys.push(key);
			return "([^/]+)";
		})}$`,
		"u",
	);
	routes.push([method, pattern, keys, handler]);
}
