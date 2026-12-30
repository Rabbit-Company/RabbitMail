import { addUnread, type BadgeNavigator, readUnread, showBadge, writeUnread } from "./app-badge.ts";
import { notificationText, parsePushPayload } from "./notification-text.ts";

interface WindowClientLike {
	url: string;
	focused: boolean;
	visibilityState: string;
	focus(): Promise<unknown>;
	postMessage(message: unknown): void;
}

interface ExtendableEventLike extends Event {
	waitUntil(promise: Promise<unknown>): void;
}

interface PushEventLike extends ExtendableEventLike {
	data: { json(): unknown } | null;
}

interface NotificationEventLike extends ExtendableEventLike {
	notification: { data: unknown; close(): void };
}

interface FetchEventLike extends ExtendableEventLike {
	request: Request;
	respondWith(response: Promise<Response>): void;
}

interface WorkerScope {
	registration: {
		scope: string;
		showNotification(title: string, options: Record<string, unknown>): Promise<void>;
		pushManager: { getSubscription(): Promise<{ endpoint: string } | null> };
	};
	navigator: BadgeNavigator;
	clients: {
		matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<WindowClientLike[]>;
		openWindow(url: string): Promise<unknown>;
		claim(): Promise<void>;
	};
	location: { origin: string };
	skipWaiting(): Promise<void>;
	addEventListener(type: string, listener: (event: never) => void): void;
}

const scope = self as unknown as WorkerScope;

scope.addEventListener("install", () => {
	void scope.skipWaiting();
});

scope.addEventListener("activate", (event: ExtendableEventLike) => {
	event.waitUntil(scope.clients.claim());
});

const SHELL = "rabbitmail-shell";
const SHELL_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:js|css|wasm|svg|png|woff2?|webmanifest)$/u;

function shellUrl(request: Request): string | null {
	if (request.method !== "GET") {
		return null;
	}

	const base = new URL(scope.registration.scope);
	const url = new URL(request.url);

	if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
		return null;
	}

	const rest = url.pathname.slice(base.pathname.length);

	if (rest === "" || rest === "index.html" || (request.mode === "navigate" && !/[/.]/u.test(rest))) {
		return base.href;
	}

	return SHELL_FILE.test(rest) ? new URL(rest, base).href : null;
}

async function fromShell(request: Request, url: string): Promise<Response> {
	if (!(await caches.has(SHELL))) {
		return fetch(request);
	}

	const kept = async () => (await caches.open(SHELL)).match(url);

	try {
		const response = await fetch(request);
		return response.status >= 502 && response.status <= 504 ? ((await kept()) ?? response) : response;
	} catch (error) {
		const stored = await kept();

		if (stored) {
			return stored;
		}

		throw error;
	}
}

scope.addEventListener("fetch", (event: FetchEventLike) => {
	const url = shellUrl(event.request);

	if (url !== null) {
		event.respondWith(fromShell(event.request, url));
	}
});

async function windows(): Promise<WindowClientLike[]> {
	return (await scope.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((client) => client.url.startsWith(scope.location.origin));
}

async function applePush(): Promise<boolean> {
	try {
		const subscription = await scope.registration.pushManager.getSubscription();
		return subscription ? new URL(subscription.endpoint).hostname.endsWith(".push.apple.com") : false;
	} catch {
		return false;
	}
}

async function countUnread(mailbox: string, count: number): Promise<void> {
	const counts = addUnread(await readUnread(), mailbox, count);
	await writeUnread(counts);
	await showBadge(scope.navigator, counts);
}

async function receive(data: unknown): Promise<void> {
	const payload = parsePushPayload(data);

	if (!payload) {
		return;
	}

	if (payload.type === "mail" && payload.reason !== "follow-up") {
		await countUnread(payload.mailbox, payload.count ?? 1);
	}

	if (payload.type === "mail" && (await windows()).some((client) => client.focused && client.visibilityState === "visible") && !(await applePush())) {
		return;
	}

	const { title, body } = notificationText(payload);
	await scope.registration.showNotification(title, {
		body,
		data: { mailbox: payload.mailbox },
		...(payload.from === undefined && { tag: `mail:${payload.mailbox}`, renotify: true }),
	});
}

async function open(data: unknown): Promise<void> {
	const mailbox =
		typeof data === "object" && data !== null && typeof (data as { mailbox?: unknown }).mailbox === "string" ? (data as { mailbox: string }).mailbox : "";
	const client = (await windows())[0];

	if (client) {
		await client.focus();
		client.postMessage({ type: "open-mailbox", mailbox });
		return;
	}

	await scope.clients.openWindow(mailbox ? `./?mailbox=${encodeURIComponent(mailbox)}` : "./");
}

scope.addEventListener("push", (event: PushEventLike) => {
	let data: unknown = null;

	try {
		data = event.data?.json() ?? null;
	} catch {
		data = null;
	}

	event.waitUntil(receive(data));
});

scope.addEventListener("notificationclick", (event: NotificationEventLike) => {
	event.notification.close();
	event.waitUntil(open(event.notification.data));
});
