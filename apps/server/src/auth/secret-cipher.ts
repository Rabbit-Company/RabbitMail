const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 1;

function additionalData(context: string): ArrayBuffer {
	return new TextEncoder().encode(`rabbitmail:secret:v1:${context}`).buffer;
}

export class SecretCipher {
	readonly #key: Promise<CryptoKey>;

	constructor(key: Uint8Array) {
		if (key.length !== KEY_BYTES) {
			throw new TypeError("Secret encryption key must be 32 bytes");
		}

		this.#key = crypto.subtle.importKey("raw", Uint8Array.from(key), { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
	}

	async encrypt(context: string, plaintext: Uint8Array): Promise<Uint8Array> {
		const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
		const ciphertext = new Uint8Array(
			await crypto.subtle.encrypt(
				{
					name: "AES-GCM",
					iv: nonce,
					additionalData: additionalData(context),
					tagLength: TAG_BYTES * 8,
				},
				await this.#key,
				Uint8Array.from(plaintext),
			),
		);
		const envelope = new Uint8Array(1 + NONCE_BYTES + ciphertext.length);
		envelope[0] = VERSION;
		envelope.set(nonce, 1);
		envelope.set(ciphertext, 1 + NONCE_BYTES);
		return envelope;
	}

	async decrypt(context: string, envelope: Uint8Array): Promise<Uint8Array> {
		if (envelope.length < 1 + NONCE_BYTES + TAG_BYTES || envelope[0] !== VERSION) {
			throw new TypeError("Encrypted secret envelope is invalid");
		}

		return new Uint8Array(
			await crypto.subtle.decrypt(
				{
					name: "AES-GCM",
					iv: Uint8Array.from(envelope.subarray(1, 1 + NONCE_BYTES)),
					additionalData: additionalData(context),
					tagLength: TAG_BYTES * 8,
				},
				await this.#key,
				Uint8Array.from(envelope.subarray(1 + NONCE_BYTES)),
			),
		);
	}
}
