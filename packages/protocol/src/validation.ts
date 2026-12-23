import {
	VAULT_ENCAPSULATED_KEY_LENGTH,
	VAULT_INGESTION_PRIVATE_KEY_LENGTH,
	VAULT_INGESTION_PUBLIC_KEY_LENGTH,
	MAX_PREVIOUS_VAULT_KEYS,
	MAX_VAULT_PASSKEYS,
	VAULT_MAX_PAYLOAD_CHUNKS,
	VAULT_PAYLOAD_CHUNK_SIZE,
	type BinaryEnvelope,
	type EncryptedPayloadChunk,
	type EncryptedVaultObject,
	type PasswordKdfParameters,
	type PasswordKeyEnvelope,
	type PreviousVaultKey,
	type VaultPasskey,
	type VaultObjectDescriptor,
	type VaultObjectPurpose,
	type VaultRegistration,
	type WrappedKeyEnvelope,
} from "./index.ts";

type RecordValue = Record<string, unknown>;

const BASE64_URL_PATTERN = /^[a-zA-Z0-9_-]+$/u;
const IDENTIFIER_PATTERN = /^[^\u0000-\u001f\u007f]+$/u;
const PURPOSES = new Set<VaultObjectPurpose>(["message", "attachment", "draft", "private-key", "public-key", "summary", "alias-note"]);

export class ProtocolValidationError extends TypeError {
	readonly path: string;

	constructor(path: string, message: string) {
		super(`${path}: ${message}`);
		this.name = "ProtocolValidationError";
		this.path = path;
	}
}

function fail(path: string, message: string): never {
	throw new ProtocolValidationError(path, message);
}

function record(value: unknown, path: string, keys: readonly string[]): RecordValue {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return fail(path, "expected an object");
	}

	const candidate = value as RecordValue;
	const actualKeys = Object.keys(candidate);

	if (actualKeys.some((key) => !keys.includes(key))) {
		return fail(path, "contains an unknown property");
	}

	if (keys.some((key) => !Object.hasOwn(candidate, key))) {
		return fail(path, "is missing a required property");
	}

	return candidate;
}

function literal<T extends string | number>(value: unknown, expected: T, path: string): T {
	if (value !== expected) {
		return fail(path, `expected ${String(expected)}`);
	}

	return expected;
}

function integer(value: unknown, minimum: number, maximum: number, path: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
		return fail(path, `expected an integer from ${minimum} to ${maximum}`);
	}

	return value as number;
}

function text(value: unknown, minimum: number, maximum: number, path: string): string {
	if (typeof value !== "string" || value.length < minimum || value.length > maximum) {
		return fail(path, `expected a string from ${minimum} to ${maximum} characters`);
	}

	return value;
}

function identifier(value: unknown, path: string): string {
	const result = text(value, 1, 512, path);

	if (!IDENTIFIER_PATTERN.test(result)) {
		return fail(path, "contains a control character");
	}

	return result;
}

function decodedBase64UrlLength(value: string): number {
	return Math.floor((value.length * 6) / 8);
}

function base64Url(value: unknown, expectedBytes: number | { minimum: number; maximum: number }, path: string): string {
	const maximumBytes = typeof expectedBytes === "number" ? expectedBytes : expectedBytes.maximum;
	const encoded = text(value, 1, Math.ceil((maximumBytes * 4) / 3), path);

	if (!BASE64_URL_PATTERN.test(encoded) || encoded.length % 4 === 1) {
		return fail(path, "expected unpadded Base64URL");
	}

	const bytes = decodedBase64UrlLength(encoded);
	const valid = typeof expectedBytes === "number" ? bytes === expectedBytes : bytes >= expectedBytes.minimum && bytes <= expectedBytes.maximum;

	if (!valid) {
		return fail(path, "has an invalid decoded length");
	}

	return encoded;
}

function binaryEnvelope(value: unknown, path: string, plaintextBytes: number): BinaryEnvelope {
	const source = record(value, path, ["algorithm", "nonce", "ciphertext"]);

	return {
		algorithm: literal(source.algorithm, "AES-256-GCM", `${path}.algorithm`),
		nonce: base64Url(source.nonce, 12, `${path}.nonce`),
		ciphertext: base64Url(source.ciphertext, plaintextBytes + 16, `${path}.ciphertext`),
	};
}

function kdfParameters(value: unknown, path: string): PasswordKdfParameters {
	const source = record(value, path, ["algorithm", "salt", "iterations", "memoryExponent", "parallelism", "outputLength"]);

	return {
		algorithm: literal(source.algorithm, "Argon2id", `${path}.algorithm`),
		salt: base64Url(source.salt, { minimum: 16, maximum: 64 }, `${path}.salt`),
		iterations: integer(source.iterations, 2, 10, `${path}.iterations`),
		memoryExponent: integer(source.memoryExponent, 16, 24, `${path}.memoryExponent`),
		parallelism: integer(source.parallelism, 1, 16, `${path}.parallelism`),
		outputLength: literal(source.outputLength, 32, `${path}.outputLength`),
	};
}

export const PROTECTED_ENVELOPE_MAX_BYTES = 40 * 1024 * 1024;

export interface ProtectedMessageEnvelope {
	version: 1;
	kdf: PasswordKdfParameters;
	payload: BinaryEnvelope;
}

export function parseProtectedEnvelope(value: unknown): ProtectedMessageEnvelope {
	const source = record(value, "envelope", ["version", "kdf", "payload"]);
	const kdf = kdfParameters(source.kdf, "envelope.kdf");

	if (kdf.memoryExponent > 20 || kdf.parallelism > 4) {
		fail("envelope.kdf", "asks for more memory than a browser can give");
	}

	const payload = record(source.payload, "envelope.payload", ["algorithm", "nonce", "ciphertext"]);

	return {
		version: literal(source.version, 1, "envelope.version"),
		kdf,
		payload: {
			algorithm: literal(payload.algorithm, "AES-256-GCM", "envelope.payload.algorithm"),
			nonce: base64Url(payload.nonce, 12, "envelope.payload.nonce"),
			ciphertext: base64Url(payload.ciphertext, { minimum: 17, maximum: PROTECTED_ENVELOPE_MAX_BYTES }, "envelope.payload.ciphertext"),
		},
	};
}

function passwordEnvelope(value: unknown, path: string): PasswordKeyEnvelope {
	const source = record(value, path, ["algorithm", "nonce", "ciphertext", "kdf"]);

	return {
		algorithm: literal(source.algorithm, "AES-256-GCM", `${path}.algorithm`),
		nonce: base64Url(source.nonce, 12, `${path}.nonce`),
		ciphertext: base64Url(source.ciphertext, 48, `${path}.ciphertext`),
		kdf: kdfParameters(source.kdf, `${path}.kdf`),
	};
}

function dateTime(value: unknown, path: string): string {
	const result = text(value, 20, 32, path);
	const date = new Date(result);

	if (Number.isNaN(date.valueOf()) || date.toISOString() !== result) {
		return fail(path, "expected a canonical ISO 8601 date");
	}

	return result;
}

function descriptor(value: unknown, path: string): VaultObjectDescriptor {
	const source = record(value, path, ["accountId", "objectId", "purpose"]);
	const purpose = source.purpose;

	if (typeof purpose !== "string" || !PURPOSES.has(purpose as VaultObjectPurpose)) {
		return fail(`${path}.purpose`, "is not a supported vault object purpose");
	}

	return {
		accountId: identifier(source.accountId, `${path}.accountId`),
		objectId: identifier(source.objectId, `${path}.objectId`),
		purpose: purpose as VaultObjectPurpose,
	};
}

function wrappedKeyEnvelope(value: unknown, path: string): WrappedKeyEnvelope {
	const source = record(value, path, ["algorithm", "encapsulatedKey", "ciphertext"]);

	return {
		algorithm: literal(source.algorithm, "X448-MLKEM1024-HKDF-SHA512/AES-256-GCM", `${path}.algorithm`),
		encapsulatedKey: base64Url(source.encapsulatedKey, VAULT_ENCAPSULATED_KEY_LENGTH, `${path}.encapsulatedKey`),
		ciphertext: base64Url(source.ciphertext, 48, `${path}.ciphertext`),
	};
}

function payloadChunk(value: unknown, path: string, index: number, plaintextBytes: number): EncryptedPayloadChunk {
	const source = record(value, path, ["index", "nonce", "ciphertext"]);

	return {
		index: literal(source.index, index, `${path}.index`),
		nonce: base64Url(source.nonce, 12, `${path}.nonce`),
		ciphertext: base64Url(source.ciphertext, plaintextBytes + 16, `${path}.ciphertext`),
	};
}

function previousKeys(value: unknown, path: string, current: string): PreviousVaultKey[] {
	if (!Array.isArray(value) || value.length < 1 || value.length > MAX_PREVIOUS_VAULT_KEYS) {
		return fail(path, `expected 1 to ${MAX_PREVIOUS_VAULT_KEYS} keys`);
	}

	const keys = value.map((entry, index) => {
		const source = record(entry, `${path}.${index}`, ["keyId", "encryptedPrivateIngestionKey"]);
		return {
			keyId: identifier(source.keyId, `${path}.${index}.keyId`),
			encryptedPrivateIngestionKey: binaryEnvelope(
				source.encryptedPrivateIngestionKey,
				`${path}.${index}.encryptedPrivateIngestionKey`,
				VAULT_INGESTION_PRIVATE_KEY_LENGTH,
			),
		};
	});
	const ids = new Set(keys.map((key) => key.keyId));

	if (ids.size !== keys.length || ids.has(current)) {
		return fail(path, "must name each earlier key once");
	}

	return keys;
}

function passkeys(value: unknown, path: string): VaultPasskey[] {
	if (!Array.isArray(value) || value.length < 1 || value.length > MAX_VAULT_PASSKEYS) {
		return fail(path, `expected 1 to ${MAX_VAULT_PASSKEYS} passkeys`);
	}

	const entries = value.map((entry, index) => {
		const at = `${path}.${index}`;
		const source = record(entry, at, ["id", "label", "credentialId", "salt", "wrappedRootKey", "createdAt"]);
		return {
			id: identifier(source.id, `${at}.id`),
			label: text(source.label, 1, 64, `${at}.label`),
			credentialId: base64Url(source.credentialId, { minimum: 16, maximum: 1023 }, `${at}.credentialId`),
			salt: base64Url(source.salt, 32, `${at}.salt`),
			wrappedRootKey: binaryEnvelope(source.wrappedRootKey, `${at}.wrappedRootKey`, 32),
			createdAt: dateTime(source.createdAt, `${at}.createdAt`),
		};
	});

	if (new Set(entries.map((entry) => entry.id)).size !== entries.length || new Set(entries.map((entry) => entry.credentialId)).size !== entries.length) {
		return fail(path, "must name each passkey once");
	}

	return entries;
}

export function parseVaultRegistration(value: unknown): VaultRegistration {
	const path = "registration";
	const fields = ["version", "keyId", "publicIngestionKey", "encryptedPrivateIngestionKey", "passwordWrappedRootKey", "recoveryWrappedRootKey", "createdAt"];
	const withPrevious = typeof value === "object" && value !== null && Object.hasOwn(value, "previousKeys");
	const withPasskeys = typeof value === "object" && value !== null && Object.hasOwn(value, "passkeys");
	const source = record(value, path, [...fields, ...(withPrevious ? ["previousKeys"] : []), ...(withPasskeys ? ["passkeys"] : [])]);
	const keyId = identifier(source.keyId, `${path}.keyId`);

	return {
		version: literal(source.version, 1, `${path}.version`),
		keyId,
		publicIngestionKey: base64Url(source.publicIngestionKey, VAULT_INGESTION_PUBLIC_KEY_LENGTH, `${path}.publicIngestionKey`),
		encryptedPrivateIngestionKey: binaryEnvelope(
			source.encryptedPrivateIngestionKey,
			`${path}.encryptedPrivateIngestionKey`,
			VAULT_INGESTION_PRIVATE_KEY_LENGTH,
		),
		passwordWrappedRootKey: passwordEnvelope(source.passwordWrappedRootKey, `${path}.passwordWrappedRootKey`),
		recoveryWrappedRootKey: binaryEnvelope(source.recoveryWrappedRootKey, `${path}.recoveryWrappedRootKey`, 32),
		createdAt: dateTime(source.createdAt, `${path}.createdAt`),
		...(withPrevious && { previousKeys: previousKeys(source.previousKeys, `${path}.previousKeys`, keyId) }),
		...(withPasskeys && { passkeys: passkeys(source.passkeys, `${path}.passkeys`) }),
	};
}

export function parseEncryptedVaultObject(value: unknown): EncryptedVaultObject {
	const path = "object";
	const source = record(value, path, ["version", "keyId", "descriptor", "wrappedDataKey", "payload"]);
	const payloadSource = record(source.payload, `${path}.payload`, ["algorithm", "chunkSize", "plaintextSize", "chunks"]);
	const plaintextSize = integer(payloadSource.plaintextSize, 0, VAULT_PAYLOAD_CHUNK_SIZE * VAULT_MAX_PAYLOAD_CHUNKS, `${path}.payload.plaintextSize`);
	const chunkSize = literal(payloadSource.chunkSize, VAULT_PAYLOAD_CHUNK_SIZE, `${path}.payload.chunkSize`);
	const expectedChunks = Math.max(1, Math.ceil(plaintextSize / chunkSize));

	if (!Array.isArray(payloadSource.chunks) || payloadSource.chunks.length !== expectedChunks) {
		return fail(`${path}.payload.chunks`, `expected ${expectedChunks} chunks`);
	}

	const chunks = payloadSource.chunks.map((chunk, index) => {
		const offset = index * chunkSize;
		const expectedPlaintext = Math.min(chunkSize, plaintextSize - offset);
		return payloadChunk(chunk, `${path}.payload.chunks[${index}]`, index, expectedPlaintext);
	});

	return {
		version: literal(source.version, 1, `${path}.version`),
		keyId: identifier(source.keyId, `${path}.keyId`),
		descriptor: descriptor(source.descriptor, `${path}.descriptor`),
		wrappedDataKey: wrappedKeyEnvelope(source.wrappedDataKey, `${path}.wrappedDataKey`),
		payload: {
			algorithm: literal(payloadSource.algorithm, "AES-256-GCM-CHUNKED", `${path}.payload.algorithm`),
			chunkSize,
			plaintextSize,
			chunks,
		},
	};
}
