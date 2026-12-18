import { newPasskeySalt, type PasskeyEnrollment } from "@rabbitmail/vault";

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

function failure(error: unknown): Error {
	if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) {
		return new Error("The passkey request was cancelled or timed out");
	}

	if (error instanceof DOMException && error.name === "InvalidStateError") {
		return new Error("This passkey is already registered");
	}

	return error instanceof Error ? error : new Error("The passkey could not be used");
}

export function passkeysSupported(): boolean {
	return typeof window !== "undefined" && window.isSecureContext && typeof window.PublicKeyCredential === "function" && "credentials" in navigator;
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
		throw new Error("This passkey did not return the secret that unlocks the vault");
	}

	return { credentialId: encode(new Uint8Array(credential.rawId)), prfOutput: new Uint8Array(first) };
}

export async function createUnlockPasskey(email: string, label: string): Promise<PasskeyEnrollment> {
	const salt = newPasskeySalt();
	let credential: PublicKeyCredential | null;

	try {
		credential = (await navigator.credentials.create({
			publicKey: {
				rp: { name: "RabbitMail" },
				user: { id: random(16), name: email, displayName: email },
				challenge: random(32),
				pubKeyCredParams: [
					{ type: "public-key", alg: -8 },
					{ type: "public-key", alg: -7 },
					{ type: "public-key", alg: -257 },
				],
				authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
				timeout: 120_000,
				extensions: extensions({ prf: { eval: { first: decode(salt) } } }),
			},
		})) as PublicKeyCredential | null;
	} catch (error) {
		throw failure(error);
	}

	if (!credential) {
		throw new Error("No passkey was created");
	}

	const results = credential.getClientExtensionResults() as PrfResults;

	if (!results.prf?.enabled && !results.prf?.results?.first) {
		throw new Error("This passkey cannot unlock RabbitMail because it does not support the PRF extension. Try a different passkey provider.");
	}

	const credentialId = encode(new Uint8Array(credential.rawId));
	const first = results.prf.results?.first;
	const prfOutput = first ? new Uint8Array(first) : (await evaluatePasskey([{ credentialId, salt }])).prfOutput;
	return { label, credentialId, salt, prfOutput };
}
