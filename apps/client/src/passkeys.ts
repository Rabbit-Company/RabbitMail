import { t } from "./i18n.ts";
import type { AuthenticationResponseJSON, CreationOptionsJSON, RegistrationResponseJSON, RequestOptionsJSON } from "@rabbit-company/webauthn";
import { authenticateWithExtensions, registerWithExtensions } from "@rabbit-company/webauthn/browser";
import { nativeApp } from "./native.ts";

interface PrfResults {
	prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } };
}

export interface StoredPasskey {
	credentialId: string;
	salt: string;
}

function encode(bytes: Uint8Array): string {
	let binary = "";

	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}

	return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function decode(value: string): Uint8Array<ArrayBuffer> {
	const binary = atob(
		value
			.replace(/-/gu, "+")
			.replace(/_/gu, "/")
			.padEnd(Math.ceil(value.length / 4) * 4, "="),
	);
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function random(length: number): Uint8Array<ArrayBuffer> {
	return crypto.getRandomValues(new Uint8Array(length));
}

function extensions(value: Record<string, unknown>): AuthenticationExtensionsClientInputs {
	return value as AuthenticationExtensionsClientInputs;
}

function prfInput(salt: string): AuthenticationExtensionsClientInputs {
	return extensions({ prf: { eval: { first: decode(salt) } } });
}

function failure(error: unknown): Error {
	if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) {
		return new Error(t("The passkey request was cancelled or timed out"));
	}

	if (error instanceof DOMException && error.name === "InvalidStateError") {
		return new Error(t("This passkey is already registered"));
	}

	return error instanceof Error ? error : new Error(t("The passkey could not be used"));
}

export function passkeysSupported(): boolean {
	return typeof window !== "undefined" && window.isSecureContext && typeof window.PublicKeyCredential === "function" && "credentials" in navigator;
}

export function passkeySignInSupported(): boolean {
	return passkeysSupported() && !nativeApp;
}

let signInSaltValue: Promise<string> | undefined;

export function passkeySignInSalt(): Promise<string> {
	signInSaltValue ??= crypto.subtle
		.digest("SHA-256", new TextEncoder().encode("rabbitmail/passkey/sign-in/v1"))
		.then((digest) => encode(new Uint8Array(digest)));
	return signInSaltValue;
}

export interface CreatedSignInPasskey {
	response: RegistrationResponseJSON;
	salt: string;
	prfOutput: Uint8Array | null;
	prfEnabled: boolean;
}

export async function createSignInPasskey(options: CreationOptionsJSON): Promise<CreatedSignInPasskey> {
	const salt = await passkeySignInSalt();
	let created: Awaited<ReturnType<typeof registerWithExtensions>>;

	try {
		created = await registerWithExtensions(options, prfInput(salt));
	} catch (error) {
		throw failure(error);
	}

	const results = created.extensions as PrfResults;
	const first = results.prf?.results?.first;
	return {
		response: created.response,
		salt,
		prfOutput: first ? new Uint8Array(first) : null,
		prfEnabled: Boolean(results.prf?.enabled || first),
	};
}

export async function useSignInPasskey(options: RequestOptionsJSON): Promise<{ response: AuthenticationResponseJSON; prfOutput: Uint8Array | null }> {
	const salt = await passkeySignInSalt();
	let used: Awaited<ReturnType<typeof authenticateWithExtensions>>;

	try {
		used = await authenticateWithExtensions(options, prfInput(salt));
	} catch (error) {
		throw failure(error);
	}

	const first = (used.extensions as PrfResults).prf?.results?.first;
	return { response: used.response, prfOutput: first ? new Uint8Array(first) : null };
}

export async function evaluatePasskey(passkeys: StoredPasskey[]): Promise<{ credentialId: string; prfOutput: Uint8Array }> {
	let credential: PublicKeyCredential | null;

	try {
		credential = (await navigator.credentials.get({
			publicKey: {
				challenge: random(32),
				allowCredentials: passkeys.map((passkey) => ({ type: "public-key" as const, id: decode(passkey.credentialId) })),
				userVerification: "required",
				timeout: 120_000,
				extensions: extensions({
					prf: { evalByCredential: Object.fromEntries(passkeys.map((passkey) => [passkey.credentialId, { first: decode(passkey.salt) }])) },
				}),
			},
		})) as PublicKeyCredential | null;
	} catch (error) {
		throw failure(error);
	}

	const first = (credential?.getClientExtensionResults() as PrfResults | undefined)?.prf?.results?.first;

	if (!credential || !first) {
		throw new Error(t("This passkey did not return the secret that unlocks the vault"));
	}

	return { credentialId: encode(new Uint8Array(credential.rawId)), prfOutput: new Uint8Array(first) };
}
