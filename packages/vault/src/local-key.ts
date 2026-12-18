import type { UnlockedVault } from "./vault.ts";

export async function deriveLocalStorageKey(vault: UnlockedVault, purpose: string): Promise<CryptoKey> {
	const { mlKemSeed, x448SecretKey } = vault.privateIngestionKey;
	const material = new Uint8Array(mlKemSeed.length + x448SecretKey.length);
	material.set(mlKemSeed);
	material.set(x448SecretKey, mlKemSeed.length);

	try {
		const base = await crypto.subtle.importKey("raw", material, "HKDF", false, ["deriveKey"]);
		return await crypto.subtle.deriveKey(
			{
				name: "HKDF",
				hash: "SHA-512",
				salt: new TextEncoder().encode(`rabbitmail local storage ${vault.keyId}`),
				info: new TextEncoder().encode(purpose),
			},
			base,
			{ name: "AES-GCM", length: 256 },
			false,
			["encrypt", "decrypt"],
		);
	} finally {
		material.fill(0);
	}
}
