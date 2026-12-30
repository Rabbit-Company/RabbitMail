import {
	Tag,
	children,
	concat,
	equal,
	explicit,
	fail,
	int,
	integerOf,
	octet,
	octets,
	oid,
	oidOf,
	parse,
	seq,
	sequence,
	set,
	tlv,
	SmimeError,
	type Bytes,
	type Node,
} from "./der.ts";
import { tripleDesCbcDecrypt } from "./des.ts";
import { HASH_BLOCK, HASH_LENGTH, hmac, pbkdf2, repeatedDigest, type HashName } from "./hash.ts";
import { keyMatches, readPrivateKey, type PrivateKey } from "./keys.ts";
import type { Identity } from "./cms.ts";
import { HASH_OIDS, HMAC_OIDS, OID } from "./oids.ts";
import { rc2CbcDecrypt } from "./rc2.ts";
import { algorithmOf, parseCertificate, type AlgorithmId, type Certificate } from "./x509.ts";

export interface StoredIdentity extends Identity {
	chain: Certificate[];
}

const WRONG_PASSWORD = "The password is not correct";
const MAX_FILE_BYTES = 1024 * 1024;
const EXPORT_ITERATIONS = 600_000;
const EXPORT_MAC_ITERATIONS = 100_000;
const AES_BYTES: Record<string, number> = { [OID.aes128Cbc]: 16, [OID.aes192Cbc]: 24, [OID.aes256Cbc]: 32 };

function bmp(password: string): Bytes {
	const out = new Uint8Array(password.length * 2 + 2);

	for (let index = 0; index < password.length; index += 1) {
		const unit = password.charCodeAt(index);
		out[index * 2] = unit >> 8;
		out[index * 2 + 1] = unit & 0xff;
	}

	return out;
}

function filled(source: Uint8Array, block: number): Bytes {
	if (source.length === 0) return new Uint8Array(0);
	const out = new Uint8Array(block * Math.ceil(source.length / block));
	for (let index = 0; index < out.length; index += 1) out[index] = source[index % source.length]!;
	return out;
}

async function derive(hash: HashName, password: Uint8Array, salt: Uint8Array, iterations: number, id: number, length: number): Promise<Bytes> {
	const block = HASH_BLOCK[hash];
	const size = HASH_LENGTH[hash];
	const diversifier = new Uint8Array(block).fill(id);
	const input = concat(filled(salt, block), filled(password, block));
	const out = new Uint8Array(size * Math.ceil(length / size));

	for (let round = 0; round * size < length; round += 1) {
		const hashed = await repeatedDigest(hash, concat(diversifier, input), iterations);
		out.set(hashed, round * size);
		const adjust = filled(hashed, block);

		for (let offset = 0; offset < input.length; offset += block) {
			let carry = 1;

			for (let index = block - 1; index >= 0; index -= 1) {
				const sum = input[offset + index]! + adjust[index]! + carry;
				input[offset + index] = sum & 0xff;
				carry = sum >> 8;
			}
		}
	}

	return out.subarray(0, length);
}

function cbcParameters(scheme: AlgorithmId): { salt: Bytes; iterations: number } {
	const [salt, iterations] = scheme.parameters ? sequence(scheme.parameters) : [];
	if (!salt || !iterations) fail("The file is damaged");
	return { salt: octets(salt), iterations: integerOf(iterations) };
}

async function aesCbc(key: Uint8Array, iv: Uint8Array, data: Uint8Array, encrypt = false): Promise<Bytes> {
	const imported = await crypto.subtle.importKey("raw", key as Bytes, "AES-CBC", false, [encrypt ? "encrypt" : "decrypt"]);
	const algorithm = { name: "AES-CBC", iv: iv as Bytes };
	return new Uint8Array(
		await (encrypt ? crypto.subtle.encrypt(algorithm, imported, data as Bytes) : crypto.subtle.decrypt(algorithm, imported, data as Bytes)),
	);
}

async function decryptWith(scheme: AlgorithmId, password: string, data: Uint8Array, legacyPassword: Uint8Array): Promise<Bytes> {
	if (scheme.oid === OID.pbes2) {
		const [derivation, encryption] = scheme.parameters ? sequence(scheme.parameters).map(algorithmOf) : [];
		if (!derivation || !encryption || derivation.oid !== OID.pbkdf2 || !derivation.parameters) fail("The file uses protection this app cannot open");
		const fields = sequence(derivation.parameters);
		const salt = fields[0];
		const iterations = fields[1];
		const function_ = fields.find((node) => node.tag === Tag.SEQUENCE);
		const hash = function_ ? HMAC_OIDS[algorithmOf(function_).oid] : "SHA-1";
		const bytes = encryption.oid === OID.desEde3Cbc ? 24 : AES_BYTES[encryption.oid];
		if (!salt || salt.tag !== Tag.OCTET_STRING || !iterations || !hash || !bytes || !encryption.parameters)
			fail("The file uses protection this app cannot open");
		const key = await pbkdf2(hash, new TextEncoder().encode(password), octets(salt), integerOf(iterations), bytes);
		const iv = octets(encryption.parameters);

		try {
			return encryption.oid === OID.desEde3Cbc ? tripleDesCbcDecrypt(key, iv, data) : await aesCbc(key, iv, data);
		} finally {
			key.fill(0);
		}
	}

	const legacy: Record<string, { key: number; rc2?: number }> = {
		[OID.pbeSha3Des]: { key: 24 },
		[OID.pbeSha2Des]: { key: 16 },
		[OID.pbeShaRc2128]: { key: 16, rc2: 128 },
		[OID.pbeShaRc240]: { key: 5, rc2: 40 },
	};
	const shape = legacy[scheme.oid];
	if (!shape) fail("The file uses protection this app cannot open");
	const { salt, iterations } = cbcParameters(scheme);
	const key = await derive("SHA-1", legacyPassword, salt, iterations, 1, shape.key);
	const iv = await derive("SHA-1", legacyPassword, salt, iterations, 2, 8);

	try {
		return shape.rc2 ? rc2CbcDecrypt(key, shape.rc2, iv, data) : tripleDesCbcDecrypt(key, iv, data);
	} finally {
		key.fill(0);
	}
}

async function macMatches(macData: Node, content: Uint8Array, password: string, legacyPassword: Uint8Array): Promise<boolean> {
	const [digestInfo, saltNode, iterationNode] = sequence(macData);
	const [algorithmNode, digestNode] = sequence(digestInfo);
	const algorithm = algorithmOf(algorithmNode);
	const expected = octets(digestNode);

	if (algorithm.oid === OID.pbmac1) {
		const [derivation, scheme] = algorithm.parameters ? sequence(algorithm.parameters).map(algorithmOf) : [];
		if (!derivation || !scheme || derivation.oid !== OID.pbkdf2 || !derivation.parameters) fail("The file uses protection this app cannot open");
		const fields = sequence(derivation.parameters);
		const lengthNode = fields.slice(2).find((node) => node.tag === Tag.INTEGER);
		const function_ = fields.find((node) => node.tag === Tag.SEQUENCE);
		const hash = function_ ? HMAC_OIDS[algorithmOf(function_).oid] : "SHA-1";
		const macHash = HMAC_OIDS[scheme.oid];
		if (!hash || !macHash || !lengthNode) fail("The file uses protection this app cannot open");
		const key = await pbkdf2(hash, new TextEncoder().encode(password), octets(fields[0]), integerOf(fields[1]), integerOf(lengthNode));
		return equal(await hmac(macHash, key, content), expected);
	}

	const hash = HASH_OIDS[algorithm.oid];
	if (!hash) fail("The file uses protection this app cannot open");
	const key = await derive(hash, legacyPassword, octets(saltNode), iterationNode ? integerOf(iterationNode) : 1, 3, HASH_LENGTH[hash]);
	return equal(await hmac(hash, key, content), expected);
}

async function open(source: Uint8Array, password: string, legacyPassword: Uint8Array): Promise<{ keys: PrivateKey[]; certificates: Certificate[] }> {
	const [version, authenticated, macData] = sequence(parse(source));
	if (!version || integerOf(version) !== 3 || !authenticated) fail("This is not a PKCS #12 file");
	const [type, wrapper] = sequence(authenticated);
	if (oidOf(type) !== OID.data || !wrapper) fail("This PKCS #12 file is protected in a way this app cannot open");
	const content = octets(children(wrapper)[0]);
	if (macData && !(await macMatches(macData, content, password, legacyPassword))) throw new SmimeError(WRONG_PASSWORD);
	const keys: PrivateKey[] = [];
	const certificates: Certificate[] = [];

	const readBags = async (safe: Uint8Array): Promise<void> => {
		for (const bag of sequence(parse(safe))) {
			const [bagType, bagValue] = sequence(bag);
			const value = bagValue ? children(bagValue)[0] : undefined;
			if (!value) continue;
			const id = oidOf(bagType);

			if (id === OID.keyBag) {
				keys.push(readPrivateKey(value.raw));
			} else if (id === OID.shroudedKeyBag) {
				const [scheme, encrypted] = sequence(value);
				keys.push(readPrivateKey(await decryptWith(algorithmOf(scheme), password, octets(encrypted), legacyPassword)));
			} else if (id === OID.certBag) {
				const [certificateType, certificateValue] = sequence(value);
				if (oidOf(certificateType) !== OID.x509Certificate || !certificateValue) continue;
				const certificate = await parseCertificate(octets(children(certificateValue)[0])).catch(() => undefined);
				if (certificate) certificates.push(certificate);
			}
		}
	};

	for (const info of sequence(parse(content))) {
		const [infoType, infoWrapper] = sequence(info);
		const inner = infoWrapper ? children(infoWrapper)[0] : undefined;
		if (!inner) continue;
		const id = oidOf(infoType);

		if (id === OID.data) {
			await readBags(octets(inner));
		} else if (id === OID.encryptedData) {
			const [, encryptedInfo] = sequence(inner);
			const [, scheme, encrypted] = sequence(encryptedInfo);
			if (!encrypted) continue;
			await readBags(await decryptWith(algorithmOf(scheme), password, octets(encrypted), legacyPassword));
		}
	}

	return { keys, certificates };
}

export async function readPkcs12(source: Uint8Array, password: string): Promise<StoredIdentity[]> {
	if (source.length > MAX_FILE_BYTES) fail("The file is too large");
	const attempts = password === "" ? [bmp(""), new Uint8Array(0)] : [bmp(password)];
	let opened: { keys: PrivateKey[]; certificates: Certificate[] } | undefined;
	let problem: unknown;

	for (const legacyPassword of attempts) {
		try {
			opened = await open(source, password, legacyPassword);
			break;
		} catch (error) {
			problem = error instanceof SmimeError && error.message !== "The data could not be decrypted" ? error : new SmimeError(WRONG_PASSWORD);
		}
	}

	if (!opened) throw problem;
	const identities: StoredIdentity[] = [];
	let authority = false;

	for (const key of opened.keys) {
		for (const certificate of opened.certificates) {
			if (!(await keyMatches(key, certificate))) continue;

			if (certificate.ca) {
				authority = true;
				continue;
			}

			identities.push({ key, certificate, chain: opened.certificates.filter((item) => item !== certificate && item.ca) });
			break;
		}
	}

	if (identities.length === 0) {
		fail(
			opened.keys.length === 0
				? "The file has no private key"
				: authority
					? "The certificate in this file is for a certificate authority, not for a person"
					: "The file has no certificate for its private key",
		);
	}
	return identities;
}

export async function writePkcs12(identity: StoredIdentity, password: string): Promise<Bytes> {
	const encode = new TextEncoder().encode(password);
	const algorithm = (salt: Bytes, iv: Bytes) =>
		seq(
			oid(OID.pbes2),
			seq(
				seq(oid(OID.pbkdf2), seq(octet(salt), int(EXPORT_ITERATIONS), seq(oid(OID.hmacSha256), Uint8Array.of(Tag.NULL, 0)))),
				seq(oid(OID.aes256Cbc), octet(iv)),
			),
		);
	const seal = async (plain: Uint8Array): Promise<{ scheme: Bytes; data: Bytes }> => {
		const salt = crypto.getRandomValues(new Uint8Array(16));
		const iv = crypto.getRandomValues(new Uint8Array(16));
		const key = await pbkdf2("SHA-256", encode, salt, EXPORT_ITERATIONS, 32);

		try {
			return { scheme: algorithm(salt, iv), data: await aesCbc(key, iv, plain, true) };
		} finally {
			key.fill(0);
		}
	};
	const keyId = crypto.getRandomValues(new Uint8Array(20));
	const local = set(seq(oid(OID.localKeyId), set(octet(keyId))));
	const bag = (certificate: Certificate, attributes?: Bytes) =>
		seq(oid(OID.certBag), explicit(0, seq(oid(OID.x509Certificate), explicit(0, octet(certificate.raw)))), ...(attributes ? [attributes] : []));
	const certificates = await seal(seq(bag(identity.certificate, local), ...identity.chain.map((item) => bag(item))));
	const shrouded = await seal(identity.key.pkcs8);
	const keyBag = seq(seq(oid(OID.shroudedKeyBag), explicit(0, seq(shrouded.scheme, octet(shrouded.data))), local));
	const content = seq(
		seq(oid(OID.encryptedData), explicit(0, seq(int(0), seq(oid(OID.data), certificates.scheme, tlv(0x80, certificates.data))))),
		seq(oid(OID.data), explicit(0, octet(keyBag))),
	);
	const macSalt = crypto.getRandomValues(new Uint8Array(16));
	const macKey = await derive("SHA-256", bmp(password), macSalt, EXPORT_MAC_ITERATIONS, 3, 32);
	const mac = await hmac("SHA-256", macKey, content);
	macKey.fill(0);
	return seq(
		int(3),
		seq(oid(OID.data), explicit(0, octet(content))),
		seq(seq(seq(oid(OID.sha256), Uint8Array.of(Tag.NULL, 0)), octet(mac)), octet(macSalt), int(EXPORT_MAC_ITERATIONS)),
	);
}
