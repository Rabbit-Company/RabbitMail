import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { fromHex, random, toHex } from "../src/bytes.ts";
import { cfb, keyUnwrap, keyWrap, ocbDecrypt, ocbEncrypt } from "../src/modes.ts";
import { sha3 } from "../src/sha3.ts";

describe("primitives", () => {
	test("SHA3 matches the reference", () => {
		for (const length of [0, 1, 71, 72, 135, 136, 137, 1000, 5000]) {
			const data = random(length);
			expect(toHex(sha3(data, 32))).toBe(createHash("sha3-256").update(data).digest("hex"));
			expect(toHex(sha3(data, 64))).toBe(createHash("sha3-512").update(data).digest("hex"));
		}
	});

	test("OCB matches RFC 7253", () => {
		const key = fromHex("000102030405060708090a0b0c0d0e0f");
		const cases = [
			["bbaa99887766554433221100", "", "", "785407bfffc8ad9edcc5520ac9111ee6"],
			["bbaa99887766554433221101", "0001020304050607", "0001020304050607", "6820b3657b6f615a5725bda0d3b4eb3a257c9af1f8f03009"],
			["bbaa99887766554433221102", "0001020304050607", "", "81017f8203f081277152fade694a0a00"],
			["bbaa99887766554433221103", "", "0001020304050607", "45dd69f8f5aae72414054cd1f35d82760b2cd00d2f99bfa9"],
		] as const;

		for (const [nonce, associated, plaintext, expected] of cases) {
			expect(toHex(ocbEncrypt(key, fromHex(nonce), fromHex(plaintext), fromHex(associated)))).toBe(expected);
			expect(toHex(ocbDecrypt(key, fromHex(nonce), fromHex(expected), fromHex(associated)))).toBe(plaintext);
		}
	});

	test("OCB round trips and rejects changes", () => {
		const key = random(32);
		const nonce = random(15);
		for (const length of [1, 15, 16, 17, 100, 4096, 70001]) {
			const data = random(length);
			const sealed = ocbEncrypt(key, nonce, data, Uint8Array.of(1, 2, 3));
			expect(toHex(ocbDecrypt(key, nonce, sealed, Uint8Array.of(1, 2, 3)))).toBe(toHex(data));
			sealed[0] = sealed[0]! ^ 1;
			expect(() => ocbDecrypt(key, nonce, sealed, Uint8Array.of(1, 2, 3))).toThrow();
		}
	});

	test("AES key wrap matches RFC 3394", () => {
		const kek = fromHex("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
		const data = fromHex("00112233445566778899aabbccddeeff000102030405060708090a0b0c0d0e0f");
		const wrapped = keyWrap(kek, data);
		expect(toHex(wrapped)).toBe("28c9f404c4b810f4cbccb35cfb87f8263f5786e2d80ed326cbc7f0e71a99f43bfb988b9b7a02dd21");
		expect(toHex(keyUnwrap(kek, wrapped))).toBe(toHex(data));
	});

	test("CFB decrypts what it encrypts", () => {
		const key = random(32);
		const iv = random(16);
		const data = random(1000);
		expect(toHex(cfb(key, iv, cfb(key, iv, data, false), true))).toBe(toHex(data));
	});
});
