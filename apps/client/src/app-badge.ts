export type UnreadCounts = Record<string, number>;

export interface BadgeNavigator {
	setAppBadge?(count?: number): Promise<void>;
	clearAppBadge?(): Promise<void>;
}

const DATABASE = "rabbitmail-badge";
const STORE = "badge";
const KEY = "unread";
const MAX_MAILBOXES = 50;
const MAX_COUNT = 999_999;

export function cleanUnread(value: unknown): UnreadCounts {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return {};
	}

	const counts: UnreadCounts = {};

	for (const [mailbox, count] of Object.entries(value).slice(0, MAX_MAILBOXES)) {
		if (mailbox.length > 0 && mailbox.length <= 320 && typeof count === "number" && Number.isInteger(count) && count >= 0) {
			counts[mailbox] = Math.min(count, MAX_COUNT);
		}
	}

	return counts;
}

export function addUnread(counts: UnreadCounts, mailbox: string, count: number): UnreadCounts {
	if (!mailbox || !Number.isInteger(count) || count < 1) {
		return counts;
	}

	return cleanUnread({ ...counts, [mailbox]: Math.min((counts[mailbox] ?? 0) + count, MAX_COUNT) });
}

export function unreadTotal(counts: UnreadCounts): number {
	return Math.min(
		Object.values(counts).reduce((total, count) => total + count, 0),
		MAX_COUNT,
	);
}

export function sameUnread(first: UnreadCounts, second: UnreadCounts): boolean {
	const keys = Object.keys(first);
	return keys.length === Object.keys(second).length && keys.every((key) => first[key] === second[key]);
}

function database(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DATABASE, 1);
		request.onupgradeneeded = () => request.result.createObjectStore(STORE);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<T> {
	const db = await database();

	try {
		return await new Promise<T>((resolve, reject) => {
			const request = run(db.transaction(STORE, mode).objectStore(STORE));
			request.onsuccess = () => resolve(request.result as T);
			request.onerror = () => reject(request.error);
		});
	} finally {
		db.close();
	}
}

export async function readUnread(): Promise<UnreadCounts> {
	try {
		return cleanUnread(await withStore<unknown>("readonly", (store) => store.get(KEY)));
	} catch {
		return {};
	}
}

export async function writeUnread(counts: UnreadCounts): Promise<void> {
	try {
		await withStore("readwrite", (store) => store.put(cleanUnread(counts), KEY));
	} catch {
		return;
	}
}

export async function showBadge(target: BadgeNavigator, counts: UnreadCounts): Promise<void> {
	const total = unreadTotal(counts);

	try {
		if (total > 0) {
			await target.setAppBadge?.(total);
		} else {
			await target.clearAppBadge?.();
		}
	} catch {
		return;
	}
}
