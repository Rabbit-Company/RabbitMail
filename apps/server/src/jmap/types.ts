import type { VaultRegistration } from "@rabbitmail/protocol";
import type { UnlockedVault } from "@rabbitmail/vault";
import type { AccountRepository } from "../database/account-repository.ts";
import type { AppPasswordIdentity } from "../database/app-password-repository.ts";
import type { CalendarRepository } from "../database/calendar-repository.ts";
import type { ContactRepository } from "../database/contact-repository.ts";
import type { AliasRepository, AutoReplyRepository } from "../database/mail-routing-repository.ts";
import type { VaultKeyRepository } from "../database/vault-key-repository.ts";
import type { VaultObjectRepository } from "../database/vault-object-repository.ts";
import type { ImapMailboxEntry, ImapMailboxStore } from "../imap/mailbox-store.ts";
import type { LiveEvents } from "../services/live-events.ts";
import type { MailSubmissionService } from "../services/mail-submission.ts";
import type { JmapSubmissionRepository } from "./submission-repository.ts";
import type { JmapUploads } from "./blobs.ts";

export const CORE = "urn:ietf:params:jmap:core";
export const MAIL = "urn:ietf:params:jmap:mail";
export const SUBMISSION = "urn:ietf:params:jmap:submission";
export const VACATION = "urn:ietf:params:jmap:vacationresponse";
export const CONTACTS = "urn:ietf:params:jmap:contacts";
export const CALENDARS = "urn:ietf:params:jmap:calendars";
export const CALENDARS_PARSE = "urn:ietf:params:jmap:calendars:parse";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };
export type Invocation = [string, JsonObject, string];

export const LIMITS = {
	maxSizeUpload: 50 * 1024 * 1024,
	maxConcurrentUpload: 4,
	maxSizeRequest: 10 * 1024 * 1024,
	maxConcurrentRequests: 4,
	maxCallsInRequest: 64,
	maxObjectsInGet: 500,
	maxObjectsInSet: 500,
	maxMailboxDepth: 10,
	maxSizeMailboxName: 200,
	maxBodyValueBytes: 1024 * 1024,
	maxQueryLimit: 1000,
	maxChanges: 5000,
} as const;

export class JmapError extends Error {
	readonly type: string;
	readonly extra: JsonObject;

	constructor(type: string, description?: string, extra: JsonObject = {}) {
		super(description ?? type);
		this.type = type;
		this.extra = { ...(description && { description }), ...extra };
	}
}

export function invalid(description: string): JmapError {
	return new JmapError("invalidArguments", description);
}

export interface SetError extends JsonObject {
	type: string;
}

export function setError(type: string, description?: string, properties?: string[]): SetError {
	return { type, ...(description && { description }), ...(properties && { properties }) };
}

export interface JmapServices {
	accounts: AccountRepository;
	vaultKeys: VaultKeyRepository;
	vaultObjects: VaultObjectRepository;
	mailboxStore: ImapMailboxStore;
	uploads: JmapUploads;
	submissions: JmapSubmissionRepository;
	mailSubmission?: MailSubmissionService | undefined;
	aliases?: AliasRepository | undefined;
	autoReplies?: AutoReplyRepository | undefined;
	contacts?: ContactRepository | undefined;
	calendars?: CalendarRepository | undefined;
	liveEvents?: LiveEvents | undefined;
	maxMessageBytes: () => number;
	searchWindowDays: () => number;
}

export interface JmapCall {
	identity: AppPasswordIdentity;
	accountId: string;
	vault: UnlockedVault;
	services: JmapServices;
	createdIds: Map<string, string>;
	registration(): Promise<VaultRegistration>;
	index(): Promise<ImapMailboxEntry[]>;
	changed(): void;
}

export type MethodResult = JsonObject | Invocation[];
export type Method = (call: JmapCall, args: JsonObject, name: string, id: string) => Promise<MethodResult>;

export function isObject(value: Json | undefined): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isId(value: Json | undefined): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{1,255}$/u.test(value);
}

export function stringList(value: Json | undefined, name: string): string[] | null {
	if (value === undefined || value === null) {
		return null;
	}

	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw invalid(`${name} must be a list of strings`);
	}

	return value as string[];
}

export function unsignedInt(value: Json | undefined, name: string): number | null {
	if (value === undefined || value === null) {
		return null;
	}

	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw invalid(`${name} must be a positive whole number`);
	}

	return value;
}

export function int(value: Json | undefined, name: string): number | null {
	if (value === undefined || value === null) {
		return null;
	}

	if (typeof value !== "number" || !Number.isSafeInteger(value)) {
		throw invalid(`${name} must be a whole number`);
	}

	return value;
}

export function bool(value: Json | undefined, name: string, fallback: boolean): boolean {
	if (value === undefined || value === null) {
		return fallback;
	}

	if (typeof value !== "boolean") {
		throw invalid(`${name} must be true or false`);
	}

	return value;
}

export function resolveId(call: JmapCall, value: string): string {
	return value.startsWith("#") ? (call.createdIds.get(value.slice(1)) ?? value) : value;
}
