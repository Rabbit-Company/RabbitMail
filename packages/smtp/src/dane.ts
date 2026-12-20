import { createHash, X509Certificate } from "node:crypto";
import { DNS_RCODE, DNS_TYPE, readDnsName, type DnsClient, type DnsResponse } from "./dns-client.ts";

export interface TlsaRecord {
	usage: number;
	selector: number;
	matchingType: number;
	data: Uint8Array;
}

/** RFC 7672 DANE-EE SPKI SHA-256 association for the leaf SMTP certificate. */
export function smtpTlsaDigest(pem: string): string {
	const certificate = new X509Certificate(pem);
	return createHash("sha256")
		.update(certificate.publicKey.export({ type: "spki", format: "der" }))
		.digest("hex");
}

export type DaneState =
	{ kind: "none"; authenticated?: boolean } | { kind: "required"; records: TlsaRecord[] } | { kind: "tls-only" } | { kind: "unavailable"; reason: string };

export interface SecureExchanges {
	secure: boolean;
	exchanges: string[] | "null" | "nxdomain";
}

const MAX_EXCHANGES = 5;

function usable(record: TlsaRecord): boolean {
	return (record.usage === 2 || record.usage === 3) && (record.selector === 0 || record.selector === 1) && [0, 1, 2].includes(record.matchingType);
}

export function parseTlsa(data: Uint8Array): TlsaRecord | null {
	return data.length >= 4 ? { usage: data[0]!, selector: data[1]!, matchingType: data[2]!, data: data.subarray(3) } : null;
}

function selected(certificate: X509Certificate, selector: number): Uint8Array {
	return selector === 0 ? certificate.raw : (certificate.publicKey.export({ type: "spki", format: "der" }) as Buffer);
}

function digest(value: Uint8Array, matchingType: number): Uint8Array {
	return matchingType === 0
		? value
		: createHash(matchingType === 1 ? "sha256" : "sha512")
				.update(value)
				.digest();
}

function matches(certificate: X509Certificate, record: TlsaRecord): boolean {
	const value = digest(selected(certificate, record.selector), record.matchingType);
	return value.length === record.data.length && Buffer.from(value).equals(Buffer.from(record.data));
}

function current(certificate: X509Certificate, now: Date): boolean {
	return Date.parse(certificate.validFrom) <= now.valueOf() && now.valueOf() <= Date.parse(certificate.validTo);
}

export function daneMatches(chain: X509Certificate[], records: TlsaRecord[], names: string[], now = new Date()): boolean {
	const leaf = chain[0];

	if (!leaf) {
		return false;
	}

	if (records.some((record) => record.usage === 3 && matches(leaf, record))) {
		return true;
	}

	for (const record of records.filter((entry) => entry.usage === 2)) {
		const anchor = chain.findIndex((certificate, index) => index > 0 && matches(certificate, record));

		if (anchor < 1) {
			continue;
		}

		const linked = chain.slice(0, anchor).every((certificate, index) => {
			const issuer = chain[index + 1]!;
			return certificate.checkIssued(issuer) && certificate.verify(issuer.publicKey) && current(certificate, now);
		});

		if (linked && names.some((name) => leaf.checkHost(name) !== undefined)) {
			return true;
		}
	}

	return false;
}

export interface PeerCertificateLike {
	raw?: Uint8Array;
	issuerCertificate?: PeerCertificateLike;
}

export function peerChain(peer: PeerCertificateLike | null | undefined): X509Certificate[] {
	const chain: X509Certificate[] = [];
	const seen = new Set<string>();
	let current = peer;

	while (current?.raw && chain.length < 10) {
		const key = Buffer.from(current.raw).toString("base64");

		if (seen.has(key)) {
			break;
		}

		seen.add(key);
		chain.push(new X509Certificate(current.raw));
		current = current.issuerCertificate;
	}

	return chain;
}

export interface DaneLookup {
	exchanges(domain: string): Promise<SecureExchanges>;
	state(host: string): Promise<DaneState>;
}

export class DaneResolver implements DaneLookup {
	readonly #dns: DnsClient;

	constructor(dns: DnsClient) {
		this.#dns = dns;
	}

	async exchanges(domain: string): Promise<SecureExchanges> {
		const response = await this.#dns.query(domain, DNS_TYPE.MX);

		if (response.rcode === DNS_RCODE.NXDOMAIN) {
			return { secure: response.authenticated, exchanges: "nxdomain" };
		}

		if (response.rcode !== DNS_RCODE.NOERROR) {
			throw new Error(`The DNS lookup for ${domain} failed`);
		}

		const records = response.answers
			.filter((record) => record.type === DNS_TYPE.MX && record.data.length >= 3)
			.map((record) => ({
				priority: (record.data[0]! << 8) | record.data[1]!,
				host: readDnsName(response.message, record.offset + 2).name,
			}));

		if (records.length > 0 && records.every((record) => record.host === "")) {
			return { secure: response.authenticated, exchanges: "null" };
		}

		const hosts = records
			.filter((record) => record.host !== "")
			.sort((left, right) => left.priority - right.priority)
			.slice(0, MAX_EXCHANGES)
			.map((record) => record.host);
		return { secure: response.authenticated, exchanges: hosts.length > 0 ? hosts : [domain.toLowerCase()] };
	}

	async state(host: string): Promise<DaneState> {
		let response: DnsResponse;

		try {
			response = await this.#dns.query(`_25._tcp.${host}`, DNS_TYPE.TLSA);
		} catch {
			return { kind: "unavailable", reason: `the DANE lookup for ${host} did not answer` };
		}

		if (response.rcode !== DNS_RCODE.NOERROR && response.rcode !== DNS_RCODE.NXDOMAIN) {
			return { kind: "unavailable", reason: `the DANE lookup for ${host} failed, which can mean its DNSSEC signatures are broken` };
		}

		const records = response.answers.filter((record) => record.type === DNS_TYPE.TLSA).map((record) => parseTlsa(record.data));

		if (!response.authenticated || records.length === 0) {
			return { kind: "none", authenticated: response.authenticated };
		}

		const valid = records.filter((record): record is TlsaRecord => record !== null && usable(record));
		return valid.length > 0 ? { kind: "required", records: valid } : { kind: "tls-only" };
	}
}
