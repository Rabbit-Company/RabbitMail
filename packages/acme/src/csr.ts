import { bitString, integer, objectIdentifier, octetString, sequence, set, tag, utf8String } from "./der.ts";
import { buffer } from "./encoding.ts";

const COMMON_NAME = "2.5.4.3";
const EXTENSION_REQUEST = "1.2.840.113549.1.9.14";
const SUBJECT_ALT_NAME = "2.5.29.17";
const ECDSA_WITH_SHA256 = "1.2.840.10045.4.3.2";

export function ecdsaSignatureToDer(signature: Uint8Array): Uint8Array {
	const half = signature.byteLength / 2;
	return sequence(integer(signature.subarray(0, half)), integer(signature.subarray(half)));
}

export async function createCsr(domains: string[], keys: CryptoKeyPair): Promise<Uint8Array> {
	if (domains.length === 0) {
		throw new TypeError("A certificate needs at least one domain");
	}

	const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
	const encoder = new TextEncoder();
	const subject = sequence(set(sequence(objectIdentifier(COMMON_NAME), utf8String(domains[0]!))));
	const altNames = sequence(...domains.map((domain) => tag(0x82, encoder.encode(domain))));
	const extensions = sequence(sequence(objectIdentifier(SUBJECT_ALT_NAME), octetString(altNames)));
	const attributes = tag(0xa0, sequence(objectIdentifier(EXTENSION_REQUEST), set(extensions)));
	const info = sequence(integer(Uint8Array.of(0)), subject, spki, attributes);
	const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, buffer(info)));

	return sequence(info, sequence(objectIdentifier(ECDSA_WITH_SHA256)), bitString(ecdsaSignatureToDer(signature)));
}
