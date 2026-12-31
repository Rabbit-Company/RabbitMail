import { t } from "./i18n.ts";
import type { AuthenticationResponseJSON, CreationOptionsJSON, RegistrationResponseJSON, RequestOptionsJSON } from "@rabbit-company/webauthn";
import type { CalendarOccurrence, EncryptedVaultObject, MailLabel, VaultObjectDescriptor, VaultRegistration, WrappedKeyEnvelope } from "@rabbitmail/protocol";
import { markTurnstileRequired, solveTurnstile, turnstileFields, type TurnstileAction } from "./turnstile.ts";
import { forgetOpenPgpUnlockKey, forgetSessionToken, loadNativeSession, nativeApp, rememberSessionToken, sessionHeaders, sessionSlot } from "./native.ts";
import type { PgpSignedBody, SmimeBody } from "./mime-compose.ts";

export type MailboxMode = "standard" | "zero-access";

export interface CalendarSource {
	id: string;
	name: string;
	kind: "hosted" | "external";
	url: string | null;
	username: string | null;
	lastSyncedAt: string | null;
	syncError: string | null;
}

export interface CalendarEntry extends CalendarOccurrence {
	id: string;
	calendarId: string;
	resourceName: string;
	etag: string;
	updatedAt: string;
}

export interface StoredCalendarEntry {
	resourceName: string;
	ical: string;
}

export interface FoundCalendarEntry extends StoredCalendarEntry {
	calendarId: string;
}

export interface ServerAccount {
	id: string;
	email: string;
	displayName?: string;
	mode: MailboxMode;
	vaultRegistration: VaultRegistration;
	createdAt: string;
	updatedAt: string;
	shared?: SharedAccess;
}

export type SharedRole = "read" | "reply" | "manage";

export interface SharedAccess {
	role: SharedRole;
	memberEmail: string;
	memberId: string;
}

export interface SharedMembership {
	accountId: string;
	email: string;
	displayName: string;
	role: SharedRole;
	notify: boolean;
	showMemberName: boolean;
}

export interface SharedActivityEntry {
	id: string;
	member: string;
	action: "sent" | "scheduled" | "trashed" | "deleted";
	targetKind: "record" | "message" | "scheduled";
	target: string;
	createdAt: string;
}

interface AccountResponse {
	account: ServerAccount;
	sessionExpiresAt?: string;
}

export interface VaultObjectRecord {
	id: string;
	descriptor: VaultObjectDescriptor;
	keyId: string;
	plaintextSize: number;
	createdAt: string;
	updatedAt: string;
}

export type MailTransportSecurity = "tls" | "starttls";

export interface ServerMailSettings {
	host: string;
	port: number;
	security: MailTransportSecurity;
	username: string;
}

export interface ServerMailAccount {
	id: string;
	label: string;
	email: string;
	displayName: string;
	imap: ServerMailSettings;
	smtp: ServerMailSettings;
	sync: ServerMailAccountSync;
	createdAt: string;
	updatedAt: string;
}

export interface ServerMailAccountSync {
	intervalMinutes: number;
	lastSyncedAt: string | null;
	lastError: string | null;
}

export interface CreateServerMailAccount {
	label: string;
	email: string;
	displayName: string;
	imap: ServerMailSettings;
	smtp: ServerMailSettings;
	credentials: {
		imapPassword: string;
		smtpPassword: string;
	};
}

export interface MailSyncResult {
	mailbox: string;
	imported: number;
	alreadyStored: number;
	scanned: number;
	lastUid: number;
}

export interface OutgoingAttachment {
	filename: string;
	contentType: string;
	content: string;
}

export interface OutgoingMailMessage {
	from?: string;
	to: string[];
	cc?: string[];
	bcc?: string[];
	subject: string;
	text: string;
	html?: string;
	inReplyTo?: string;
	references?: string[];
	attachments?: OutgoingAttachment[];
	openpgp?: string;
	smime?: SmimeBody;
	openpgpSigned?: PgpSignedBody;
	calendar?: { method: "REQUEST" | "REPLY" | "CANCEL"; content: string };
}

export interface MailboxEntry {
	id: string;
	folder: string;
	flags: string[];
	internalDate: string;
	size: number;
}

export interface MailboxState {
	folders: Array<{ name: string; specialUse: string | null }>;
	messages: MailboxEntry[];
	unindexed: string[];
}

export interface DateRange {
	since?: string;
	until?: string;
}

function rangeQuery(range: DateRange): string {
	return (range.since ? `&since=${encodeURIComponent(range.since)}` : "") + (range.until ? `&until=${encodeURIComponent(range.until)}` : "");
}

export interface MailboxFolderCount {
	name: string;
	specialUse: string | null;
	total: number;
	unread: number;
}

export interface LabelSummary extends MailLabel {
	saved: boolean;
	total: number;
	unread: number;
}

export interface MailboxOverview {
	folders: MailboxFolderCount[];
	unindexed: VaultObjectRecord[];
	labels?: LabelSummary[];
	starred?: { total: number; unread: number };
}

export interface MailboxStorageUsage {
	scope: "mailbox" | "shared";
	usedBytes: number;
	limitBytes: number;
	remainingBytes: number;
	mailboxUsedBytes: number;
}

export interface MailboxPage {
	messages: MailboxEntry[];
	records: VaultObjectRecord[];
	next: string | null;
}

export function getMailboxOverview(serverUrl: string, range: DateRange = {}): Promise<MailboxOverview> {
	return request<MailboxOverview>(serverUrl, `/api/v1/mailbox/overview?${rangeQuery(range).slice(1)}`);
}

export function getMailboxStorageUsage(serverUrl: string): Promise<MailboxStorageUsage> {
	return request<MailboxStorageUsage>(serverUrl, "/api/v1/mailbox/storage");
}

export function emptyMailboxTrash(serverUrl: string): Promise<{ deleted: number }> {
	return request<{ deleted: number }>(serverUrl, "/api/v1/mailbox/empty-trash", { method: "POST", body: "{}" });
}

export function getMailboxPage(
	serverUrl: string,
	folder: string | { label: string } | { view: "starred" },
	range: DateRange = {},
	before: string | null = null,
	limit = 200,
): Promise<MailboxPage> {
	const selector =
		typeof folder === "string"
			? `folder=${encodeURIComponent(folder)}`
			: "view" in folder
				? `view=${folder.view}`
				: `label=${encodeURIComponent(folder.label)}`;
	return request<MailboxPage>(
		serverUrl,
		`/api/v1/mailbox/page?${selector}&limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ""}${rangeQuery(range)}`,
	);
}

export async function listLabels(serverUrl: string): Promise<LabelSummary[]> {
	return (await request<{ labels: LabelSummary[] }>(serverUrl, "/api/v1/labels")).labels;
}

export async function createLabel(serverUrl: string, input: { name: string; color: string }): Promise<MailLabel> {
	return (await request<{ label: MailLabel }>(serverUrl, "/api/v1/labels", { method: "POST", body: JSON.stringify(input) })).label;
}

export async function updateLabel(serverUrl: string, keyword: string, input: { name: string; color: string }): Promise<MailLabel> {
	return (await request<{ label: MailLabel }>(serverUrl, `/api/v1/labels/${encodeURIComponent(keyword)}`, { method: "PUT", body: JSON.stringify(input) }))
		.label;
}

export async function deleteLabel(serverUrl: string, keyword: string): Promise<number> {
	return (await request<{ messages: number }>(serverUrl, `/api/v1/labels/${encodeURIComponent(keyword)}`, { method: "DELETE" })).messages;
}

export function getMailboxState(serverUrl: string, range: DateRange = {}): Promise<MailboxState> {
	return request<MailboxState>(serverUrl, `/api/v1/mailbox?${rangeQuery(range).slice(1)}`);
}

async function changeMailbox(serverUrl: string, action: string, body: object): Promise<void> {
	await request(serverUrl, `/api/v1/mailbox/${action}`, {
		method: "POST",
		body: JSON.stringify(body),
	});
}

export function changeMailboxFlags(serverUrl: string, ids: string[], add: string[], remove: string[]): Promise<void> {
	return changeMailbox(serverUrl, "flags", { ids, add, remove });
}

export function moveMailboxMessages(serverUrl: string, ids: string[], folder: string): Promise<void> {
	return changeMailbox(serverUrl, "move", { ids, folder });
}

export function deleteMailboxMessages(serverUrl: string, ids: string[]): Promise<void> {
	return changeMailbox(serverUrl, "delete", { ids });
}

export interface MailReminders {
	snoozed: Array<{ id: string; wakeAt: string; wokeAt: string | null; returnMailbox: string }>;
	followUps: Array<{ hash: string; remindAt: string; dueAt: string | null }>;
}

export function mailReminders(serverUrl: string): Promise<MailReminders> {
	return request<MailReminders>(serverUrl, "/api/v1/mailbox/reminders");
}

export function snoozeMessages(serverUrl: string, ids: string[], until: Date): Promise<MailReminders> {
	return request<MailReminders>(serverUrl, "/api/v1/mailbox/snooze", { method: "POST", body: JSON.stringify({ ids, until: until.toISOString() }) });
}

export function unsnoozeMessages(serverUrl: string, ids: string[]): Promise<MailReminders> {
	return request<MailReminders>(serverUrl, "/api/v1/mailbox/unsnooze", { method: "POST", body: JSON.stringify({ ids }) });
}

export function setFollowUp(serverUrl: string, messageId: string, remindAt: Date): Promise<MailReminders> {
	return request<MailReminders>(serverUrl, "/api/v1/mailbox/follow-ups", {
		method: "POST",
		body: JSON.stringify({ messageId, remindAt: remindAt.toISOString() }),
	});
}

export function cancelFollowUp(serverUrl: string, hash: string): Promise<MailReminders> {
	return request<MailReminders>(serverUrl, `/api/v1/mailbox/follow-ups/${encodeURIComponent(hash)}`, { method: "DELETE" });
}

export interface ConnectedMessageState {
	id: string;
	accountId: string;
	folder: string;
	flags: string[];
}

export async function getConnectedMessages(serverUrl: string): Promise<ConnectedMessageState[]> {
	return (await request<{ messages: ConnectedMessageState[] }>(serverUrl, "/api/v1/mail-accounts/messages")).messages;
}

async function changeConnected(serverUrl: string, action: string, body: object): Promise<void> {
	for (let start = 0; start < (body as { ids: string[] }).ids.length; start += 1000) {
		await request(serverUrl, `/api/v1/mail-accounts/messages/${action}`, {
			method: "POST",
			body: JSON.stringify({ ...body, ids: (body as { ids: string[] }).ids.slice(start, start + 1000) }),
		});
	}
}

export function changeConnectedFlags(serverUrl: string, ids: string[], add: string[], remove: string[]): Promise<void> {
	return changeConnected(serverUrl, "flags", { ids, add, remove });
}

export function moveConnectedMessages(serverUrl: string, ids: string[], folder: string): Promise<void> {
	return changeConnected(serverUrl, "move", { ids, folder });
}

export interface ServerContact {
	id: string;
	name: string;
	emails: string[];
	phones: string[];
	organization: string;
	note: string;
	updatedAt: string;
}

export type ContactInput = Omit<ServerContact, "id" | "updatedAt">;

export async function listContacts(serverUrl: string): Promise<ServerContact[]> {
	return (await request<{ contacts: ServerContact[] }>(serverUrl, "/api/v1/contacts")).contacts;
}

export async function saveContact(serverUrl: string, id: string, input: ContactInput): Promise<ServerContact> {
	const path = id ? `/api/v1/contacts/${encodeURIComponent(id)}` : "/api/v1/contacts";
	return (await request<{ contact: ServerContact }>(serverUrl, path, { method: id ? "PUT" : "POST", body: JSON.stringify(input) })).contact;
}

export async function deleteContact(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/contacts/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function unsubscribeOneClick(serverUrl: string, url: string): Promise<void> {
	await request(serverUrl, "/api/v1/unsubscribe", { method: "POST", body: JSON.stringify({ url }) });
}

export function indexMailboxMessages(serverUrl: string, messages: MailboxEntry[]): Promise<void> {
	return changeMailbox(serverUrl, "index", { messages });
}

export interface MailSendResult {
	messageId: string;
	accepted: string[];
	rejected: string[];
	archived: boolean;
	queued?: boolean;
}

export interface NativeMailStatus {
	address: string;
	addresses: string[];
	sending: boolean;
	maxMessageBytes?: number;
	scheduledLimit?: number;
	protectedMessages?: boolean;
}

export interface ScheduledMessage {
	id: string;
	sendAt: string;
	status: "scheduled" | "sending" | "failed";
	error: string | null;
	from: string | null;
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	encrypted: boolean;
	attachments: number;
	sizeBytes: number;
	createdAt: string;
}

export interface ScheduledMessageContent {
	from?: string;
	to: string[];
	cc?: string[];
	bcc?: string[];
	subject: string;
	text: string;
	html?: string;
	inReplyTo?: string;
	references?: string[];
	attachments?: Array<{ filename: string; contentType: string; content: string }>;
	openpgp?: string;
	smime?: SmimeBody;
	openpgpSigned?: PgpSignedBody;
}

export interface ManagedDomain {
	id: string;
	name: string;
	verifiedAt: string | null;
	maxAccounts: number;
	storageLimitBytes: number;
	monthlySendLimit: number;
	createdAt: string;
}

export interface DomainDnsRecord {
	type: "A" | "AAAA" | "MX" | "TXT" | "CNAME" | "SRV";
	host: string;
	value: string;
	priority?: number;
	purpose: string;
	phase: "verification" | "native-mail" | "extras";
}

export interface DomainDnsGuide {
	ownershipVerified: boolean;
	nativeMailAvailable: boolean;
	records: DomainDnsRecord[];
}

export interface DomainMailbox {
	id: string;
	email: string;
	createdAt: string;
	manager: boolean;
	enabled: boolean;
	storageLimitBytes: number | null;
	monthlySendLimit: number | null;
	storageUsedBytes: number;
	sentThisMonth: number;
}

export interface DomainMailboxInvitation {
	id: string;
	domainId: string;
	email: string;
	expiresAt: string;
	usedBy: string | null;
	usedAt: string | null;
	revokedAt: string | null;
	createdBy: string;
	createdAt: string;
	storageLimitBytes: number | null;
	monthlySendLimit: number | null;
}

export interface CreatedDomainMailboxInvitation extends DomainMailboxInvitation {
	secret: string;
}

export interface DomainUsage {
	accountCount: number;
	activeInvitations: number;
	storageUsedBytes: number;
	sentThisMonth: number;
}

export interface LicenseEntitlements {
	scope: "account" | "domain";
	domainId: string | null;
	activeStorageBytes: number;
	storageGrants: Array<{ bytes: number; expiresAt: string }>;
	sendCreditsTotal: number;
	sendCreditsUsed: number;
	sendCreditsRemaining: number;
}

export class ApiError extends Error {
	readonly status: number;
	readonly twoFactorRequired: boolean;
	readonly turnstileRequired: boolean;
	readonly alreadySent: boolean;

	constructor(status: number, message: string, twoFactorRequired = false, turnstileRequired = false, alreadySent = false) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.twoFactorRequired = twoFactorRequired;
		this.turnstileRequired = turnstileRequired;
		this.alreadySent = alreadySent;
	}
}

async function withTurnstile<T>(serverUrl: string, action: TurnstileAction, send: (fields: { turnstileToken?: string }) => Promise<T>): Promise<T> {
	const fields = await turnstileFields(serverUrl, action);

	try {
		return await send(fields);
	} catch (error) {
		if (!(error instanceof ApiError) || !error.turnstileRequired || fields.turnstileToken) {
			throw error;
		}

		markTurnstileRequired(serverUrl);
		return await send({ turnstileToken: await solveTurnstile(serverUrl, action) });
	}
}

const DEVICE_KEY = "rabbitmail.device.";
const DEVICE_TOKEN = /^[A-Za-z0-9_-]{43}$/u;

function deviceKey(serverUrl: string): string {
	return `${DEVICE_KEY}${serverUrl.replace(/\/+$/u, "")}`;
}

function deviceHeaders(serverUrl: string): Record<string, string> {
	try {
		const token = localStorage.getItem(deviceKey(serverUrl)) ?? "";
		return DEVICE_TOKEN.test(token) ? { "RabbitMail-Device": token } : {};
	} catch {
		return {};
	}
}

function rememberDevice(serverUrl: string, token: unknown): void {
	if (typeof token !== "string" || !DEVICE_TOKEN.test(token)) {
		return;
	}

	try {
		localStorage.setItem(deviceKey(serverUrl), token);
	} catch {
		return;
	}
}

function endpoint(serverUrl: string, path: string): string {
	return `${serverUrl.replace(/\/+$/u, "")}${path}`;
}

let mailboxSession = 0;

export function beginMailboxSession(): void {
	mailboxSession += 1;
}

function never<T>(): Promise<T> {
	return new Promise<T>(() => undefined);
}

export async function currentSessionOnly<T>(work: Promise<T>): Promise<T> {
	const session = mailboxSession;

	try {
		const result = await work;
		return session === mailboxSession ? result : never<T>();
	} catch (error) {
		if (session !== mailboxSession) {
			return never<T>();
		}

		throw error;
	}
}

export interface OfflineSource {
	serverUrl: string;
	slot: string;
	has(path: string): Promise<boolean>;
	get(path: string): Promise<unknown>;
	put(path: string, text: string): Promise<void>;
	remove(path: string): Promise<void>;
}

export const UNREACHABLE = t("RabbitMail Server could not be reached. Check your connection and try again");
const OFFLINE_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 5000;
const PROBE_FRESH_MS = 3000;
const RECOVERY_GAP_MS = 10_000;
const UNREACHABLE_STATUSES = [502, 503, 504];
const OFFLINE_PATHS = [
	/^\/api\/v1\/mailbox(?:\/(?:overview|page|storage|reminders))?(?:\?|$)/u,
	/^\/api\/v1\/vault\/objects(?:\?|$)/u,
	/^\/api\/v1\/vault\/objects\/[^/?]+$/u,
	/^\/api\/v1\/(?:labels|contacts|filter-rules|mail-accounts|mail-accounts\/messages|mail\/native|mail\/scheduled|settings\/signature|openpgp\/published)$/u,
];

let offlineSource: OfflineSource | null = null;
let offline = false;
let probe: { serverUrl: string; run: number; result: Promise<boolean> } | undefined;
let probeRuns = 0;
let answered: { serverUrl: string; at: number } | undefined;
let recoveredAt = 0;
let recovery: ReturnType<typeof setTimeout> | undefined;
const connectionListeners = new Set<() => void>();

export function useOfflineSource(source: OfflineSource | null): void {
	offlineSource = source;
	probe = undefined;
	answered = undefined;
	recoveredAt = 0;
	clearTimeout(recovery);
	recovery = undefined;
}

export function isOffline(): boolean {
	return offline;
}

export function setOffline(value: boolean): void {
	if (offline === value) {
		return;
	}

	offline = value;
	clearTimeout(recovery);
	recovery = undefined;

	for (const listener of connectionListeners) {
		listener();
	}
}

async function askServer(serverUrl: string): Promise<boolean> {
	try {
		const response = await fetch(endpoint(serverUrl, "/health"), { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
		void response.body?.cancel().catch(() => undefined);
		return response.ok;
	} catch {
		return false;
	}
}

function serverAnswers(serverUrl: string): Promise<boolean> {
	if (answered?.serverUrl === serverUrl && Date.now() - answered.at < PROBE_FRESH_MS) {
		return Promise.resolve(true);
	}

	if (probe?.serverUrl !== serverUrl) {
		const run = ++probeRuns;
		const result = askServer(serverUrl).then((answers) => {
			if (probe?.run === run) {
				probe = undefined;
				answered = answers ? { serverUrl, at: Date.now() } : undefined;
			}

			return answers;
		});
		probe = { serverUrl, run, result };
	}

	return probe.result;
}

function serverReached(source: OfflineSource): void {
	if (!offline || offlineSource !== source) {
		return;
	}

	const wait = recoveredAt + RECOVERY_GAP_MS - Date.now();

	if (wait <= 0) {
		recoveredAt = Date.now();
		setOffline(false);
		return;
	}

	recovery ??= setTimeout(() => {
		recovery = undefined;

		if (!offline || offlineSource !== source) {
			return;
		}

		void serverAnswers(source.serverUrl).then((answers) => {
			if (answers && offline && offlineSource === source) {
				recoveredAt = Date.now();
				setOffline(false);
			}
		});
	}, wait);
}

export function onConnectionChange(listener: () => void): void {
	connectionListeners.add(listener);
}

function request<T>(serverUrl: string, path: string, options: RequestInit = {}, storedFirst = false): Promise<T> {
	return currentSessionOnly(requestIn<T>(sessionSlot(), serverUrl, path, options, storedFirst));
}

async function requestIn<T>(slot: string, serverUrl: string, path: string, options: RequestInit = {}, storedFirst = false): Promise<T> {
	await loadNativeSession(serverUrl, slot);
	const source = offlineSource?.serverUrl === serverUrl && offlineSource.slot === slot ? offlineSource : null;
	const reading = (options.method ?? "GET") === "GET";
	const kept = source !== null && reading && OFFLINE_PATHS.some((pattern) => pattern.test(path));
	const stored = kept && (await source.has(path));

	if (stored && (offline || storedFirst)) {
		const body = await source.get(path);

		if (body !== undefined) {
			return body as T;
		}
	}

	const fallback = async (): Promise<T | undefined> => {
		const body = stored ? await source.get(path) : undefined;

		if (source && offlineSource === source && !offline && !(await serverAnswers(serverUrl)) && offlineSource === source) {
			setOffline(true);
		}

		return body as T | undefined;
	};
	const waiting = (stored || (offline && reading)) && !options.signal ? new AbortController() : undefined;
	const timer = waiting && setTimeout(() => waiting.abort(), OFFLINE_TIMEOUT_MS);
	let response: Response;

	try {
		response = await fetch(endpoint(serverUrl, path), {
			...options,
			...(waiting && { signal: waiting.signal }),
			credentials: nativeApp ? "omit" : "include",
			headers: {
				...(options.body ? { "Content-Type": "application/json" } : {}),
				...sessionHeaders(serverUrl, slot),
				...options.headers,
			},
		});
	} catch (error) {
		if (options.signal?.aborted) {
			throw error;
		}

		const body = await fallback();

		if (body !== undefined) {
			return body;
		}

		throw source ? new Error(UNREACHABLE) : error;
	} finally {
		clearTimeout(timer);
	}

	if (source && UNREACHABLE_STATUSES.includes(response.status)) {
		const body = await fallback();

		if (body !== undefined) {
			return body;
		}
	} else if (source) {
		serverReached(source);
	}

	const text = await response.text().catch(() => "");
	let body: Record<string, unknown> = {};
	let complete = false;

	try {
		const parsed: unknown = JSON.parse(text);

		if (typeof parsed === "object" && parsed !== null) {
			body = parsed as Record<string, unknown>;
			complete = true;
		}
	} catch {
		body = {};
	}

	if (kept && response.ok && complete) {
		void source.put(path, text);
	} else if (stored && response.status === 404) {
		void source.remove(path);
	}

	if (response.ok && "sessionToken" in body) {
		await rememberSessionToken(serverUrl, body.sessionToken, slot);
		delete body.sessionToken;
	}

	if (response.ok && "device" in body) {
		rememberDevice(serverUrl, body.device);
		delete body.device;
	}

	if (!response.ok) {
		throw new ApiError(
			response.status,
			typeof body.error === "string" ? body.error : t("Request failed with status {status}", { status: response.status }),
			body.twoFactorRequired === true,
			body.turnstileRequired === true,
			body.alreadySent === true,
		);
	}

	return body as T;
}

export async function listCalendars(serverUrl: string): Promise<CalendarSource[]> {
	return (await request<{ calendars: CalendarSource[] }>(serverUrl, "/api/v1/calendars")).calendars;
}

export async function listCalendarEvents(serverUrl: string, from: string, to: string): Promise<CalendarEntry[]> {
	return (await request<{ events: CalendarEntry[] }>(serverUrl, `/api/v1/calendars/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`))
		.events;
}

export async function getCalendarData(serverUrl: string, calendarId: string, resourceName: string): Promise<string> {
	const path = `/api/v1/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(resourceName)}`;
	return (await request<{ event: { ical: string } }>(serverUrl, path)).event.ical;
}

export async function findCalendarEvent(serverUrl: string, uid: string): Promise<FoundCalendarEntry | null> {
	return (await request<{ event: FoundCalendarEntry | null }>(serverUrl, `/api/v1/calendars/event?uid=${encodeURIComponent(uid)}`)).event;
}

export async function connectCalendar(serverUrl: string, input: { name: string; url: string; username: string; password: string }): Promise<CalendarSource> {
	return (await request<{ calendar: CalendarSource }>(serverUrl, "/api/v1/calendars", { method: "POST", body: JSON.stringify(input) })).calendar;
}

export async function removeCalendar(serverUrl: string, calendarId: string): Promise<void> {
	await request(serverUrl, `/api/v1/calendars/${encodeURIComponent(calendarId)}`, { method: "DELETE" });
}

export async function syncCalendar(serverUrl: string, calendarId: string): Promise<{ count: number; skipped: number }> {
	return request(serverUrl, `/api/v1/calendars/${encodeURIComponent(calendarId)}/sync`, { method: "POST" });
}

export async function addCalendarEvent(serverUrl: string, calendarId: string, ical: string): Promise<{ event: StoredCalendarEntry; alreadyAdded?: boolean }> {
	return request(serverUrl, `/api/v1/calendars/${encodeURIComponent(calendarId)}/events`, { method: "POST", body: JSON.stringify({ ical }) });
}

export async function updateCalendarEvent(serverUrl: string, calendarId: string, resourceName: string, ical: string): Promise<void> {
	await request(serverUrl, `/api/v1/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(resourceName)}`, {
		method: "PUT",
		body: JSON.stringify({ ical }),
	});
}

export async function removeCalendarEvent(serverUrl: string, calendarId: string, resourceName: string): Promise<void> {
	await request(serverUrl, `/api/v1/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(resourceName)}`, { method: "DELETE" });
}

export async function currentAccount(serverUrl: string): Promise<ServerAccount | null> {
	try {
		const response = await request<AccountResponse>(serverUrl, "/api/v1/auth/me");
		return response.account;
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) {
			return null;
		}

		throw error;
	}
}

export class UnreachableError extends Error {
	constructor() {
		super(UNREACHABLE);
		this.name = "UnreachableError";
	}
}

export async function reachAccount(serverUrl: string, timeoutMs: number): Promise<ServerAccount | null> {
	try {
		const response = await request<AccountResponse>(serverUrl, "/api/v1/auth/me", { signal: AbortSignal.timeout(timeoutMs) });
		return response.account;
	} catch (error) {
		if (error instanceof ApiError) {
			if (error.status === 401) {
				return null;
			}

			if (!UNREACHABLE_STATUSES.includes(error.status)) {
				throw error;
			}
		}

		throw new UnreachableError();
	}
}

export async function updateAccountDisplayName(serverUrl: string, displayName: string): Promise<ServerAccount> {
	const response = await request<AccountResponse>(serverUrl, "/api/v1/auth/profile", {
		method: "PUT",
		body: JSON.stringify({ displayName }),
	});
	return response.account;
}

export type SignInProtocol = "web" | "imap" | "smtp" | "caldav" | "carddav" | "jmap";

export interface SignInHistory {
	retentionDays: number;
	devices: Array<{
		id: string;
		kind: "web" | "app";
		label: string;
		protocols: SignInProtocol[];
		address: string;
		firstAt: string;
		lastAt: string;
		current: boolean;
	}>;
	failures: {
		attempts: number;
		lastAt: string | null;
		address: string;
		days: Array<{ day: string; attempts: number }>;
		protocols: Array<{ protocol: SignInProtocol; attempts: number }>;
	};
}

export async function sharedMailboxes(serverUrl: string): Promise<SharedMembership[]> {
	return (await request<{ sharedMailboxes: SharedMembership[] }>(serverUrl, "/api/v1/shared-mailboxes")).sharedMailboxes;
}

export async function openSharedMailbox(serverUrl: string, sharedId: string, slot: string): Promise<void> {
	const response = await request<{ sharedSessionToken?: string }>(serverUrl, `/api/v1/shared-mailboxes/${encodeURIComponent(sharedId)}/session`, {
		method: "POST",
		body: JSON.stringify({ slot }),
	});
	await rememberSessionToken(serverUrl, response.sharedSessionToken, slot);
}

export async function setSharedNotifications(serverUrl: string, sharedId: string, notify: boolean): Promise<void> {
	await request(serverUrl, `/api/v1/shared-mailboxes/${encodeURIComponent(sharedId)}/notifications`, { method: "PUT", body: JSON.stringify({ notify }) });
}

export async function sharedActivity(serverUrl: string): Promise<SharedActivityEntry[]> {
	return (await request<{ entries: SharedActivityEntry[] }>(serverUrl, "/api/v1/shared-mailbox/activity")).entries;
}

export async function signInHistory(serverUrl: string): Promise<SignInHistory> {
	const response = await request<{ signIns: SignInHistory }>(serverUrl, "/api/v1/auth/sign-ins", { headers: deviceHeaders(serverUrl) });
	return response.signIns;
}

export async function login(serverUrl: string, email: string, authenticationPassword: string, code = ""): Promise<ServerAccount> {
	const response = await withTurnstile(serverUrl, "login", (fields) =>
		request<AccountResponse>(serverUrl, "/api/v1/auth/login", {
			method: "POST",
			headers: deviceHeaders(serverUrl),
			body: JSON.stringify(code.trim() ? { email, authenticationPassword, code: code.trim(), ...fields } : { email, authenticationPassword, ...fields }),
		}),
	);
	return response.account;
}

export interface TwoFactorStatus {
	enabled: boolean;
	recoveryCodesLeft: number;
}

export interface TwoFactorEnrollment {
	secret: string;
	uri: string;
}

export interface MailRules {
	addresses: string[];
	available: boolean;
	forwarding: { target: string; verified: boolean; updatedAt: string } | null;
	autoReply: AutoReplySettings | null;
}

export interface AutoReplySettings {
	enabled: boolean;
	subject: string;
	body: string;
	startsOn: string | null;
	endsOn: string | null;
}

export interface PrivateAlias {
	address: string;
	createdAt: string;
	createdBy: "admin" | "user";
	enabled: boolean;
	note: EncryptedVaultObject | null;
	received: number;
	refused: number;
	lastReceivedAt: string | null;
}

export interface PrivateAliasState {
	aliases: PrivateAlias[];
	domains: string[];
	limit: number;
	created?: PrivateAlias;
}

export async function listPrivateAliases(serverUrl: string): Promise<PrivateAliasState> {
	return await request<PrivateAliasState>(serverUrl, "/api/v1/aliases");
}

export async function createPrivateAlias(serverUrl: string, input: { domain?: string; prefix?: string }): Promise<PrivateAliasState> {
	return await request<PrivateAliasState>(serverUrl, "/api/v1/aliases", { method: "POST", body: JSON.stringify(input) });
}

export async function updatePrivateAlias(
	serverUrl: string,
	address: string,
	change: { enabled?: boolean; note?: EncryptedVaultObject | null },
): Promise<PrivateAliasState> {
	return await request<PrivateAliasState>(serverUrl, `/api/v1/aliases/${encodeURIComponent(address)}`, { method: "PATCH", body: JSON.stringify(change) });
}

export async function deletePrivateAlias(serverUrl: string, address: string): Promise<PrivateAliasState> {
	return await request<PrivateAliasState>(serverUrl, `/api/v1/aliases/${encodeURIComponent(address)}`, { method: "DELETE" });
}

export async function mailRules(serverUrl: string): Promise<MailRules> {
	return await request<MailRules>(serverUrl, "/api/v1/mail-rules");
}

export async function requestForwarding(serverUrl: string, target: string): Promise<MailRules> {
	return await request<MailRules>(serverUrl, "/api/v1/mail-rules/forwarding", { method: "POST", body: JSON.stringify({ target }) });
}

export async function confirmForwarding(serverUrl: string, code: string): Promise<MailRules> {
	return await request<MailRules>(serverUrl, "/api/v1/mail-rules/forwarding/confirm", { method: "POST", body: JSON.stringify({ code }) });
}

export async function removeForwarding(serverUrl: string): Promise<MailRules> {
	return await request<MailRules>(serverUrl, "/api/v1/mail-rules/forwarding", { method: "DELETE" });
}

export async function saveAutoReply(serverUrl: string, settings: AutoReplySettings): Promise<MailRules> {
	return await request<MailRules>(serverUrl, "/api/v1/mail-rules/auto-reply", { method: "PUT", body: JSON.stringify(settings) });
}

export async function twoFactorStatus(serverUrl: string): Promise<TwoFactorStatus> {
	return await request<TwoFactorStatus>(serverUrl, "/api/v1/auth/two-factor");
}

export async function beginTwoFactor(serverUrl: string, password: string): Promise<TwoFactorEnrollment> {
	return await request<TwoFactorEnrollment>(serverUrl, "/api/v1/auth/two-factor/setup", { method: "POST", body: JSON.stringify({ password }) });
}

export async function confirmTwoFactor(serverUrl: string, code: string): Promise<string[]> {
	const response = await request<{ recoveryCodes: string[] }>(serverUrl, "/api/v1/auth/two-factor/confirm", {
		method: "POST",
		body: JSON.stringify({ code: code.replace(/\s/gu, "") }),
	});
	return response.recoveryCodes;
}

export async function regenerateRecoveryCodes(serverUrl: string, password: string, code: string): Promise<string[]> {
	const response = await request<{ recoveryCodes: string[] }>(serverUrl, "/api/v1/auth/two-factor/recovery-codes", {
		method: "POST",
		body: JSON.stringify({ password, code }),
	});
	return response.recoveryCodes;
}

export async function disableTwoFactor(serverUrl: string, password: string, code: string): Promise<TwoFactorStatus> {
	return await request<TwoFactorStatus>(serverUrl, "/api/v1/auth/two-factor/disable", { method: "POST", body: JSON.stringify({ password, code }) });
}

export async function register(
	serverUrl: string,
	email: string,
	authenticationPassword: string,
	vaultRegistration: VaultRegistration,
	invitationCode = "",
	vaultKey?: string,
): Promise<ServerAccount> {
	const accessCode = invitationCode.trim();
	const response = await withTurnstile(serverUrl, "register", (fields) =>
		request<AccountResponse>(serverUrl, "/api/v1/auth/register", {
			method: "POST",
			headers: deviceHeaders(serverUrl),
			body: JSON.stringify({
				email,
				authenticationPassword,
				vaultRegistration,
				...(vaultKey && { vaultKey }),
				...(accessCode.startsWith("rmd_") ? { managerInvitationCode: accessCode } : accessCode ? { invitationCode: accessCode } : {}),
				...fields,
			}),
		}),
	);
	return response.account;
}

export interface AppPassword {
	id: string;
	label: string;
	createdAt: string;
	lastUsedAt: string | null;
}

export interface CreatedAppPassword extends AppPassword {
	secret: string;
}

export interface MailAppSubmission {
	host: string;
	port: number;
	security: "starttls";
	tlsPort?: number | null;
}

export async function listAppPasswords(serverUrl: string): Promise<AppPassword[]> {
	const response = await request<{ appPasswords: AppPassword[] }>(serverUrl, "/api/v1/app-passwords");
	return response.appPasswords;
}

export async function createAppPassword(serverUrl: string, label: string): Promise<CreatedAppPassword> {
	const response = await request<{ appPassword: CreatedAppPassword }>(serverUrl, "/api/v1/app-passwords", { method: "POST", body: JSON.stringify({ label }) });
	return response.appPassword;
}

export async function deleteAppPassword(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/app-passwords/${encodeURIComponent(id)}`, {
		method: "DELETE",
	});
}

export type ApiKeyScope = "send" | "aliases" | "mail:read" | "mail:write" | "webhooks";

export const API_KEY_SCOPE_ORDER: readonly ApiKeyScope[] = ["send", "aliases", "mail:read", "mail:write", "webhooks"];

export interface ApiKey {
	id: string;
	label: string;
	scopes?: ApiKeyScope[];
	allowedAddresses?: string[];
	createdAt: string;
	expiresAt?: string | null;
	expired?: boolean;
	lastUsedAt: string | null;
	lastUsedAddress?: string | null;
}

export interface ApiKeyLimits {
	expiresInDays: number | null;
	allowedAddresses: string[];
}

export interface CreatedApiKey extends ApiKey {
	secret: string;
}

export async function listApiKeys(serverUrl: string): Promise<ApiKey[]> {
	const response = await request<{ apiKeys: ApiKey[] }>(serverUrl, "/api/v1/api-keys");
	return response.apiKeys;
}

export async function createApiKey(serverUrl: string, label: string, scopes: ApiKeyScope[], limits: ApiKeyLimits): Promise<CreatedApiKey> {
	const response = await request<{ apiKey: CreatedApiKey }>(serverUrl, "/api/v1/api-keys", {
		method: "POST",
		body: JSON.stringify({ label, scopes, expiresInDays: limits.expiresInDays, allowedAddresses: limits.allowedAddresses }),
	});
	return response.apiKey;
}

export type WebhookEvent = "delivery" | "received";

export interface Webhook {
	id: string;
	url: string;
	events?: WebhookEvent[];
	createdAt: string;
	lastAttemptAt: string | null;
	lastResult: string | null;
}

export interface CreatedWebhook extends Webhook {
	secret: string;
}

export async function listWebhooks(serverUrl: string): Promise<Webhook[]> {
	const response = await request<{ webhooks: Webhook[] }>(serverUrl, "/api/v1/webhooks");
	return response.webhooks;
}

export async function createWebhook(serverUrl: string, url: string, events: WebhookEvent[]): Promise<CreatedWebhook> {
	const response = await request<{ webhook: CreatedWebhook }>(serverUrl, "/api/v1/webhooks", { method: "POST", body: JSON.stringify({ url, events }) });
	return response.webhook;
}

export async function testWebhook(serverUrl: string, id: string): Promise<{ ok: boolean; result: string }> {
	return request<{ ok: boolean; result: string }>(serverUrl, `/api/v1/webhooks/${encodeURIComponent(id)}/test`, { method: "POST" });
}

export async function deleteWebhook(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/webhooks/${encodeURIComponent(id)}`, {
		method: "DELETE",
	});
}

export type SuppressionReason = "bounce" | "complaint" | "manual";

export interface Suppression {
	email: string;
	reason: SuppressionReason;
	detail: string | null;
	createdAt: string;
}

export interface SuppressionPage {
	suppressions: Suppression[];
	total: number;
}

export interface SendingReputation {
	days: number;
	sent: number;
	delivered: number;
	bounced: number;
	hardBounced: number;
	complained: number;
	suppressed: number;
	hardBounceRate: number;
	complaintRate: number;
	hardBounceRateLimit?: number;
	complaintRateLimit?: number;
}

export async function listSuppressions(serverUrl: string, options: { search?: string; limit?: number; offset?: number } = {}): Promise<SuppressionPage> {
	const query = new URLSearchParams({ limit: String(options.limit ?? 50), offset: String(options.offset ?? 0) });

	if (options.search) {
		query.set("search", options.search);
	}

	return request<SuppressionPage>(serverUrl, `/api/v1/suppressions?${query}`);
}

export async function addSuppression(serverUrl: string, email: string): Promise<Suppression> {
	const response = await request<{ suppression: Suppression }>(serverUrl, "/api/v1/suppressions", { method: "POST", body: JSON.stringify({ email }) });
	return response.suppression;
}

export async function removeSuppression(serverUrl: string, email: string): Promise<void> {
	await request(serverUrl, `/api/v1/suppressions/${encodeURIComponent(email)}`, { method: "DELETE" });
}

export async function sendingReputation(serverUrl: string): Promise<SendingReputation> {
	return request<SendingReputation>(serverUrl, "/api/v1/reputation");
}

export async function deleteApiKey(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/api-keys/${encodeURIComponent(id)}`, {
		method: "DELETE",
	});
}

export interface MailAppImap {
	host: string;
	port: number;
	security: "tls";
}

export interface MailAppJmap {
	url: string;
}

export interface MailAppSettings {
	submission: MailAppSubmission | null;
	imap: MailAppImap | null;
	jmap: MailAppJmap | null;
}

export async function mailAppSettings(serverUrl: string): Promise<MailAppSettings> {
	const response = await request<{
		mailAppSubmission?: MailAppSubmission | null;
		mailAppImap?: MailAppImap | null;
		mailAppJmap?: MailAppJmap | null;
	}>(serverUrl, "/api/v1/capabilities");
	return {
		submission: response.mailAppSubmission ?? null,
		imap: response.mailAppImap ?? null,
		jmap: response.mailAppJmap ?? null,
	};
}

export async function serverVersion(serverUrl: string): Promise<string | null> {
	try {
		const response = await fetch(endpoint(serverUrl, "/api/v1/capabilities"), { credentials: "omit" });
		const body = (await response.json()) as { serverVersion?: unknown };
		return typeof body.serverVersion === "string" ? body.serverVersion.slice(0, 40) : null;
	} catch {
		return null;
	}
}

export async function fetchVaultKey(serverUrl: string): Promise<string> {
	const response = await request<{ vaultKey: string }>(serverUrl, "/api/v1/auth/vault-key");
	return response.vaultKey;
}

export async function changePassword(serverUrl: string, currentPassword: string, newPassword: string): Promise<void> {
	await request(serverUrl, "/api/v1/auth/password", {
		method: "PUT",
		body: JSON.stringify({ currentPassword, newPassword }),
	});
}

export interface SignInPasskey {
	id: string;
	credentialId: string;
	label: string;
	rpId: string;
	backedUp: boolean;
	createdAt: string;
	lastUsedAt: string | null;
}

export async function signInPasskeys(serverUrl: string): Promise<SignInPasskey[]> {
	return (await request<{ passkeys: SignInPasskey[] }>(serverUrl, "/api/v1/auth/passkeys")).passkeys;
}

export async function signInPasskeyOptions(serverUrl: string, password: string, code: string): Promise<CreationOptionsJSON> {
	const body = code.trim() ? { password, code: code.trim() } : { password };
	return (await request<{ options: CreationOptionsJSON }>(serverUrl, "/api/v1/auth/passkeys/options", { method: "POST", body: JSON.stringify(body) })).options;
}

export async function addSignInPasskey(
	serverUrl: string,
	label: string,
	credential: RegistrationResponseJSON,
): Promise<{ passkey: SignInPasskey; passkeys: SignInPasskey[] }> {
	return await request<{ passkey: SignInPasskey; passkeys: SignInPasskey[] }>(serverUrl, "/api/v1/auth/passkeys", {
		method: "POST",
		body: JSON.stringify({ label, credential }),
	});
}

export async function removeSignInPasskey(serverUrl: string, id: string): Promise<SignInPasskey[]> {
	return (await request<{ passkeys: SignInPasskey[] }>(serverUrl, `/api/v1/auth/passkeys/${encodeURIComponent(id)}`, { method: "DELETE" })).passkeys;
}

export async function passkeySignInOptions(serverUrl: string): Promise<RequestOptionsJSON> {
	return (await request<{ options: RequestOptionsJSON }>(serverUrl, "/api/v1/auth/passkeys/sign-in/options", { method: "POST", body: "{}" })).options;
}

export async function passkeySignIn(serverUrl: string, credential: AuthenticationResponseJSON): Promise<ServerAccount> {
	const response = await request<AccountResponse>(serverUrl, "/api/v1/auth/passkeys/sign-in", {
		method: "POST",
		headers: deviceHeaders(serverUrl),
		body: JSON.stringify({ credential }),
	});
	return response.account;
}

export interface SsoProvider {
	id: string;
	name: string;
}

export interface SsoIdentity {
	id: string;
	providerId: string;
	providerName: string;
	label: string;
	createdAt: string;
	lastUsedAt: string | null;
}

export async function ssoProviders(serverUrl: string): Promise<SsoProvider[]> {
	return (await request<{ providers: SsoProvider[] }>(serverUrl, "/api/v1/sso/providers?for=mailboxes")).providers;
}

export async function startSso(serverUrl: string, provider: string, challenge: string, returnTo: string): Promise<string> {
	return (await request<{ url: string }>(serverUrl, "/api/v1/auth/sso/start", { method: "POST", body: JSON.stringify({ provider, challenge, returnTo }) })).url;
}

export async function completeSso(serverUrl: string, handoff: string, verifier: string, code = ""): Promise<ServerAccount> {
	const response = await request<AccountResponse>(serverUrl, "/api/v1/auth/sso/complete", {
		method: "POST",
		headers: deviceHeaders(serverUrl),
		body: JSON.stringify(code.trim() ? { handoff, verifier, code: code.trim() } : { handoff, verifier }),
	});
	return response.account;
}

export async function ssoIdentities(serverUrl: string): Promise<{ identities: SsoIdentity[]; providers: SsoProvider[] }> {
	return request(serverUrl, "/api/v1/auth/sso/identities");
}

export async function linkSso(serverUrl: string, provider: string, returnTo: string, password: string, code: string): Promise<string> {
	const body = code.trim() ? { provider, returnTo, password, code: code.trim() } : { provider, returnTo, password };
	return (await request<{ url: string }>(serverUrl, "/api/v1/auth/sso/link", { method: "POST", body: JSON.stringify(body) })).url;
}

export async function unlinkSso(serverUrl: string, id: string): Promise<SsoIdentity[]> {
	return (await request<{ identities: SsoIdentity[] }>(serverUrl, `/api/v1/auth/sso/identities/${encodeURIComponent(id)}`, { method: "DELETE" })).identities;
}

export async function updateVaultRegistration(serverUrl: string, vaultRegistration: VaultRegistration): Promise<ServerAccount> {
	const response = await request<AccountResponse>(serverUrl, "/api/v1/auth/vault-registration", {
		method: "PUT",
		body: JSON.stringify({ vaultRegistration }),
	});
	return response.account;
}

export interface VaultKeyStatus {
	keyId: string;
	previousKeys: Array<{ keyId: string; objects: number }>;
}

export function vaultKeyStatus(serverUrl: string): Promise<VaultKeyStatus> {
	return request<VaultKeyStatus>(serverUrl, "/api/v1/auth/key-replacement");
}

export async function vaultKeyChallenge(serverUrl: string): Promise<WrappedKeyEnvelope> {
	return (await request<{ challenge: WrappedKeyEnvelope }>(serverUrl, "/api/v1/auth/key-replacement/challenge", { method: "POST" })).challenge;
}

export async function replaceVaultKey(serverUrl: string, answer: string, vaultRegistration: VaultRegistration): Promise<ServerAccount> {
	const response = await request<AccountResponse>(serverUrl, "/api/v1/auth/key-replacement", {
		method: "PUT",
		body: JSON.stringify({ answer, vaultRegistration }),
	});
	return response.account;
}

export async function retireVaultKey(serverUrl: string, keyId: string): Promise<ServerAccount> {
	return (await request<AccountResponse>(serverUrl, `/api/v1/auth/key-replacement/previous/${encodeURIComponent(keyId)}`, { method: "DELETE" })).account;
}

export async function listVaultObjectsByKey(serverUrl: string, keyId: string, limit = 100): Promise<VaultObjectRecord[]> {
	return (await request<{ records: VaultObjectRecord[] }>(serverUrl, `/api/v1/vault/objects?key=${encodeURIComponent(keyId)}&limit=${limit}`)).records;
}

export async function deleteAccount(serverUrl: string, password: string, code: string | null): Promise<void> {
	await request<{ success: boolean }>(serverUrl, "/api/v1/auth/account", {
		method: "DELETE",
		body: JSON.stringify(code === null ? { password } : { password, code: code.trim() }),
	});
	await forgetSessionToken(serverUrl);
	await forgetOpenPgpUnlockKey(serverUrl);
}

export async function logout(serverUrl: string, slot = sessionSlot()): Promise<void> {
	try {
		await requestIn(slot, serverUrl, "/api/v1/auth/logout", { method: "POST" });
	} finally {
		await forgetSessionToken(serverUrl, slot);
		await forgetOpenPgpUnlockKey(serverUrl, slot);
	}
}

export async function openEventStream(serverUrl: string, slot: string, signal: AbortSignal): Promise<Response> {
	await loadNativeSession(serverUrl, slot);
	return fetch(endpoint(serverUrl, "/api/v1/events"), {
		credentials: nativeApp ? "omit" : "include",
		headers: { Accept: "text/event-stream", ...sessionHeaders(serverUrl, slot) },
		signal,
	});
}

export interface PushRegistration {
	endpoint: string;
	p256dh: string;
	auth: string;
	platform: "web" | "android";
	preview: boolean;
}

export async function pushPublicKey(serverUrl: string): Promise<string> {
	return (await request<{ publicKey: string }>(serverUrl, "/api/v1/push")).publicKey;
}

export async function savePushSubscription(serverUrl: string, registration: PushRegistration): Promise<void> {
	await request(serverUrl, "/api/v1/push/subscription", { method: "PUT", body: JSON.stringify(registration) });
}

export async function removePushSubscription(serverUrl: string, endpoint: string, slot = sessionSlot()): Promise<void> {
	await requestIn(slot, serverUrl, "/api/v1/push/subscription", { method: "DELETE", body: JSON.stringify({ endpoint }) });
}

export async function testPushSubscription(serverUrl: string, endpoint: string): Promise<void> {
	await request(serverUrl, "/api/v1/push/test", { method: "POST", body: JSON.stringify({ endpoint }) });
}

export interface MailboxApi {
	account(): Promise<ServerAccount | null>;
	vaultKey(): Promise<string>;
	overview(): Promise<MailboxOverview | null>;
	index(messages: MailboxEntry[]): Promise<void>;
	inbox(before: string | null): Promise<MailboxPage>;
	connected(): Promise<ConnectedMessageState[]>;
	otherRecords(): Promise<VaultObjectRecord[]>;
	summaries(ids: string[]): Promise<Record<string, EncryptedVaultObject | null>>;
	flags(ids: string[], add: string[], remove: string[], connected: boolean): Promise<void>;
}

export function mailboxApi(serverUrl: string, slot: string): MailboxApi {
	const call = <T>(path: string, options: RequestInit = {}) => requestIn<T>(slot, serverUrl, path, options);
	return {
		async account() {
			try {
				return (await call<AccountResponse>("/api/v1/auth/me")).account;
			} catch (error) {
				if (error instanceof ApiError && error.status === 401) {
					return null;
				}

				throw error;
			}
		},
		async vaultKey() {
			return (await call<{ vaultKey: string }>("/api/v1/auth/vault-key")).vaultKey;
		},
		async overview() {
			try {
				return await call<MailboxOverview>("/api/v1/mailbox/overview");
			} catch (error) {
				if (error instanceof ApiError && error.status === 401) {
					return null;
				}

				throw error;
			}
		},
		async index(messages) {
			await call("/api/v1/mailbox/index", { method: "POST", body: JSON.stringify({ messages }) });
		},
		inbox(before) {
			return call<MailboxPage>(`/api/v1/mailbox/page?folder=INBOX&limit=200${before ? `&before=${encodeURIComponent(before)}` : ""}`);
		},
		async connected() {
			return (await call<{ messages: ConnectedMessageState[] }>("/api/v1/mail-accounts/messages")).messages;
		},
		async otherRecords() {
			return (await call<{ records: VaultObjectRecord[] }>(`/api/v1/vault/objects?limit=${VAULT_PAGE_SIZE}&offset=0&scope=other-accounts`)).records;
		},
		async summaries(ids) {
			return (
				await call<{ summaries: Record<string, EncryptedVaultObject | null> }>("/api/v1/vault/summaries", { method: "POST", body: JSON.stringify({ ids }) })
			).summaries;
		},
		async flags(ids, add, remove, connected) {
			await call(connected ? "/api/v1/mail-accounts/messages/flags" : "/api/v1/mailbox/flags", { method: "POST", body: JSON.stringify({ ids, add, remove }) });
		},
	};
}

export async function inboxUnread(serverUrl: string, slot: string): Promise<number | null> {
	try {
		const overview = await requestIn<MailboxOverview>(slot, serverUrl, "/api/v1/mailbox/overview");
		const inbox = overview.folders.find((folder) => folder.specialUse === "\\Inbox" || folder.name.toUpperCase() === "INBOX");
		return (inbox?.unread ?? 0) + overview.unindexed.filter((record) => record.descriptor.purpose === "message").length;
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) {
			return null;
		}

		throw error;
	}
}

const VAULT_PAGE_SIZE = 500;
const VAULT_MAX_RECORDS = 25_000;

export async function listVaultObjects(
	serverUrl: string,
	range: DateRange = {},
	otherAccountsOnly = false,
	maxRecords = VAULT_MAX_RECORDS,
): Promise<VaultObjectRecord[]> {
	const records: VaultObjectRecord[] = [];

	while (records.length < maxRecords) {
		const response = await request<{ records: VaultObjectRecord[] }>(
			serverUrl,
			`/api/v1/vault/objects?limit=${VAULT_PAGE_SIZE}&offset=${records.length}${rangeQuery(range)}${otherAccountsOnly ? "&scope=other-accounts" : ""}`,
		);
		records.push(...response.records);

		if (response.records.length < VAULT_PAGE_SIZE) {
			break;
		}
	}

	return records;
}

export async function getVaultObject(serverUrl: string, id: string, storedFirst = false): Promise<{ record: VaultObjectRecord; object: EncryptedVaultObject }> {
	return request(serverUrl, `/api/v1/vault/objects/${encodeURIComponent(id)}`, {}, storedFirst);
}

export async function hasStoredVaultObject(serverUrl: string, id: string): Promise<boolean> {
	return offlineSource?.serverUrl === serverUrl ? offlineSource.has(`/api/v1/vault/objects/${encodeURIComponent(id)}`) : false;
}

export interface DraftMessage extends Partial<OutgoingMailMessage> {
	draftId?: string;
}

export async function saveDraft(serverUrl: string, draft: DraftMessage): Promise<string> {
	const response = await request<{ draft: { id: string } }>(serverUrl, "/api/v1/mail/drafts", {
		method: "POST",
		body: JSON.stringify(draft),
	});
	return response.draft.id;
}

export async function getSignature(serverUrl: string): Promise<string> {
	const response = await request<{ signature: string }>(serverUrl, "/api/v1/settings/signature");
	return response.signature;
}

export async function putSignature(serverUrl: string, signature: string): Promise<string> {
	const response = await request<{ signature: string }>(serverUrl, "/api/v1/settings/signature", {
		method: "PUT",
		body: JSON.stringify({ signature }),
	});
	return response.signature;
}

export async function fetchSummaries(serverUrl: string, ids: string[]): Promise<Record<string, EncryptedVaultObject | null>> {
	const response = await request<{ summaries: Record<string, EncryptedVaultObject | null> }>(serverUrl, "/api/v1/vault/summaries", {
		method: "POST",
		body: JSON.stringify({ ids }),
	});
	return response.summaries;
}

export async function putMessageSummary(serverUrl: string, id: string, summary: EncryptedVaultObject): Promise<void> {
	await request(serverUrl, `/api/v1/vault/objects/${encodeURIComponent(id)}/summary`, {
		method: "PUT",
		body: JSON.stringify({ summary }),
	});
}

export async function putVaultObject(serverUrl: string, object: EncryptedVaultObject): Promise<VaultObjectRecord> {
	const response = await request<{ record: VaultObjectRecord }>(serverUrl, "/api/v1/vault/objects", {
		method: "POST",
		body: JSON.stringify({ object }),
	});
	return response.record;
}

export async function deleteVaultObject(serverUrl: string, id: string): Promise<void> {
	const slot = sessionSlot();
	await currentSessionOnly(loadNativeSession(serverUrl, slot));
	await currentSessionOnly(
		fetch(endpoint(serverUrl, `/api/v1/vault/objects/${encodeURIComponent(id)}`), {
			method: "DELETE",
			credentials: nativeApp ? "omit" : "include",
			headers: sessionHeaders(serverUrl, slot),
		}).then(async (response) => {
			if (!response.ok) {
				const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
				throw new ApiError(
					response.status,
					typeof body.error === "string" ? body.error : t("Request failed with status {status}", { status: response.status }),
				);
			}
		}),
	);

	if (offlineSource?.serverUrl === serverUrl && offlineSource.slot === slot) {
		void offlineSource.remove(`/api/v1/vault/objects/${encodeURIComponent(id)}`);
	}
}

export async function listMailAccounts(serverUrl: string): Promise<ServerMailAccount[]> {
	const response = await request<{ accounts: ServerMailAccount[] }>(serverUrl, "/api/v1/mail-accounts");
	return response.accounts;
}

export async function createMailAccount(serverUrl: string, input: CreateServerMailAccount): Promise<ServerMailAccount> {
	const response = await request<{ account: ServerMailAccount }>(serverUrl, "/api/v1/mail-accounts", {
		method: "POST",
		body: JSON.stringify(input),
	});
	return response.account;
}

export async function updateMailAccount(serverUrl: string, id: string, input: CreateServerMailAccount): Promise<ServerMailAccount> {
	const response = await request<{ account: ServerMailAccount }>(serverUrl, `/api/v1/mail-accounts/${encodeURIComponent(id)}`, {
		method: "PUT",
		body: JSON.stringify(input),
	});
	return response.account;
}

export async function deleteMailAccount(serverUrl: string, id: string): Promise<void> {
	await request<unknown>(serverUrl, `/api/v1/mail-accounts/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function testMailAccount(serverUrl: string, id: string): Promise<{ imap: true; smtp: true }> {
	const response = await request<{ connections: { imap: true; smtp: true } }>(serverUrl, `/api/v1/mail-accounts/${encodeURIComponent(id)}/test`, {
		method: "POST",
	});
	return response.connections;
}

export async function syncMailAccount(serverUrl: string, id: string): Promise<MailSyncResult> {
	const response = await request<{ result: MailSyncResult }>(serverUrl, `/api/v1/mail-accounts/${encodeURIComponent(id)}/sync`, { method: "POST" });
	return response.result;
}

export async function setMailAccountSyncInterval(serverUrl: string, id: string, minutes: number): Promise<ServerMailAccount> {
	const response = await request<{ account: ServerMailAccount }>(serverUrl, `/api/v1/mail-accounts/${encodeURIComponent(id)}/sync-interval`, {
		method: "PUT",
		body: JSON.stringify({ minutes }),
	});
	return response.account;
}

export async function sendMail(serverUrl: string, id: string, message: OutgoingMailMessage): Promise<MailSendResult> {
	const response = await request<{ result: MailSendResult }>(serverUrl, `/api/v1/mail-accounts/${encodeURIComponent(id)}/send`, {
		method: "POST",
		body: JSON.stringify(message),
	});
	return response.result;
}

export interface PublishedKey {
	email: string;
	fingerprint: string;
	updatedAt: string;
	autocrypt: boolean;
}

export async function publishedKeys(serverUrl: string): Promise<PublishedKey[]> {
	return (await request<{ published: PublishedKey[] }>(serverUrl, "/api/v1/openpgp/published")).published;
}

export async function publishKey(serverUrl: string, publicKey: string): Promise<PublishedKey[]> {
	return (await request<{ published: PublishedKey[] }>(serverUrl, "/api/v1/openpgp/published", { method: "PUT", body: JSON.stringify({ publicKey }) }))
		.published;
}

export async function unpublishKey(serverUrl: string, fingerprint: string): Promise<PublishedKey[]> {
	return (await request<{ published: PublishedKey[] }>(serverUrl, `/api/v1/openpgp/published/${encodeURIComponent(fingerprint)}`, { method: "DELETE" }))
		.published;
}

export async function lookupPublicKey(serverUrl: string, email: string): Promise<{ key: string | null; source: "local" | "wkd" | null }> {
	return request(serverUrl, `/api/v1/openpgp/lookup?email=${encodeURIComponent(email)}`);
}

export async function nativeMailStatus(serverUrl: string): Promise<NativeMailStatus> {
	const response = await request<{ native: NativeMailStatus }>(serverUrl, "/api/v1/mail/native");
	return response.native;
}

export async function sendNativeMail(serverUrl: string, message: OutgoingMailMessage, key?: string): Promise<MailSendResult> {
	const response = await request<{ result: MailSendResult }>(serverUrl, "/api/v1/mail/send", {
		method: "POST",
		body: JSON.stringify(message),
		...(key && { headers: { "Idempotency-Key": key } }),
	});
	return response.result;
}

export async function sendQueuedMail(serverUrl: string, message: OutgoingMailMessage, key: string): Promise<MailSendResult | null> {
	try {
		return await sendNativeMail(serverUrl, message, key);
	} catch (error) {
		if (error instanceof ApiError && error.alreadySent) {
			return null;
		}

		throw error;
	}
}

export interface ProtectedLink {
	id: string;
	recipient: string;
	openedAt: string | null;
	replies: number;
}

export interface ProtectedMessageSummary {
	id: string;
	sender: string;
	createdAt: string;
	expiresAt: string;
	links: ProtectedLink[];
}

export interface CreateProtectedMessage {
	from?: string;
	to: string[];
	hint: string;
	expiresInDays: number;
	envelope: unknown;
	access: string;
	secret: string;
}

export async function createProtectedMessage(
	serverUrl: string,
	message: CreateProtectedMessage,
): Promise<{ id: string; expiresAt: string; sent: string[]; failed: string[] }> {
	return request(serverUrl, "/api/v1/protected-messages", { method: "POST", body: JSON.stringify(message) });
}

export async function listProtectedMessages(serverUrl: string): Promise<ProtectedMessageSummary[]> {
	return (await request<{ messages: ProtectedMessageSummary[] }>(serverUrl, "/api/v1/protected-messages")).messages;
}

export async function revokeProtectedMessage(serverUrl: string, id: string): Promise<ProtectedMessageSummary[]> {
	return (await request<{ messages: ProtectedMessageSummary[] }>(serverUrl, `/api/v1/protected-messages/${encodeURIComponent(id)}`, { method: "DELETE" }))
		.messages;
}

export async function scheduledMessages(serverUrl: string): Promise<{ scheduled: ScheduledMessage[]; limit: number }> {
	return request(serverUrl, "/api/v1/mail/scheduled");
}

export async function scheduleNativeMail(serverUrl: string, message: OutgoingMailMessage, sendAt: Date): Promise<ScheduledMessage> {
	const response = await request<{ scheduled: ScheduledMessage }>(serverUrl, `/api/v1/mail/scheduled?sendAt=${encodeURIComponent(sendAt.toISOString())}`, {
		method: "POST",
		body: JSON.stringify(message),
	});
	return response.scheduled;
}

export async function scheduledMessage(serverUrl: string, id: string): Promise<ScheduledMessageContent> {
	return (await request<{ message: ScheduledMessageContent }>(serverUrl, `/api/v1/mail/scheduled/${encodeURIComponent(id)}`)).message;
}

export async function rescheduleMessage(serverUrl: string, id: string, sendAt: Date): Promise<ScheduledMessage> {
	const response = await request<{ scheduled: ScheduledMessage }>(serverUrl, `/api/v1/mail/scheduled/${encodeURIComponent(id)}`, {
		method: "PATCH",
		body: JSON.stringify({ sendAt: sendAt.toISOString() }),
	});
	return response.scheduled;
}

export async function cancelScheduledMessage(serverUrl: string, id: string): Promise<void> {
	await request(serverUrl, `/api/v1/mail/scheduled/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function listManagedDomains(serverUrl: string): Promise<ManagedDomain[]> {
	const response = await request<{ domains: ManagedDomain[] }>(serverUrl, "/api/v1/domains");
	return response.domains;
}

export async function redeemLicense(serverUrl: string, licenseKey: string): Promise<LicenseEntitlements> {
	const response = await request<{ entitlements: LicenseEntitlements }>(serverUrl, "/api/v1/licenses/redeem", {
		method: "POST",
		body: JSON.stringify({ licenseKey }),
	});
	return response.entitlements;
}

export async function redeemDomainManagerInvitation(serverUrl: string, invitationCode: string): Promise<ManagedDomain> {
	const response = await request<{ domain: ManagedDomain }>(serverUrl, "/api/v1/domain-manager-invitations/redeem", {
		method: "POST",
		body: JSON.stringify({ invitationCode }),
	});
	return response.domain;
}

export async function getLicenseEntitlements(serverUrl: string): Promise<LicenseEntitlements> {
	const response = await request<{ entitlements: LicenseEntitlements }>(serverUrl, "/api/v1/licenses/entitlements");
	return response.entitlements;
}

export async function listDomainMailboxes(serverUrl: string, domainId: string): Promise<DomainMailbox[]> {
	const response = await request<{ accounts: DomainMailbox[] }>(serverUrl, `/api/v1/domains/${encodeURIComponent(domainId)}/accounts`);
	return response.accounts;
}

export async function getDomainUsage(serverUrl: string, domainId: string): Promise<DomainUsage> {
	const response = await request<{ usage: DomainUsage }>(serverUrl, `/api/v1/domains/${encodeURIComponent(domainId)}/usage`);
	return response.usage;
}

export async function getDomainDns(serverUrl: string, domainId: string): Promise<DomainDnsGuide> {
	const response = await request<{ dns: DomainDnsGuide }>(serverUrl, `/api/v1/domains/${encodeURIComponent(domainId)}/dns`);
	return response.dns;
}

export async function verifyManagedDomain(serverUrl: string, domainId: string): Promise<{ domain: ManagedDomain; dns: DomainDnsGuide }> {
	return request(serverUrl, `/api/v1/domains/${encodeURIComponent(domainId)}/verify`, { method: "POST" });
}

export async function setDomainMailboxEnabled(serverUrl: string, domainId: string, accountId: string, enabled: boolean): Promise<DomainMailbox> {
	const response = await request<{ account: DomainMailbox }>(
		serverUrl,
		`/api/v1/domains/${encodeURIComponent(domainId)}/accounts/${encodeURIComponent(accountId)}/status`,
		{
			method: "PUT",
			body: JSON.stringify({ enabled }),
		},
	);
	return response.account;
}

export async function setDomainMailboxLimits(
	serverUrl: string,
	domainId: string,
	accountId: string,
	storageLimitBytes: number | null,
	monthlySendLimit: number | null,
): Promise<DomainMailbox> {
	const response = await request<{ account: DomainMailbox }>(
		serverUrl,
		`/api/v1/domains/${encodeURIComponent(domainId)}/accounts/${encodeURIComponent(accountId)}/limits`,
		{
			method: "PUT",
			body: JSON.stringify({ storageLimitBytes, monthlySendLimit }),
		},
	);
	return response.account;
}

export interface DomainSharedMailbox {
	id: string;
	email: string;
	displayName: string;
	showMemberName: boolean;
	members: Array<{ id: string; email: string; displayName: string; role: SharedRole }>;
}

function domainSharedPath(domainId: string, rest = ""): string {
	return `/api/v1/domains/${encodeURIComponent(domainId)}/shared-mailboxes${rest}`;
}

export async function listDomainSharedMailboxes(serverUrl: string, domainId: string): Promise<DomainSharedMailbox[]> {
	return (await request<{ sharedMailboxes: DomainSharedMailbox[] }>(serverUrl, domainSharedPath(domainId))).sharedMailboxes;
}

export async function createDomainSharedMailbox(serverUrl: string, domainId: string, email: string, displayName: string): Promise<DomainSharedMailbox> {
	return (
		await request<{ sharedMailbox: DomainSharedMailbox }>(serverUrl, domainSharedPath(domainId), {
			method: "POST",
			body: JSON.stringify({ email, displayName }),
		})
	).sharedMailbox;
}

export async function setDomainSharedMember(
	serverUrl: string,
	domainId: string,
	sharedId: string,
	email: string,
	role: SharedRole,
): Promise<DomainSharedMailbox> {
	return (
		await request<{ sharedMailbox: DomainSharedMailbox }>(serverUrl, domainSharedPath(domainId, `/${encodeURIComponent(sharedId)}/members`), {
			method: "POST",
			body: JSON.stringify({ email, role }),
		})
	).sharedMailbox;
}

export async function removeDomainSharedMember(serverUrl: string, domainId: string, sharedId: string, memberId: string): Promise<DomainSharedMailbox> {
	return (
		await request<{ sharedMailbox: DomainSharedMailbox }>(
			serverUrl,
			domainSharedPath(domainId, `/${encodeURIComponent(sharedId)}/members/${encodeURIComponent(memberId)}`),
			{
				method: "DELETE",
			},
		)
	).sharedMailbox;
}

export async function setDomainSharedMemberName(serverUrl: string, domainId: string, sharedId: string, showMemberName: boolean): Promise<DomainSharedMailbox> {
	return (
		await request<{ sharedMailbox: DomainSharedMailbox }>(serverUrl, domainSharedPath(domainId, `/${encodeURIComponent(sharedId)}`), {
			method: "PUT",
			body: JSON.stringify({ showMemberName }),
		})
	).sharedMailbox;
}

export async function listDomainInvitations(serverUrl: string, domainId: string): Promise<DomainMailboxInvitation[]> {
	const response = await request<{ invitations: DomainMailboxInvitation[] }>(serverUrl, `/api/v1/domains/${encodeURIComponent(domainId)}/invitations`);
	return response.invitations;
}

export async function createDomainInvitation(
	serverUrl: string,
	domainId: string,
	email: string,
	validDays: number,
	storageLimitBytes: number | null,
	monthlySendLimit: number | null,
): Promise<CreatedDomainMailboxInvitation> {
	const response = await request<{ invitation: CreatedDomainMailboxInvitation }>(serverUrl, `/api/v1/domains/${encodeURIComponent(domainId)}/invitations`, {
		method: "POST",
		body: JSON.stringify({
			email,
			validDays,
			storageLimitBytes,
			monthlySendLimit,
		}),
	});
	return response.invitation;
}

export async function revokeDomainInvitation(serverUrl: string, domainId: string, invitationId: string): Promise<void> {
	await request(serverUrl, `/api/v1/domains/${encodeURIComponent(domainId)}/invitations/${encodeURIComponent(invitationId)}`, { method: "DELETE" });
}

export interface SenderIconResult {
	address: string;
	bimi: { domain: string; image: string; certificate: "valid" | "invalid" | "missing"; enforced: boolean; problem?: string } | null;
	gravatar: { image: string } | null;
}

export async function fetchSenderIcons(serverUrl: string, senders: string[], bimi: boolean, gravatar: boolean): Promise<SenderIconResult[]> {
	const response = await request<{ icons: SenderIconResult[] }>(serverUrl, "/api/v1/sender-icons", {
		method: "POST",
		body: JSON.stringify({ senders, bimi, gravatar }),
	});
	return response.icons;
}

export interface ImportServer {
	host: string;
	port: number;
	security: "tls" | "starttls";
	username: string;
}

export interface ImportState {
	import:
		| (ImportServer & {
				keepSyncing: boolean;
				includeJunk: boolean;
				createdAt: string;
				lastStartedAt: string | null;
				lastFinishedAt: string | null;
				lastStatus: "never" | "running" | "done" | "failed";
				lastError: string | null;
		  })
		| null;
	folders: Array<{ source: string; target: string; total: number; imported: number; skipped: number }>;
	progress: {
		phase: "connecting" | "importing" | "finished";
		folder: string;
		folderIndex: number;
		folderCount: number;
		done: number;
		total: number;
		imported: number;
		skipped: number;
		flagsUpdated: number;
		error: string | null;
	} | null;
}

export function importState(serverUrl: string): Promise<ImportState> {
	return request<ImportState>(serverUrl, "/api/v1/import");
}

export function startImport(serverUrl: string, server: ImportServer, password: string, keepSyncing: boolean, includeJunk: boolean): Promise<ImportState> {
	return request<ImportState>(serverUrl, "/api/v1/import", { method: "POST", body: JSON.stringify({ server, password, keepSyncing, includeJunk }) });
}

export function runImport(serverUrl: string): Promise<ImportState> {
	return request<ImportState>(serverUrl, "/api/v1/import/run", { method: "POST" });
}

export function stopImport(serverUrl: string): Promise<ImportState> {
	return request<ImportState>(serverUrl, "/api/v1/import/stop", { method: "POST" });
}

export function updateImport(serverUrl: string, options: { keepSyncing?: boolean; includeJunk?: boolean }): Promise<ImportState> {
	return request<ImportState>(serverUrl, "/api/v1/import", { method: "PUT", body: JSON.stringify(options) });
}

export function forgetImport(serverUrl: string): Promise<ImportState> {
	return request<ImportState>(serverUrl, "/api/v1/import", { method: "DELETE" });
}

export interface MailboxSearchPage {
	records: VaultObjectRecord[];
	next: number | null;
	scanned: number;
}

export function searchMailbox(serverUrl: string, query: string, offset: number): Promise<MailboxSearchPage> {
	return request<MailboxSearchPage>(serverUrl, "/api/v1/mailbox/search", { method: "POST", body: JSON.stringify({ query, offset }) });
}

export type FilterField = "from" | "to" | "subject" | "list";
export type FilterOperator = "contains" | "not-contains" | "is";

export interface FilterRule {
	id: string;
	name: string;
	enabled: boolean;
	match: "all" | "any";
	conditions: Array<{ field: FilterField; operator: FilterOperator; value: string }>;
	actions: { folder: string | null; markRead: boolean; star: boolean; trash: boolean; labels?: string[] };
	stop: boolean;
}

export async function filterRules(serverUrl: string): Promise<FilterRule[]> {
	return (await request<{ rules: FilterRule[] }>(serverUrl, "/api/v1/filter-rules")).rules;
}

export async function saveFilterRules(serverUrl: string, rules: FilterRule[]): Promise<FilterRule[]> {
	return (await request<{ rules: FilterRule[] }>(serverUrl, "/api/v1/filter-rules", { method: "PUT", body: JSON.stringify({ rules }) })).rules;
}
