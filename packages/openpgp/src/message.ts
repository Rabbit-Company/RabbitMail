import { concat, copy, decoder, encoder, equal, fail, random, Reader, toHex, u32, u64, wipe } from "./bytes.ts";
import { digest, Hash } from "./hash.ts";
import {
	encryptionKeys,
	keyHashData,
	preferredCipher,
	secretOf,
	signerOf,
	signingKeys,
	summarize,
	supportsSeipdV2,
	verificationKeys,
	type KeyPacket,
	type PgpKey,
} from "./keys.ts";
import { Aead, aeadDecrypt, aeadEncrypt, cfb, Cipher, hkdf, keyLength, nonceLength } from "./modes.ts";
import { armor, binaryOrArmored, dearmor, packet, readPackets, Tag, type Packet } from "./packets.ts";
import { Algorithm, algorithmName, decryptSessionKey, encryptSessionKey } from "./public-key.ts";
import { parseSignature, sign, SignatureType, verify, type Signature } from "./signature.ts";

const CHUNK_OCTET = 16;
const MAX_DECOMPRESSED = 256 * 1024 * 1024;

export interface EncryptOptions {
	data: Uint8Array;
	recipients: PgpKey[];
	hiddenRecipients?: PgpKey[];
	signingKey?: PgpKey;
	armored?: boolean;
	filename?: string;
}

export interface SignatureResult {
	keyId: string;
	fingerprint: string | undefined;
	valid: boolean | null;
	created: string | null;
	signer: PgpKey | undefined;
	signingKey?: KeyUse;
	signatureVersion: number;
	signatureAlgorithm: string;
	hashAlgorithm: string;
}

export interface KeyUse {
	primaryFingerprint: string;
	fingerprint: string;
	version: 4 | 6;
	algorithm: string;
	postQuantum: boolean;
}

export interface DecryptResult {
	data: Uint8Array<ArrayBuffer>;
	filename: string;
	signatures: SignatureResult[];
	decryptedWith: string;
	decryptionKey: KeyUse;
}

function keyUse(primary: PgpKey, packet: KeyPacket): KeyUse {
	return {
		primaryFingerprint: toHex(primary.primary.fingerprint).toUpperCase(),
		fingerprint: toHex(packet.fingerprint).toUpperCase(),
		version: packet.version,
		algorithm: algorithmName(packet.algorithm, packet.material),
		postQuantum:
			packet.algorithm === Algorithm.MLDSA65Ed25519 ||
			packet.algorithm === Algorithm.MLDSA87Ed448 ||
			packet.algorithm === Algorithm.MLKEM768X25519 ||
			packet.algorithm === Algorithm.MLKEM1024X448,
	};
}

function hashName(hash: number): string {
	return (
		(
			{
				[Hash.SHA1]: "SHA-1",
				[Hash.SHA256]: "SHA-256",
				[Hash.SHA384]: "SHA-384",
				[Hash.SHA512]: "SHA-512",
				[Hash.SHA3_256]: "SHA3-256",
				[Hash.SHA3_512]: "SHA3-512",
			} as Record<number, string>
		)[hash] ?? `Hash ${hash}`
	);
}

function literal(data: Uint8Array, filename: string): Uint8Array<ArrayBuffer> {
	const name = encoder.encode(filename).subarray(0, 255);
	return packet(Tag.Literal, concat(Uint8Array.of(0x62, name.length), name, u32(0), data));
}

function onePass(signer: KeyPacket, salt: Uint8Array | undefined): Uint8Array<ArrayBuffer> {
	if (signer.version === 6) {
		return packet(
			Tag.OnePassSignature,
			concat(Uint8Array.of(6, SignatureType.Binary, Hash.SHA512, signer.algorithm, salt!.length), salt!, signer.fingerprint, Uint8Array.of(1)),
		);
	}

	return packet(Tag.OnePassSignature, concat(Uint8Array.of(3, SignatureType.Binary, Hash.SHA512, signer.algorithm), signer.keyId, Uint8Array.of(1)));
}

async function signedLiteral(data: Uint8Array, filename: string, signingKey: PgpKey | undefined): Promise<Uint8Array<ArrayBuffer>> {
	const literalPacket = literal(data, filename);
	if (!signingKey) return literalPacket;
	const signer = signingKeys(signingKey)[0] ?? fail("The signing key cannot sign");
	const signature = await sign(signerOf(signer), SignatureType.Binary, [], data);
	const parsed = parseSignature(readPackets(signature)[0]!.body);
	return concat(onePass(signer, signer.version === 6 ? parsed.salt : undefined), literalPacket, signature);
}

function chunkSize(octet: number): number {
	return 2 ** (octet + 6);
}

async function seipdV2(sessionKey: Uint8Array, cipher: number, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const mode = Aead.OCB;
	const salt = random(32);
	const header = Uint8Array.of(0xc0 | Tag.SEIPD, 2, cipher, mode, CHUNK_OCTET);
	const length = keyLength(cipher);
	const ivLength = nonceLength(mode) - 8;
	const derived = await hkdf("SHA-256", sessionKey, salt, header, length + ivLength);
	const key = derived.subarray(0, length);
	const iv = derived.subarray(length);
	const size = chunkSize(CHUNK_OCTET);
	const parts: Uint8Array[] = [];
	let index = 0;

	for (let offset = 0; offset < plaintext.length; offset += size, index += 1) {
		parts.push(await aeadEncrypt(mode, key, concat(iv, u64(index)), plaintext.subarray(offset, offset + size), header));
	}

	parts.push(await aeadEncrypt(mode, key, concat(iv, u64(index)), new Uint8Array(), concat(header, u64(plaintext.length))));
	derived.fill(0);
	return packet(Tag.SEIPD, concat(header.subarray(1), salt, ...parts));
}

async function seipdV1(sessionKey: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const prefix = random(16);
	const fullPrefix = concat(prefix, prefix.subarray(14));
	const body = concat(fullPrefix, plaintext, Uint8Array.of(0xd3, 0x14));
	const mdc = await digest(Hash.SHA1, body);
	const encrypted = cfb(sessionKey, new Uint8Array(16), concat(body, mdc), false);
	body.fill(0);
	return packet(Tag.SEIPD, concat(Uint8Array.of(1), encrypted));
}

async function pkesk(recipient: KeyPacket, sessionKey: Uint8Array, cipher: number, version: 3 | 6, hidden: boolean): Promise<Uint8Array<ArrayBuffer>> {
	const fields = await encryptSessionKey(recipient.material, recipient.fingerprint, sessionKey, version === 3 ? cipher : null);

	if (version === 6) {
		const target = hidden ? new Uint8Array() : concat(Uint8Array.of(recipient.version), recipient.fingerprint);
		return packet(Tag.PKESK, concat(Uint8Array.of(6, target.length), target, Uint8Array.of(recipient.algorithm), fields));
	}

	return packet(Tag.PKESK, concat(Uint8Array.of(3), hidden ? new Uint8Array(8) : recipient.keyId, Uint8Array.of(recipient.algorithm), fields));
}

export async function encrypt(options: EncryptOptions): Promise<string | Uint8Array<ArrayBuffer>> {
	const hidden = options.hiddenRecipients ?? [];
	const everyone = [...options.recipients, ...hidden];
	if (everyone.length === 0) fail("Add at least one recipient key");
	const targets = everyone.map((key) => ({
		key,
		packet: encryptionKeys(key)[0] ?? fail(`The key ${toHex(key.primary.fingerprint).toUpperCase()} cannot encrypt. It may be expired or revoked`),
	}));
	const v2 = everyone.every(supportsSeipdV2);

	if (!v2 && everyone.some((key) => key.primary.version === 6)) {
		const newer = everyone.filter((key) => key.primary.version === 6).flatMap((key) => summarize(key).emails.slice(0, 1));
		const older = everyone.filter((key) => !supportsSeipdV2(key)).flatMap((key) => summarize(key).emails.slice(0, 1));
		fail(
			`No single encrypted message can be read by both ${newer.join(", ")} and ${older.join(", ")}, because their keys support different OpenPGP versions. Send them separate messages`,
		);
	}
	const cipher = v2 ? Cipher.AES256 : preferredCipher(everyone);
	const sessionKey = random(keyLength(cipher));
	const inner = await signedLiteral(options.data, options.filename ?? "", options.signingKey);
	const packets: Uint8Array[] = [];

	try {
		for (const target of targets) {
			packets.push(await pkesk(target.packet, sessionKey, cipher, v2 ? 6 : 3, hidden.includes(target.key)));
		}

		packets.push(v2 ? await seipdV2(sessionKey, cipher, inner) : await seipdV1(sessionKey, inner));
	} finally {
		sessionKey.fill(0);
		inner.fill(0);
	}

	const bytes = concat(...packets);
	return options.armored === false ? bytes : armor("MESSAGE", bytes, !v2);
}

async function decryptSeipd(body: Uint8Array, sessionKey: Uint8Array, cipher: number | null): Promise<Uint8Array<ArrayBuffer>> {
	const reader = new Reader(body);
	const version = reader.byte();

	if (version === 1) {
		if (cipher === null) fail("The message does not say which cipher it uses");
		const decrypted = cfb(sessionKey, new Uint8Array(16), body.subarray(1), true);
		if (decrypted.length < 18 + 22) fail("The encrypted message is too short");
		const mdc = decrypted.subarray(decrypted.length - 20);
		const check = await digest(Hash.SHA1, decrypted.subarray(0, decrypted.length - 20));
		if (decrypted[decrypted.length - 22] !== 0xd3 || decrypted[decrypted.length - 21] !== 0x14 || !equal(check, mdc)) {
			decrypted.fill(0);
			fail("The message was changed after it was encrypted");
		}
		const result = decrypted.slice(18, decrypted.length - 22);
		decrypted.fill(0);
		return result;
	}

	if (version !== 2) fail(`Encrypted data version ${version} is not supported`);
	const symmetric = reader.byte();
	const mode = reader.byte();
	const octet = reader.byte();
	if (octet > 16) fail("The encrypted message uses an invalid chunk size");
	const salt = reader.take(32);
	const header = Uint8Array.of(0xc0 | Tag.SEIPD, 2, symmetric, mode, octet);
	const length = keyLength(symmetric);
	if (sessionKey.length !== length) fail("The session key does not fit the message cipher");
	const derived = await hkdf("SHA-256", sessionKey, salt, header, length + nonceLength(mode) - 8);
	const key = derived.subarray(0, length);
	const iv = derived.subarray(length);
	const result = await chunks(
		reader.rest(),
		chunkSize(octet),
		mode,
		key,
		(index) => concat(iv, u64(index)),
		() => header,
		(total) => concat(header, u64(total)),
	);
	derived.fill(0);
	return result;
}

async function decryptAeadPacket(body: Uint8Array, sessionKey: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const reader = new Reader(body);
	if (reader.byte() !== 1) fail("This AEAD encrypted data version is not supported");
	const symmetric = reader.byte();
	const mode = reader.byte();
	const octet = reader.byte();
	if (octet > 56) fail("The encrypted message uses an invalid chunk size");
	const iv = reader.take(nonceLength(mode));
	if (sessionKey.length !== keyLength(symmetric)) fail("The session key does not fit the message cipher");
	const header = Uint8Array.of(0xc0 | Tag.AeadEncrypted, 1, symmetric, mode, octet);
	const nonce = (index: number) => {
		const value = copy(iv);
		const counter = u64(index);
		for (let byte = 0; byte < 8; byte += 1) value[value.length - 8 + byte] = value[value.length - 8 + byte]! ^ counter[byte]!;
		return value;
	};
	return chunks(
		reader.rest(),
		chunkSize(octet),
		mode,
		sessionKey,
		nonce,
		(index) => concat(header, u64(index)),
		(total, index) => concat(header, u64(index), u64(total)),
	);
}

async function chunks(
	data: Uint8Array,
	size: number,
	mode: number,
	key: Uint8Array,
	nonce: (index: number) => Uint8Array,
	associated: (index: number) => Uint8Array,
	final: (total: number, index: number) => Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
	const tag = 16;
	if (data.length < tag) fail("The encrypted message is too short");
	const body = data.subarray(0, data.length - tag);
	const parts: Uint8Array[] = [];
	let total = 0;
	let index = 0;

	for (let offset = 0; offset < body.length; offset += size + tag, index += 1) {
		const plain = await aeadDecrypt(mode, key, nonce(index), body.subarray(offset, offset + size + tag), associated(index));
		parts.push(plain);
		total += plain.length;
	}

	await aeadDecrypt(mode, key, nonce(index), data.subarray(data.length - tag), final(total, index));
	return concat(...parts);
}

async function decompress(body: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const algorithm = body[0];
	if (algorithm === 0) return copy(body.subarray(1));
	if (algorithm !== 1 && algorithm !== 2) fail(algorithm === 3 ? "BZip2 compressed messages are not supported" : "The message uses an unknown compression");
	const stream = new Blob([copy(body.subarray(1))]).stream().pipeThrough(new DecompressionStream(algorithm === 1 ? "deflate-raw" : "deflate"));
	const reader = stream.getReader();
	const parts: Uint8Array[] = [];
	let total = 0;

	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.length;
		if (total > MAX_DECOMPRESSED) {
			await reader.cancel();
			fail("The compressed message is too large");
		}
		parts.push(value);
	}

	return concat(...parts);
}

interface Unpacked {
	data: Uint8Array<ArrayBuffer>;
	filename: string;
	signatures: Signature[];
}

async function unpack(packets: Packet[], depth = 0): Promise<Unpacked> {
	if (depth > 8) fail("The message is nested too deeply");
	const signatures: Signature[] = [];
	let found: Unpacked | undefined;

	for (const item of packets) {
		if (item.tag === Tag.Compressed) {
			const inner = await unpack(readPackets(await decompress(item.body)), depth + 1);
			found = inner;
			signatures.push(...inner.signatures);
		} else if (item.tag === Tag.Literal) {
			if (found) fail("The message has more than one literal part");
			const reader = new Reader(item.body);
			reader.byte();
			const filename = decoder.decode(reader.sized());
			reader.u32();
			found = { data: reader.rest(), filename, signatures: [] };
		} else if (item.tag === Tag.Signature) {
			try {
				signatures.push(parseSignature(item.body));
			} catch {
				continue;
			}
		} else if (item.tag !== Tag.OnePassSignature && item.tag !== Tag.Marker && item.tag !== Tag.Padding) {
			fail("The decrypted message has an unexpected structure");
		}
	}

	if (!found) fail("The message has no content");
	return { ...found, signatures };
}

export async function checkSignatures(signatures: Signature[], data: Uint8Array, verificationKeysIn: PgpKey[]): Promise<SignatureResult[]> {
	const results: SignatureResult[] = [];

	for (const signature of signatures) {
		const fingerprint = signature.issuerFingerprint;
		const keyId = signature.issuerKeyId ?? "";
		let signer: PgpKey | undefined;
		let candidate: KeyPacket | undefined;

		for (const key of verificationKeysIn) {
			candidate = verificationKeys(key).find((item) => (fingerprint ? toHex(item.fingerprint) === fingerprint : toHex(item.keyId) === keyId));
			if (candidate) {
				signer = key;
				break;
			}
		}

		let valid: boolean | null = null;

		if (candidate && (signature.type === SignatureType.Binary || signature.type === SignatureType.Text)) {
			const input = signature.type === SignatureType.Text ? canonicalText(data) : data;
			valid = (await verify(signature, candidate.material, input)) && signature.created >= candidate.created && !signer!.revoked;
		}

		results.push({
			keyId: keyId.toUpperCase(),
			fingerprint: signer ? toHex(signer.primary.fingerprint).toUpperCase() : fingerprint?.toUpperCase(),
			valid,
			created: signature.created ? new Date(signature.created * 1000).toISOString() : null,
			signer,
			...(signer && candidate && { signingKey: keyUse(signer, candidate) }),
			signatureVersion: signature.version,
			signatureAlgorithm: candidate ? algorithmName(candidate.algorithm, candidate.material) : algorithmName(signature.algorithm),
			hashAlgorithm: hashName(signature.hash),
		});
	}

	return results;
}

function canonicalText(data: Uint8Array): Uint8Array<ArrayBuffer> {
	const text = decoder.decode(data);
	return encoder.encode(text.replace(/\r?\n/gu, "\r\n"));
}

export function encryptedFor(input: string | Uint8Array): string[] {
	const packets = readPackets(binaryOrArmored(input));
	const result: string[] = [];

	for (const item of packets) {
		if (item.tag !== Tag.PKESK) continue;
		const reader = new Reader(item.body);
		const version = reader.byte();
		if (version === 3) result.push(toHex(reader.take(8)).toUpperCase());
		else if (version === 6) {
			const length = reader.byte();
			result.push(length === 0 ? "0000000000000000" : toHex(reader.take(length).subarray(1)).toUpperCase());
		}
	}

	return result;
}

export async function decrypt(input: string | Uint8Array, privateKeys: PgpKey[], verificationKeysIn: PgpKey[] = []): Promise<DecryptResult> {
	const packets = readPackets(binaryOrArmored(input));
	const sessions = packets.filter((item) => item.tag === Tag.PKESK);
	const encrypted = packets.find((item) => item.tag === Tag.SEIPD || item.tag === Tag.AeadEncrypted);
	if (packets.some((item) => item.tag === Tag.SymmetricallyEncrypted))
		fail("The message uses obsolete encryption without integrity protection and was not opened");
	if (!encrypted) fail("The message is not encrypted");
	const candidates = privateKeys.flatMap((key) =>
		encryptionKeys(key, 0, true)
			.filter((item) => item.secret?.material)
			.map((item) => ({ key, item })),
	);
	if (candidates.length === 0) fail("You have no private key that can decrypt messages");

	for (const session of sessions) {
		const reader = new Reader(session.body);
		const version = reader.byte();
		let target: Uint8Array | undefined;

		if (version === 3) {
			const keyId = reader.take(8);
			target = keyId.every((byte) => byte === 0) ? undefined : keyId;
		} else if (version === 6) {
			const length = reader.byte();
			target = length === 0 ? undefined : reader.take(length).subarray(1);
		} else {
			continue;
		}

		const algorithm = reader.byte();
		const fields = reader.rest();

		for (const { key, item } of candidates) {
			if (item.algorithm !== algorithm) continue;
			if (target && !equal(target, target.length === 8 ? item.keyId : item.fingerprint)) continue;

			let session: { cipher: number | null; key: Uint8Array<ArrayBuffer> };

			try {
				session = await decryptSessionKey(item.material, secretOf(item), item.fingerprint, fields, version === 3);
			} catch (error) {
				if (target) throw error;
				continue;
			}

			try {
				const plaintext =
					encrypted.tag === Tag.AeadEncrypted
						? await decryptAeadPacket(encrypted.body, session.key)
						: await decryptSeipd(encrypted.body, session.key, session.cipher);
				const unpacked = await unpack(readPackets(plaintext));
				plaintext.fill(0);
				return {
					data: unpacked.data,
					filename: unpacked.filename,
					signatures: await checkSignatures(unpacked.signatures, unpacked.data, verificationKeysIn),
					decryptedWith: toHex(key.primary.fingerprint).toUpperCase(),
					decryptionKey: keyUse(key, item),
				};
			} finally {
				session.key.fill(0);
			}
		}
	}

	return fail("This message was not encrypted to any of your keys");
}

export async function signDetached(data: Uint8Array, signingKey: PgpKey, type: number = SignatureType.Binary): Promise<string> {
	const signer = signingKeys(signingKey)[0] ?? fail("The signing key cannot sign");
	const input = type === SignatureType.Text ? canonicalText(data) : data;
	return armor("SIGNATURE", await sign(signerOf(signer), type, [], input), signer.version === 4);
}

export async function verifyDetached(data: Uint8Array, signatureInput: string | Uint8Array, keys: PgpKey[]): Promise<SignatureResult[]> {
	const signatures = readPackets(binaryOrArmored(signatureInput))
		.filter((item) => item.tag === Tag.Signature)
		.map((item) => parseSignature(item.body));
	if (signatures.length === 0) fail("No signature was found");
	return checkSignatures(signatures, data, keys);
}

export interface CleartextResult {
	text: string;
	signatures: SignatureResult[];
}

export async function verifyCleartext(input: string, keys: PgpKey[]): Promise<CleartextResult> {
	const lines = input.split(/\r?\n/u);
	const begin = lines.findIndex((line) => line.trim() === "-----BEGIN PGP SIGNED MESSAGE-----");
	if (begin < 0) fail("No signed message was found");
	let index = begin + 1;
	while (index < lines.length && lines[index]!.trim() !== "") index += 1;
	index += 1;
	const body: string[] = [];

	for (; index < lines.length; index += 1) {
		const line = lines[index]!;
		if (line.trim() === "-----BEGIN PGP SIGNATURE-----") break;
		body.push(line.startsWith("- ") ? line.slice(2) : line);
	}

	const text = body.map((line) => line.replace(/[ \t\r]+$/u, "")).join("\r\n");
	const signatureText = lines.slice(index).join("\n");
	const signatures = readPackets(dearmor(signatureText).data)
		.filter((item) => item.tag === Tag.Signature)
		.map((item) => parseSignature(item.body));
	return { text: body.join("\n"), signatures: await checkSignatures(signatures, encoder.encode(text), keys) };
}

export function keyFingerprintData(key: KeyPacket): Uint8Array<ArrayBuffer> {
	return keyHashData(key);
}

export function wipeResult(result: DecryptResult): void {
	wipe(result.data);
}
