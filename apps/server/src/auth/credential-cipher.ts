import { chmod, mkdir, open, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { MailAccountCredentials } from "../mail/types.ts";
import { parseMailAccountCredentials } from "../mail/types.ts";

interface CredentialEnvelope {
	version: 1;
	algorithm: "AES-256-GCM";
	nonce: string;
	ciphertext: string;
}

const KEY_BYTES = 32;
const NONCE_BYTES = 12;

function decodeBase64Url(value: string, path: string): Uint8Array<ArrayBuffer> {
	if (!/^[a-zA-Z0-9_-]+$/u.test(value)) {
		throw new TypeError(`${path} must use unpadded Base64URL`);
	}

	const decoded = Uint8Array.from(Buffer.from(value, "base64url"));

	if (Buffer.from(decoded).toString("base64url") !== value) {
		throw new TypeError(`${path} must use canonical unpadded Base64URL`);
	}

	return decoded;
}

export function decodeKey(value: string): Uint8Array {
	const key = decodeBase64Url(value, "Credential key");

	if (key.length !== KEY_BYTES) {
		throw new TypeError("Credential key must decode to 32 bytes");
	}

	return key;
}

function parseEnvelope(value: string): CredentialEnvelope {
	const parsed = JSON.parse(value) as unknown;

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length !== 4) {
		throw new TypeError("Encrypted credential envelope is invalid");
	}

	const source = parsed as Record<string, unknown>;

	if (source.version !== 1 || source.algorithm !== "AES-256-GCM" || typeof source.nonce !== "string" || typeof source.ciphertext !== "string") {
		throw new TypeError("Encrypted credential envelope is invalid");
	}

	return {
		version: 1,
		algorithm: "AES-256-GCM",
		nonce: source.nonce,
		ciphertext: source.ciphertext,
	};
}

function additionalData(ownerId: string, mailAccountId: string): ArrayBuffer {
	return new TextEncoder().encode(`rabbitmail:credentials:v1:${ownerId}:${mailAccountId}`).buffer;
}

export async function loadOrCreateCredentialKey(configuredKey: string | undefined, keyPath: string): Promise<Uint8Array> {
	if (configuredKey) {
		return decodeKey(configuredKey);
	}

	const file = Bun.file(keyPath);

	if (await file.exists()) {
		if (((await stat(keyPath)).mode & 0o077) !== 0) {
			await chmod(keyPath, 0o600).catch(() => undefined);
		}

		return decodeKey((await file.text()).trim());
	}

	const key = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
	await writeCredentialKey(keyPath, key);
	return key;
}

export async function writeCredentialKey(keyPath: string, key: Uint8Array): Promise<void> {
	await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
	const handle = await open(keyPath, "wx", 0o600);

	try {
		await handle.writeFile(Buffer.from(key).toString("base64url"));
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export class CredentialCipher {
	readonly #key: Promise<CryptoKey>;

	constructor(key: Uint8Array) {
		if (key.length !== KEY_BYTES) {
			throw new TypeError("Credential encryption key must be 32 bytes");
		}

		this.#key = crypto.subtle.importKey("raw", Uint8Array.from(key), { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
	}

	async encrypt(ownerId: string, mailAccountId: string, credentials: MailAccountCredentials): Promise<string> {
		const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
		const plaintext = new TextEncoder().encode(JSON.stringify(credentials));

		try {
			const ciphertext = await crypto.subtle.encrypt(
				{
					name: "AES-GCM",
					iv: nonce,
					additionalData: additionalData(ownerId, mailAccountId),
					tagLength: 128,
				},
				await this.#key,
				plaintext,
			);

			return JSON.stringify({
				version: 1,
				algorithm: "AES-256-GCM",
				nonce: Buffer.from(nonce).toString("base64url"),
				ciphertext: Buffer.from(ciphertext).toString("base64url"),
			} satisfies CredentialEnvelope);
		} finally {
			plaintext.fill(0);
		}
	}

	async decrypt(ownerId: string, mailAccountId: string, value: string): Promise<MailAccountCredentials> {
		const envelope = parseEnvelope(value);
		const nonce = decodeBase64Url(envelope.nonce, "Credential nonce");
		const ciphertext = decodeBase64Url(envelope.ciphertext, "Credential ciphertext");

		if (nonce.length !== NONCE_BYTES || ciphertext.length < 17) {
			throw new TypeError("Encrypted credential envelope is invalid");
		}

		const plaintext = new Uint8Array(
			await crypto.subtle.decrypt(
				{
					name: "AES-GCM",
					iv: nonce,
					additionalData: additionalData(ownerId, mailAccountId),
					tagLength: 128,
				},
				await this.#key,
				ciphertext,
			),
		);

		try {
			return parseMailAccountCredentials(JSON.parse(new TextDecoder().decode(plaintext)));
		} finally {
			plaintext.fill(0);
		}
	}
}
