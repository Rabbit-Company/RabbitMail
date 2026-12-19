import { describe, expect, test } from "bun:test";
import {
	decrypt,
	encrypt,
	encryptedFor,
	exportPrivateKey,
	exportPublicKey,
	generateKey,
	readKey,
	readKeys,
	signDetached,
	summarize,
	unlockKey,
	verifyDetached,
	wkdHash,
} from "../src/index.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

describe("OpenPGP", async () => {
	const alice = await generateKey({ name: "Alice", email: "alice@example.org" });
	const bob = await generateKey({ name: "Bob", email: "bob@example.org", profile: "post-quantum" });
	const eve = await generateKey({ email: "eve@example.org" });

	test("generated keys describe themselves", () => {
		const first = summarize(alice.key);
		expect(first.version).toBe(4);
		expect(first.emails).toEqual(["alice@example.org"]);
		expect(first.canEncrypt && first.canSign && first.hasSecret).toBe(true);
		expect(first.postQuantum).toBe(false);
		const second = summarize(bob.key);
		expect(second.version).toBe(6);
		expect(second.postQuantum).toBe(true);
		expect(second.algorithm).toBe("ML-DSA-87 with Ed448, ML-KEM-1024 with X448");
	});

	test("public exports contain no secret", async () => {
		const parsed = await readKey(exportPublicKey(alice.key));
		expect(summarize(parsed).hasSecret).toBe(false);
		expect(summarize(parsed).fingerprint).toBe(alice.fingerprint);
	});

	test("round trips between profiles with signatures", async () => {
		const data = encoder.encode("Mixed recipients ✓".repeat(1000));
		const message = await encrypt({ data, recipients: [await readKey(alice.publicKey), await readKey(bob.publicKey)], signingKey: bob.key });

		for (const reader of [alice.key, bob.key]) {
			const result = await decrypt(message, [reader], [await readKey(bob.publicKey)]);
			expect(decoder.decode(result.data)).toBe(decoder.decode(data));
			expect(result.signatures[0]?.valid).toBe(true);
			expect(result.signatures[0]?.signingKey).toMatchObject({
				version: 6,
				algorithm: "ML-DSA-87 with Ed448",
				postQuantum: true,
				primaryFingerprint: bob.fingerprint,
			});
			expect(result.signatures[0]?.signatureVersion).toBe(6);
			expect(result.decryptionKey).toMatchObject({
				version: reader === alice.key ? 4 : 6,
				postQuantum: reader === bob.key,
				primaryFingerprint: reader === alice.key ? alice.fingerprint : bob.fingerprint,
			});
		}

		await expect(decrypt(message, [eve.key])).rejects.toThrow("not encrypted to any of your keys");
	});

	test("a signature from an unknown key is reported, not trusted", async () => {
		const message = await encrypt({ data: encoder.encode("hi"), recipients: [alice.key], signingKey: eve.key });
		const result = await decrypt(message, [alice.key], [bob.key]);
		expect(result.signatures[0]?.valid).toBeNull();
		expect(result.signatures[0]?.signingKey).toBeUndefined();
		expect(result.signatures[0]?.signatureAlgorithm).toBe("Ed25519");
	});

	test("changed ciphertext is refused", async () => {
		for (const recipient of [alice, bob]) {
			const message = (await encrypt({ data: encoder.encode("secret"), recipients: [recipient.key], armored: false })) as Uint8Array;
			message[message.length - 30]! ^= 1;
			await expect(decrypt(message, [recipient.key])).rejects.toThrow();
		}
	});

	test("hidden recipients are anonymous and can still decrypt", async () => {
		const message = await encrypt({ data: encoder.encode("bcc"), recipients: [alice.key], hiddenRecipients: [eve.key] });
		expect(encryptedFor(message)).toContain("0000000000000000");
		expect(decoder.decode((await decrypt(message, [eve.key])).data)).toBe("bcc");
	});

	test("passphrase protected exports unlock only with the passphrase", async () => {
		for (const generated of [alice, bob]) {
			const exported = await exportPrivateKey(generated.key, "correct horse");
			const parsed = await readKey(exported);
			await expect(unlockKey(parsed, "wrong")).rejects.toThrow("passphrase is wrong");
			await unlockKey(parsed, "correct horse");
			const message = await encrypt({ data: encoder.encode("ok"), recipients: [generated.key] });
			expect(decoder.decode((await decrypt(message, [parsed])).data)).toBe("ok");
		}
	});

	test("unprotected exports can be used right after reading", async () => {
		for (const generated of [alice, bob]) {
			const parsed = await readKey(await exportPrivateKey(generated.key));
			const message = await encrypt({ data: encoder.encode("ok"), recipients: [generated.key], signingKey: parsed });
			const result = await decrypt(message, [parsed], [generated.key]);
			expect(decoder.decode(result.data)).toBe("ok");
			expect(result.signatures[0]?.valid).toBe(true);
		}
	});

	test("detached signatures verify and detect changes", async () => {
		const data = encoder.encode("signed content");
		for (const signer of [alice, bob]) {
			const signature = await signDetached(data, signer.key);
			expect((await verifyDetached(data, signature, [signer.key]))[0]?.valid).toBe(true);
			expect((await verifyDetached(encoder.encode("signed c0ntent"), signature, [signer.key]))[0]?.valid).toBe(false);
		}
	});

	test("keyrings with several keys are read", async () => {
		const ring = exportPublicKey(alice.key) + exportPublicKey(bob.key);
		expect((await readKeys(ring)).map((key) => summarize(key).fingerprint)).toEqual([alice.fingerprint, bob.fingerprint]);
	});

	test("WKD hashes match the specification", async () => {
		expect(await wkdHash("Joe.Doe")).toBe("iy9q119eutrkn8s1mk4r39qejnbu3n5q");
	});
});
