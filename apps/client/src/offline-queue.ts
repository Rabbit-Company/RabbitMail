import { plural, t } from "./i18n.ts";
export const MAX_QUEUED_CHANGES = 2000;

export type QueueScope = "mailbox" | "connected";

export interface QueuedFlags {
	kind: "flags";
	id: string;
	scope: QueueScope;
	ids: string[];
	add: string[];
	remove: string[];
}

export interface QueuedMove {
	kind: "move";
	id: string;
	scope: QueueScope;
	ids: string[];
	folder: string;
}

export interface QueuedSend {
	kind: "send";
	id: string;
	key: string;
	message: Record<string, unknown>;
	to: string[];
	subject: string;
	editable: boolean;
	draftId?: string;
	remindDays?: number;
	failed?: string;
}

export interface QueuedDraft {
	kind: "draft";
	id: string;
	compose: string;
	draft: Record<string, unknown>;
}

export type QueuedChange = QueuedFlags | QueuedMove | QueuedSend | QueuedDraft;

export interface QueuedView {
	unread: boolean;
	starred: boolean;
	folder: string;
	labels?: string[];
}

let counter = 0;

export function newChangeId(now = Date.now()): string {
	counter = (counter + 1) % 1_000_000;
	return `${String(now).padStart(14, "0")}-${String(counter).padStart(6, "0")}-${crypto.randomUUID().slice(0, 8)}`;
}

function strings(value: unknown, limit: number): value is string[] {
	return Array.isArray(value) && value.length <= limit && value.every((item) => typeof item === "string" && item.length > 0 && item.length <= 1024);
}

function plain(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseQueued(value: unknown): QueuedChange | null {
	if (!plain(value) || typeof value.id !== "string" || !/^\d{14}-\d{6}-[0-9a-f]{8}$/u.test(value.id)) {
		return null;
	}

	const id = value.id;
	const scope = value.scope === "connected" ? "connected" : "mailbox";

	if (value.kind === "flags" && strings(value.ids, 5000) && value.ids.length > 0 && strings(value.add, 100) && strings(value.remove, 100)) {
		return { kind: "flags", id, scope, ids: value.ids, add: value.add, remove: value.remove };
	}

	if (value.kind === "move" && strings(value.ids, 5000) && value.ids.length > 0 && typeof value.folder === "string" && value.folder !== "") {
		return { kind: "move", id, scope, ids: value.ids, folder: value.folder };
	}

	if (value.kind === "send" && typeof value.key === "string" && /^[\x21-\x7e]{1,256}$/u.test(value.key) && plain(value.message) && strings(value.to, 1000)) {
		return {
			kind: "send",
			id,
			key: value.key,
			message: value.message,
			to: value.to,
			subject: typeof value.subject === "string" ? value.subject : "",
			editable: value.editable === true,
			...(typeof value.draftId === "string" && value.draftId !== "" && { draftId: value.draftId }),
			...(typeof value.remindDays === "number" && value.remindDays > 0 && value.remindDays <= 365 && { remindDays: value.remindDays }),
			...(typeof value.failed === "string" && value.failed !== "" && { failed: value.failed }),
		};
	}

	if (value.kind === "draft" && typeof value.compose === "string" && value.compose !== "" && plain(value.draft)) {
		return { kind: "draft", id, compose: value.compose, draft: value.draft };
	}

	return null;
}

export function sortQueued(changes: QueuedChange[]): QueuedChange[] {
	return [...changes].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

export function queuedMessageIds(queue: readonly QueuedChange[]): Set<string> {
	const ids = new Set<string>();

	for (const change of queue) {
		if (change.kind === "flags" || change.kind === "move") {
			change.ids.forEach((id) => ids.add(id));
		}
	}

	return ids;
}

export function applyQueued<T extends QueuedView>(id: string, message: T, queue: readonly QueuedChange[], folderIdFor: (name: string) => string): T {
	let { unread, starred, folder } = message;
	let labels = message.labels;

	for (const change of queue) {
		if (change.kind === "move" && change.ids.includes(id)) {
			folder = folderIdFor(change.folder);
		} else if (change.kind === "flags" && change.ids.includes(id)) {
			for (const [flags, on] of [
				[change.add, true],
				[change.remove, false],
			] as const) {
				for (const flag of flags) {
					if (flag === "\\Seen") {
						unread = !on;
					} else if (flag === "\\Flagged") {
						starred = on;
					} else if (!flag.startsWith("\\")) {
						labels = on ? [...(labels ?? []).filter((item) => item !== flag), flag] : (labels ?? []).filter((item) => item !== flag);
					}
				}
			}
		}
	}

	return { ...message, unread, starred, folder, ...(labels !== undefined && { labels }) };
}

export function waitingText(queue: readonly QueuedChange[]): string {
	const sends = queue.filter((change) => change.kind === "send" && !change.failed).length;
	const drafts = queue.filter((change) => change.kind === "draft").length;
	const others = queue.filter((change) => change.kind === "flags" || change.kind === "move").length;
	const parts = [
		sends > 0 ? plural(sends, "{count} message to send", "{count} messages to send") : "",
		drafts > 0 ? plural(drafts, "{count} draft to save", "{count} drafts to save") : "",
		others > 0 ? plural(others, "{count} change to your mail", "{count} changes to your mail") : "",
	].filter(Boolean);

	if (parts.length === 0) {
		return "";
	}

	const list = parts.length === 1 ? parts[0]! : t("{items} and {last}", { items: parts.slice(0, -1).join(", "), last: parts.at(-1)! });
	return plural(sends + drafts + others, "{list} waits for the server", "{list} wait for the server", { list });
}
