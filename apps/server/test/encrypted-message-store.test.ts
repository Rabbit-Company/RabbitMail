import { describe, expect, test } from "bun:test";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createVault, decryptVaultObject, unlockVault } from "@rabbitmail/vault";
import { EncryptedMessageStore } from "../src/services/encrypted-message-store.ts";

describe("encrypted message storage", () => {
	test("stores ciphertext that only an unlocked client can read", async () => {
		const blobs = new MemoryBlobStore();
		const messages = new EncryptedMessageStore(blobs);
		const vault = await createVault("client-only master password");
		const descriptor = {
			accountId: "primary@example.com",
			objectId: "message-1",
			purpose: "message" as const,
		};
		const plaintext = new TextEncoder().encode("From: alice@example.com\r\n\r\nSecret text");

		await messages.put("owner-1", vault.registration, descriptor, plaintext);
		const stored = await messages.get("owner-1", descriptor);
		const unlocked = await unlockVault(vault.registration, "client-only master password");
		const decrypted = await decryptVaultObject(unlocked, stored);

		expect(new TextDecoder().decode(decrypted)).toContain("Secret text");
		expect(JSON.stringify(stored)).not.toContain("Secret text");
	});

	test("separates identical descriptors belonging to different users", async () => {
		const blobs = new MemoryBlobStore();
		const messages = new EncryptedMessageStore(blobs);
		const firstVault = await createVault("first master password");
		const secondVault = await createVault("second master password");
		const descriptor = {
			accountId: "shared@example.com",
			objectId: "same-message-id",
			purpose: "message" as const,
		};

		await messages.put("owner-1", firstVault.registration, descriptor, new TextEncoder().encode("first owner's message"));
		await messages.put("owner-2", secondVault.registration, descriptor, new TextEncoder().encode("second owner's message"));
		const first = await messages.get("owner-1", descriptor);
		const second = await messages.get("owner-2", descriptor);
		const firstUnlocked = await unlockVault(firstVault.registration, "first master password");
		const secondUnlocked = await unlockVault(secondVault.registration, "second master password");

		expect(new TextDecoder().decode(await decryptVaultObject(firstUnlocked, first))).toBe("first owner's message");
		expect(new TextDecoder().decode(await decryptVaultObject(secondUnlocked, second))).toBe("second owner's message");
	});
});
