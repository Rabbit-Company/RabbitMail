import { VAULT_MAX_PAYLOAD_CHUNKS, VAULT_PAYLOAD_CHUNK_SIZE, type PasswordKdfParameters } from "@rabbitmail/protocol";

export const VAULT_VERSION = 1 as const;
export const ROOT_KEY_LENGTH = 32;
export const DATA_KEY_LENGTH = 32;
export const AES_GCM_NONCE_LENGTH = 12;
export const RECOVERY_KEY_LENGTH = 32;
export const PAYLOAD_CHUNK_SIZE = VAULT_PAYLOAD_CHUNK_SIZE;
export const MAX_PAYLOAD_CHUNKS = VAULT_MAX_PAYLOAD_CHUNKS;
export const KEY_WRAP_ALGORITHM = "X448-MLKEM1024-HKDF-SHA512/AES-256-GCM" as const;

export const PASSWORD_KDF_POLICY: Omit<PasswordKdfParameters, "salt"> = {
	algorithm: "Argon2id",
	iterations: 3,
	memoryExponent: 16,
	parallelism: 1,
	outputLength: 32,
};
