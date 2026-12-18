import { concat, decoder, fail, random, Reader, u16, u32, readU32, toHex } from "./bytes.ts";
import { digest, Hash, saltLength, supportedHash } from "./hash.ts";
import { packet, Tag, encodeLength } from "./packets.ts";
import { createSignature, readSignatureFields, verifySignature, type PublicMaterial, type SecretMaterial } from "./public-key.ts";

export const SignatureType = {
	Binary: 0x00,
	Text: 0x01,
	GenericCertification: 0x10,
	PersonaCertification: 0x11,
	CasualCertification: 0x12,
	PositiveCertification: 0x13,
	SubkeyBinding: 0x18,
	PrimaryKeyBinding: 0x19,
	DirectKey: 0x1f,
	KeyRevocation: 0x20,
	SubkeyRevocation: 0x28,
	CertificationRevocation: 0x30,
} as const;

export const Subpacket = {
	Created: 2,
	SignatureExpires: 3,
	KeyExpires: 9,
	PreferredCiphers: 11,
	IssuerKeyId: 16,
	PreferredHashes: 21,
	PreferredCompression: 22,
	PrimaryUserId: 25,
	KeyFlags: 27,
	Features: 30,
	EmbeddedSignature: 32,
	IssuerFingerprint: 33,
	PreferredAead: 39,
} as const;

export interface SignatureSubpacket {
	type: number;
	critical: boolean;
	data: Uint8Array<ArrayBuffer>;
}

export interface Signature {
	version: number;
	type: number;
	algorithm: number;
	hash: number;
	hashedPart: Uint8Array<ArrayBuffer>;
	hashed: SignatureSubpacket[];
	unhashed: SignatureSubpacket[];
	left: Uint8Array<ArrayBuffer>;
	salt: Uint8Array<ArrayBuffer>;
	fields: Uint8Array<ArrayBuffer>[];
	created: number;
	issuerKeyId?: string;
	issuerFingerprint?: string;
	encoded: Uint8Array<ArrayBuffer>;
}

export interface Signer {
	version: 4 | 6;
	algorithm: number;
	material: PublicMaterial;
	fingerprint: Uint8Array;
	keyId: Uint8Array;
	secret: SecretMaterial;
}

function readSubpackets(bytes: Uint8Array): SignatureSubpacket[] {
	const reader = new Reader(bytes);
	const result: SignatureSubpacket[] = [];

	while (reader.remaining > 0) {
		const first = reader.byte();
		let length: number;

		if (first < 192) length = first;
		else if (first < 255) length = ((first - 192) << 8) + reader.byte() + 192;
		else length = reader.u32();

		if (length < 1) fail("A signature subpacket is empty");
		const type = reader.byte();
		result.push({ type: type & 0x7f, critical: (type & 0x80) !== 0, data: reader.take(length - 1) });
	}

	return result;
}

export function subpacket(type: number, data: Uint8Array, critical = false): Uint8Array<ArrayBuffer> {
	return concat(encodeLength(data.length + 1), Uint8Array.of(critical ? type | 0x80 : type), data);
}

export function parseSignature(body: Uint8Array<ArrayBuffer>): Signature {
	const reader = new Reader(body);
	const version = reader.byte();
	if (version !== 4 && version !== 6) fail(`Version ${version} signatures are not supported`);
	const start = reader.offset - 1;
	const type = reader.byte();
	const algorithm = reader.byte();
	const hash = reader.byte();
	const hashedLength = version === 6 ? reader.u32() : reader.u16();
	const hashedBytes = reader.take(hashedLength);
	const hashedPart = Uint8Array.from(body.subarray(start, reader.offset));
	const unhashedLength = version === 6 ? reader.u32() : reader.u16();
	const unhashedBytes = reader.take(unhashedLength);
	const left = reader.take(2);
	const salt = version === 6 ? reader.sized() : new Uint8Array();
	const fields = readSignatureFields(algorithm, reader);
	const hashed = readSubpackets(hashedBytes);
	const unhashed = readSubpackets(unhashedBytes);
	const created = hashed.find((item) => item.type === Subpacket.Created);
	const issuerFingerprint = [...hashed, ...unhashed].find((item) => item.type === Subpacket.IssuerFingerprint);
	const issuerKeyId = [...hashed, ...unhashed].find((item) => item.type === Subpacket.IssuerKeyId);

	return {
		version,
		type,
		algorithm,
		hash,
		hashedPart,
		hashed,
		unhashed,
		left,
		salt,
		fields,
		created: created ? readU32(created.data, 0) : 0,
		...(issuerFingerprint && issuerFingerprint.data.length > 1 && { issuerFingerprint: toHex(issuerFingerprint.data.subarray(1)) }),
		...(issuerKeyId
			? { issuerKeyId: toHex(issuerKeyId.data) }
			: issuerFingerprint && issuerFingerprint.data.length > 1
				? {
						issuerKeyId: toHex(
							issuerFingerprint.data[0] === 6 ? issuerFingerprint.data.subarray(1, 9) : issuerFingerprint.data.subarray(issuerFingerprint.data.length - 8),
						),
					}
				: {}),
		encoded: body,
	};
}

export function hashedValue(signature: Signature, type: number): Uint8Array<ArrayBuffer> | undefined {
	return signature.hashed.find((item) => item.type === type)?.data;
}

export function trailer(version: number, hashedPart: Uint8Array): Uint8Array<ArrayBuffer> {
	return concat(hashedPart, Uint8Array.of(version, 0xff), u32(hashedPart.length));
}

export async function verify(signature: Signature, material: PublicMaterial, data: Uint8Array): Promise<boolean> {
	if (!supportedHash(signature.hash) || signature.hash === Hash.SHA1) return false;
	if (signature.version === 6 && signature.salt.length !== saltLength(signature.hash)) return false;
	if (material.algorithm !== signature.algorithm) return false;
	if (signature.hashed.some((item) => item.critical && !KNOWN_CRITICAL.has(item.type))) return false;
	const hashed = concat(signature.salt, data, trailer(signature.version, signature.hashedPart));
	const value = await digest(signature.hash, hashed);
	if (value[0] !== signature.left[0] || value[1] !== signature.left[1]) return false;
	return verifySignature(material, signature.hash, value, hashed, signature.fields);
}

const KNOWN_CRITICAL = new Set<number>([
	Subpacket.Created,
	Subpacket.SignatureExpires,
	Subpacket.KeyExpires,
	Subpacket.PreferredCiphers,
	Subpacket.IssuerKeyId,
	Subpacket.PreferredHashes,
	Subpacket.PreferredCompression,
	Subpacket.PrimaryUserId,
	Subpacket.KeyFlags,
	Subpacket.Features,
	Subpacket.EmbeddedSignature,
	Subpacket.IssuerFingerprint,
	Subpacket.PreferredAead,
	23,
	35,
]);

export async function sign(
	signer: Signer,
	type: number,
	hashedSubpackets: Uint8Array[],
	data: Uint8Array,
	created = Math.floor(Date.now() / 1000),
): Promise<Uint8Array<ArrayBuffer>> {
	const hash = Hash.SHA512;
	const area = concat(
		subpacket(Subpacket.Created, u32(created)),
		subpacket(Subpacket.IssuerFingerprint, concat(Uint8Array.of(signer.version), signer.fingerprint)),
		...hashedSubpackets,
	);
	const hashedPart = concat(Uint8Array.of(signer.version, type, signer.algorithm, hash), signer.version === 6 ? u32(area.length) : u16(area.length), area);
	const salt = signer.version === 6 ? random(saltLength(hash)) : new Uint8Array();
	const hashed = concat(salt, data, trailer(signer.version, hashedPart));
	const value = await digest(hash, hashed);
	const fields = await createSignature(signer.material, signer.secret, hash, value, hashed);

	if (signer.version === 6) {
		return packet(Tag.Signature, concat(hashedPart, u32(0), value.subarray(0, 2), Uint8Array.of(salt.length), salt, fields));
	}

	const unhashed = subpacket(Subpacket.IssuerKeyId, signer.keyId);
	return packet(Tag.Signature, concat(hashedPart, u16(unhashed.length), unhashed, value.subarray(0, 2), fields));
}

export function userIdText(bytes: Uint8Array): string {
	return decoder.decode(bytes);
}
