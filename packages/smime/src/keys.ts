import { Tag, bigOf, bitString, bitsOf, children, fail, int, integerOf, nul, octets, oid, oidOf, parse, seq, sequence, type Bytes, type Node } from "./der.ts";
import { type HashName } from "./hash.ts";
import { HASH_OIDS, HASH_TO_OID, OID } from "./oids.ts";
import { algorithmOf, type AlgorithmId, type Certificate, type Curve } from "./x509.ts";

export type SignatureScheme =
	{ kind: "rsa-pkcs1"; hash: HashName } | { kind: "rsa-pss"; hash: HashName; saltLength: number } | { kind: "ecdsa"; hash: HashName } | { kind: "ed25519" };

export interface PrivateKey {
	pkcs8: Bytes;
	type: "rsa" | "ec" | "ed25519";
	curve?: Curve;
}

const CURVES: Record<string, Curve> = { [OID.p256]: "P-256", [OID.p384]: "P-384", [OID.p521]: "P-521" };
const CURVE_BYTES: Record<Curve, number> = { "P-256": 32, "P-384": 48, "P-521": 66 };
const CURVE_HASH: Record<Curve, HashName> = { "P-256": "SHA-256", "P-384": "SHA-384", "P-521": "SHA-512" };
const RSA_SCHEMES: Record<string, HashName> = {
	[OID.sha1WithRsa]: "SHA-1",
	[OID.sha256WithRsa]: "SHA-256",
	[OID.sha384WithRsa]: "SHA-384",
	[OID.sha512WithRsa]: "SHA-512",
};
const ECDSA_SCHEMES: Record<string, HashName> = {
	[OID.ecdsaSha1]: "SHA-1",
	[OID.ecdsaSha256]: "SHA-256",
	[OID.ecdsaSha384]: "SHA-384",
	[OID.ecdsaSha512]: "SHA-512",
};

function hashOf(node: Node | undefined, fallback: HashName): HashName | undefined {
	if (!node) return fallback;
	return HASH_OIDS[algorithmOf(node).oid];
}

export function signatureScheme(algorithm: AlgorithmId, digest?: HashName): SignatureScheme | null {
	if (RSA_SCHEMES[algorithm.oid]) return { kind: "rsa-pkcs1", hash: RSA_SCHEMES[algorithm.oid]! };
	if (ECDSA_SCHEMES[algorithm.oid]) return { kind: "ecdsa", hash: ECDSA_SCHEMES[algorithm.oid]! };
	if (algorithm.oid === OID.ed25519) return { kind: "ed25519" };
	if (algorithm.oid === OID.rsaEncryption) return digest ? { kind: "rsa-pkcs1", hash: digest } : null;
	if (algorithm.oid === OID.ecPublicKey) return digest ? { kind: "ecdsa", hash: digest } : null;

	if (algorithm.oid === OID.rsaPss) {
		const fields = algorithm.parameters ? sequence(algorithm.parameters) : [];
		const field = (number: number) => fields.find((node) => node.tag === (0xa0 | number));
		const hashField = field(0);
		const maskField = field(1);
		const saltField = field(2);
		const hash = hashOf(hashField ? children(hashField)[0] : undefined, "SHA-1");
		const mask = maskField ? sequence(children(maskField)[0]) : [];
		const maskHash = maskField ? (oidOf(mask[0]) === OID.mgf1 ? hashOf(mask[1], "SHA-1") : undefined) : "SHA-1";
		if (!hash || hash !== maskHash) return null;
		return { kind: "rsa-pss", hash, saltLength: saltField ? integerOf(children(saltField)[0]) : 20 };
	}

	return null;
}

export function schemeLabel(scheme: SignatureScheme | null): string {
	if (!scheme) return "an algorithm this app cannot check";
	if (scheme.kind === "ed25519") return "Ed25519";
	return `${scheme.kind === "rsa-pkcs1" ? "RSA" : scheme.kind === "rsa-pss" ? "RSA-PSS" : "ECDSA"} with ${scheme.hash}`;
}

function rawSignature(der: Uint8Array, size: number): Bytes {
	const [r, s] = sequence(parse(der));
	if (!r || !s || r.tag !== Tag.INTEGER || s.tag !== Tag.INTEGER) fail("The signature is damaged");
	const out = new Uint8Array(size * 2);

	for (const [index, part] of [r, s].entries()) {
		let value = part.value;
		while (value.length > size && value[0] === 0) value = value.subarray(1);
		if (value.length > size) fail("The signature is damaged");
		out.set(value, size * (index + 1) - value.length);
	}

	return out;
}

function spkiCurve(spki: Uint8Array): Curve | undefined {
	const [algorithm] = sequence(parse(spki));
	const parameters = algorithmOf(algorithm).parameters;
	return parameters?.tag === Tag.OID ? CURVES[oidOf(parameters)] : undefined;
}

export async function verifyWithKey(spki: Uint8Array, scheme: SignatureScheme, data: Uint8Array, signature: Uint8Array): Promise<boolean> {
	const source = spki as Bytes;
	const message = data as Bytes;
	const subtle = crypto.subtle;

	if (scheme.kind === "rsa-pkcs1") {
		const key = await subtle.importKey("spki", source, { name: "RSASSA-PKCS1-v1_5", hash: scheme.hash }, false, ["verify"]);
		return subtle.verify("RSASSA-PKCS1-v1_5", key, signature as Bytes, message);
	}

	if (scheme.kind === "rsa-pss") {
		const key = await subtle.importKey("spki", source, { name: "RSA-PSS", hash: scheme.hash }, false, ["verify"]);
		return subtle.verify({ name: "RSA-PSS", saltLength: scheme.saltLength }, key, signature as Bytes, message);
	}

	if (scheme.kind === "ecdsa") {
		const curve = spkiCurve(source);
		if (!curve) fail("The key uses a curve this app cannot check");
		const key = await subtle.importKey("spki", source, { name: "ECDSA", namedCurve: curve }, false, ["verify"]);
		return subtle.verify({ name: "ECDSA", hash: scheme.hash }, key, rawSignature(signature, CURVE_BYTES[curve]), message);
	}

	const key = await subtle.importKey("spki", source, { name: "Ed25519" }, false, ["verify"]);
	return subtle.verify({ name: "Ed25519" }, key, signature as Bytes, message);
}

export function readPrivateKey(pkcs8: Uint8Array): PrivateKey {
	const [version, algorithmNode, key] = sequence(parse(pkcs8));
	if (!version || version.tag !== Tag.INTEGER || !algorithmNode || !key) fail("This is not a private key");
	const algorithm = algorithmOf(algorithmNode);
	const copy = Uint8Array.from(pkcs8);
	if (algorithm.oid === OID.rsaEncryption) return { pkcs8: copy, type: "rsa" };
	if (algorithm.oid === OID.ed25519) return { pkcs8: copy, type: "ed25519" };

	if (algorithm.oid === OID.ecPublicKey) {
		const curve = algorithm.parameters?.tag === Tag.OID ? CURVES[oidOf(algorithm.parameters)] : undefined;
		if (!curve) fail("The private key uses a curve this app cannot use");
		return { pkcs8: copy, type: "ec", curve };
	}

	return fail("The private key uses an algorithm this app cannot use");
}

export function signingDigest(key: PrivateKey): HashName {
	return key.type === "ec" ? CURVE_HASH[key.curve!] : key.type === "ed25519" ? "SHA-512" : "SHA-256";
}

function derSignature(raw: Uint8Array): Bytes {
	const half = raw.length / 2;
	return seq(int(raw.subarray(0, half)), int(raw.subarray(half)));
}

export async function signWithKey(key: PrivateKey, data: Uint8Array): Promise<{ algorithm: Bytes; signature: Bytes }> {
	const subtle = crypto.subtle;
	const message = data as Bytes;

	if (key.type === "rsa") {
		const imported = await subtle.importKey("pkcs8", key.pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
		return { algorithm: seq(oid(OID.sha256WithRsa), nul()), signature: new Uint8Array(await subtle.sign("RSASSA-PKCS1-v1_5", imported, message)) };
	}

	if (key.type === "ec") {
		const hash = CURVE_HASH[key.curve!];
		const imported = await subtle.importKey("pkcs8", key.pkcs8, { name: "ECDSA", namedCurve: key.curve! }, false, ["sign"]);
		const algorithm = hash === "SHA-256" ? OID.ecdsaSha256 : hash === "SHA-384" ? OID.ecdsaSha384 : OID.ecdsaSha512;
		return { algorithm: seq(oid(algorithm)), signature: derSignature(new Uint8Array(await subtle.sign({ name: "ECDSA", hash }, imported, message))) };
	}

	const imported = await subtle.importKey("pkcs8", key.pkcs8, { name: "Ed25519" }, false, ["sign"]);
	return { algorithm: seq(oid(OID.ed25519)), signature: new Uint8Array(await subtle.sign({ name: "Ed25519" }, imported, message)) };
}

export async function keyMatches(key: PrivateKey, certificate: Certificate): Promise<boolean> {
	if (key.type !== certificate.key.type) return false;
	const probe = crypto.getRandomValues(new Uint8Array(32));

	try {
		const { signature } = await signWithKey(key, probe);
		const scheme: SignatureScheme =
			key.type === "rsa" ? { kind: "rsa-pkcs1", hash: "SHA-256" } : key.type === "ec" ? { kind: "ecdsa", hash: CURVE_HASH[key.curve!] } : { kind: "ed25519" };
		return await verifyWithKey(certificate.spki, scheme, probe, signature);
	} catch {
		return false;
	}
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
	let result = 1n;
	let current = base % modulus;

	for (let rest = exponent; rest > 0n; rest >>= 1n) {
		if (rest & 1n) result = (result * current) % modulus;
		current = (current * current) % modulus;
	}

	return result;
}

function toBytes(value: bigint, length: number): Bytes {
	const out = new Uint8Array(length);
	let rest = value;

	for (let index = length - 1; index >= 0; index -= 1) {
		out[index] = Number(rest & 0xffn);
		rest >>= 8n;
	}

	return out;
}

function rsaPublic(spki: Uint8Array): { modulus: bigint; exponent: bigint; size: number } {
	const [, bits] = sequence(parse(spki));
	const [modulus, exponent] = sequence(parse(bitsOf(bits)));
	if (!modulus || !exponent) fail("The certificate has no RSA key");
	const n = bigOf(modulus.value);
	return { modulus: n, exponent: bigOf(exponent.value), size: Math.ceil(n.toString(2).length / 8) };
}

export function rsaEncrypt(spki: Uint8Array, message: Uint8Array): Bytes {
	const { modulus, exponent, size } = rsaPublic(spki);
	if (size < 256 || message.length > size - 11) fail("The certificate has an RSA key that is too short");
	const block = new Uint8Array(size);
	block[1] = 2;
	const padding = block.subarray(2, size - message.length - 1);
	crypto.getRandomValues(padding);

	for (let index = 0; index < padding.length; index += 1) {
		while (padding[index] === 0) padding[index] = crypto.getRandomValues(new Uint8Array(1))[0]!;
	}

	block.set(message, size - message.length);
	const result = toBytes(modPow(bigOf(block), exponent, modulus), size);
	block.fill(0);
	return result;
}

export function rsaDecrypt(key: PrivateKey, ciphertext: Uint8Array, lengths: number[]): Bytes {
	const [, , privateKey] = sequence(parse(key.pkcs8));
	const parts = sequence(parse(octets(privateKey))).map((node) => (node.tag === Tag.INTEGER ? bigOf(node.value) : 0n));
	const [, modulus, , , primeP, primeQ, exponentP, exponentQ, coefficient] = parts;
	if (!modulus || !primeP || !primeQ || !exponentP || !exponentQ || !coefficient) fail("The private key is damaged");
	const size = Math.ceil(modulus.toString(2).length / 8);
	const fallback = crypto.getRandomValues(new Uint8Array(lengths[0] ?? 32));
	const value = bigOf(ciphertext);
	if (ciphertext.length > size || value >= modulus) return fallback;
	const first = modPow(value % primeP, exponentP, primeP);
	const second = modPow(value % primeQ, exponentQ, primeQ);
	const step = (coefficient * ((first - second + primeP) % primeP)) % primeP;
	const block = toBytes(second + step * primeQ, size);
	let separator = -1;

	for (let index = 2; index < block.length; index += 1) {
		if (block[index] === 0 && separator < 0) separator = index;
	}

	const valid = block[0] === 0 && block[1] === 2 && separator >= 10 && lengths.includes(block.length - separator - 1);
	const message = valid ? block.slice(separator + 1) : fallback;
	block.fill(0);
	return message;
}

export async function rsaOaepDecrypt(key: PrivateKey, hash: HashName, label: Uint8Array, ciphertext: Uint8Array): Promise<Bytes> {
	const imported = await crypto.subtle.importKey("pkcs8", key.pkcs8, { name: "RSA-OAEP", hash }, false, ["decrypt"]);
	return new Uint8Array(await crypto.subtle.decrypt({ name: "RSA-OAEP", ...(label.length > 0 && { label: label as Bytes }) }, imported, ciphertext as Bytes));
}

export function oaepParameters(algorithm: AlgorithmId): { hash: HashName; label: Bytes } | null {
	const fields = algorithm.parameters ? sequence(algorithm.parameters) : [];
	const field = (number: number) => fields.find((node) => node.tag === (0xa0 | number));
	const hashField = field(0);
	const maskField = field(1);
	const sourceField = field(2);
	const hash = hashOf(hashField ? children(hashField)[0] : undefined, "SHA-1");
	const mask = maskField ? sequence(children(maskField)[0]) : [];
	const maskHash = maskField ? (oidOf(mask[0]) === OID.mgf1 ? hashOf(mask[1], "SHA-1") : undefined) : "SHA-1";
	if (!hash || hash !== maskHash) return null;
	const source = sourceField ? sequence(children(sourceField)[0]) : [];
	return { hash, label: source[1] ? octets(source[1]) : new Uint8Array(0) };
}

export async function ecdhSecret(key: PrivateKey, publicPoint: Uint8Array): Promise<Bytes> {
	if (key.type !== "ec") fail("The private key cannot open this message");
	const curve = key.curve!;
	const subtle = crypto.subtle;
	const mine = await subtle.importKey("pkcs8", key.pkcs8, { name: "ECDH", namedCurve: curve }, false, ["deriveBits"]);
	const theirs = await subtle.importKey("raw", publicPoint as Bytes, { name: "ECDH", namedCurve: curve }, false, []);
	return new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: theirs }, mine, CURVE_BYTES[curve] * 8));
}

export async function ecdhEphemeral(spki: Uint8Array): Promise<{ point: Bytes; secret: Bytes; curve: Curve }> {
	const curve = spkiCurve(spki);
	if (!curve) fail("The certificate uses a curve this app cannot use");
	const subtle = crypto.subtle;
	const pair = await subtle.generateKey({ name: "ECDH", namedCurve: curve }, true, ["deriveBits"]);
	const theirs = await subtle.importKey("spki", spki as Bytes, { name: "ECDH", namedCurve: curve }, false, []);
	const secret = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: theirs }, pair.privateKey, CURVE_BYTES[curve] * 8));
	return { point: new Uint8Array(await subtle.exportKey("raw", pair.publicKey)), secret, curve };
}

export function hashAlgorithm(hash: HashName): Bytes {
	return seq(oid(HASH_TO_OID[hash]));
}

export function spkiPoint(spki: Uint8Array): Bytes {
	return bitsOf(sequence(parse(spki))[1]);
}

export function ecSpki(curve: Curve, point: Uint8Array): Bytes {
	const curveOid = curve === "P-256" ? OID.p256 : curve === "P-384" ? OID.p384 : OID.p521;
	return seq(seq(oid(OID.ecPublicKey), oid(curveOid)), bitString(point));
}
