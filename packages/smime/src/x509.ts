import {
	Tag,
	bitsOf,
	children,
	equal,
	fail,
	integerOf,
	octets,
	oidOf,
	parse,
	pemBlocks,
	sequence,
	textOf,
	timeOf,
	toHex,
	type Bytes,
	type Node,
} from "./der.ts";
import { digest } from "./hash.ts";
import { IGNORED_EXTENSIONS, OID } from "./oids.ts";

export interface AlgorithmId {
	oid: string;
	parameters?: Node;
	raw: Bytes;
}

export type Curve = "P-256" | "P-384" | "P-521";

export interface KeyInfo {
	type: "rsa" | "ec" | "ed25519" | "other";
	bits?: number;
	curve?: Curve;
	label: string;
}

export interface NameConstraints {
	permittedEmails: string[];
	excludedEmails: string[];
	permittedNames: Bytes[][];
	excludedNames: Bytes[][];
	constrainsEmail: boolean;
	constrainsNames: boolean;
}

export interface Certificate {
	raw: Bytes;
	tbs: Bytes;
	serial: Bytes;
	issuer: Bytes;
	subject: Bytes;
	issuerName: string;
	subjectName: string;
	commonName: string;
	organization: string;
	issuerLabel: string;
	notBefore: Date;
	notAfter: Date;
	spki: Bytes;
	key: KeyInfo;
	signatureAlgorithm: AlgorithmId;
	signature: Bytes;
	emails: string[];
	ca: boolean;
	pathLength?: number;
	keyUsage?: number;
	extendedKeyUsage?: string[];
	subjectKeyId?: Bytes;
	nameConstraints?: NameConstraints;
	unknownCritical: boolean;
	fingerprint: string;
}

export const KeyUsage = { digitalSignature: 0x80, nonRepudiation: 0x40, keyEncipherment: 0x20, keyAgreement: 0x08, keyCertSign: 0x04 } as const;

const CURVES: Record<string, Curve> = { [OID.p256]: "P-256", [OID.p384]: "P-384", [OID.p521]: "P-521" };
const SHORT: Record<string, string> = {
	"2.5.4.3": "CN",
	"2.5.4.10": "O",
	"2.5.4.11": "OU",
	"2.5.4.6": "C",
	"2.5.4.7": "L",
	"2.5.4.8": "ST",
	"2.5.4.5": "SERIALNUMBER",
	"2.5.4.4": "SN",
	"2.5.4.42": "GN",
	"2.5.4.97": "organizationIdentifier",
	"0.9.2342.19200300.100.1.25": "DC",
	[OID.emailAddress]: "E",
};
const MAX_CERTIFICATE_BYTES = 64 * 1024;

export function algorithmOf(node: Node | undefined): AlgorithmId {
	const [algorithm, parameters] = sequence(node);
	return { oid: oidOf(algorithm), ...(parameters && { parameters }), raw: node!.raw };
}

interface NameParts {
	text: string;
	attributes: Array<{ type: string; value: string }>;
}

function nameOf(node: Node): NameParts {
	const attributes: Array<{ type: string; value: string }> = [];

	for (const relative of sequence(node)) {
		for (const pair of children(relative)) {
			const [type, value] = sequence(pair);
			if (type && value) attributes.push({ type: oidOf(type), value: textOf(value) });
		}
	}

	const text = [...attributes]
		.reverse()
		.map((attribute) => `${SHORT[attribute.type] ?? attribute.type}=${attribute.value.replace(/[,\\]/gu, "\\$&")}`)
		.join(", ");
	return { text, attributes };
}

function attribute(name: NameParts, type: string): string {
	return name.attributes.findLast((item) => item.type === type)?.value ?? "";
}

function keyInfo(spki: Node): KeyInfo {
	const [algorithmNode, keyBits] = sequence(spki);
	const algorithm = algorithmOf(algorithmNode);

	if (algorithm.oid === OID.rsaEncryption || algorithm.oid === OID.rsaPss) {
		const [modulus] = sequence(parse(bitsOf(keyBits)));
		const size = modulus ? modulus.value.length - (modulus.value[0] === 0 ? 1 : 0) : 0;
		return { type: "rsa", bits: size * 8, label: `RSA ${size * 8}` };
	}

	if (algorithm.oid === OID.ecPublicKey) {
		const curve = algorithm.parameters?.tag === Tag.OID ? CURVES[oidOf(algorithm.parameters)] : undefined;
		return curve ? { type: "ec", curve, label: `ECDSA ${curve}` } : { type: "other", label: "Elliptic curve this app cannot use" };
	}

	if (algorithm.oid === OID.ed25519) return { type: "ed25519", label: "Ed25519" };
	return { type: "other", label: `Algorithm ${algorithm.oid}` };
}

function email(value: string): string | undefined {
	const text = value.trim().toLowerCase();
	return /^[^\s<>@"',;]+@[^\s<>@"',;]+$/u.test(text) && text.length <= 320 ? text : undefined;
}

function relativeNames(node: Node): Bytes[] {
	return sequence(node).map((relative) => relative.raw);
}

function subtrees(node: Node): { emails: string[]; names: Bytes[][]; other: boolean } {
	const emails: string[] = [];
	const names: Bytes[][] = [];
	let other = false;

	for (const subtree of children(node)) {
		const [base] = sequence(subtree);
		if (!base) continue;

		if (base.tag === 0x81) emails.push(textOf(base).toLowerCase());
		else if (base.tag === 0xa4) names.push(relativeNames(children(base)[0]!));
		else other = true;
	}

	return { emails, names, other };
}

export async function parseCertificate(source: Uint8Array): Promise<Certificate> {
	if (source.length > MAX_CERTIFICATE_BYTES) fail("The certificate is too large");
	const root = parse(source);
	const [tbs, signatureAlgorithm, signature] = sequence(root);
	if (!tbs || !signatureAlgorithm || !signature) fail("This is not a certificate");
	const fields = sequence(tbs);
	if (fields[0]?.tag === 0xa0) fields.shift();
	const [serial, , issuer, validity, subject, spki, ...rest] = fields;
	if (!serial || serial.tag !== Tag.INTEGER || !issuer || !validity || !subject || !spki) fail("This is not a certificate");
	const [notBefore, notAfter] = sequence(validity);
	const issuerName = nameOf(issuer);
	const subjectName = nameOf(subject);
	const emails = new Set<string>();
	let ca = false;
	let pathLength: number | undefined;
	let keyUsage: number | undefined;
	let extendedKeyUsage: string[] | undefined;
	let subjectKeyId: Bytes | undefined;
	let nameConstraints: NameConstraints | undefined;
	let unknownCritical = false;
	const extensions = rest.find((node) => node.tag === 0xa3);

	for (const extension of extensions ? sequence(children(extensions)[0]) : []) {
		const parts = sequence(extension);
		const id = oidOf(parts[0]);
		const critical = parts[1]?.tag === Tag.BOOLEAN && parts[1].value[0] !== 0;
		const value = parse(octets(parts[parts.length - 1]));

		if (id === OID.basicConstraints) {
			const [first, second] = sequence(value);
			ca = first?.tag === Tag.BOOLEAN && first.value[0] !== 0;
			const length = first?.tag === Tag.INTEGER ? first : second;
			if (length?.tag === Tag.INTEGER) pathLength = integerOf(length);
		} else if (id === OID.keyUsage) {
			keyUsage = bitsOf(value)[0] ?? 0;
		} else if (id === OID.extKeyUsage) {
			extendedKeyUsage = sequence(value).map(oidOf);
		} else if (id === OID.subjectAltName) {
			for (const name of sequence(value)) {
				const address = name.tag === 0x81 ? email(textOf(name)) : undefined;
				if (address) emails.add(address);
			}
		} else if (id === OID.subjectKeyId) {
			subjectKeyId = octets(value);
		} else if (id === OID.nameConstraints) {
			const parts = sequence(value);
			const permitted = parts.find((node) => node.tag === 0xa0);
			const excluded = parts.find((node) => node.tag === 0xa1);
			const allowed = permitted ? subtrees(permitted) : { emails: [], names: [], other: false };
			const denied = excluded ? subtrees(excluded) : { emails: [], names: [], other: false };
			nameConstraints = {
				permittedEmails: allowed.emails,
				excludedEmails: denied.emails,
				permittedNames: allowed.names,
				excludedNames: denied.names,
				constrainsEmail: allowed.emails.length > 0,
				constrainsNames: allowed.names.length > 0,
			};
		} else if (critical && !IGNORED_EXTENSIONS.has(id)) {
			unknownCritical = true;
		}
	}

	for (const item of subjectName.attributes) {
		const address = item.type === OID.emailAddress ? email(item.value) : undefined;
		if (address) emails.add(address);
	}

	const raw = Uint8Array.from(root.raw);
	return {
		raw,
		tbs: tbs.raw,
		serial: serial.value,
		issuer: issuer.raw,
		subject: subject.raw,
		issuerName: issuerName.text,
		subjectName: subjectName.text,
		commonName: attribute(subjectName, OID.commonName),
		organization: attribute(subjectName, OID.organization),
		issuerLabel: attribute(issuerName, OID.commonName) || attribute(issuerName, OID.organization) || issuerName.text,
		notBefore: timeOf(notBefore),
		notAfter: timeOf(notAfter),
		spki: spki.raw,
		key: keyInfo(spki),
		signatureAlgorithm: algorithmOf(signatureAlgorithm),
		signature: bitsOf(signature),
		emails: [...emails],
		ca,
		...(pathLength !== undefined && { pathLength }),
		...(keyUsage !== undefined && { keyUsage }),
		...(extendedKeyUsage && { extendedKeyUsage }),
		...(subjectKeyId && { subjectKeyId }),
		...(nameConstraints && { nameConstraints }),
		unknownCritical,
		fingerprint: toHex(await digest("SHA-256", raw)),
	};
}

export function selfIssued(certificate: Certificate): boolean {
	return equal(certificate.issuer, certificate.subject);
}

export function certificatesIn(node: Node): Node[] {
	const [type, content] = sequence(node);
	if (!type || type.tag !== Tag.OID || oidOf(type) !== OID.signedData || !content) return [];
	const set = sequence(children(content)[0]).find((item) => item.tag === 0xa0);
	return set ? children(set).filter((item) => item.tag === Tag.SEQUENCE) : [];
}

export async function readCertificates(input: Uint8Array | string): Promise<Certificate[]> {
	const head = typeof input === "string" ? input : new TextDecoder("latin1").decode(input.subarray(0, Math.min(input.length, 64 * 1024 * 1024)));
	const sources: Uint8Array[] = [];

	if (head.includes("-----BEGIN ")) {
		for (const block of pemBlocks(head)) {
			if (block.label === "CERTIFICATE" || block.label === "TRUSTED CERTIFICATE" || block.label === "X509 CERTIFICATE") sources.push(block.data);
			else if (block.label === "PKCS7" || block.label === "CMS") sources.push(...certificatesIn(parse(block.data)).map((node) => node.raw));
		}
	} else if (typeof input !== "string") {
		const root = parse(input);
		const first = sequence(root)[0];
		if (first?.tag === Tag.OID) sources.push(...certificatesIn(root).map((node) => node.raw));
		else sources.push(root.raw);
	}

	const certificates: Certificate[] = [];
	const seen = new Set<string>();

	for (const source of sources.slice(0, 200)) {
		const certificate = await parseCertificate(source);
		if (seen.has(certificate.fingerprint)) continue;
		seen.add(certificate.fingerprint);
		certificates.push(certificate);
	}

	return certificates;
}

export function certificateFor(certificate: Certificate, purpose: "sign" | "encrypt"): boolean {
	if (certificate.keyUsage === undefined) return true;
	const wanted =
		purpose === "sign"
			? KeyUsage.digitalSignature | KeyUsage.nonRepudiation
			: certificate.key.type === "rsa"
				? KeyUsage.keyEncipherment
				: KeyUsage.keyAgreement;
	return (certificate.keyUsage & wanted) !== 0;
}

export function allowsEmailProtection(certificate: Certificate): boolean {
	const usage = certificate.extendedKeyUsage;
	return !usage || usage.includes(OID.emailProtection) || usage.includes(OID.anyExtKeyUsage);
}
