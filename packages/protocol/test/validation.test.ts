import { describe, expect, test } from "bun:test";
import {
	decodeStoredMailMessage,
	encodeLocalStoredMailMessage,
	encodeStoredMailMessage,
	parseEncryptedVaultObject,
	parseVaultRegistration,
	ProtocolValidationError,
	type EncryptedVaultObject,
	type MailAnalysis,
	type VaultRegistration,
	VAULT_PAYLOAD_CHUNK_SIZE,
} from "../src/index.ts";

function encoded(bytes: number): string {
	return Buffer.alloc(bytes, 17).toString("base64url");
}

function registration(): VaultRegistration {
	return {
		version: 1,
		keyId: "key-1",
		publicIngestionKey: encoded(1624),
		encryptedPrivateIngestionKey: {
			algorithm: "AES-256-GCM",
			nonce: encoded(12),
			ciphertext: encoded(136),
		},
		passwordWrappedRootKey: {
			algorithm: "AES-256-GCM",
			nonce: encoded(12),
			ciphertext: encoded(48),
			kdf: {
				algorithm: "Argon2id",
				salt: encoded(16),
				iterations: 3,
				memoryExponent: 16,
				parallelism: 1,
				outputLength: 32,
			},
		},
		recoveryWrappedRootKey: {
			algorithm: "AES-256-GCM",
			nonce: encoded(12),
			ciphertext: encoded(48),
		},
		createdAt: "2026-10-05T12:00:00.000Z",
	};
}

function vaultObject(): EncryptedVaultObject {
	return {
		version: 1,
		keyId: "key-1",
		descriptor: {
			accountId: "account-1",
			objectId: "message-1",
			purpose: "message",
		},
		wrappedDataKey: {
			algorithm: "X448-MLKEM1024-HKDF-SHA512/AES-256-GCM",
			encapsulatedKey: encoded(1624),
			ciphertext: encoded(48),
		},
		payload: {
			algorithm: "AES-256-GCM-CHUNKED",
			chunkSize: VAULT_PAYLOAD_CHUNK_SIZE,
			plaintextSize: 7,
			chunks: [
				{
					index: 0,
					nonce: encoded(12),
					ciphertext: encoded(23),
				},
			],
		},
	};
}

describe("protocol validation", () => {
	test("accepts valid vault records", () => {
		const vault = registration();
		const object = vaultObject();

		expect(parseVaultRegistration(JSON.parse(JSON.stringify(vault)))).toEqual(vault);
		expect(parseEncryptedVaultObject(JSON.parse(JSON.stringify(object)))).toEqual(object);
	});

	test("rejects unknown registration properties", () => {
		const vault = registration();

		expect(() =>
			parseVaultRegistration({
				...vault,
				privateKey: "must not be accepted",
			}),
		).toThrow(ProtocolValidationError);
	});

	test("rejects payloads with impossible chunk lengths", () => {
		const object = vaultObject();
		const malformed = {
			...object,
			payload: {
				...object.payload,
				plaintextSize: VAULT_PAYLOAD_CHUNK_SIZE + 1,
			},
		};

		expect(() => parseEncryptedVaultObject(malformed)).toThrow(ProtocolValidationError);
	});

	test("rejects invalid Base64URL before cryptographic processing", () => {
		const vault = registration();
		const malformed = {
			...vault,
			publicIngestionKey: "not+base64url",
		};

		expect(() => parseVaultRegistration(malformed)).toThrow(ProtocolValidationError);
	});

	test("round trips a binary mail message with authenticated metadata", () => {
		const raw = new Uint8Array([70, 114, 111, 109, 58, 0, 255]);
		const encodedMessage = encodeStoredMailMessage(
			{
				mailbox: "INBOX",
				uidValidity: "4821",
				uid: 17,
				flags: ["\\Seen"],
				internalDate: "2026-10-05T12:00:00.000Z",
			},
			raw,
		);
		const decoded = decodeStoredMailMessage(encodedMessage);

		expect(decoded.metadata.uid).toBe(17);
		expect(decoded.metadata.rawSize).toBe(raw.length);
		expect(decoded.raw).toEqual(raw);
	});

	test("identifies a locally archived sent message", () => {
		const raw = new TextEncoder().encode("From: sender@example.com\r\n\r\nSent body");
		const encodedMessage = encodeLocalStoredMailMessage(
			{
				mailbox: "Sent",
				uidValidity: "0",
				uid: 1,
				flags: ["\\Seen"],
				internalDate: "2026-10-05T12:00:00.000Z",
			},
			raw,
		);
		const decoded = decodeStoredMailMessage(encodedMessage);

		expect(decoded.metadata.source).toBe("local");
		expect(decoded.metadata.mailbox).toBe("Sent");
		expect(decoded.raw).toEqual(raw);
	});

	test("keeps the analysis of a locally delivered message", () => {
		const analysis: MailAnalysis = {
			version: 1,
			rating: "suspicious",
			score: 7.5,
			auth: { spf: "pass", dkim: "fail", dmarc: "fail" },
			reasons: ["authentication-failed", "prompt-injection"],
			attachments: ["invoice.pdf.exe"],
			ai: { model: "claude-opus-5-5", spam: 70, phishing: 85, malware: 10, trust: 5, summary: "Asks for a password reset on a lookalike domain." },
		};
		const metadata = { mailbox: "Junk", uidValidity: "1", uid: 3, flags: [], internalDate: null };
		const decoded = decodeStoredMailMessage(encodeLocalStoredMailMessage(metadata, new TextEncoder().encode("x"), analysis));

		expect(decoded.metadata.analysis).toEqual(analysis);
		expect(() => encodeLocalStoredMailMessage(metadata, new Uint8Array(1), { ...analysis, rating: "fine" } as unknown as MailAnalysis)).toThrow(
			"Stored mail message metadata is invalid",
		);
		expect(() => encodeLocalStoredMailMessage(metadata, new Uint8Array(1), { ...analysis, reasons: ["trusted-by-sender"] } as unknown as MailAnalysis)).toThrow(
			"Stored mail message metadata is invalid",
		);
		expect(() =>
			encodeLocalStoredMailMessage(metadata, new Uint8Array(1), { ...analysis, ai: { ...analysis.ai!, trust: 101 } } as unknown as MailAnalysis),
		).toThrow("Stored mail message metadata is invalid");
	});

	test("refuses an analysis on a synchronized message", () => {
		const header = new TextEncoder().encode(
			JSON.stringify({
				version: 1,
				source: "imap",
				mailbox: "INBOX",
				uidValidity: "1",
				uid: 1,
				flags: [],
				internalDate: null,
				rawSize: 0,
				analysis: { version: 1, rating: "trusted", score: null, auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, reasons: [], attachments: [], ai: null },
			}),
		);
		const value = new Uint8Array(4 + header.length);
		new DataView(value.buffer).setUint32(0, header.length, false);
		value.set(header, 4);

		expect(() => decodeStoredMailMessage(value)).toThrow("Stored mail message metadata is invalid");
	});

	test("rejects a stored message with inconsistent raw size", () => {
		const encodedMessage = encodeStoredMailMessage(
			{
				mailbox: "INBOX",
				uidValidity: "4821",
				uid: 17,
				flags: [],
				internalDate: null,
			},
			new TextEncoder().encode("message"),
		);

		expect(() => decodeStoredMailMessage(encodedMessage.subarray(0, -1))).toThrow("Stored mail message size is invalid");
	});
});
