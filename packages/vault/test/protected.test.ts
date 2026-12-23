import { describe, expect, test } from "bun:test";
import { protectedAccessDigest, protectedAccessToken, sealProtectedMessage, VaultAuthenticationError } from "../src/index.ts";

const text = (value: Uint8Array) => new TextDecoder().decode(value);

describe("password-protected messages", () => {
	test("opens only with the password and the link secret", async () => {
		const sealed = await sealProtectedMessage("correct horse battery", new TextEncoder().encode("Quarterly numbers"));

		expect(sealed.secret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
		expect(JSON.stringify(sealed.envelope)).not.toContain("Quarterly");

		const right = await protectedAccessToken("correct horse battery", sealed.secret, sealed.envelope.kdf);
		expect(right.access).toBe(sealed.access);
		expect(text(await right.open(sealed.envelope))).toBe("Quarterly numbers");

		const wrongPassword = await protectedAccessToken("wrong horse battery", sealed.secret, sealed.envelope.kdf);
		expect(wrongPassword.access).not.toBe(sealed.access);
		await expect(wrongPassword.open(sealed.envelope)).rejects.toThrow(VaultAuthenticationError);

		const other = await sealProtectedMessage("correct horse battery", new TextEncoder().encode("x"));
		const wrongSecret = await protectedAccessToken("correct horse battery", other.secret, sealed.envelope.kdf);
		expect(wrongSecret.access).not.toBe(sealed.access);
		await expect(wrongSecret.open(sealed.envelope)).rejects.toThrow(VaultAuthenticationError);
	});

	test("refuses a tampered message and gives a stable digest for the access token", async () => {
		const sealed = await sealProtectedMessage("pass phrase", new TextEncoder().encode("Hello"));
		const ciphertext = sealed.envelope.payload.ciphertext;
		const tampered = { ...sealed.envelope, payload: { ...sealed.envelope.payload, ciphertext: `${ciphertext[0] === "A" ? "B" : "A"}${ciphertext.slice(1)}` } };
		const opener = await protectedAccessToken("pass phrase", sealed.secret, sealed.envelope.kdf);
		await expect(opener.open(tampered)).rejects.toThrow(VaultAuthenticationError);

		expect(await protectedAccessDigest(sealed.access)).toMatch(/^[0-9a-f]{64}$/u);
		expect(await protectedAccessDigest(sealed.access)).toBe(await protectedAccessDigest(sealed.access));
		await expect(protectedAccessDigest("short")).rejects.toThrow("invalid");
		await expect(protectedAccessToken("pass phrase", "c2hvcnQ", sealed.envelope.kdf)).rejects.toThrow("link secret");
	});
});
