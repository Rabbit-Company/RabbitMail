import { t } from "./i18n.ts";
const PENDING_KEY = "rabbitmail.sso";
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;

export interface SsoReturn {
	handoff: string | null;
	error: string | null;
	linked: string | null;
}

function base64url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/gu, "-")
		.replace(/\//gu, "_")
		.replace(/=+$/u, "");
}

export async function beginSso(serverUrl: string, slot: string): Promise<string> {
	const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
	sessionStorage.setItem(PENDING_KEY, JSON.stringify({ verifier, serverUrl, slot }));
	return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export function takeSsoVerifier(): { verifier: string; serverUrl: string; slot: string } | null {
	const stored = sessionStorage.getItem(PENDING_KEY);
	sessionStorage.removeItem(PENDING_KEY);

	try {
		const value = JSON.parse(stored ?? "null") as Record<string, unknown> | null;

		if (value && typeof value.verifier === "string" && TOKEN.test(value.verifier) && typeof value.serverUrl === "string" && typeof value.slot === "string") {
			return { verifier: value.verifier, serverUrl: value.serverUrl, slot: value.slot };
		}
	} catch {
		return null;
	}

	return null;
}

export function ssoReturnUrl(): string {
	return `${location.origin}${location.pathname}`;
}

export function readSsoReturn(): SsoReturn | null {
	const params = new URLSearchParams(location.hash.slice(1));
	const handoff = params.get("sso");
	const error = params.get("sso-error");
	const linked = params.get("sso-linked");

	if (handoff === null && error === null && linked === null) {
		return null;
	}

	history.replaceState(history.state, "", `${location.pathname}${location.search}`);
	return {
		handoff: handoff !== null && TOKEN.test(handoff) ? handoff : null,
		error: error?.slice(0, 300) ?? (handoff !== null && !TOKEN.test(handoff) ? t("The sign-in could not be completed") : null),
		linked: linked?.slice(0, 64) ?? null,
	};
}
