import { Ed448, X448 } from "@rabbit-company/curve448";
import Ed25519 from "@rabbit-company/ed25519";
import MlDsa from "@rabbit-company/ml-dsa";
import MlKem from "@rabbit-company/ml-kem";
import { concat, copy, encoder, equal, fail, fromBigInt, fromHex, modPow, mpi, random, Reader, toBase64, toBigInt, toHex, u16, wipe } from "./bytes.ts";
import { digest, digestInfo, Hash, hashLength, subtleHash } from "./hash.ts";
import { Cipher, hkdf, keyLength, keyUnwrap, keyWrap } from "./modes.ts";
import { sha3 } from "./sha3.ts";

export const Algorithm = {
	RSA: 1,
	RSAEncrypt: 2,
	RSASign: 3,
	ECDH: 18,
	ECDSA: 19,
	EdDSALegacy: 22,
	X25519: 25,
	X448: 26,
	Ed25519: 27,
	Ed448: 28,
	MLDSA65Ed25519: 30,
	MLDSA87Ed448: 31,
	MLKEM768X25519: 35,
	MLKEM1024X448: 36,
} as const;

type Curve = "P-256" | "P-384" | "P-521" | "Ed25519Legacy" | "Curve25519Legacy";

const CURVES: Record<string, Curve> = {
	"2a8648ce3d030107": "P-256",
	"2b81040022": "P-384",
	"2b81040023": "P-521",
	"2b06010401da470f01": "Ed25519Legacy",
	"2b060104019755010501": "Curve25519Legacy",
};

export const CURVE_OIDS: Record<Curve, Uint8Array<ArrayBuffer>> = {
	"P-256": fromHex("2a8648ce3d030107"),
	"P-384": fromHex("2b81040022"),
	"P-521": fromHex("2b81040023"),
	Ed25519Legacy: fromHex("2b06010401da470f01"),
	Curve25519Legacy: fromHex("2b060104019755010501"),
};

const COORDINATE: Record<string, number> = { "P-256": 32, "P-384": 48, "P-521": 66 };

const FIXED: Record<number, { public: number; secret: number }> = {
	[Algorithm.X25519]: { public: 32, secret: 32 },
	[Algorithm.X448]: { public: 56, secret: 56 },
	[Algorithm.Ed25519]: { public: 32, secret: 32 },
	[Algorithm.Ed448]: { public: 57, secret: 57 },
	[Algorithm.MLDSA65Ed25519]: { public: 32 + 1952, secret: 32 + 32 },
	[Algorithm.MLDSA87Ed448]: { public: 57 + 2592, secret: 57 + 32 },
	[Algorithm.MLKEM768X25519]: { public: 32 + 1184, secret: 32 + 64 },
	[Algorithm.MLKEM1024X448]: { public: 56 + 1568, secret: 56 + 64 },
};

export interface PublicMaterial {
	algorithm: number;
	encoded: Uint8Array<ArrayBuffer>;
	n?: Uint8Array<ArrayBuffer>;
	e?: Uint8Array<ArrayBuffer>;
	curve?: Curve;
	point?: Uint8Array<ArrayBuffer>;
	kdfHash?: number;
	kdfCipher?: number;
	raw?: Uint8Array<ArrayBuffer>;
}

export interface SecretMaterial {
	d?: Uint8Array<ArrayBuffer>;
	p?: Uint8Array<ArrayBuffer>;
	q?: Uint8Array<ArrayBuffer>;
	u?: Uint8Array<ArrayBuffer>;
	scalar?: Uint8Array<ArrayBuffer>;
	raw?: Uint8Array<ArrayBuffer>;
}

export function algorithmName(algorithm: number, material?: PublicMaterial): string {
	switch (algorithm) {
		case Algorithm.RSA:
		case Algorithm.RSAEncrypt:
		case Algorithm.RSASign:
			return `RSA ${material?.n ? material.n.length * 8 : ""}`.trim();
		case Algorithm.ECDH:
			return material?.curve === "Curve25519Legacy" ? "Curve25519" : `ECDH ${material?.curve ?? ""}`.trim();
		case Algorithm.ECDSA:
			return `ECDSA ${material?.curve ?? ""}`.trim();
		case Algorithm.EdDSALegacy:
			return "Ed25519";
		case Algorithm.X25519:
			return "X25519";
		case Algorithm.X448:
			return "X448";
		case Algorithm.Ed25519:
			return "Ed25519";
		case Algorithm.Ed448:
			return "Ed448";
		case Algorithm.MLDSA65Ed25519:
			return "ML-DSA-65 with Ed25519";
		case Algorithm.MLDSA87Ed448:
			return "ML-DSA-87 with Ed448";
		case Algorithm.MLKEM768X25519:
			return "ML-KEM-768 with X25519";
		case Algorithm.MLKEM1024X448:
			return "ML-KEM-1024 with X448";
		default:
			return `algorithm ${algorithm}`;
	}
}

export function canSign(algorithm: number): boolean {
	return (
		algorithm === Algorithm.RSA ||
		algorithm === Algorithm.RSASign ||
		algorithm === Algorithm.ECDSA ||
		algorithm === Algorithm.EdDSALegacy ||
		algorithm === Algorithm.Ed25519 ||
		algorithm === Algorithm.Ed448 ||
		algorithm === Algorithm.MLDSA65Ed25519 ||
		algorithm === Algorithm.MLDSA87Ed448
	);
}

export function canEncrypt(algorithm: number): boolean {
	return (
		algorithm === Algorithm.RSA ||
		algorithm === Algorithm.RSAEncrypt ||
		algorithm === Algorithm.ECDH ||
		algorithm === Algorithm.X25519 ||
		algorithm === Algorithm.X448 ||
		algorithm === Algorithm.MLKEM768X25519 ||
		algorithm === Algorithm.MLKEM1024X448
	);
}

function curveOf(oid: Uint8Array): Curve | undefined {
	return CURVES[toHex(oid)];
}

export function readPublicMaterial(reader: Reader, algorithm: number, length?: number): PublicMaterial {
	const start = reader.offset;
	const result: PublicMaterial = { algorithm, encoded: new Uint8Array() };
	const fixed = FIXED[algorithm];

	if (fixed) {
		result.raw = reader.take(fixed.public);
	} else if (algorithm === Algorithm.RSA || algorithm === Algorithm.RSAEncrypt || algorithm === Algorithm.RSASign) {
		result.n = reader.mpi();
		result.e = reader.mpi();
	} else if (algorithm === Algorithm.ECDSA || algorithm === Algorithm.EdDSALegacy || algorithm === Algorithm.ECDH) {
		const oid = reader.sized();
		const curve = curveOf(oid);
		if (curve) result.curve = curve;
		result.point = reader.mpi();

		if (algorithm === Algorithm.ECDH) {
			const kdf = reader.sized();
			if (kdf.length < 3 || kdf[0] !== 1) fail("The ECDH key has unknown KDF parameters");
			result.kdfHash = kdf[1]!;
			result.kdfCipher = kdf[2]!;
		}
	} else if (length !== undefined) {
		reader.take(length);
	} else {
		fail(`Public key algorithm ${algorithm} is not supported`);
	}

	result.encoded = Uint8Array.from(reader.bytes.subarray(start, reader.offset));
	return result;
}

export function readSecretMaterial(bytes: Uint8Array, algorithm: number): SecretMaterial {
	const reader = new Reader(bytes);
	const fixed = FIXED[algorithm];

	if (fixed) return { raw: reader.take(fixed.secret) };
	if (algorithm === Algorithm.RSA || algorithm === Algorithm.RSAEncrypt || algorithm === Algorithm.RSASign) {
		return { d: reader.mpi(), p: reader.mpi(), q: reader.mpi(), u: reader.mpi() };
	}
	if (algorithm === Algorithm.ECDSA || algorithm === Algorithm.EdDSALegacy || algorithm === Algorithm.ECDH) {
		return { scalar: reader.mpi() };
	}
	return fail(`Secret key algorithm ${algorithm} is not supported`);
}

export function encodeSecretMaterial(algorithm: number, secret: SecretMaterial): Uint8Array<ArrayBuffer> {
	if (secret.raw) return copy(secret.raw);
	if (secret.d && secret.p && secret.q && secret.u) return concat(mpi(secret.d), mpi(secret.p), mpi(secret.q), mpi(secret.u));
	if (secret.scalar) return mpi(secret.scalar);
	return fail(`Secret key algorithm ${algorithm} is not supported`);
}

export function wipeSecret(secret: SecretMaterial | undefined): void {
	if (!secret) return;
	wipe(secret.d, secret.p, secret.q, secret.u, secret.scalar, secret.raw);
}

function pad(bytes: Uint8Array, length: number): Uint8Array<ArrayBuffer> {
	if (bytes.length > length) {
		const extra = bytes.subarray(0, bytes.length - length);
		if (extra.some((byte) => byte !== 0)) fail("A key value is larger than its curve allows");
		return copy(bytes.subarray(bytes.length - length));
	}
	return concat(new Uint8Array(length - bytes.length), bytes);
}

function base64Url(bytes: Uint8Array): string {
	return toBase64(bytes).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

const X25519_PKCS8 = fromHex("302e020100300506032b656e04220420");

export async function x25519Generate(): Promise<{ secret: Uint8Array<ArrayBuffer>; publicKey: Uint8Array<ArrayBuffer> }> {
	const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
	const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
	const exported = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
	const secret = exported.slice(exported.length - 32);
	exported.fill(0);
	return { secret, publicKey };
}

export async function x25519(secret: Uint8Array, publicKey: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const encoded = concat(X25519_PKCS8, secret);
	const privateKey = await crypto.subtle.importKey("pkcs8", encoded, "X25519", false, ["deriveBits"]);
	encoded.fill(0);
	const peer = await crypto.subtle.importKey("raw", copy(publicKey), "X25519", false, []);
	const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: peer }, privateKey, 256));
	if (shared.every((byte) => byte === 0)) fail("The X25519 key agreement produced an invalid result");
	return shared;
}

export async function x25519Public(secret: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const encoded = concat(X25519_PKCS8, secret);
	const privateKey = await crypto.subtle.importKey("pkcs8", encoded, "X25519", true, ["deriveBits"]);
	encoded.fill(0);
	const jwk = await crypto.subtle.exportKey("jwk", privateKey);
	const text = (jwk.x ?? "").replace(/-/gu, "+").replace(/_/gu, "/");
	const binary = atob(text + "=".repeat((4 - (text.length % 4)) % 4));
	return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function nistGenerate(curve: string): Promise<{ secret: Uint8Array<ArrayBuffer>; point: Uint8Array<ArrayBuffer>; privateKey: CryptoKey }> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: curve }, true, ["deriveBits"])) as CryptoKeyPair;
	const point = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
	const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
	const text = (jwk.d ?? "").replace(/-/gu, "+").replace(/_/gu, "/");
	const binary = atob(text + "=".repeat((4 - (text.length % 4)) % 4));
	return { secret: Uint8Array.from(binary, (character) => character.charCodeAt(0)), point, privateKey: pair.privateKey };
}

function nistJwk(curve: string, point: Uint8Array, secret?: Uint8Array): JsonWebKey {
	const size = COORDINATE[curve]!;
	if (point[0] !== 4 || point.length !== 1 + 2 * size) fail("Only uncompressed curve points are supported");
	return {
		kty: "EC",
		crv: curve,
		x: base64Url(point.subarray(1, 1 + size)),
		y: base64Url(point.subarray(1 + size)),
		...(secret && { d: base64Url(pad(secret, size)) }),
		ext: true,
	};
}

async function nistShared(curve: string, point: Uint8Array, secret: Uint8Array, ownPoint: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const privateKey = await crypto.subtle.importKey("jwk", nistJwk(curve, ownPoint, secret), { name: "ECDH", namedCurve: curve }, false, ["deriveBits"]);
	const peer = await crypto.subtle.importKey("raw", copy(point), { name: "ECDH", namedCurve: curve }, false, []);
	return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, privateKey, COORDINATE[curve]! * 8 - (curve === "P-521" ? 7 : 0)));
}

function reverse(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(bytes).reverse();
}

function checksum(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return u16(bytes.reduce((sum, byte) => (sum + byte) & 0xffff, 0));
}

function sessionPayload(sessionKey: Uint8Array, cipher: number | null): Uint8Array<ArrayBuffer> {
	return concat(cipher === null ? new Uint8Array() : Uint8Array.of(cipher), sessionKey, checksum(sessionKey));
}

function readSessionPayload(payload: Uint8Array, withCipher: boolean): { cipher: number | null; key: Uint8Array<ArrayBuffer> } {
	const cipher = withCipher ? payload[0]! : null;
	const key = copy(payload.subarray(withCipher ? 1 : 0, payload.length - 2));
	if (!equal(checksum(key), payload.subarray(payload.length - 2))) fail("The session key checksum does not match");
	if (cipher !== null && key.length !== keyLength(cipher)) fail("The session key has the wrong size for its cipher");
	return { cipher, key };
}

async function ecdhKek(material: PublicMaterial, shared: Uint8Array, fingerprint: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const oid = CURVE_OIDS[material.curve!];
	const parameters = concat(
		Uint8Array.of(oid.length),
		oid,
		Uint8Array.of(Algorithm.ECDH, 3, 1, material.kdfHash!, material.kdfCipher!),
		encoder.encode("Anonymous Sender    "),
		fingerprint,
	);
	const hash = await digest(material.kdfHash!, Uint8Array.of(0, 0, 0, 1), shared, parameters);
	return hash.slice(0, keyLength(material.kdfCipher!));
}

const COMPOSITE_DOMAIN = encoder.encode("OpenPGPCompositeKDFv1");

function compositeKek(
	mlkemShare: Uint8Array,
	ecdhShare: Uint8Array,
	ecdhCiphertext: Uint8Array,
	ecdhPublic: Uint8Array,
	algorithm: number,
): Uint8Array<ArrayBuffer> {
	return sha3(
		concat(mlkemShare, ecdhShare, ecdhCiphertext, ecdhPublic, Uint8Array.of(algorithm), COMPOSITE_DOMAIN, Uint8Array.of(COMPOSITE_DOMAIN.length)),
		32,
	);
}

function compositeParts(algorithm: number): { classic: number; mlkem: typeof MlKem.ML_KEM_768 } {
	return algorithm === Algorithm.MLKEM768X25519 ? { classic: 32, mlkem: MlKem.ML_KEM_768 } : { classic: 56, mlkem: MlKem.ML_KEM_1024 };
}

async function xAgree(algorithm: number, secret: Uint8Array, publicKey: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	if (algorithm === Algorithm.X25519 || algorithm === Algorithm.MLKEM768X25519) return x25519(secret, publicKey);
	return copy(await X448.sharedSecret(secret, publicKey));
}

async function xGenerate(algorithm: number): Promise<{ secret: Uint8Array<ArrayBuffer>; publicKey: Uint8Array<ArrayBuffer> }> {
	if (algorithm === Algorithm.X25519 || algorithm === Algorithm.MLKEM768X25519) return x25519Generate();
	const pair = await X448.generateKeyPair();
	return { secret: copy(pair.secretKey), publicKey: copy(pair.publicKey) };
}

export async function encryptSessionKey(
	material: PublicMaterial,
	fingerprint: Uint8Array,
	sessionKey: Uint8Array,
	cipher: number | null,
): Promise<Uint8Array<ArrayBuffer>> {
	switch (material.algorithm) {
		case Algorithm.RSA:
		case Algorithm.RSAEncrypt: {
			const n = toBigInt(material.n!);
			const size = material.n!.length;
			const message = sessionPayload(sessionKey, cipher);
			if (message.length > size - 11) fail("The RSA key is too small");
			const padding = new Uint8Array(size - message.length - 3);

			for (let index = 0; index < padding.length; index += 1) {
				let value = 0;
				while (value === 0) value = random(1)[0]!;
				padding[index] = value;
			}

			const encoded = concat(Uint8Array.of(0, 2), padding, Uint8Array.of(0), message);
			const result = mpi(fromBigInt(modPow(toBigInt(encoded), toBigInt(material.e!), n), size));
			wipe(message, encoded);
			return result;
		}
		case Algorithm.ECDH: {
			const curve = material.curve ?? fail("The ECDH key uses an unsupported curve");
			let ephemeral: Uint8Array<ArrayBuffer>;
			let shared: Uint8Array<ArrayBuffer>;

			if (curve === "Curve25519Legacy") {
				if (material.point!.length !== 33 || material.point![0] !== 0x40) fail("The Curve25519 key is malformed");
				const pair = await x25519Generate();
				shared = await x25519(pair.secret, material.point!.subarray(1));
				ephemeral = concat(Uint8Array.of(0x40), pair.publicKey);
				pair.secret.fill(0);
			} else if (COORDINATE[curve]) {
				const generated = await nistGenerate(curve);
				const peer = await crypto.subtle.importKey("raw", copy(material.point!), { name: "ECDH", namedCurve: curve }, false, []);
				shared = new Uint8Array(
					await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, generated.privateKey, COORDINATE[curve]! * 8 - (curve === "P-521" ? 7 : 0)),
				);
				ephemeral = generated.point;
				generated.secret.fill(0);
			} else {
				return fail("The ECDH key uses an unsupported curve");
			}

			const kek = await ecdhKek(material, shared, fingerprint);
			const message = sessionPayload(sessionKey, cipher);
			const padLength = 8 - (message.length % 8);
			const padded = concat(message, new Uint8Array(padLength).fill(padLength));
			const wrapped = keyWrap(kek, padded);
			wipe(kek, shared, message, padded);
			return concat(mpi(ephemeral), Uint8Array.of(wrapped.length), wrapped);
		}
		case Algorithm.X25519:
		case Algorithm.X448: {
			const x25519Key = material.algorithm === Algorithm.X25519;
			const pair = await xGenerate(material.algorithm);
			const shared = await xAgree(material.algorithm, pair.secret, material.raw!);
			const kek = await hkdf(
				x25519Key ? "SHA-256" : "SHA-512",
				concat(pair.publicKey, material.raw!, shared),
				new Uint8Array(),
				encoder.encode(x25519Key ? "OpenPGP X25519" : "OpenPGP X448"),
				x25519Key ? 16 : 32,
			);
			const wrapped = keyWrap(kek, sessionKey);
			wipe(kek, shared, pair.secret);
			const prefix = cipher === null ? new Uint8Array() : Uint8Array.of(cipher);
			return concat(pair.publicKey, Uint8Array.of(prefix.length + wrapped.length), prefix, wrapped);
		}
		case Algorithm.MLKEM768X25519:
		case Algorithm.MLKEM1024X448: {
			if (cipher !== null && cipher !== Cipher.AES128 && cipher !== Cipher.AES192 && cipher !== Cipher.AES256) fail("Post-quantum keys need AES");
			const { classic, mlkem } = compositeParts(material.algorithm);
			const ecdhPublic = material.raw!.subarray(0, classic);
			const pair = await xGenerate(material.algorithm);
			const ecdhShare = await xAgree(material.algorithm, pair.secret, ecdhPublic);
			const encapsulation = await mlkem.encapsulate(material.raw!.subarray(classic));
			const kek = compositeKek(encapsulation.sharedSecret, ecdhShare, pair.publicKey, ecdhPublic, material.algorithm);
			const wrapped = keyWrap(kek, sessionKey);
			wipe(kek, ecdhShare, pair.secret, encapsulation.sharedSecret);
			const prefix = cipher === null ? new Uint8Array() : Uint8Array.of(cipher);
			return concat(pair.publicKey, encapsulation.ciphertext, Uint8Array.of(prefix.length + wrapped.length), prefix, wrapped);
		}
		default:
			return fail(`Cannot encrypt to ${algorithmName(material.algorithm)} keys`);
	}
}

export async function decryptSessionKey(
	material: PublicMaterial,
	secret: SecretMaterial,
	fingerprint: Uint8Array,
	fields: Uint8Array,
	withCipher: boolean,
): Promise<{ cipher: number | null; key: Uint8Array<ArrayBuffer> }> {
	const reader = new Reader(fields);

	switch (material.algorithm) {
		case Algorithm.RSA:
		case Algorithm.RSAEncrypt: {
			const c = toBigInt(reader.mpi());
			const p = toBigInt(secret.p!);
			const q = toBigInt(secret.q!);
			const d = toBigInt(secret.d!);
			const u = toBigInt(secret.u!);
			const m1 = modPow(c, d % (p - 1n), p);
			const m2 = modPow(c, d % (q - 1n), q);
			const h = (((u * (m2 - m1)) % q) + q) % q;
			const decoded = fromBigInt(m1 + h * p, material.n!.length);
			if (decoded[0] !== 0 || decoded[1] !== 2) fail("The RSA session key padding is invalid");
			const separator = decoded.indexOf(0, 2);
			if (separator < 10) fail("The RSA session key padding is invalid");
			const result = readSessionPayload(decoded.subarray(separator + 1), withCipher);
			decoded.fill(0);
			return result;
		}
		case Algorithm.ECDH: {
			const ephemeral = reader.mpi();
			const wrapped = reader.sized();
			let shared: Uint8Array<ArrayBuffer>;

			if (material.curve === "Curve25519Legacy") {
				if (ephemeral.length !== 33 || ephemeral[0] !== 0x40) fail("The encrypted session key is malformed");
				const native = reverse(pad(secret.scalar!, 32));
				shared = await x25519(native, ephemeral.subarray(1));
				native.fill(0);
			} else if (material.curve && COORDINATE[material.curve]) {
				shared = await nistShared(material.curve, ephemeral, secret.scalar!, material.point!);
			} else {
				return fail("The ECDH key uses an unsupported curve");
			}

			const kek = await ecdhKek(material, shared, fingerprint);
			const padded = keyUnwrap(kek, wrapped);
			wipe(kek, shared);
			const padLength = padded.at(-1)!;
			if (padLength < 1 || padLength > 8 || padded.subarray(padded.length - padLength).some((byte) => byte !== padLength)) {
				fail("The session key padding is invalid");
			}
			const result = readSessionPayload(padded.subarray(0, padded.length - padLength), withCipher);
			padded.fill(0);
			return result;
		}
		case Algorithm.X25519:
		case Algorithm.X448: {
			const x25519Key = material.algorithm === Algorithm.X25519;
			const ephemeral = reader.take(x25519Key ? 32 : 56);
			const rest = reader.sized();
			const cipher = withCipher ? rest[0]! : null;
			const wrapped = rest.subarray(withCipher ? 1 : 0);
			const shared = await xAgree(material.algorithm, secret.raw!, ephemeral);
			const kek = await hkdf(
				x25519Key ? "SHA-256" : "SHA-512",
				concat(ephemeral, material.raw!, shared),
				new Uint8Array(),
				encoder.encode(x25519Key ? "OpenPGP X25519" : "OpenPGP X448"),
				x25519Key ? 16 : 32,
			);
			const key = keyUnwrap(kek, wrapped);
			wipe(kek, shared);
			if (cipher !== null && key.length !== keyLength(cipher)) fail("The session key has the wrong size for its cipher");
			return { cipher, key };
		}
		case Algorithm.MLKEM768X25519:
		case Algorithm.MLKEM1024X448: {
			const { classic, mlkem } = compositeParts(material.algorithm);
			const ecdhCiphertext = reader.take(classic);
			const mlkemCiphertext = reader.take(mlkem.CIPHERTEXT_LENGTH);
			const rest = reader.sized();
			const cipher = withCipher ? rest[0]! : null;
			const wrapped = rest.subarray(withCipher ? 1 : 0);
			const ecdhPublic = material.raw!.subarray(0, classic);
			const ecdhShare = await xAgree(material.algorithm, secret.raw!.subarray(0, classic), ecdhCiphertext);
			const mlkemShare = await mlkem.decapsulate(mlkemCiphertext, secret.raw!.subarray(classic));
			const kek = compositeKek(mlkemShare, ecdhShare, ecdhCiphertext, ecdhPublic, material.algorithm);
			const key = keyUnwrap(kek, wrapped);
			wipe(kek, ecdhShare, mlkemShare);
			if (cipher !== null && key.length !== keyLength(cipher)) fail("The session key has the wrong size for its cipher");
			return { cipher, key };
		}
		default:
			return fail(`Cannot decrypt with ${algorithmName(material.algorithm)} keys`);
	}
}

function compositeSigning(algorithm: number): { classic: number; signature: number; mldsa: typeof MlDsa.ML_DSA_65 } {
	return algorithm === Algorithm.MLDSA65Ed25519
		? { classic: 32, signature: 64, mldsa: MlDsa.ML_DSA_65 }
		: { classic: 57, signature: 114, mldsa: MlDsa.ML_DSA_87 };
}

export function readSignatureFields(algorithm: number, reader: Reader): Uint8Array<ArrayBuffer>[] {
	switch (algorithm) {
		case Algorithm.RSA:
		case Algorithm.RSASign:
			return [reader.mpi()];
		case Algorithm.ECDSA:
		case Algorithm.EdDSALegacy:
			return [reader.mpi(), reader.mpi()];
		case Algorithm.Ed25519:
			return [reader.take(64)];
		case Algorithm.Ed448:
			return [reader.take(114)];
		case Algorithm.MLDSA65Ed25519:
			return [reader.take(64), reader.take(3309)];
		case Algorithm.MLDSA87Ed448:
			return [reader.take(114), reader.take(4627)];
		default:
			return [reader.rest()];
	}
}

export async function verifySignature(
	material: PublicMaterial,
	hash: number,
	digestValue: Uint8Array,
	hashed: Uint8Array,
	fields: Uint8Array[],
): Promise<boolean> {
	try {
		switch (material.algorithm) {
			case Algorithm.RSA:
			case Algorithm.RSASign: {
				const n = toBigInt(material.n!);
				const size = material.n!.length;
				const recovered = fromBigInt(modPow(toBigInt(fields[0]!), toBigInt(material.e!), n), size);
				const info = concat(digestInfo(hash), digestValue);
				const expected = concat(Uint8Array.of(0, 1), new Uint8Array(size - info.length - 3).fill(0xff), Uint8Array.of(0), info);
				return equal(recovered, expected);
			}
			case Algorithm.ECDSA: {
				const curve = material.curve;
				if (!curve || !COORDINATE[curve]) return false;
				const size = COORDINATE[curve]!;
				const key = await crypto.subtle.importKey("raw", copy(material.point!), { name: "ECDSA", namedCurve: curve }, false, ["verify"]);
				return await crypto.subtle.verify({ name: "ECDSA", hash: subtleHash(hash) }, key, concat(pad(fields[0]!, size), pad(fields[1]!, size)), copy(hashed));
			}
			case Algorithm.EdDSALegacy: {
				if (material.curve !== "Ed25519Legacy" || material.point!.length !== 33) return false;
				return await Ed25519.verify(concat(pad(fields[0]!, 32), pad(fields[1]!, 32)), digestValue, material.point!.subarray(1));
			}
			case Algorithm.Ed25519:
				return await Ed25519.verify(fields[0]!, digestValue, material.raw!);
			case Algorithm.Ed448:
				return await Ed448.verify(fields[0]!, digestValue, material.raw!);
			case Algorithm.MLDSA65Ed25519:
			case Algorithm.MLDSA87Ed448: {
				if (hashLength(hash) < 32) return false;
				const { classic, mldsa } = compositeSigning(material.algorithm);
				const edPublic = material.raw!.subarray(0, classic);
				const edValid =
					material.algorithm === Algorithm.MLDSA65Ed25519
						? await Ed25519.verify(fields[0]!, digestValue, edPublic)
						: await Ed448.verify(fields[0]!, digestValue, edPublic);
				return edValid && (await mldsa.verify(fields[1]!, digestValue, material.raw!.subarray(classic)));
			}
			default:
				return false;
		}
	} catch {
		return false;
	}
}

export async function createSignature(
	material: PublicMaterial,
	secret: SecretMaterial,
	hash: number,
	digestValue: Uint8Array,
	hashed: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
	switch (material.algorithm) {
		case Algorithm.RSA:
		case Algorithm.RSASign: {
			const size = material.n!.length;
			const info = concat(digestInfo(hash), digestValue);
			const encoded = concat(Uint8Array.of(0, 1), new Uint8Array(size - info.length - 3).fill(0xff), Uint8Array.of(0), info);
			const p = toBigInt(secret.p!);
			const q = toBigInt(secret.q!);
			const d = toBigInt(secret.d!);
			const u = toBigInt(secret.u!);
			const m = toBigInt(encoded);
			const s1 = modPow(m, d % (p - 1n), p);
			const s2 = modPow(m, d % (q - 1n), q);
			const h = (((u * (s2 - s1)) % q) + q) % q;
			return mpi(fromBigInt(s1 + h * p, size));
		}
		case Algorithm.ECDSA: {
			const curve = material.curve!;
			const size = COORDINATE[curve] ?? fail("The ECDSA key uses an unsupported curve");
			const key = await crypto.subtle.importKey("jwk", nistJwk(curve, material.point!, secret.scalar!), { name: "ECDSA", namedCurve: curve }, false, ["sign"]);
			const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: subtleHash(hash) }, key, copy(hashed)));
			return concat(mpi(signature.subarray(0, size)), mpi(signature.subarray(size)));
		}
		case Algorithm.EdDSALegacy: {
			const seed = pad(secret.scalar!, 32);
			const signature = await Ed25519.sign(digestValue, seed);
			seed.fill(0);
			return concat(mpi(signature.subarray(0, 32)), mpi(signature.subarray(32)));
		}
		case Algorithm.Ed25519:
			return copy(await Ed25519.sign(digestValue, secret.raw!));
		case Algorithm.Ed448:
			return copy(await Ed448.sign(digestValue, secret.raw!));
		case Algorithm.MLDSA65Ed25519:
		case Algorithm.MLDSA87Ed448: {
			const { classic, mldsa } = compositeSigning(material.algorithm);
			const edSecret = secret.raw!.subarray(0, classic);
			const edSignature = material.algorithm === Algorithm.MLDSA65Ed25519 ? await Ed25519.sign(digestValue, edSecret) : await Ed448.sign(digestValue, edSecret);
			const mldsaSignature = await mldsa.sign(digestValue, secret.raw!.subarray(classic));
			return concat(edSignature, mldsaSignature);
		}
		default:
			return fail(`Cannot sign with ${algorithmName(material.algorithm)} keys`);
	}
}

export async function checkSecret(material: PublicMaterial, secret: SecretMaterial): Promise<boolean> {
	try {
		switch (material.algorithm) {
			case Algorithm.RSA:
			case Algorithm.RSAEncrypt:
			case Algorithm.RSASign:
				return toBigInt(secret.p!) * toBigInt(secret.q!) === toBigInt(material.n!);
			case Algorithm.EdDSALegacy:
				return equal(await Ed25519.publicKey(pad(secret.scalar!, 32)), material.point!.subarray(1));
			case Algorithm.ECDH:
				if (material.curve === "Curve25519Legacy") return equal(await x25519Public(reverse(pad(secret.scalar!, 32))), material.point!.subarray(1));
				return true;
			case Algorithm.X25519:
				return equal(await x25519Public(secret.raw!), material.raw!);
			case Algorithm.X448:
				return equal(await X448.publicKey(secret.raw!), material.raw!);
			case Algorithm.Ed25519:
				return equal(await Ed25519.publicKey(secret.raw!), material.raw!);
			case Algorithm.Ed448:
				return equal(await Ed448.publicKey(secret.raw!), material.raw!);
			case Algorithm.MLDSA65Ed25519:
			case Algorithm.MLDSA87Ed448: {
				const { classic, mldsa } = compositeSigning(material.algorithm);
				const edPublic =
					material.algorithm === Algorithm.MLDSA65Ed25519
						? await Ed25519.publicKey(secret.raw!.subarray(0, classic))
						: await Ed448.publicKey(secret.raw!.subarray(0, classic));
				return equal(concat(edPublic, await mldsa.publicKey(secret.raw!.subarray(classic))), material.raw!);
			}
			case Algorithm.MLKEM768X25519:
			case Algorithm.MLKEM1024X448: {
				const { classic, mlkem } = compositeParts(material.algorithm);
				const xPublic =
					material.algorithm === Algorithm.MLKEM768X25519
						? await x25519Public(secret.raw!.subarray(0, classic))
						: await X448.publicKey(secret.raw!.subarray(0, classic));
				return equal(concat(xPublic, await mlkem.publicKey(secret.raw!.subarray(classic))), material.raw!);
			}
			default:
				return true;
		}
	} catch {
		return false;
	}
}

export { Hash };
