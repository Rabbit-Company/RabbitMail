import { invoke } from "@tauri-apps/api/core";

export const nativeApp = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export const nativeAndroid = nativeApp && /Android/iu.test(navigator.userAgent);

const SESSION_MODE_HEADER = "RabbitMail-Session";
const SESSION_SLOT_HEADER = "RabbitMail-Slot";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/u;
export const SLOT_PATTERN = /^[a-z0-9]{8,32}$/u;

let activeSlot = "";
const sessions = new Map<string, string>();

function origin(serverUrl: string): string | null {
	try {
		const url = new URL(serverUrl);
		return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
	} catch {
		return null;
	}
}

function validSlot(slot: string): string {
	return SLOT_PATTERN.test(slot) ? slot : "";
}

function sessionKey(server: string, slot: string): string {
	return `${server}#${slot}`;
}

function slotArgument(slot: string): { slot?: string } {
	return slot ? { slot } : {};
}

export function setSessionSlot(slot: string): void {
	activeSlot = validSlot(slot);
}

export function sessionSlot(): string {
	return activeSlot;
}

export async function loadNativeSession(serverUrl: string, slot = activeSlot): Promise<void> {
	const server = origin(serverUrl);
	slot = validSlot(slot);

	if (!nativeApp || !server || sessions.has(sessionKey(server, slot))) {
		return;
	}

	const token = await invoke<string | null>("session_token", { server, ...slotArgument(slot) }).catch(() => null);

	if (token && TOKEN_PATTERN.test(token)) {
		sessions.set(sessionKey(server, slot), token);
	}
}

export function sessionHeaders(serverUrl: string, slot = activeSlot): Record<string, string> {
	slot = validSlot(slot);
	const slotHeader: Record<string, string> = slot ? { [SESSION_SLOT_HEADER]: slot } : {};

	if (!nativeApp) {
		return slotHeader;
	}

	const server = origin(serverUrl);
	const token = server ? sessions.get(sessionKey(server, slot)) : undefined;
	return token ? { ...slotHeader, [SESSION_MODE_HEADER]: "token", Authorization: `Bearer ${token}` } : { ...slotHeader, [SESSION_MODE_HEADER]: "token" };
}

export async function rememberSessionToken(serverUrl: string, token: unknown, slot = activeSlot): Promise<void> {
	const server = origin(serverUrl);
	slot = validSlot(slot);

	if (!nativeApp || !server || typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
		return;
	}

	sessions.set(sessionKey(server, slot), token);
	await invoke("set_session_token", { server, ...slotArgument(slot), token }).catch(() => undefined);
}

export async function forgetSessionToken(serverUrl: string, slot = activeSlot): Promise<void> {
	const server = origin(serverUrl);
	slot = validSlot(slot);

	if (!nativeApp || !server) {
		return;
	}

	sessions.delete(sessionKey(server, slot));
	await invoke("clear_session_token", { server, ...slotArgument(slot) }).catch(() => undefined);
}

const UNLOCK_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export async function openPgpUnlockKey(serverUrl: string, slot = activeSlot): Promise<string | null> {
	const server = origin(serverUrl);
	slot = validSlot(slot);

	if (!nativeApp || !server) {
		return null;
	}

	const key = await invoke<string | null>("openpgp_unlock_key", { server, ...slotArgument(slot) }).catch(() => null);
	return key && UNLOCK_KEY_PATTERN.test(key) ? key : null;
}

export async function rememberOpenPgpUnlockKey(serverUrl: string, key: string, slot = activeSlot): Promise<boolean> {
	const server = origin(serverUrl);
	slot = validSlot(slot);

	if (!nativeApp || !server || !UNLOCK_KEY_PATTERN.test(key)) {
		return false;
	}

	return invoke("set_openpgp_unlock_key", { server, ...slotArgument(slot), key }).then(
		() => true,
		() => false,
	);
}

export async function forgetOpenPgpUnlockKey(serverUrl: string, slot = activeSlot): Promise<void> {
	const server = origin(serverUrl);
	slot = validSlot(slot);

	if (!nativeApp || !server) {
		return;
	}

	await invoke("clear_openpgp_unlock_key", { server, ...slotArgument(slot) }).catch(() => undefined);
}

export async function offlineDeviceKey(serverUrl: string, slot = activeSlot): Promise<string | null> {
	const server = origin(serverUrl);
	slot = validSlot(slot);

	if (!nativeApp || !server) {
		return null;
	}

	const key = await invoke<string | null>("offline_key", { server, ...slotArgument(slot) }).catch(() => null);
	return key && UNLOCK_KEY_PATTERN.test(key) ? key : null;
}

export async function rememberOfflineDeviceKey(serverUrl: string, key: string, slot = activeSlot): Promise<boolean> {
	const server = origin(serverUrl);
	slot = validSlot(slot);

	if (!nativeApp || !server || !UNLOCK_KEY_PATTERN.test(key)) {
		return false;
	}

	return invoke("set_offline_key", { server, ...slotArgument(slot), key }).then(
		() => true,
		() => false,
	);
}

export async function forgetOfflineDeviceKey(serverUrl: string, slot = activeSlot): Promise<void> {
	const server = origin(serverUrl);
	slot = validSlot(slot);

	if (!nativeApp || !server) {
		return;
	}

	await invoke("clear_offline_key", { server, ...slotArgument(slot) }).catch(() => undefined);
}

export function openExternal(url: string): void {
	void invoke("open_url", { url }).catch(() => undefined);
}

export function setAndroidBars(dark: boolean, color: string): void {
	if (nativeAndroid && /^#[0-9a-f]{6}$/iu.test(color)) {
		void invoke("android_bars", { dark, color }).catch(() => undefined);
	}
}

export function moveAndroidToBack(): void {
	if (nativeAndroid) void invoke("android_move_to_back").catch(() => undefined);
}

export async function saveAndroidFile(name: string, mimeType: string, bytes: Uint8Array): Promise<boolean> {
	if (!nativeAndroid) return false;
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 8192) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
	}
	return invoke<boolean>("android_save_file", { name, mimeType, base64: btoa(binary) });
}

export interface AndroidPushStatus {
	endpoint: string | null;
	p256dh: string | null;
	auth: string | null;
	error: string | null;
}

export function registerAndroidPush(vapid: string): Promise<void> {
	return invoke("android_push_register", { vapid });
}

export function androidPushStatus(): Promise<AndroidPushStatus> {
	return invoke<AndroidPushStatus>("android_push_status");
}

export async function unregisterAndroidPush(): Promise<void> {
	if (nativeAndroid) await invoke("android_push_unregister").catch(() => undefined);
}

export async function setAndroidBadge(counts: Record<string, number>, seen: string | null, clearAll: boolean): Promise<void> {
	if (nativeAndroid) await invoke("android_badge", { counts, seen, clearAll }).catch(() => undefined);
}

export async function androidOpenedMailbox(): Promise<string | null> {
	return nativeAndroid ? invoke<string | null>("android_opened_mailbox").catch(() => null) : null;
}

export interface BackgroundSettings {
	tray: boolean;
	closeToTray: boolean;
	startAtLogin: boolean;
}

export async function backgroundSettings(): Promise<BackgroundSettings | null> {
	return nativeApp && !nativeAndroid ? invoke<BackgroundSettings>("background_settings").catch(() => null) : null;
}

export async function setCloseToTray(enabled: boolean): Promise<void> {
	if (nativeApp && !nativeAndroid) await invoke("set_close_to_tray", { enabled }).catch(() => undefined);
}

export async function setStartAtLogin(enabled: boolean): Promise<void> {
	if (nativeApp && !nativeAndroid) await invoke("set_start_at_login", { enabled });
}

export function showDesktopNotification(title: string, body: string): void {
	if (nativeApp && !nativeAndroid) void invoke("show_notification", { title, body }).catch(() => undefined);
}

export async function beginNativeTurnstileNavigation(page: string): Promise<void> {
	if (nativeApp) {
		await invoke("begin_turnstile_navigation", { page });
	}
}

export async function endNativeTurnstileNavigation(): Promise<void> {
	if (nativeApp) {
		await invoke("end_turnstile_navigation").catch(() => undefined);
	}
}

function externalLink(event: MouseEvent): string | null {
	if (event.defaultPrevented || event.button > 1) {
		return null;
	}

	const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null | undefined;

	if (!anchor || anchor.closest("[contenteditable='true']")) {
		return null;
	}

	const href = anchor.getAttribute("href") ?? "";

	if (href.startsWith("#")) {
		return null;
	}

	try {
		const url = new URL(href, anchor.baseURI);
		return url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:" ? url.href : null;
	} catch {
		return null;
	}
}

export function routeExternalLinks(target: Document | null | undefined): void {
	if (!nativeApp || !target) {
		return;
	}

	const handle = (event: MouseEvent) => {
		const url = externalLink(event);

		if (url) {
			event.preventDefault();
			openExternal(url);
		}
	};

	target.addEventListener("click", handle);
	target.addEventListener("auxclick", handle);
}
