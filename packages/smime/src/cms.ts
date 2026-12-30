import {
	Tag,
	children,
	concat,
	equal,
	explicit,
	fail,
	int,
	nul,
	octet,
	octets,
	oid,
	oidOf,
	parse,
	retag,
	seq,
	sequence,
	set,
	timeOf,
	tlv,
	utcTime,
	SmimeError,
	type Bytes,
	type Node,
} from "./der.ts";
import { tripleDesCbcDecrypt } from "./des.ts";
import { digest, x963, type HashName } from "./hash.ts";
import {
	ecdhEphemeral,
	ecdhSecret,
	hashAlgorithm,
	oaepParameters,
	rsaDecrypt,
	rsaEncrypt,
	rsaOaepDecrypt,
	schemeLabel,
	signWithKey,
	signatureScheme,
	signingDigest,
	spkiPoint,
	verifyWithKey,
	type PrivateKey,
} from "./keys.ts";
import { HASH_OIDS, OID } from "./oids.ts";
import { algorithmOf, parseCertificate, type Certificate } from "./x509.ts";

export interface SignerResult {
	valid: boolean | null;
	reason?: string;
	certificate?: Certificate;
	digest: string;
	algorithm: string;
	weak: boolean;
	signingTime?: Date;
	capabilities: string[];
}

export interface SignedContent {
	signers: SignerResult[];
	certificates: Certificate[];
	content?: Bytes;
}

export interface Identity {
	certificate: Certificate;
	key: PrivateKey;
}

export interface DecryptedContent {
	content: Bytes;
	cipher: string;
	authenticated: boolean;
	recipient: Certificate;
	keyAlgorithm: string;
}

export class NotRecipientError extends SmimeError {
	constructor() {
		super("This message was not encrypted for any of your certificates");
		this.name = "NotRecipientError";
	}
}

export type CmsKind = "signed" | "enveloped" | "auth-enveloped" | "other";

const KDF_HASHES: Record<string, HashName> = {
	"1.3.133.16.840.63.0.2": "SHA-1",
	"1.3.132.1.11.1": "SHA-256",
	"1.3.132.1.11.2": "SHA-384",
	"1.3.132.1.11.3": "SHA-512",
	"1.3.133.16.840.63.0.3": "SHA-1",
	"1.3.132.1.14.1": "SHA-256",
	"1.3.132.1.14.2": "SHA-384",
	"1.3.132.1.14.3": "SHA-512",
};
const KDF_FOR_CURVE = { "P-256": "1.3.132.1.11.1", "P-384": "1.3.132.1.11.2", "P-521": "1.3.132.1.11.3" } as const;
const WRAP_BYTES: Record<string, number> = { [OID.aes128Wrap]: 16, [OID.aes192Wrap]: 24, [OID.aes256Wrap]: 32 };
const CBC_BYTES: Record<string, number> = { [OID.aes128Cbc]: 16, [OID.aes192Cbc]: 24, [OID.aes256Cbc]: 32 };
const GCM_BYTES: Record<string, number> = { [OID.aes128Gcm]: 16, [OID.aes192Gcm]: 24, [OID.aes256Gcm]: 32 };
const MAX_SIGNERS = 8;

function contentInfo(source: Uint8Array): { type: string; content: Node } {
	const [type, wrapper] = sequence(parse(source));
	const content = wrapper?.tag === 0xa0 ? children(wrapper)[0] : undefined;
	if (!type || !content) fail("This is not an S/MIME message");
	return { type: oidOf(type), content };
}

export function cmsKind(source: Uint8Array): CmsKind {
	try {
		const { type } = contentInfo(source);
		return type === OID.signedData ? "signed" : type === OID.envelopedData ? "enveloped" : type === OID.authEnvelopedData ? "auth-enveloped" : "other";
	} catch {
		return "other";
	}
}

function trimmed(serial: Uint8Array): Uint8Array {
	let start = 0;
	while (start < serial.length - 1 && serial[start] === 0) start += 1;
	return serial.subarray(start);
}

function identifies(identifier: Node, certificate: Certificate): boolean {
	if (identifier.tag === Tag.SEQUENCE) {
		const [issuer, serial] = children(identifier);
		return Boolean(issuer && serial && equal(issuer.raw, certificate.issuer) && equal(trimmed(serial.value), trimmed(certificate.serial)));
	}

	const keyId = identifier.tag === 0x80 ? identifier.value : identifier.tag === 0xa0 ? children(identifier)[0]?.value : undefined;
	return Boolean(keyId && certificate.subjectKeyId && equal(keyId, certificate.subjectKeyId));
}

function attributes(node: Node): Map<string, Node[]> {
	const found = new Map<string, Node[]>();

	for (const item of children(node)) {
		const [type, values] = sequence(item);
		if (type && values) found.set(oidOf(type), children(values));
	}

	return found;
}

export async function verifySigned(source: Uint8Array, detached?: Uint8Array, known: Certificate[] = []): Promise<SignedContent> {
	const { type, content: body } = contentInfo(source);
	if (type !== OID.signedData) fail("This is not a signed S/MIME message");
	const fields = sequence(body);
	const encapsulated = sequence(fields[2]);
	const contentType = oidOf(encapsulated[0]);
	const embedded = encapsulated[1]?.tag === 0xa0 ? octets(children(encapsulated[1])[0]) : undefined;
	const content = embedded ?? (detached as Bytes | undefined);
	const certificateSet = fields.slice(3).find((node) => node.tag === 0xa0);
	const signerSet = fields[fields.length - 1];
	if (!signerSet || signerSet.tag !== Tag.SET) fail("This is not a signed S/MIME message");
	const certificates: Certificate[] = [];

	for (const node of certificateSet ? children(certificateSet).slice(0, 50) : []) {
		if (node.tag !== Tag.SEQUENCE) continue;
		const certificate = await parseCertificate(node.raw).catch(() => undefined);
		if (certificate) certificates.push(certificate);
	}

	const signers: SignerResult[] = [];
	const digests = new Map<HashName, Bytes>();

	for (const info of children(signerSet).slice(0, MAX_SIGNERS)) {
		const parts = sequence(info);
		const identifier = parts[1];
		const digestAlgorithm = algorithmOf(parts[2]);
		const signedAttributes = parts[3]?.tag === 0xa0 ? parts[3] : undefined;
		const rest = parts.slice(signedAttributes ? 4 : 3);
		const signatureAlgorithm = algorithmOf(rest[0]);
		const signature = octets(rest[1]);
		const hash = HASH_OIDS[digestAlgorithm.oid];
		const scheme = signatureScheme(signatureAlgorithm, hash);
		const certificate = identifier ? [...certificates, ...known].find((item) => identifies(identifier, item)) : undefined;
		const signed = signedAttributes ? attributes(signedAttributes) : undefined;
		const time = signed?.get(OID.signingTime)?.[0];
		const listed = signed?.get(OID.smimeCapabilities)?.[0];
		const result: SignerResult = {
			valid: null,
			...(certificate && { certificate }),
			digest: hash ?? `algorithm ${digestAlgorithm.oid}`,
			algorithm: schemeLabel(scheme),
			weak: hash === "SHA-1" || (scheme !== null && scheme.kind !== "ed25519" && scheme.hash === "SHA-1"),
			capabilities: [],
		};

		try {
			if (time) result.signingTime = timeOf(time);
			if (listed) result.capabilities = sequence(listed).map((item) => oidOf(sequence(item)[0]));
		} catch {
			result.capabilities = [];
		}

		signers.push(result);

		if (!hash || !scheme) {
			result.reason = "The signature uses an algorithm this app cannot check";
			continue;
		}

		if (!content) {
			result.reason = "The signed content is missing";
			continue;
		}

		if (!certificate) {
			result.reason = "The certificate of the signer is not in the message";
			continue;
		}

		try {
			let data = content;

			if (signedAttributes && signed) {
				const digestValue = digests.get(hash) ?? (await digest(hash, content));
				digests.set(hash, digestValue);
				const claimed = signed.get(OID.messageDigest)?.[0];
				const typed = signed.get(OID.contentType)?.[0];

				if (!claimed || !equal(octets(claimed), digestValue) || !typed || oidOf(typed) !== contentType) {
					result.valid = false;
					result.reason = "The message was changed after it was signed";
					continue;
				}

				data = retag(Tag.SET, signedAttributes.raw);
			}

			result.valid = await verifyWithKey(certificate.spki, scheme, data, signature);
			if (!result.valid) result.reason = "The signature does not match the message";
		} catch {
			result.valid = null;
			result.reason = "The signature uses an algorithm this app cannot check";
		}
	}

	return { signers, certificates, ...(embedded && { content: embedded }) };
}

function issuerAndSerial(certificate: Certificate): Bytes {
	return seq(certificate.issuer, tlv(Tag.INTEGER, certificate.serial));
}

function sorted(items: Bytes[]): Bytes[] {
	return [...items].sort((left, right) => {
		for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
			if (left[index] !== right[index]) return left[index]! - right[index]!;
		}

		return left.length - right.length;
	});
}

export const CAPABILITIES = [OID.aes256Gcm, OID.aes128Gcm, OID.aes256Cbc, OID.aes128Cbc];

export async function signData(options: { content: Uint8Array; identity: Identity; chain?: Certificate[]; detached?: boolean; time?: Date }): Promise<Bytes> {
	const { identity } = options;
	const hash = signingDigest(identity.key);
	const signedAttributes = sorted([
		seq(oid(OID.contentType), set(oid(OID.data))),
		seq(oid(OID.signingTime), set(utcTime(options.time ?? new Date()))),
		seq(oid(OID.messageDigest), set(octet(await digest(hash, options.content)))),
		seq(oid(OID.smimeCapabilities), set(seq(...CAPABILITIES.map((capability) => seq(oid(capability)))))),
	]);
	const { algorithm, signature } = await signWithKey(identity.key, set(...signedAttributes));
	const digestAlgorithm = identity.key.type === "rsa" ? seq(oid(OID.sha256), nul()) : hashAlgorithm(hash);
	const signer = seq(int(1), issuerAndSerial(identity.certificate), digestAlgorithm, tlv(0xa0, ...signedAttributes), algorithm, octet(signature));
	const certificates = [identity.certificate, ...(options.chain ?? [])].filter(
		(item, index, list) => list.findIndex((other) => other.fingerprint === item.fingerprint) === index,
	);
	const body = seq(
		int(1),
		set(digestAlgorithm),
		options.detached === false ? seq(oid(OID.data), explicit(0, octet(options.content))) : seq(oid(OID.data)),
		tlv(0xa0, ...certificates.map((item) => item.raw)),
		set(signer),
	);
	return seq(oid(OID.signedData), explicit(0, body));
}

async function unwrapKey(kek: Uint8Array, wrapped: Uint8Array): Promise<Bytes> {
	const subtle = crypto.subtle;
	const key = await subtle.importKey("raw", kek as Bytes, "AES-KW", false, ["unwrapKey"]);
	const unwrapped = await subtle.unwrapKey("raw", wrapped as Bytes, key, "AES-KW", { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
	return new Uint8Array(await subtle.exportKey("raw", unwrapped));
}

async function wrapKey(kek: Uint8Array, plain: Uint8Array): Promise<Bytes> {
	const subtle = crypto.subtle;
	const key = await subtle.importKey("raw", kek as Bytes, "AES-KW", false, ["wrapKey"]);
	const inner = await subtle.importKey("raw", plain as Bytes, { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
	return new Uint8Array(await subtle.wrapKey("raw", inner, key, "AES-KW"));
}

function sharedInfo(wrap: Uint8Array, userKeyingMaterial: Uint8Array | undefined, bytes: number): Bytes {
	const bits = bytes * 8;
	return seq(wrap, ...(userKeyingMaterial ? [explicit(0, octet(userKeyingMaterial))] : []), explicit(2, octet(Uint8Array.of(0, 0, bits >> 8, bits & 0xff))));
}

interface Candidate {
	identity: Identity;
	open: (lengths: number[]) => Promise<Bytes>;
	label: string;
}

function recipients(set: Node, identities: Identity[]): Candidate[] {
	const found: Candidate[] = [];

	for (const info of children(set)) {
		if (info.tag === Tag.SEQUENCE) {
			const [, identifier, algorithmNode, encrypted] = children(info);
			if (!identifier || !algorithmNode || !encrypted) continue;
			const algorithm = algorithmOf(algorithmNode);

			for (const identity of identities) {
				if (!identifies(identifier, identity.certificate) || identity.key.type !== "rsa") continue;

				if (algorithm.oid === OID.rsaEncryption) {
					found.push({ identity, label: "RSA", open: async (lengths) => rsaDecrypt(identity.key, octets(encrypted), lengths) });
				} else if (algorithm.oid === OID.rsaOaep) {
					const parameters = oaepParameters(algorithm);
					if (parameters)
						found.push({ identity, label: "RSA-OAEP", open: () => rsaOaepDecrypt(identity.key, parameters.hash, parameters.label, octets(encrypted)) });
				}
			}
		} else if (info.tag === 0xa1) {
			const fields = children(info);
			const originator = fields.find((node) => node.tag === 0xa0);
			const material = fields.slice(2).find((node) => node.tag === 0xa1);
			const sequences = fields.filter((node) => node.tag === Tag.SEQUENCE);
			const originatorKey = originator ? children(originator)[0] : undefined;
			if (!originatorKey || originatorKey.tag !== 0xa1 || sequences.length < 2) continue;
			const point = children(originatorKey)[1];
			const algorithm = algorithmOf(sequences[0]);
			const hash = KDF_HASHES[algorithm.oid];
			const wrap = algorithm.parameters;
			const wrapBytes = wrap ? WRAP_BYTES[algorithmOf(wrap).oid] : undefined;
			if (!point || point.tag !== Tag.BIT_STRING || !hash || !wrap || !wrapBytes) continue;
			const userKeyingMaterial = material ? octets(children(material)[0]) : undefined;

			for (const entry of children(sequences[1]!)) {
				const [identifier, encrypted] = children(entry);
				if (!identifier || !encrypted) continue;

				for (const identity of identities) {
					if (!identifies(identifier, identity.certificate) || identity.key.type !== "ec") continue;
					found.push({
						identity,
						label: `ECDH ${identity.key.curve}`,
						open: async () => {
							const secret = await ecdhSecret(identity.key, point.value.subarray(1));
							const kek = await x963(hash, secret, sharedInfo(wrap.raw, userKeyingMaterial, wrapBytes), wrapBytes);
							secret.fill(0);

							try {
								return await unwrapKey(kek, octets(encrypted));
							} finally {
								kek.fill(0);
							}
						},
					});
				}
			}
		}
	}

	return found;
}

export async function decryptEnveloped(source: Uint8Array, identities: Identity[]): Promise<DecryptedContent> {
	const { type, content: body } = contentInfo(source);
	const authenticated = type === OID.authEnvelopedData;
	if (type !== OID.envelopedData && !authenticated) fail("This is not an encrypted S/MIME message");
	const fields = sequence(body);
	const recipientSet = fields.find((node) => node.tag === Tag.SET);
	const position = recipientSet ? fields.indexOf(recipientSet) : -1;
	const encryptedInfo = fields[position + 1];
	if (!recipientSet || !encryptedInfo) fail("This is not an encrypted S/MIME message");
	const [, algorithmNode, encryptedContent] = sequence(encryptedInfo);
	if (!encryptedContent) fail("The encrypted content is missing");
	const algorithm = algorithmOf(algorithmNode);
	const ciphertext = octets(encryptedContent);
	const candidates = recipients(recipientSet, identities);
	if (candidates.length === 0) throw new NotRecipientError();
	const subtle = crypto.subtle;
	let problem: unknown = new SmimeError("The message could not be decrypted");

	for (const candidate of candidates) {
		try {
			if (authenticated) {
				const bytes = GCM_BYTES[algorithm.oid];
				const parameters = algorithm.parameters ? sequence(algorithm.parameters) : [];
				const authenticatedAttributes = fields.slice(position + 2).find((node) => node.tag === 0xa1);
				const mac = fields.slice(position + 2).find((node) => node.tag === Tag.OCTET_STRING);
				if (!bytes || !parameters[0] || !mac) fail("The message uses encryption this app cannot open");
				const tag = octets(mac);
				if (tag.length < 12 || tag.length > 16) fail("The message uses encryption this app cannot open");
				const key = await candidate.open([bytes]);
				const imported = await subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);
				key.fill(0);
				const plain = await subtle.decrypt(
					{
						name: "AES-GCM",
						iv: octets(parameters[0]),
						tagLength: tag.length * 8,
						...(authenticatedAttributes && { additionalData: retag(Tag.SET, authenticatedAttributes.raw) }),
					},
					imported,
					concat(ciphertext, tag),
				);
				const name = `AES-${bytes * 8}-GCM`;
				return { content: new Uint8Array(plain), cipher: name, authenticated: true, recipient: candidate.identity.certificate, keyAlgorithm: candidate.label };
			}

			const iv = algorithm.parameters ? octets(algorithm.parameters) : new Uint8Array(0);

			if (algorithm.oid === OID.desEde3Cbc) {
				const key = await candidate.open([24]);
				const plain = tripleDesCbcDecrypt(key, iv, ciphertext);
				key.fill(0);
				return { content: plain, cipher: "Triple DES", authenticated: false, recipient: candidate.identity.certificate, keyAlgorithm: candidate.label };
			}

			const bytes = CBC_BYTES[algorithm.oid];
			if (!bytes || iv.length !== 16) fail("The message uses encryption this app cannot open");
			const key = await candidate.open([bytes]);
			const imported = await subtle.importKey("raw", key, "AES-CBC", false, ["decrypt"]);
			key.fill(0);
			const plain = await subtle.decrypt({ name: "AES-CBC", iv }, imported, ciphertext);
			return {
				content: new Uint8Array(plain),
				cipher: `AES-${bytes * 8}-CBC`,
				authenticated: false,
				recipient: candidate.identity.certificate,
				keyAlgorithm: candidate.label,
			};
		} catch (error) {
			problem = error instanceof SmimeError ? error : new SmimeError("The message could not be decrypted");
		}
	}

	throw problem;
}

async function recipientInfo(certificate: Certificate, key: Uint8Array): Promise<{ info: Bytes; agreed: boolean }> {
	if (certificate.key.type === "rsa") {
		return { info: seq(int(0), issuerAndSerial(certificate), seq(oid(OID.rsaEncryption), nul()), octet(rsaEncrypt(certificate.spki, key))), agreed: false };
	}

	if (certificate.key.type !== "ec" || !certificate.key.curve)
		fail(`The certificate of ${certificate.emails[0] ?? certificate.commonName} cannot be used to encrypt`);
	const { point, secret, curve } = await ecdhEphemeral(certificate.spki);
	const wrap = seq(oid(OID.aes256Wrap));
	const hash = HASH_OIDS[curve === "P-256" ? OID.sha256 : curve === "P-384" ? OID.sha384 : OID.sha512]!;
	const kek = await x963(hash, secret, sharedInfo(wrap, undefined, 32), 32);
	secret.fill(0);
	const wrapped = await wrapKey(kek, key);
	kek.fill(0);
	const originator = explicit(0, tlv(0xa1, seq(oid(OID.ecPublicKey)), tlv(Tag.BIT_STRING, Uint8Array.of(0), point)));
	const info = tlv(0xa1, int(3), originator, seq(oid(KDF_FOR_CURVE[curve]), wrap), seq(seq(issuerAndSerial(certificate), octet(wrapped))));
	return { info, agreed: true };
}

export async function encryptData(options: { content: Uint8Array; recipients: Certificate[]; authenticated?: boolean }): Promise<Bytes> {
	const unique = options.recipients.filter((item, index, list) => list.findIndex((other) => other.fingerprint === item.fingerprint) === index);
	if (unique.length === 0) fail("Choose at least one recipient");
	const subtle = crypto.subtle;
	const key = crypto.getRandomValues(new Uint8Array(32));

	try {
		const infos: Bytes[] = [];
		let agreed = false;

		for (const certificate of unique) {
			const made = await recipientInfo(certificate, key);
			infos.push(made.info);
			agreed ||= made.agreed;
		}

		const version = int(agreed ? 2 : 0);

		if (options.authenticated) {
			const nonce = crypto.getRandomValues(new Uint8Array(12));
			const imported = await subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
			const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, imported, options.content as Bytes));
			const body = seq(
				int(0),
				set(...infos),
				seq(oid(OID.data), seq(oid(OID.aes256Gcm), seq(octet(nonce), int(16))), tlv(0x80, sealed.subarray(0, sealed.length - 16))),
				octet(sealed.subarray(sealed.length - 16)),
			);
			return seq(oid(OID.authEnvelopedData), explicit(0, body));
		}

		const iv = crypto.getRandomValues(new Uint8Array(16));
		const imported = await subtle.importKey("raw", key, "AES-CBC", false, ["encrypt"]);
		const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-CBC", iv }, imported, options.content as Bytes));
		return seq(oid(OID.envelopedData), explicit(0, seq(version, set(...infos), seq(oid(OID.data), seq(oid(OID.aes256Cbc), octet(iv)), tlv(0x80, sealed)))));
	} finally {
		key.fill(0);
	}
}

export function certificatesOnly(certificates: Certificate[]): Bytes {
	return seq(oid(OID.signedData), explicit(0, seq(int(1), set(), seq(oid(OID.data)), tlv(0xa0, ...certificates.map((item) => item.raw)), set())));
}

export function supportsAuthenticated(capabilities: string[]): boolean {
	return capabilities.includes(OID.aes256Gcm);
}
