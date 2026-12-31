import { plural, t } from "./i18n.ts";
import { pushPublicKey, removePushSubscription, savePushSubscription, testPushSubscription } from "./api.ts";
import { notificationText } from "./notification-text.ts";
import { androidPushStatus, nativeAndroid, nativeApp, registerAndroidPush, showDesktopNotification, unregisterAndroidPush } from "./native.ts";

export type PushSupport = "web" | "android" | "desktop" | "unsupported";

export interface PushSetting {
	preview: boolean;
	endpoint: string;
	key: string;
}

interface PushTarget {
	endpoint: string;
	p256dh: string;
	auth: string;
}

const SETTINGS_KEY = "rabbitmail.notifications";
const DESKTOP_KEY = "rabbitmail.desktopNotifications";
const ANDROID_WAIT_MS = 30_000;

function storage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

function slotKey(slot: string): string {
	return slot || "default";
}

function readSettings(): Record<string, PushSetting> {
	try {
		const parsed = JSON.parse(storage()?.getItem(SETTINGS_KEY) ?? "{}") as Record<string, Partial<PushSetting>>;
		const settings: Record<string, PushSetting> = {};

		for (const [slot, value] of Object.entries(parsed)) {
			if (typeof value?.endpoint === "string" && typeof value.key === "string" && typeof value.preview === "boolean") {
				settings[slot] = { endpoint: value.endpoint, key: value.key, preview: value.preview };
			}
		}

		return settings;
	} catch {
		return {};
	}
}

function writeSetting(slot: string, value: PushSetting | null): void {
	const settings = readSettings();

	if (value) {
		settings[slotKey(slot)] = value;
	} else {
		delete settings[slotKey(slot)];
	}

	storage()?.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

export function pushSupport(): PushSupport {
	if (nativeAndroid) {
		return "android";
	}

	if (nativeApp) {
		return "desktop";
	}

	return typeof window !== "undefined" && window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window
		? "web"
		: "unsupported";
}

export function pushSetting(slot: string): PushSetting | null {
	return readSettings()[slotKey(slot)] ?? null;
}

function otherSettings(slot: string): PushSetting[] {
	return Object.entries(readSettings())
		.filter(([key]) => key !== slotKey(slot))
		.map(([, value]) => value);
}

export async function closeMailNotifications(mailbox: string): Promise<void> {
	if (pushSupport() !== "web") {
		return;
	}

	const registration = await navigator.serviceWorker.getRegistration().catch(() => undefined);

	for (const notification of (await registration?.getNotifications().catch(() => [])) ?? []) {
		const data: unknown = notification.data;

		if (typeof data === "object" && data !== null && (data as { mailbox?: unknown }).mailbox === mailbox) {
			notification.close();
		}
	}
}

export function registerServiceWorker(): void {
	if (pushSupport() === "web") {
		void navigator.serviceWorker.register("sw.js").catch(() => undefined);
	}
}

function keyBytes(key: string): Uint8Array<ArrayBuffer> {
	const padded = key
		.replace(/-/gu, "+")
		.replace(/_/gu, "/")
		.padEnd(Math.ceil(key.length / 4) * 4, "=");
	return Uint8Array.from(atob(padded), (character) => character.charCodeAt(0));
}

function sameKey(current: ArrayBuffer | null, key: string): boolean {
	if (!current) {
		return false;
	}

	const wanted = keyBytes(key);
	const existing = new Uint8Array(current);
	return existing.length === wanted.length && existing.every((value, index) => value === wanted[index]);
}

function subscriptionTarget(subscription: PushSubscription): PushTarget {
	const json = subscription.toJSON();
	const p256dh = json.keys?.p256dh;
	const auth = json.keys?.auth;

	if (!json.endpoint || !p256dh || !auth) {
		throw new Error(t("The browser returned an incomplete push subscription."));
	}

	return { endpoint: json.endpoint, p256dh, auth };
}

async function webTarget(key: string, ask: boolean): Promise<PushTarget | null> {
	if (Notification.permission === "denied") {
		throw new Error(t("Notifications are blocked for this site in the browser settings."));
	}

	if (Notification.permission !== "granted") {
		if (!ask || (await Notification.requestPermission()) !== "granted") {
			if (ask) throw new Error(t("Notifications were not allowed."));
			return null;
		}
	}

	await navigator.serviceWorker.register("sw.js");
	const registration = await navigator.serviceWorker.ready;
	let subscription = await registration.pushManager.getSubscription();

	if (subscription && !sameKey(subscription.options.applicationServerKey, key)) {
		await subscription.unsubscribe();
		subscription = null;
	}

	subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) });
	return subscriptionTarget(subscription);
}

async function androidTarget(key: string, register: boolean): Promise<PushTarget | null> {
	const current = await androidPushStatus();
	const existing = current.endpoint && current.p256dh && current.auth ? { endpoint: current.endpoint, p256dh: current.p256dh, auth: current.auth } : null;

	if (!register || (existing && Object.values(readSettings()).some((item) => item.key === key && item.endpoint === existing.endpoint))) {
		return existing;
	}

	await registerAndroidPush(key);
	const deadline = Date.now() + ANDROID_WAIT_MS;

	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 500));
		const status = await androidPushStatus();

		if (status.error) {
			throw new Error(status.error);
		}

		if (status.endpoint && status.p256dh && status.auth) {
			return { endpoint: status.endpoint, p256dh: status.p256dh, auth: status.auth };
		}
	}

	throw new Error(t("The UnifiedPush app did not answer. Open it and check that it is connected."));
}

function target(support: PushSupport, key: string, ask: boolean): Promise<PushTarget | null> {
	return support === "android" ? androidTarget(key, ask) : webTarget(key, ask);
}

export async function enablePush(serverUrl: string, slot: string, preview: boolean): Promise<void> {
	const support = pushSupport();

	if (support !== "web" && support !== "android") {
		throw new Error(t("This app cannot receive push notifications."));
	}

	const key = await pushPublicKey(serverUrl);

	if (otherSettings(slot).some((item) => item.key !== key)) {
		throw new Error(t("Notifications are already on for a mailbox on another server. One device can get notifications from one RabbitMail server."));
	}

	const found = await target(support, key, true);

	if (!found) {
		throw new Error(t("Notifications were not allowed."));
	}

	await savePushSubscription(serverUrl, { ...found, platform: support, preview });
	writeSetting(slot, { preview, endpoint: found.endpoint, key });
}

async function releaseEndpoint(endpoint: string, slot: string): Promise<void> {
	if (otherSettings(slot).some((item) => item.endpoint === endpoint)) {
		return;
	}

	if (pushSupport() === "android") {
		await unregisterAndroidPush();
	} else if (pushSupport() === "web") {
		const registration = await navigator.serviceWorker.getRegistration().catch(() => undefined);
		const subscription = await registration?.pushManager.getSubscription().catch(() => null);

		if (subscription?.endpoint === endpoint) {
			await subscription.unsubscribe().catch(() => false);
		}
	}
}

export async function disablePush(serverUrl: string, slot: string): Promise<void> {
	const setting = pushSetting(slot);

	if (!setting) {
		return;
	}

	await removePushSubscription(serverUrl, setting.endpoint, slot).catch(() => undefined);
	writeSetting(slot, null);
	await releaseEndpoint(setting.endpoint, slot).catch(() => undefined);
}

export async function refreshPush(serverUrl: string, slot: string): Promise<void> {
	const setting = pushSetting(slot);
	const support = pushSupport();

	if (!setting || (support !== "web" && support !== "android")) {
		return;
	}

	const found = await target(support, setting.key, false).catch(() => null);

	if (!found) {
		await removePushSubscription(serverUrl, setting.endpoint, slot).catch(() => undefined);
		writeSetting(slot, null);
		return;
	}

	await savePushSubscription(serverUrl, { ...found, platform: support, preview: setting.preview });

	if (found.endpoint !== setting.endpoint) {
		writeSetting(slot, { ...setting, endpoint: found.endpoint });
	}
}

export async function setPushPreview(serverUrl: string, slot: string, preview: boolean): Promise<void> {
	const setting = pushSetting(slot);

	if (setting) {
		writeSetting(slot, { ...setting, preview });
		await refreshPush(serverUrl, slot);
	}
}

export async function testPush(serverUrl: string, slot: string): Promise<void> {
	const setting = pushSetting(slot);

	if (!setting) {
		throw new Error(t("Notifications are not turned on for this mailbox."));
	}

	await testPushSubscription(serverUrl, setting.endpoint);
}

export function desktopNotificationsEnabled(): boolean {
	return pushSupport() === "desktop" && storage()?.getItem(DESKTOP_KEY) !== "off";
}

export function setDesktopNotifications(enabled: boolean): void {
	storage()?.setItem(DESKTOP_KEY, enabled ? "on" : "off");
}

const lastUnread = new Map<string, number>();

export function noticeUnread(slot: string, mailbox: string, unread: number | null): void {
	if (unread === null) {
		return;
	}

	const previous = lastUnread.get(slot);
	lastUnread.set(slot, unread);

	if (previous === undefined || unread <= previous || !desktopNotificationsEnabled() || document.hasFocus()) {
		return;
	}

	const { title, body } = notificationText({ type: "mail", mailbox, count: unread - previous }, { t, plural });
	showDesktopNotification(title, body);
}
