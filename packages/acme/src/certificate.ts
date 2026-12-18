import { X509Certificate } from "node:crypto";

export interface CertificateInfo {
	domains: string[];
	notBefore: Date;
	notAfter: Date;
}

export function certificateInfo(certificatePem: string): CertificateInfo {
	const certificate = new X509Certificate(certificatePem);
	const domains = (certificate.subjectAltName ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.startsWith("DNS:"))
		.map((entry) => entry.slice(4).toLowerCase());

	return { domains, notBefore: new Date(certificate.validFrom), notAfter: new Date(certificate.validTo) };
}

export function needsRenewal(info: CertificateInfo, domains: string[], now = new Date(), renewBeforeDays = 30): boolean {
	const covered = domains.every((domain) => info.domains.includes(domain.toLowerCase()));
	const lifetime = info.notAfter.valueOf() - info.notBefore.valueOf();
	const margin = Math.min(renewBeforeDays * 86_400_000, lifetime / 3);
	return !covered || info.notAfter.valueOf() - now.valueOf() < margin;
}
