import { equal, parse, sequence, type Bytes } from "./der.ts";
import { signatureScheme, verifyWithKey } from "./keys.ts";
import { KeyUsage, allowsEmailProtection, selfIssued, type Certificate } from "./x509.ts";

export type ChainResult = { trusted: true; chain: Certificate[]; anchor: Certificate } | { trusted: false; chain: Certificate[]; reason: string };

const MAX_DEPTH = 8;

function inValidity(certificate: Certificate, at: Date): boolean {
	return at >= certificate.notBefore && at <= certificate.notAfter;
}

function emailWithin(address: string, constraint: string): boolean {
	const host = address.slice(address.lastIndexOf("@") + 1);
	if (constraint.includes("@")) return address === constraint;
	if (constraint.startsWith(".")) return host.endsWith(constraint);
	return host === constraint;
}

function nameWithin(subject: Bytes[], constraint: Bytes[]): boolean {
	return constraint.length <= subject.length && constraint.every((part, index) => equal(part, subject[index]!));
}

function constraintProblem(issuer: Certificate, leaf: Certificate): string | undefined {
	const constraints = issuer.nameConstraints;
	if (!constraints) return undefined;
	const subject = sequence(parse(leaf.subject)).map((relative) => relative.raw);

	for (const address of leaf.emails) {
		if (constraints.excludedEmails.some((item) => emailWithin(address, item))) return `The issuer may not issue certificates for ${address}`;
		if (constraints.constrainsEmail && !constraints.permittedEmails.some((item) => emailWithin(address, item))) {
			return `The issuer may not issue certificates for ${address}`;
		}
	}

	if (constraints.excludedNames.some((item) => nameWithin(subject, item))) return "The issuer may not issue this certificate";
	if (constraints.constrainsNames && !constraints.permittedNames.some((item) => nameWithin(subject, item))) return "The issuer may not issue this certificate";
	return undefined;
}

async function signedBy(certificate: Certificate, issuer: Certificate): Promise<string | undefined> {
	const scheme = signatureScheme(certificate.signatureAlgorithm);
	if (!scheme) return "A certificate is signed with an algorithm this app cannot check";
	if (scheme.kind !== "ed25519" && scheme.hash === "SHA-1") return "A certificate is signed with SHA-1, which is no longer safe";
	if (issuer.key.type === "rsa" && (issuer.key.bits ?? 0) < 2048) return "A certificate in the chain has an RSA key that is too short";

	try {
		return (await verifyWithKey(issuer.spki, scheme, certificate.tbs, certificate.signature)) ? undefined : "The certificate was not signed by its issuer";
	} catch {
		return "A certificate is signed with an algorithm this app cannot check";
	}
}

function issuerProblem(issuer: Certificate, below: number, at: Date): string | undefined {
	if (!issuer.ca) return "A certificate in the chain may not issue certificates";
	if (issuer.keyUsage !== undefined && (issuer.keyUsage & KeyUsage.keyCertSign) === 0) return "A certificate in the chain may not issue certificates";
	if (issuer.pathLength !== undefined && below > issuer.pathLength) return "The certificate chain is longer than its issuer allows";
	if (issuer.unknownCritical) return "A certificate in the chain has a requirement this app does not understand";
	if (!allowsEmailProtection(issuer)) return "The issuer may not issue certificates for email";
	if (!inValidity(issuer, at)) return at > issuer.notAfter ? "The certificate of the issuer had expired" : "The certificate of the issuer was not valid yet";
	return undefined;
}

export async function validateChain(leaf: Certificate, pool: Certificate[], anchors: Certificate[], at: Date): Promise<ChainResult> {
	if (leaf.unknownCritical) return { trusted: false, chain: [leaf], reason: "The certificate has a requirement this app does not understand" };
	if (!allowsEmailProtection(leaf)) return { trusted: false, chain: [leaf], reason: "The certificate is not meant for email" };
	if (leaf.key.type === "rsa" && (leaf.key.bits ?? 0) < 2048)
		return { trusted: false, chain: [leaf], reason: "The certificate has an RSA key that is too short" };

	if (!inValidity(leaf, at)) {
		return { trusted: false, chain: [leaf], reason: at > leaf.notAfter ? "The certificate had expired" : "The certificate was not valid yet" };
	}

	let failure = { chain: [leaf], reason: selfIssued(leaf) ? "The certificate is self-signed" : "The issuer of the certificate is not trusted" };
	const candidates = [...new Map(pool.map((item) => [item.fingerprint, item])).values()];

	const climb = async (chain: Certificate[]): Promise<ChainResult | undefined> => {
		const current = chain[chain.length - 1]!;
		const intermediates = chain.length - 1;

		for (const anchor of anchors) {
			if (!equal(anchor.subject, current.issuer)) continue;
			const problem =
				issuerProblem(anchor, intermediates, at) ??
				(await signedBy(current, anchor)) ??
				[...chain.slice(1), anchor].map((issuer) => constraintProblem(issuer, leaf)).find(Boolean);

			if (!problem) return { trusted: true, chain: [...chain, anchor], anchor };
			failure = { chain: [...chain, anchor], reason: problem };
		}

		if (chain.length >= MAX_DEPTH) return undefined;

		for (const issuer of candidates) {
			if (!equal(issuer.subject, current.issuer) || selfIssued(issuer) || chain.some((item) => item.fingerprint === issuer.fingerprint)) continue;
			const problem = issuerProblem(issuer, intermediates, at) ?? (await signedBy(current, issuer));

			if (problem) {
				if (failure.chain.length <= chain.length) failure = { chain: [...chain, issuer], reason: problem };
				continue;
			}

			const found = await climb([...chain, issuer]);
			if (found) return found;
		}

		return undefined;
	};

	return (await climb([leaf])) ?? { trusted: false, ...failure };
}
