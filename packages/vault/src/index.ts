export { VaultAuthenticationError, VaultIntegrityError } from "./errors.ts";
export { decryptVaultObject, encryptVaultObject, writeVaultObject } from "./object.ts";
export type { VaultObjectHeader } from "./object.ts";
export {
	addPasskey,
	answerKeyChallenge,
	changeMasterPassword,
	createKeyChallenge,
	createStandardVault,
	createVault,
	exportVaultKey,
	newPasskeySalt,
	recoverVault,
	removePasskey,
	rotateVault,
	setMasterPasswordWithKey,
	unlockVault,
	unlockVaultWithKey,
	unlockVaultWithPasskey,
} from "./vault.ts";
export type { CreatedStandardVault, CreatedVault, PasskeyEnrollment, UnlockedVault } from "./vault.ts";

export { generateSealingKeyPair, openSealedMessage, sealMessage } from "./sealed-message.ts";
export type { SealingKeyPair } from "./sealed-message.ts";
export { deriveLocalStorageKey } from "./local-key.ts";
export { PASSPHRASE_KEY_LENGTH, derivePassphraseKey, isPassphraseEnvelope, openWithPassphraseKey, passphraseKdf, sealWithPassphraseKey } from "./passphrase.ts";
export type { PassphraseEnvelope } from "./passphrase.ts";
export { PROTECTED_SECRET_LENGTH, protectedAccessDigest, protectedAccessToken, protectedKdf, sealProtectedMessage } from "./protected.ts";
export type { ProtectedEnvelope, SealedProtectedMessage } from "./protected.ts";
