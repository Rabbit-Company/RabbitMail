import {
	decodeStoredMailMessage,
	encodeMailSummary,
	summarizeMail,
	type EncryptedVaultObject,
	type VaultObjectDescriptor,
	type VaultRegistration,
} from "@rabbitmail/protocol";
import { encryptVaultObject } from "@rabbitmail/vault";
import PostalMime from "postal-mime";

export async function encryptedMailSummary(
	registration: VaultRegistration,
	descriptor: VaultObjectDescriptor,
	storedMessage: Uint8Array,
): Promise<EncryptedVaultObject | undefined> {
	try {
		const { metadata, raw } = decodeStoredMailMessage(storedMessage);
		const email = await PostalMime.parse(raw, {
			attachmentEncoding: "arraybuffer",
			maxNestingDepth: 50,
			maxPartCount: 500,
			maxRfc822NestingDepth: 3,
		});
		const summary = encodeMailSummary(summarizeMail(email, metadata));

		try {
			return await encryptVaultObject(registration, { ...descriptor, purpose: "summary" }, summary);
		} finally {
			summary.fill(0);
		}
	} catch (error) {
		console.error("Message summary could not be created", error instanceof Error ? error.message : error);
		return undefined;
	}
}
