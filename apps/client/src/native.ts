import { invoke } from "@tauri-apps/api/core";

export const nativeApp = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export const nativeAndroid = nativeApp && /Android/iu.test(navigator.userAgent);

const SESSION_MODE_HEADER = "RabbitMail-Session";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/u;

let session: { server: string; token: string } | null = null;

function origin(serverUrl: string): string | null {
	try {
		const url = new URL(serverUrl);
		return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
	} catch {
		return null;
	}
}

export async function loadNativeSession(serverUrl: string): Promise<void> {
	const server = origin(serverUrl);

	if (!nativeApp || !server || session?.server === server) {
		return;
	}

	session = null;
	const token = await invoke<string | null>("session_token", { server }).catch(() => null);

	if (token && TOKEN_PATTERN.test(token)) {
		session = { server, token };
	}
}

export function sessionHeaders(serverUrl: string): Record<string, string> {
	if (!nativeApp) {
		return {};
	}

	const server = origin(serverUrl);
	return session && server === session.server
		? { [SESSION_MODE_HEADER]: "token", Authorization: `Bearer ${session.token}` }
		: { [SESSION_MODE_HEADER]: "token" };
}

export async function rememberSessionToken(serverUrl: string, token: unknown): Promise<void> {
	const server = origin(serverUrl);

	if (!nativeApp || !server || typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
		return;
	}

	session = { server, token };
	await invoke("set_session_token", { server, token }).catch(() => undefined);
}

export async function forgetSessionToken(serverUrl: string): Promise<void> {
	const server = origin(serverUrl);

	if (!nativeApp || !server) {
		return;
	}

	if (session?.server === server) {
		session = null;
	}

	await invoke("clear_session_token", { server }).catch(() => undefined);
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
