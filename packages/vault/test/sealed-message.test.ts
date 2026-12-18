import { describe, expect, test } from "bun:test";
import { VaultIntegrityError, generateSealingKeyPair, openSealedMessage, sealMessage } from "../src/index.ts";

describe("sealed messages", () => {
	test("only the private key opens a message, and only for its context", async () => {
		const pair = await generateSealingKeyPair();
		const other = await generateSealingKeyPair();
		const plaintext = new TextEncoder().encode("Subject: Held\r\n\r\nWaiting at the edge\r\n");
		const sealed = await sealMessage(pair.publicKey, plaintext, "queue:1");

		expect(new TextDecoder().decode(sealed)).not.toContain("Waiting at the edge");
		expect(await openSealedMessage(pair.privateKey, sealed, "queue:1")).toEqual(plaintext);
		await expect(openSealedMessage(pair.privateKey, sealed, "queue:2")).rejects.toThrow(VaultIntegrityError);
		await expect(openSealedMessage(other.privateKey, sealed, "queue:1")).rejects.toThrow(VaultIntegrityError);

		const tampered = Uint8Array.from(sealed);
		tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
		await expect(openSealedMessage(pair.privateKey, tampered, "queue:1")).rejects.toThrow(VaultIntegrityError);
		await expect(openSealedMessage(pair.privateKey, sealed.subarray(0, 10), "queue:1")).rejects.toThrow(VaultIntegrityError);
	});
});
