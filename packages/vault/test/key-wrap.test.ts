import { describe, expect, test } from "bun:test";
import { VAULT_ENCAPSULATED_KEY_LENGTH, VAULT_INGESTION_PRIVATE_KEY_LENGTH, VAULT_INGESTION_PUBLIC_KEY_LENGTH } from "@rabbitmail/protocol";
import { decodeBase64Url, encodeBase64Url, encodeUtf8, randomBytes } from "../src/encoding.ts";
import { generateIngestionKeyPair, importIngestionPrivateKey, openKey, sealKey } from "../src/key-wrap.ts";

const aad = encodeUtf8("object metadata");

async function setup() {
	const pair = await generateIngestionKeyPair();
	const privateKey = await importIngestionPrivateKey(pair.privateKey);
	const dataKey = randomBytes(32);
	const envelope = await sealKey(pair.publicKey, dataKey, aad);
	return { pair, privateKey, dataKey, envelope };
}

function flipByte(value: string, index: number): string {
	const bytes = decodeBase64Url(value);
	bytes[index] = bytes[index]! ^ 1;
	return encodeBase64Url(bytes);
}

describe("X448 and ML-KEM-1024 key wrap", () => {
	test("uses the lengths the protocol validates", async () => {
		const { pair, envelope } = await setup();

		expect(pair.publicKey.length).toBe(VAULT_INGESTION_PUBLIC_KEY_LENGTH);
		expect(pair.privateKey.length).toBe(VAULT_INGESTION_PRIVATE_KEY_LENGTH);
		expect(decodeBase64Url(envelope.encapsulatedKey).length).toBe(VAULT_ENCAPSULATED_KEY_LENGTH);
		expect(decodeBase64Url(envelope.ciphertext).length).toBe(48);
	});

	test("opens what it seals", async () => {
		const { privateKey, dataKey, envelope } = await setup();

		expect(await openKey(privateKey, envelope, aad)).toEqual(dataKey);
	});

	test("uses fresh encapsulations for every seal", async () => {
		const { pair, dataKey, envelope } = await setup();
		const second = await sealKey(pair.publicKey, dataKey, aad);

		expect(second.encapsulatedKey).not.toBe(envelope.encapsulatedKey);
		expect(second.ciphertext).not.toBe(envelope.ciphertext);
	});

	test("rejects a changed X448 share", async () => {
		const { privateKey, envelope } = await setup();
		const tampered = { ...envelope, encapsulatedKey: flipByte(envelope.encapsulatedKey, 3) };

		await expect(openKey(privateKey, tampered, aad)).rejects.toThrow();
	});

	test("rejects a changed ML-KEM ciphertext", async () => {
		const { privateKey, envelope } = await setup();
		const tampered = { ...envelope, encapsulatedKey: flipByte(envelope.encapsulatedKey, 900) };

		await expect(openKey(privateKey, tampered, aad)).rejects.toThrow();
	});

	test("rejects a changed wrapped key", async () => {
		const { privateKey, envelope } = await setup();
		const tampered = { ...envelope, ciphertext: flipByte(envelope.ciphertext, 0) };

		await expect(openKey(privateKey, tampered, aad)).rejects.toThrow();
	});

	test("rejects other associated data", async () => {
		const { privateKey, envelope } = await setup();

		await expect(openKey(privateKey, envelope, encodeUtf8("other"))).rejects.toThrow();
	});

	test("rejects another recipient", async () => {
		const { envelope } = await setup();
		const other = await generateIngestionKeyPair();

		await expect(openKey(await importIngestionPrivateKey(other.privateKey), envelope, aad)).rejects.toThrow();
	});
});
