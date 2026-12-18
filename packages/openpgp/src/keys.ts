import { concat, copy, decoder, encoder, equal, fail, random, Reader, readU32, toHex, u16, u32, wipe } from "./bytes.ts";
import { digest, Hash } from "./hash.ts";
import { Aead, cfb, Cipher, hkdf, keyLength, nonceLength, aeadDecrypt, aeadEncrypt } from "./modes.ts";
import { armor, binaryOrArmored, packet, readPackets, Tag, type Packet } from "./packets.ts";
import {
	algorithmName,
	canEncrypt,
	canSign,
	checkSecret,
	encodeSecretMaterial,
	readPublicMaterial,
	readSecretMaterial,
	wipeSecret,
	type PublicMaterial,
	type SecretMaterial,
} from "./public-key.ts";
import { deriveS2k, readS2k, type S2k } from "./s2k.ts";
import { hashedValue, parseSignature, SignatureType, Subpacket, verify, type Signature, type Signer } from "./signature.ts";

export interface SecretPart {
	usage: number;
	cipher?: number;
	aead?: number;
	s2k?: S2k;
	iv?: Uint8Array<ArrayBuffer>;
	data: Uint8Array<ArrayBuffer>;
	material?: SecretMaterial;
}

export interface KeyPacket {
	tag: number;
	version: 4 | 6;
	created: number;
	algorithm: number;
	material: PublicMaterial;
	publicBody: Uint8Array<ArrayBuffer>;
	fingerprint: Uint8Array<ArrayBuffer>;
	keyId: Uint8Array<ArrayBuffer>;
	secret?: SecretPart;
}

export interface UserId {
	text: string;
	email: string | undefined;
	signatures: Signature[];
	valid: boolean;
	revoked: boolean;
	primary: boolean;
	selfSignature?: Signature;
}

export interface Subkey {
	key: KeyPacket;
	signatures: Signature[];
	valid: boolean;
	revoked: boolean;
	flags: number | undefined;
	expires: number | undefined;
	binding?: Signature;
}

export interface PgpKey {
	primary: KeyPacket;
	directSignatures: Signature[];
	userIds: UserId[];
	subkeys: Subkey[];
	revoked: boolean;
	flags: number | undefined;
	expires: number | undefined;
	features: number;
	ciphers: number[];
	aeads: Array<[number, number]>;
	packets: Packet[];
}

export interface KeySummary {
	fingerprint: string;
	keyId: string;
	version: 4 | 6;
	created: string;
	expires: string | null;
	algorithm: string;
	userIds: string[];
	emails: string[];
	revoked: boolean;
	expired: boolean;
	canEncrypt: boolean;
	canSign: boolean;
	hasSecret: boolean;
	postQuantum: boolean;
}

function fingerprintInput(version: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
	return version === 6 ? concat(Uint8Array.of(0x9b), u32(body.length), body) : concat(Uint8Array.of(0x99), u16(body.length), body);
}

export function keyHashData(key: KeyPacket): Uint8Array<ArrayBuffer> {
	return fingerprintInput(key.version, key.publicBody);
}

async function parseKeyPacket(item: Packet): Promise<KeyPacket> {
	const reader = new Reader(item.body);
	const version = reader.byte();
	if (version !== 4 && version !== 6) fail(`Version ${version} keys are not supported. RabbitMail reads version 4 and 6 keys`);
	const created = reader.u32();
	const algorithm = reader.byte();
	const length = version === 6 ? reader.u32() : undefined;
	const start = reader.offset;
	const material = readPublicMaterial(reader, algorithm, length);
	if (length !== undefined && reader.offset - start !== length) fail("The key material has the wrong length");
	const publicBody = Uint8Array.from(item.body.subarray(0, reader.offset));
	const fingerprint = await digest(version === 6 ? Hash.SHA256 : Hash.SHA1, fingerprintInput(version, publicBody));
	const keyId = version === 6 ? fingerprint.slice(0, 8) : fingerprint.slice(12);
	const key: KeyPacket = { tag: item.tag, version, created, algorithm, material, publicBody, fingerprint, keyId };

	if (item.tag === Tag.SecretKey || item.tag === Tag.SecretSubkey) {
		key.secret = readSecretPart(reader, version);
	}

	return key;
}

function readSecretPart(reader: Reader, version: number): SecretPart {
	const usage = reader.byte();
	const part: SecretPart = { usage, data: new Uint8Array() };

	if (usage === 0) {
		part.data = reader.rest();
		return part;
	}

	if (version === 6) reader.byte();

	if (usage === 253 || usage === 254 || usage === 255) {
		part.cipher = reader.byte();
		if (usage === 253) part.aead = reader.byte();
		if (version === 6 && usage !== 255) reader.byte();
		part.s2k = readS2k(reader);
	} else {
		part.cipher = usage;
	}

	if (part.s2k?.type === 101) {
		part.data = reader.rest();
		return part;
	}

	part.iv = reader.take(usage === 253 ? nonceLength(part.aead!) : 16);
	part.data = reader.rest();
	return part;
}

function emailOf(text: string): string | undefined {
	const angle = /<([^<>\s]+@[^<>\s]+)>/u.exec(text);
	const candidate = angle?.[1] ?? (/^[^\s<>@]+@[^\s<>@]+$/u.test(text.trim()) ? text.trim() : undefined);
	return candidate?.toLowerCase();
}

function newest(signatures: Signature[]): Signature | undefined {
	return [...signatures].sort((left, right) => right.created - left.created)[0];
}

function expiresAt(signature: Signature | undefined, created: number): number | undefined {
	const value = signature && hashedValue(signature, Subpacket.KeyExpires);
	if (!value) return undefined;
	const seconds = readU32(value, 0);
	return seconds === 0 ? undefined : created + seconds;
}

function signatureExpired(signature: Signature, now: number): boolean {
	const value = hashedValue(signature, Subpacket.SignatureExpires);
	if (!value) return false;
	const seconds = readU32(value, 0);
	return seconds !== 0 && signature.created + seconds < now;
}

function issuedBy(signature: Signature, key: KeyPacket): boolean {
	if (signature.issuerFingerprint) return signature.issuerFingerprint === toHex(key.fingerprint);
	if (signature.issuerKeyId) return signature.issuerKeyId === toHex(key.keyId);
	return true;
}

async function validSelf(signature: Signature, primary: KeyPacket, data: Uint8Array, now: number): Promise<boolean> {
	if (!issuedBy(signature, primary) || signature.created > now + 600 || signatureExpired(signature, now)) return false;
	return verify(signature, primary.material, data);
}

async function buildKey(group: Packet[], now: number): Promise<PgpKey> {
	const primary = await parseKeyPacket(group[0]!);
	const primaryData = keyHashData(primary);
	const directSignatures: Signature[] = [];
	const userIds: UserId[] = [];
	const subkeys: Subkey[] = [];
	const revocations: Signature[] = [];
	let current: { kind: "user"; value: UserId } | { kind: "subkey"; value: Subkey } | { kind: "attribute" } | null = null;

	for (const item of group.slice(1)) {
		if (item.tag === Tag.Signature) {
			let signature: Signature;

			try {
				signature = parseSignature(item.body);
			} catch {
				continue;
			}

			if (current === null) {
				if (signature.type === SignatureType.KeyRevocation) revocations.push(signature);
				else directSignatures.push(signature);
			} else if (current.kind !== "attribute") {
				current.value.signatures.push(signature);
			}
		} else if (item.tag === Tag.UserId) {
			const text = decoder.decode(item.body);
			const value: UserId = { text, email: emailOf(text), signatures: [], valid: false, revoked: false, primary: false };
			userIds.push(value);
			current = { kind: "user", value };
		} else if (item.tag === Tag.UserAttribute) {
			current = { kind: "attribute" };
		} else if (item.tag === Tag.PublicSubkey || item.tag === Tag.SecretSubkey) {
			let key: KeyPacket;

			try {
				key = await parseKeyPacket(item);
			} catch {
				current = { kind: "attribute" };
				continue;
			}

			const value: Subkey = { key, signatures: [], valid: false, revoked: false, flags: undefined, expires: undefined };
			subkeys.push(value);
			current = { kind: "subkey", value };
		}
	}

	let revoked = false;

	for (const signature of revocations) {
		if (await validSelf(signature, primary, primaryData, now)) revoked = true;
	}

	const validDirect: Signature[] = [];

	for (const signature of directSignatures) {
		if (signature.type === SignatureType.DirectKey && (await validSelf(signature, primary, primaryData, now))) validDirect.push(signature);
	}

	for (const user of userIds) {
		const bytes = encoder.encode(user.text);
		const data = concat(primaryData, Uint8Array.of(0xb4), u32(bytes.length), bytes);
		const certifications: Signature[] = [];
		const userRevocations: Signature[] = [];

		for (const signature of user.signatures) {
			if (signature.type >= SignatureType.GenericCertification && signature.type <= SignatureType.PositiveCertification) {
				if (await validSelf(signature, primary, data, now)) certifications.push(signature);
			} else if (signature.type === SignatureType.CertificationRevocation) {
				if (await validSelf(signature, primary, data, now)) userRevocations.push(signature);
			}
		}

		const selfSignature = newest(certifications);
		if (selfSignature) user.selfSignature = selfSignature;
		user.valid = selfSignature !== undefined;
		user.revoked = userRevocations.some((signature) => !user.selfSignature || signature.created >= user.selfSignature.created);
		user.primary = Boolean(user.selfSignature && hashedValue(user.selfSignature, Subpacket.PrimaryUserId)?.[0]);
	}

	for (const subkey of subkeys) {
		const data = concat(primaryData, keyHashData(subkey.key));
		const bindings: Signature[] = [];

		for (const signature of subkey.signatures) {
			if (signature.type === SignatureType.SubkeyBinding) {
				if (await validSelf(signature, primary, data, now)) bindings.push(signature);
			} else if (signature.type === SignatureType.SubkeyRevocation) {
				if (await validSelf(signature, primary, data, now)) subkey.revoked = true;
			}
		}

		const binding = newest(bindings);

		if (binding) {
			const flags = hashedValue(binding, Subpacket.KeyFlags);
			subkey.flags = flags?.[0];
			subkey.expires = expiresAt(binding, subkey.key.created);
			subkey.binding = binding;
			subkey.valid = true;

			if (subkey.flags !== undefined && subkey.flags & 0x02) {
				subkey.valid = await backSigned(binding, primaryData, subkey.key, now);
			}
		}
	}

	const activeUsers = userIds.filter((user) => user.valid && !user.revoked);
	const primaryUser = activeUsers.find((user) => user.primary) ?? newestUser(activeUsers);
	const settings = primary.version === 6 ? newest(validDirect) : (primaryUser?.selfSignature ?? newest(validDirect));
	const flags = settings && hashedValue(settings, Subpacket.KeyFlags);
	const features = settings && hashedValue(settings, Subpacket.Features);
	const ciphers = settings && hashedValue(settings, Subpacket.PreferredCiphers);
	const aeads = settings && hashedValue(settings, Subpacket.PreferredAead);

	return {
		primary,
		directSignatures: validDirect,
		userIds,
		subkeys,
		revoked,
		flags: flags?.[0],
		expires: expiresAt(settings, primary.created),
		features: features?.[0] ?? 0,
		ciphers: ciphers ? [...ciphers] : [],
		aeads: aeads ? Array.from({ length: Math.floor(aeads.length / 2) }, (_, index) => [aeads[index * 2]!, aeads[index * 2 + 1]!] as [number, number]) : [],
		packets: group,
	};
}

function newestUser(users: UserId[]): UserId | undefined {
	return [...users].sort((left, right) => (right.selfSignature?.created ?? 0) - (left.selfSignature?.created ?? 0))[0];
}

async function backSigned(binding: Signature, primaryData: Uint8Array, subkey: KeyPacket, now: number): Promise<boolean> {
	const embedded = [...binding.hashed, ...binding.unhashed].find((item) => item.type === Subpacket.EmbeddedSignature);
	if (!embedded) return false;

	try {
		const signature = parseSignature(embedded.data);
		if (signature.type !== SignatureType.PrimaryKeyBinding || signatureExpired(signature, now)) return false;
		return verify(signature, subkey.material, concat(primaryData, keyHashData(subkey)));
	} catch {
		return false;
	}
}

export async function readKeys(input: string | Uint8Array, now = Math.floor(Date.now() / 1000)): Promise<PgpKey[]> {
	const packets = readPackets(binaryOrArmored(input));
	const groups: Packet[][] = [];

	for (const item of packets) {
		if (item.tag === Tag.PublicKey || item.tag === Tag.SecretKey) groups.push([item]);
		else if (groups.length > 0) groups.at(-1)!.push(item);
	}

	if (groups.length === 0) fail("No OpenPGP key was found");
	const keys: PgpKey[] = [];

	for (const group of groups) {
		const key = await buildKey(group, now);

		for (const item of [key.primary, ...key.subkeys.map((subkey) => subkey.key)]) {
			if (item.secret?.usage === 0) await unlockPart(item, "");
		}

		keys.push(key);
	}

	return keys;
}

export async function readKey(input: string | Uint8Array): Promise<PgpKey> {
	const keys = await readKeys(input);
	if (keys.length !== 1) fail("Expected exactly one OpenPGP key");
	return keys[0]!;
}

function usable(expires: number | undefined, now: number): boolean {
	return expires === undefined || expires > now;
}

export function encryptionKeys(key: PgpKey, now = Math.floor(Date.now() / 1000), allowExpired = false): KeyPacket[] {
	if (!allowExpired && (key.revoked || !usable(key.expires, now))) return [];
	const subkeys = key.subkeys
		.filter((subkey) => subkey.valid && !subkey.revoked && (allowExpired || usable(subkey.expires, now)))
		.filter((subkey) => (subkey.flags === undefined ? canEncrypt(subkey.key.algorithm) : (subkey.flags & 0x0c) !== 0 && canEncrypt(subkey.key.algorithm)))
		.sort((left, right) => right.key.created - left.key.created)
		.map((subkey) => subkey.key);
	const primary = key.flags === undefined ? canEncrypt(key.primary.algorithm) : (key.flags & 0x0c) !== 0 && canEncrypt(key.primary.algorithm);
	return allowExpired ? [...subkeys, ...(primary ? [key.primary] : [])] : subkeys.length > 0 ? [subkeys[0]!] : primary ? [key.primary] : [];
}

export function signingKeys(key: PgpKey, now = Math.floor(Date.now() / 1000)): KeyPacket[] {
	if (key.revoked || !usable(key.expires, now)) return [];
	const subkeys = key.subkeys
		.filter(
			(subkey) =>
				subkey.valid &&
				!subkey.revoked &&
				usable(subkey.expires, now) &&
				subkey.flags !== undefined &&
				(subkey.flags & 0x02) !== 0 &&
				canSign(subkey.key.algorithm),
		)
		.sort((left, right) => right.key.created - left.key.created)
		.map((subkey) => subkey.key);
	const primary = (key.flags === undefined || (key.flags & 0x02) !== 0) && canSign(key.primary.algorithm);
	return [...(primary ? [key.primary] : []), ...subkeys];
}

export function verificationKeys(key: PgpKey): KeyPacket[] {
	const subkeys = key.subkeys
		.filter((subkey) => subkey.valid && (subkey.flags === undefined || (subkey.flags & 0x02) !== 0) && canSign(subkey.key.algorithm))
		.map((subkey) => subkey.key);
	return [...(canSign(key.primary.algorithm) ? [key.primary] : []), ...subkeys];
}

export function hasSecret(key: PgpKey): boolean {
	return key.primary.secret !== undefined || key.subkeys.some((subkey) => subkey.key.secret !== undefined);
}

export function isLocked(key: PgpKey): boolean {
	return [key.primary, ...key.subkeys.map((subkey) => subkey.key)].some(
		(item) => item.secret && item.secret.usage !== 0 && item.secret.s2k?.type !== 101 && !item.secret.material,
	);
}

export function summarize(key: PgpKey, now = Math.floor(Date.now() / 1000)): KeySummary {
	const active = key.userIds.filter((user) => user.valid && !user.revoked);
	const expired = key.expires !== undefined && key.expires <= now;
	return {
		fingerprint: toHex(key.primary.fingerprint).toUpperCase(),
		keyId: toHex(key.primary.keyId).toUpperCase(),
		version: key.primary.version,
		created: new Date(key.primary.created * 1000).toISOString(),
		expires: key.expires === undefined ? null : new Date(key.expires * 1000).toISOString(),
		algorithm: [
			algorithmName(key.primary.algorithm, key.primary.material),
			...new Set(key.subkeys.filter((subkey) => subkey.valid).map((subkey) => algorithmName(subkey.key.algorithm, subkey.key.material))),
		].join(", "),
		userIds: active.map((user) => user.text),
		emails: [...new Set(active.map((user) => user.email).filter((email): email is string => email !== undefined))],
		revoked: key.revoked,
		expired,
		canEncrypt: encryptionKeys(key, now).length > 0,
		canSign: signingKeys(key, now).length > 0,
		hasSecret: hasSecret(key),
		postQuantum: [key.primary, ...key.subkeys.map((subkey) => subkey.key)].some(
			(item) => item.algorithm >= 30 && item.algorithm <= 36 && item.algorithm !== 32 && item.algorithm !== 33 && item.algorithm !== 34,
		),
	};
}

function secretChecksum(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return u16(bytes.reduce((sum, byte) => (sum + byte) & 0xffff, 0));
}

async function unlockPart(key: KeyPacket, passphrase: string): Promise<SecretMaterial> {
	const part = key.secret ?? fail("This key has no secret part");
	if (part.material) return part.material;
	if (part.s2k?.type === 101) fail("This secret key is stored on a smartcard or was exported without its secret part");
	let plaintext: Uint8Array<ArrayBuffer>;

	if (part.usage === 0) {
		plaintext = key.version === 4 ? part.data.slice(0, -2) : copy(part.data);
		if (key.version === 4 && !equal(secretChecksum(plaintext), part.data.subarray(part.data.length - 2))) fail("The secret key checksum does not match");
	} else {
		if (!part.s2k) fail("This key uses an obsolete protection that RabbitMail cannot read");
		const length = keyLength(part.cipher!);
		const derived = await deriveS2k(part.s2k, passphrase, length);

		if (part.usage === 253) {
			const info = Uint8Array.of(0xc0 | key.tag, key.version, part.cipher!, part.aead!);
			const aeadKey = await hkdf("SHA-256", derived, new Uint8Array(), info, length);
			try {
				plaintext = await aeadDecrypt(part.aead!, aeadKey, part.iv!, part.data, concat(Uint8Array.of(0xc0 | key.tag), key.publicBody));
			} catch {
				return fail("The passphrase is wrong");
			} finally {
				wipe(aeadKey, derived);
			}
		} else {
			const decrypted = cfb(derived, part.iv!, part.data, true);
			derived.fill(0);

			if (part.usage === 254) {
				plaintext = decrypted.slice(0, -20);
				const check = await digest(Hash.SHA1, plaintext);
				if (!equal(check, decrypted.subarray(decrypted.length - 20))) {
					decrypted.fill(0);
					plaintext.fill(0);
					fail("The passphrase is wrong");
				}
			} else {
				plaintext = decrypted.slice(0, -2);
				if (!equal(secretChecksum(plaintext), decrypted.subarray(decrypted.length - 2))) {
					decrypted.fill(0);
					fail("The passphrase is wrong");
				}
			}

			decrypted.fill(0);
		}
	}

	const material = readSecretMaterial(plaintext, key.algorithm);
	plaintext.fill(0);
	if (!(await checkSecret(key.material, material))) fail("The secret key does not match its public key");
	part.material = material;
	return material;
}

export async function unlockKey(key: PgpKey, passphrase = ""): Promise<void> {
	for (const item of [key.primary, ...key.subkeys.map((subkey) => subkey.key)]) {
		if (item.secret && item.secret.s2k?.type !== 101) await unlockPart(item, passphrase);
	}
}

export function lockKey(key: PgpKey): void {
	for (const item of [key.primary, ...key.subkeys.map((subkey) => subkey.key)]) {
		if (item.secret?.material) {
			wipeSecret(item.secret.material);
			delete item.secret.material;
		}
	}
}

export function secretOf(key: KeyPacket): SecretMaterial {
	return key.secret?.material ?? fail("Unlock the secret key first");
}

export function signerOf(key: KeyPacket): Signer {
	return { version: key.version, algorithm: key.algorithm, material: key.material, fingerprint: key.fingerprint, keyId: key.keyId, secret: secretOf(key) };
}

async function protectPart(key: KeyPacket, passphrase: string): Promise<Uint8Array<ArrayBuffer>> {
	const material = encodeSecretMaterial(key.algorithm, secretOf(key));

	try {
		if (!passphrase) {
			return key.version === 6
				? concat(key.publicBody, Uint8Array.of(0), material)
				: concat(key.publicBody, Uint8Array.of(0), material, secretChecksum(material));
		}

		const s2k = concat(Uint8Array.of(3, Hash.SHA256), random(8), Uint8Array.of(0xff));
		const parsed = readS2k(new Reader(s2k));
		const derived = await deriveS2k(parsed, passphrase, 32);

		if (key.version === 6) {
			const nonce = random(nonceLength(Aead.OCB));
			const info = Uint8Array.of(0xc0 | key.tag, 6, Cipher.AES256, Aead.OCB);
			const aeadKey = await hkdf("SHA-256", derived, new Uint8Array(), info, 32);
			const encrypted = await aeadEncrypt(Aead.OCB, aeadKey, nonce, material, concat(Uint8Array.of(0xc0 | key.tag), key.publicBody));
			wipe(aeadKey, derived);
			return concat(key.publicBody, Uint8Array.of(253, 3 + s2k.length + nonce.length, Cipher.AES256, Aead.OCB, s2k.length), s2k, nonce, encrypted);
		}

		const iv = random(16);
		const encrypted = cfb(derived, iv, concat(material, await digest(Hash.SHA1, material)), false);
		derived.fill(0);
		return concat(key.publicBody, Uint8Array.of(254, Cipher.AES256), s2k, iv, encrypted);
	} finally {
		material.fill(0);
	}
}

export async function exportPrivateKey(key: PgpKey, passphrase = ""): Promise<string> {
	const parts: Uint8Array[] = [];

	for (const item of key.packets) {
		if (item.tag === Tag.SecretKey || item.tag === Tag.SecretSubkey) {
			const parsed =
				item.tag === Tag.SecretKey
					? key.primary
					: key.subkeys.find((subkey) => equal(subkey.key.publicBody, item.body.subarray(0, subkey.key.publicBody.length)))?.key;
			if (!parsed || !parsed.secret) fail("A subkey could not be exported");
			if (parsed.secret.s2k?.type === 101) {
				parts.push(packet(item.tag, item.body));
				continue;
			}
			parts.push(packet(item.tag, await protectPart(parsed, passphrase)));
		} else if (item.tag !== Tag.Trust) {
			parts.push(packet(item.tag, item.body));
		}
	}

	return armor("PRIVATE KEY BLOCK", concat(...parts), key.primary.version === 4);
}

export function exportPublicKey(key: PgpKey, binary?: false): string;
export function exportPublicKey(key: PgpKey, binary: true): Uint8Array<ArrayBuffer>;
export function exportPublicKey(key: PgpKey, binary = false): string | Uint8Array<ArrayBuffer> {
	const parts = key.packets
		.filter((item) => item.tag !== Tag.Trust)
		.map((item) => {
			if (item.tag === Tag.SecretKey) return packet(Tag.PublicKey, key.primary.publicBody);
			if (item.tag === Tag.SecretSubkey) {
				const subkey = key.subkeys.find((candidate) => equal(item.body.subarray(0, candidate.key.publicBody.length), candidate.key.publicBody));
				return packet(Tag.PublicSubkey, subkey ? subkey.key.publicBody : item.body);
			}
			return packet(item.tag, item.body);
		});
	const bytes = concat(...parts);
	return binary ? bytes : armor("PUBLIC KEY BLOCK", bytes, key.primary.version === 4);
}

export function fingerprintHex(key: PgpKey): string {
	return toHex(key.primary.fingerprint).toUpperCase();
}

export function preferredCipher(keys: PgpKey[]): number {
	for (const candidate of [Cipher.AES256, Cipher.AES192, Cipher.AES128]) {
		if (keys.every((key) => key.ciphers.length === 0 || key.ciphers.includes(candidate))) return candidate;
	}

	return Cipher.AES128;
}

export function supportsSeipdV2(key: PgpKey): boolean {
	return key.primary.version === 6 || (key.features & 0x08) !== 0;
}
