import { Ed448, X448 } from "@rabbit-company/curve448";
import Ed25519 from "@rabbit-company/ed25519";
import MlDsa from "@rabbit-company/ml-dsa";
import MlKem from "@rabbit-company/ml-kem";
import { concat, copy, encoder, fail, mpi, Reader, u16, u32, wipe } from "./bytes.ts";
import { digest, Hash } from "./hash.ts";
import { exportPrivateKey, exportPublicKey, readKey, unlockKey, type PgpKey } from "./keys.ts";
import { Aead, Cipher } from "./modes.ts";
import { packet, Tag } from "./packets.ts";
import { Algorithm, CURVE_OIDS, readPublicMaterial, readSecretMaterial, x25519Generate } from "./public-key.ts";
import { sign, SignatureType, Subpacket, subpacket, type Signer } from "./signature.ts";

export type KeyProfile = "curve25519" | "post-quantum";

export interface GenerateOptions {
	name?: string;
	email: string;
	profile?: KeyProfile;
	expiresInYears?: number;
	created?: Date;
}

export interface GeneratedKey {
	key: PgpKey;
	privateKey: string;
	publicKey: string;
	fingerprint: string;
}

interface Material {
	algorithm: number;
	publicEncoded: Uint8Array<ArrayBuffer>;
	secretEncoded: Uint8Array<ArrayBuffer>;
}

interface Built {
	version: 4 | 6;
	material: Material;
	publicBody: Uint8Array<ArrayBuffer>;
	fingerprint: Uint8Array<ArrayBuffer>;
	keyId: Uint8Array<ArrayBuffer>;
}

function oidField(oid: Uint8Array): Uint8Array<ArrayBuffer> {
	return concat(Uint8Array.of(oid.length), oid);
}

async function curve25519(): Promise<{ primary: Material; subkey: Material }> {
	const signing = await Ed25519.generateKeyPair();
	const agreement = await x25519Generate();
	const native = copy(agreement.secret);
	native[0] = native[0]! & 248;
	native[31] = native[31]! & 127;
	native[31] = native[31]! | 64;
	const reversed = Uint8Array.from(native).reverse();
	const primary: Material = {
		algorithm: Algorithm.EdDSALegacy,
		publicEncoded: concat(oidField(CURVE_OIDS.Ed25519Legacy), mpi(concat(Uint8Array.of(0x40), signing.publicKey))),
		secretEncoded: mpi(signing.secretKey),
	};
	const subkey: Material = {
		algorithm: Algorithm.ECDH,
		publicEncoded: concat(
			oidField(CURVE_OIDS.Curve25519Legacy),
			mpi(concat(Uint8Array.of(0x40), agreement.publicKey)),
			Uint8Array.of(3, 1, Hash.SHA256, Cipher.AES128),
		),
		secretEncoded: mpi(reversed),
	};
	wipe(signing.secretKey, agreement.secret, native, reversed);
	return { primary, subkey };
}

async function postQuantum(): Promise<{ primary: Material; subkey: Material }> {
	const ed = await Ed448.generateKeyPair();
	const mldsa = await MlDsa.ML_DSA_87.generateKeyPair();
	const x = await X448.generateKeyPair();
	const mlkem = await MlKem.ML_KEM_1024.generateKeyPair();
	const primary: Material = {
		algorithm: Algorithm.MLDSA87Ed448,
		publicEncoded: concat(ed.publicKey, mldsa.publicKey),
		secretEncoded: concat(ed.secretKey, mldsa.secretKey),
	};
	const subkey: Material = {
		algorithm: Algorithm.MLKEM1024X448,
		publicEncoded: concat(x.publicKey, mlkem.publicKey),
		secretEncoded: concat(x.secretKey, mlkem.secretKey),
	};
	wipe(ed.secretKey, mldsa.secretKey, x.secretKey, mlkem.secretKey);
	return { primary, subkey };
}

async function build(version: 4 | 6, created: number, material: Material): Promise<Built> {
	const length = version === 6 ? u32(material.publicEncoded.length) : new Uint8Array();
	const publicBody = concat(Uint8Array.of(version), u32(created), Uint8Array.of(material.algorithm), length, material.publicEncoded);
	const prefix = version === 6 ? concat(Uint8Array.of(0x9b), u32(publicBody.length)) : concat(Uint8Array.of(0x99), u16(publicBody.length));
	const fingerprint = await digest(version === 6 ? Hash.SHA256 : Hash.SHA1, prefix, publicBody);
	return { version, material, publicBody, fingerprint, keyId: version === 6 ? fingerprint.slice(0, 8) : fingerprint.slice(12) };
}

function hashData(built: Built): Uint8Array<ArrayBuffer> {
	return built.version === 6
		? concat(Uint8Array.of(0x9b), u32(built.publicBody.length), built.publicBody)
		: concat(Uint8Array.of(0x99), u16(built.publicBody.length), built.publicBody);
}

function secretBody(built: Built): Uint8Array<ArrayBuffer> {
	const secret = built.material.secretEncoded;
	if (built.version === 6) return concat(built.publicBody, Uint8Array.of(0), secret);
	const checksum = u16(secret.reduce((sum, byte) => (sum + byte) & 0xffff, 0));
	return concat(built.publicBody, Uint8Array.of(0), secret, checksum);
}

function signerOf(built: Built): Signer {
	const length = built.version === 6 ? built.material.publicEncoded.length : undefined;
	return {
		version: built.version,
		algorithm: built.material.algorithm,
		material: readPublicMaterial(new Reader(built.material.publicEncoded), built.material.algorithm, length),
		fingerprint: built.fingerprint,
		keyId: built.keyId,
		secret: readSecretMaterial(built.material.secretEncoded, built.material.algorithm),
	};
}

function userIdOf(name: string, email: string): string {
	const cleanName = name.trim();
	const cleanEmail = email.trim().toLowerCase();
	if (/[<>\r\n]/u.test(cleanName)) fail("The name cannot contain angle brackets or line breaks");
	if (!/^[^@<>\s]+@[^@<>\s]+\.[^@<>\s]+$/u.test(cleanEmail)) fail("The email address is not valid");
	return cleanName ? `${cleanName} <${cleanEmail}>` : `<${cleanEmail}>`;
}

export async function generateKey(options: GenerateOptions): Promise<GeneratedKey> {
	const profile = options.profile ?? "curve25519";
	const version = profile === "post-quantum" ? 6 : 4;
	const userId = userIdOf(options.name ?? "", options.email);
	const created = Math.floor((options.created ?? new Date()).getTime() / 1000);
	const years = options.expiresInYears ?? 0;
	let expires = 0;

	if (years > 0) {
		const end = new Date(created * 1000);
		end.setUTCFullYear(end.getUTCFullYear() + years);
		expires = Math.round(end.getTime() / 1000) - created;
	}

	const generated = profile === "post-quantum" ? await postQuantum() : await curve25519();
	const primary = await build(version, created, generated.primary);
	const subkey = await build(version, created, generated.subkey);
	const signer = signerOf(primary);
	const expiry = expires > 0 ? [subpacket(Subpacket.KeyExpires, u32(expires))] : [];
	const preferences = [
		subpacket(Subpacket.PreferredCiphers, Uint8Array.of(Cipher.AES256, Cipher.AES192, Cipher.AES128)),
		subpacket(Subpacket.PreferredHashes, Uint8Array.of(Hash.SHA512, Hash.SHA384, Hash.SHA256)),
		subpacket(Subpacket.PreferredCompression, Uint8Array.of(0, 2, 1)),
		subpacket(Subpacket.PreferredAead, Uint8Array.of(Cipher.AES256, Aead.OCB, Cipher.AES256, Aead.GCM)),
		subpacket(Subpacket.Features, Uint8Array.of(0x09)),
	];
	const flags = subpacket(Subpacket.KeyFlags, Uint8Array.of(0x03));
	const primaryData = hashData(primary);
	const userIdBytes = encoder.encode(userId);
	const userIdData = concat(primaryData, Uint8Array.of(0xb4), u32(userIdBytes.length), userIdBytes);
	const primaryUser = subpacket(Subpacket.PrimaryUserId, Uint8Array.of(1));

	const directKey = version === 6 ? await sign(signer, SignatureType.DirectKey, [flags, ...expiry, ...preferences], primaryData, created) : new Uint8Array();
	const certification =
		version === 6
			? await sign(signer, SignatureType.PositiveCertification, [primaryUser], userIdData, created)
			: await sign(signer, SignatureType.PositiveCertification, [flags, ...expiry, ...preferences, primaryUser], userIdData, created);
	const binding = await sign(
		signer,
		SignatureType.SubkeyBinding,
		[subpacket(Subpacket.KeyFlags, Uint8Array.of(0x0c)), ...expiry],
		concat(primaryData, hashData(subkey)),
		created,
	);
	const userIdPacket = packet(Tag.UserId, userIdBytes);
	const privateBlock = concat(
		packet(Tag.SecretKey, secretBody(primary)),
		directKey,
		userIdPacket,
		certification,
		packet(Tag.SecretSubkey, secretBody(subkey)),
		binding,
	);
	wipe(generated.primary.secretEncoded, generated.subkey.secretEncoded, signer.secret.raw, signer.secret.scalar);

	const key = await readKey(privateBlock);
	privateBlock.fill(0);
	await unlockKey(key, "");
	return {
		key,
		privateKey: await exportPrivateKey(key),
		publicKey: exportPublicKey(key),
		fingerprint: [...key.primary.fingerprint]
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("")
			.toUpperCase(),
	};
}
