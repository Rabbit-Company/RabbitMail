import { vcardToJsContact } from "@rabbitmail/protocol";
import { isObject, type JmapCall, type Json } from "./types.ts";

const CONTACT_BLOB = /^C([0-9a-f-]{36})([A-Za-z0-9_-]{22})$/u;
const INLINE = /^data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/u;

export function mediaHash(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("base64url").slice(0, 22);
}

export function inlineMedia(uri: Json | undefined): { type: string; bytes: Buffer } | null {
	const match = typeof uri === "string" ? INLINE.exec(uri) : null;
	return match ? { type: match[1]!.toLowerCase(), bytes: Buffer.from(match[2]!, "base64") } : null;
}

export async function readContactBlob(call: JmapCall, blobId: string): Promise<{ bytes: Uint8Array; type: string } | null> {
	const match = CONTACT_BLOB.exec(blobId);
	const contact = match && call.services.contacts ? await call.services.contacts.byId(call.accountId, match[1]!) : null;
	const card = contact ? vcardToJsContact(contact.vcard, contact.uid) : null;

	for (const media of Object.values(card && isObject(card.media) ? card.media : {})) {
		const inline = isObject(media) ? inlineMedia(media.uri as Json) : null;

		if (inline && mediaHash(inline.bytes) === match![2]) {
			return inline;
		}
	}

	return null;
}
