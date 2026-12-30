import { describe, expect, test } from "bun:test";
import {
	PASSPHRASE_KEY_LENGTH,
	VaultAuthenticationError,
	derivePassphraseKey,
	isPassphraseEnvelope,
	openWithPassphraseKey,
	passphraseKdf,
	sealWithPassphraseKey,
} from "../src/index.ts";

const text = new TextEncoder().encode("the private keys");

describe("sealing with a passphrase", () => {
	test("opens with the same passphrase and nothing else", async () => {
		const kdf = passphraseKdf();
		const key = await derivePassphraseKey("correct horse battery", kdf);
		expect(key).toHaveLength(PASSPHRASE_KEY_LENGTH);
		const envelope = await sealWithPassphraseKey(text, key, kdf, "openpgp keys");
		expect(isPassphraseEnvelope(envelope)).toBe(true);
		expect(JSON.stringify(envelope)).not.toContain("private");

		const again = await derivePassphraseKey("correct horse battery", envelope.kdf);
		expect(new TextDecoder().decode(await openWithPassphraseKey(envelope, again, "openpgp keys"))).toBe("the private keys");

		const wrong = await derivePassphraseKey("correct horse batterz", envelope.kdf);
		await expect(openWithPassphraseKey(envelope, wrong, "openpgp keys")).rejects.toThrow(VaultAuthenticationError);
		await expect(openWithPassphraseKey(envelope, again, "something else")).rejects.toThrow(VaultAuthenticationError);
		await expect(openWithPassphraseKey(envelope, again.subarray(0, 16), "openpgp keys")).rejects.toThrow(VaultAuthenticationError);
	});

	test("uses a new salt every time and notices a changed envelope", async () => {
		const first = passphraseKdf();
		const second = passphraseKdf();
		expect(first.salt).not.toBe(second.salt);
		expect(await derivePassphraseKey("correct horse battery", first)).not.toEqual(await derivePassphraseKey("correct horse battery", second));

		const key = await derivePassphraseKey("correct horse battery", first);
		const envelope = await sealWithPassphraseKey(text, key, first, "openpgp keys");
		const flipped = envelope.payload.ciphertext.replace(/^./u, (letter) => (letter === "A" ? "B" : "A"));
		await expect(openWithPassphraseKey({ ...envelope, payload: { ...envelope.payload, ciphertext: flipped } }, key, "openpgp keys")).rejects.toThrow(
			VaultAuthenticationError,
		);
		await expect(openWithPassphraseKey({ ...envelope, kdf: second }, key, "openpgp keys")).rejects.toThrow(VaultAuthenticationError);
	});

	test("refuses key derivation settings that are weak or would exhaust the device", async () => {
		const kdf = passphraseKdf();
		const refused = [
			{ ...kdf, algorithm: "pbkdf2" },
			{ ...kdf, iterations: 0 },
			{ ...kdf, iterations: 1000 },
			{ ...kdf, memoryExponent: 8 },
			{ ...kdf, memoryExponent: 30 },
			{ ...kdf, parallelism: 64 },
			{ ...kdf, outputLength: 16 },
			{ ...kdf, salt: "short" },
			{ ...kdf, salt: "has spaces in the salt" },
		];

		for (const settings of refused) {
			await expect(derivePassphraseKey("correct horse battery", settings as typeof kdf)).rejects.toThrow();
			expect(isPassphraseEnvelope({ version: 1, kdf: settings, payload: { algorithm: "AES-256-GCM", nonce: "AAAAAAAAAAAAAAAA", ciphertext: "AAAA" } })).toBe(
				false,
			);
		}

		expect(isPassphraseEnvelope(null)).toBe(false);
		expect(isPassphraseEnvelope({ version: 2, kdf, payload: {} })).toBe(false);
	});
});
