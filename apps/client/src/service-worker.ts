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

interface WorkerScope {
	registration: { showNotification(title: string, options: Record<string, unknown>): Promise<void> };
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

async function windows(): Promise<WindowClientLike[]> {
	return (await scope.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((client) => client.url.startsWith(scope.location.origin));
}

async function receive(data: unknown): Promise<void> {
	const payload = parsePushPayload(data);

	if (!payload) {
		return;
	}

	if (payload.type === "mail" && (await windows()).some((client) => client.focused && client.visibilityState === "visible")) {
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
