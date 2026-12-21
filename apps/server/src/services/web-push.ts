import { resolveAllowedMailHost } from "@rabbitmail/smtp";

const encoder = new TextEncoder();
const RECORD_SIZE = 4096;
const MAX_PAYLOAD_BYTES = 3000;
const SEND_TIMEOUT_MS = 10_000;
const VAPID_LIFETIME_SECONDS = 12 * 60 * 60;
export const MAX_ENDPOINT_LENGTH = 1024;

export interface PushTarget {
	endpoint: string;
	p256dh: string;
	auth: string;
}

export interface VapidKeys {
	publicKey: string;
	privateKey: CryptoKey;
}

export interface PushOptions {
	ttlSeconds?: number;
	topic?: string;
	urgency?: "very-low" | "low" | "normal" | "high";
}

export type PushOutcome = "sent" | "gone" | "failed";

export interface PushSender {
	send(target: PushTarget, payload: unknown, options?: PushOptions): Promise<PushOutcome>;
}

interface Ephemeral {
	privateKey: CryptoKey;
	publicKey: Uint8Array;
	salt: Uint8Array;
}

type Bytes = Uint8Array<ArrayBuffer>;

function bytes(value: string): Bytes {
	return Uint8Array.from(Buffer.from(value, "base64url"));
}

function base64url(value: ArrayBuffer | Uint8Array): string {
	return Buffer.from(value instanceof Uint8Array ? value : new Uint8Array(value)).toString("base64url");
}

function concat(...parts: Uint8Array[]): Bytes {
	const output = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
	let offset = 0;

	for (const part of parts) {
		output.set(part, offset);
		offset += part.byteLength;
	}

	return output;
}

async function hkdf(salt: Uint8Array, secret: Uint8Array, info: Uint8Array, length: number): Promise<Bytes> {
	const key = await crypto.subtle.importKey("raw", Uint8Array.from(secret), "HKDF", false, ["deriveBits"]);
	return new Uint8Array(
		await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: Uint8Array.from(salt), info: Uint8Array.from(info) }, key, length * 8),
	);
}

export function validPushKey(p256dh: string, auth: string): boolean {
	return /^[A-Za-z0-9_-]{87}$/u.test(p256dh) && bytes(p256dh)[0] === 4 && /^[A-Za-z0-9_-]{22}$/u.test(auth);
}

export function validPushEndpoint(endpoint: string): boolean {
	if (endpoint.length > MAX_ENDPOINT_LENGTH) {
		return false;
	}

	try {
		const url = new URL(endpoint);
		return url.protocol === "https:" && url.username === "" && url.password === "" && url.hostname !== "" && url.hash === "";
	} catch {
		return false;
	}
}

async function newEphemeral(): Promise<Ephemeral> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
	return {
		privateKey: pair.privateKey,
		publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
		salt: crypto.getRandomValues(new Uint8Array(16)),
	};
}

export async function encryptPushPayload(plaintext: Uint8Array, p256dh: string, auth: string, ephemeral?: Ephemeral): Promise<Bytes> {
	if (!validPushKey(p256dh, auth)) {
		throw new TypeError("Push subscription keys are invalid");
	}

	const local = ephemeral ?? (await newEphemeral());
	const receiverPublic = bytes(p256dh);
	const receiverKey = await crypto.subtle.importKey("raw", receiverPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
	const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: receiverKey }, local.privateKey, 256));
	const keyInfo = concat(encoder.encode("WebPush: info\0"), receiverPublic, local.publicKey);
	const inputKey = await hkdf(bytes(auth), shared, keyInfo, 32);
	const contentKey = await hkdf(local.salt, inputKey, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
	const nonce = await hkdf(local.salt, inputKey, encoder.encode("Content-Encoding: nonce\0"), 12);
	const aes = await crypto.subtle.importKey("raw", contentKey, "AES-GCM", false, ["encrypt"]);
	const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(plaintext, Uint8Array.of(2))));
	const header = new Uint8Array(16 + 4 + 1 + local.publicKey.byteLength);
	header.set(local.salt, 0);
	new DataView(header.buffer).setUint32(16, RECORD_SIZE);
	header[20] = local.publicKey.byteLength;
	header.set(local.publicKey, 21);
	shared.fill(0);
	inputKey.fill(0);
	contentKey.fill(0);
	return concat(header, ciphertext);
}

export async function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now = new Date()): Promise<string> {
	const header = base64url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
	const claims = base64url(
		encoder.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now.valueOf() / 1000) + VAPID_LIFETIME_SECONDS, sub: subject })),
	);
	const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, encoder.encode(`${header}.${claims}`));
	return `vapid t=${header}.${claims}.${base64url(signature)}, k=${keys.publicKey}`;
}

export async function generateVapidKeys(): Promise<{ publicKey: string; privateKey: Uint8Array }> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
	return {
		publicKey: base64url(await crypto.subtle.exportKey("raw", pair.publicKey)),
		privateKey: new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
	};
}

export function importVapidPrivateKey(pkcs8: Uint8Array): Promise<CryptoKey> {
	return crypto.subtle.importKey("pkcs8", Uint8Array.from(pkcs8), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

export interface WebPushSenderOptions {
	keys: () => Promise<VapidKeys>;
	subject: string;
	allowPrivateHosts: boolean;
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export class WebPushSender implements PushSender {
	readonly #options: WebPushSenderOptions;

	constructor(options: WebPushSenderOptions) {
		this.#options = options;
	}

	async send(target: PushTarget, payload: unknown, options: PushOptions = {}): Promise<PushOutcome> {
		if (!validPushEndpoint(target.endpoint)) {
			return "gone";
		}

		const plaintext = encoder.encode(JSON.stringify(payload));

		if (plaintext.byteLength > MAX_PAYLOAD_BYTES) {
			throw new RangeError("Push payload is too large");
		}

		try {
			await resolveAllowedMailHost(new URL(target.endpoint).hostname, this.#options.allowPrivateHosts);
		} catch {
			return "failed";
		}

		const keys = await this.#options.keys();
		const body = await encryptPushPayload(plaintext, target.p256dh, target.auth);
		const headers: Record<string, string> = {
			Authorization: await vapidAuthorization(target.endpoint, keys, this.#options.subject),
			"Content-Encoding": "aes128gcm",
			"Content-Type": "application/octet-stream",
			TTL: String(options.ttlSeconds ?? 24 * 60 * 60),
			Urgency: options.urgency ?? "normal",
		};

		if (options.topic) {
			headers.Topic = options.topic;
		}

		try {
			const response = await (this.#options.fetch ?? fetch)(target.endpoint, {
				method: "POST",
				headers,
				body,
				redirect: "manual",
				signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
			});
			await response.body?.cancel().catch(() => undefined);

			if (response.status === 404 || response.status === 410) {
				return "gone";
			}

			return response.status >= 200 && response.status < 300 ? "sent" : "failed";
		} catch {
			return "failed";
		}
	}
}
