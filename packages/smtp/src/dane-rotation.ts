export interface CertificateMaterial {
	cert: string;
	key: string;
}
import { DaneResolver, parseTlsa, smtpTlsaDigest, type DaneLookup } from "./dane.ts";
import { DNS_RCODE, DNS_TYPE, DnsClient, type DnsServer } from "./dns-client.ts";
import { CloudflareTlsaPublisher, Rfc2136TlsaPublisher, type PublishedTlsa, type TlsaPublisher } from "./tlsa-publisher.ts";

export type DaneDnsConfig =
	{ provider: "cloudflare"; zoneId: string; apiToken: string } | { provider: "rfc2136"; server: string; zone: string; keyFile: string };

export function parseDaneDnsConfig(prefix: string, value: (name: string) => string | undefined): DaneDnsConfig | null {
	const provider = value(`${prefix}DANE_DNS_PROVIDER`)?.toLowerCase();
	if (!provider) return null;
	const required = (name: string): string => {
		const result = value(`${prefix}DANE_${name}`);
		if (!result) throw new Error(`${prefix}DANE_${name} is required when DANE DNS automation is on`);
		return result;
	};
	if (provider === "cloudflare") return { provider, zoneId: required("CLOUDFLARE_ZONE_ID"), apiToken: required("CLOUDFLARE_API_TOKEN") };
	if (provider === "rfc2136") return { provider, server: required("RFC2136_SERVER"), zone: required("RFC2136_ZONE"), keyFile: required("RFC2136_KEY_FILE") };
	throw new Error(`${prefix}DANE_DNS_PROVIDER must be cloudflare or rfc2136`);
}

export function createDaneRotation(hostname: string, dnsServer: DnsServer, config: DaneDnsConfig, onPhase?: (phase: DaneRotationPhase) => void): DaneRotation {
	const dns = new DnsClient(dnsServer);
	const publisher =
		config.provider === "cloudflare"
			? new CloudflareTlsaPublisher(config.zoneId, config.apiToken)
			: new Rfc2136TlsaPublisher({ server: config.server, zone: config.zone, keyFile: config.keyFile, lookup: (host) => signedTlsaRecords(dns, host) });
	return new DaneRotation({ hostname, publisher, resolver: new DaneResolver(dns), ...(onPhase && { onPhase }) });
}

export async function signedTlsaRecords(dns: DnsClient, hostname: string): Promise<PublishedTlsa[]> {
	const answer = await dns.query(`_25._tcp.${hostname}`, DNS_TYPE.TLSA);
	if (!answer.authenticated || (answer.rcode !== DNS_RCODE.NOERROR && answer.rcode !== DNS_RCODE.NXDOMAIN)) {
		throw new Error("TLSA DNSSEC validation failed");
	}
	return answer.answers
		.filter((record) => record.type === DNS_TYPE.TLSA)
		.flatMap((record) => {
			const tlsa = parseTlsa(record.data);
			return tlsa?.usage === 3 && tlsa.selector === 1 && tlsa.matchingType === 1 && tlsa.data.length === 32
				? [{ digest: Buffer.from(tlsa.data).toString("hex"), ttl: record.ttl }]
				: [];
		});
}

export interface DaneRotationOptions {
	hostname: string;
	publisher: TlsaPublisher;
	resolver: DaneLookup;
	minimumTtlSeconds?: number;
	pollIntervalMs?: number;
	lookupDeadlineMs?: number;
	sleep?: (milliseconds: number) => Promise<void>;
	onPhase?: (phase: DaneRotationPhase) => void;
}

export type DaneRotationPhase = "idle" | "publishing" | "waiting" | "cleaning" | "error";

export class DaneRotation {
	readonly #options: DaneRotationOptions;
	#phase: DaneRotationPhase = "idle";

	constructor(options: DaneRotationOptions) {
		this.#options = options;
	}

	get phase(): DaneRotationPhase {
		return this.#phase;
	}

	#setPhase(phase: DaneRotationPhase): void {
		this.#phase = phase;
		this.#options.onPhase?.(phase);
	}

	async #sleep(milliseconds: number): Promise<void> {
		if (this.#options.sleep) return this.#options.sleep(milliseconds);
		await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
	}

	async #verified(digests: string[]): Promise<void> {
		const deadline = Date.now() + (this.#options.lookupDeadlineMs ?? 10 * 60_000);
		for (;;) {
			const state = await this.#options.resolver.state(this.#options.hostname);
			if (state.kind === "required" && state.records.some((entry) => entry.usage !== 3 || entry.selector !== 1 || entry.matchingType !== 1)) {
				throw new Error("DANE DNS automation requires only 3 1 1 TLSA records at this MX host");
			}
			if (
				state.kind === "required" &&
				digests.every((digest) =>
					state.records.some(
						(entry) => entry.usage === 3 && entry.selector === 1 && entry.matchingType === 1 && Buffer.from(entry.data).toString("hex") === digest,
					),
				)
			)
				return;
			if (Date.now() >= deadline) throw new Error("The new TLSA record is not DNSSEC authenticated yet");
			await this.#sleep(this.#options.pollIntervalMs ?? 20_000);
		}
	}

	async ensureCurrent(current: CertificateMaterial): Promise<void> {
		const digest = smtpTlsaDigest(current.cert);
		try {
			this.#setPhase("publishing");
			await this.#options.publisher.add(this.#options.hostname, digest);
			await this.#verified([digest]);
			await this.#cleanup(digest);
		} catch (error) {
			this.#setPhase("error");
			throw error;
		}
		this.#setPhase("idle");
	}

	async beforeActivate(current: CertificateMaterial | null, next: CertificateMaterial): Promise<void> {
		const nextDigest = smtpTlsaDigest(next.cert);
		const currentDigest = current ? smtpTlsaDigest(current.cert) : null;
		if (nextDigest === currentDigest) return;
		try {
			this.#setPhase("publishing");
			const existing = await this.#options.publisher.list(this.#options.hostname);
			if (currentDigest) await this.#options.publisher.add(this.#options.hostname, currentDigest);
			await this.#options.publisher.add(this.#options.hostname, nextDigest);
			this.#setPhase("waiting");
			await this.#verified(currentDigest ? [currentDigest, nextDigest] : [nextDigest]);
			if (currentDigest || existing.some((record) => record.digest !== nextDigest)) {
				const ttl = Math.max(this.#options.minimumTtlSeconds ?? 3600, ...existing.map((record) => record.ttl));
				await this.#sleep(ttl * 2000);
				await this.#verified(currentDigest ? [currentDigest, nextDigest] : [nextDigest]);
			}
		} catch (error) {
			this.#setPhase("error");
			throw error;
		}
		this.#setPhase("idle");
	}

	async afterActivate(_current: CertificateMaterial | null, next: CertificateMaterial): Promise<void> {
		try {
			await this.#cleanup(smtpTlsaDigest(next.cert));
		} catch (error) {
			this.#setPhase("error");
			throw error;
		}
		this.#setPhase("idle");
	}

	async #cleanup(activeDigest: string): Promise<void> {
		this.#setPhase("cleaning");
		for (const record of await this.#options.publisher.list(this.#options.hostname)) {
			if (record.digest !== activeDigest) await this.#options.publisher.remove(this.#options.hostname, record.digest);
		}
	}
}
