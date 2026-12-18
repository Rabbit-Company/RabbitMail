import { describe, expect, test } from "bun:test";
import { hashServerPassword, verifyServerPassword } from "../src/auth/password.ts";

describe("server password authentication", () => {
	test("uses Bun Argon2id password hashing", async () => {
		const hash = await hashServerPassword("server authentication password");

		expect(hash.startsWith("$argon2id$")).toBe(true);
		expect(await verifyServerPassword("server authentication password", hash)).toBe(true);
		expect(await verifyServerPassword("incorrect password", hash)).toBe(false);
	});

	test("rejects invalid password input", async () => {
		await expect(hashServerPassword("")).rejects.toBeInstanceOf(TypeError);
		expect(await verifyServerPassword("", "invalid")).toBe(false);
	});
});
