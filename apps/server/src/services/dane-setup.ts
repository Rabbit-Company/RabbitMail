import type { DaneLookup } from "@rabbitmail/smtp";
import type { DaneHostRepository } from "../database/dane-host-repository.ts";

export interface DaneHostView {
	hostname: string;
	enabled: boolean;
	automated: boolean;
	dnsConfigured: boolean;
	phase: "idle" | "publishing" | "waiting" | "cleaning" | "error";
	record: { type: "TLSA"; host: string; value: string } | null;
	status:
		| "off"
		| "no-certificate"
		| "resolver-required"
		| "mx-insecure"
		| "mx-mismatch"
		| "tlsa-missing"
		| "tlsa-insecure"
		| "tlsa-unusable"
		| "tlsa-mismatch"
		| "ready"
		| "dns-error";
}

export class DaneSetup {
	constructor(
		readonly hosts: DaneHostRepository,
		private readonly digest: (hostname: string, edge: boolean) => string | null,
		private readonly resolver: DaneLookup | null,
		private readonly automated: (hostname: string, edge: boolean) => boolean = () => false,
		private readonly phase: (hostname: string, edge: boolean) => DaneHostView["phase"] = () => "idle",
		private readonly dnsConfigured: (hostname: string, edge: boolean) => boolean = automated,
	) {}

	async view(domain: string, hostnames: string[], edge: boolean): Promise<DaneHostView[]> {
		return Promise.all(
			hostnames.map(async (hostname) => {
				const enabled = await this.hosts.enabled(hostname);
				const automated = this.automated(hostname, edge);
				const dnsConfigured = this.dnsConfigured(hostname, edge);
				const phase = this.phase(hostname, edge);
				let digest: string | null = null;
				try {
					digest = this.digest(hostname, edge);
				} catch {
					// An unreadable certificate cannot produce a safe TLSA recommendation.
				}
				const record = digest ? { type: "TLSA" as const, host: `_25._tcp.${hostname}`, value: `3 1 1 ${digest}` } : null;
				let status: DaneHostView["status"] = !enabled ? "off" : !digest ? "no-certificate" : !this.resolver ? "resolver-required" : "dns-error";
				if (enabled && digest && this.resolver) {
					try {
						const mx = await this.resolver.exchanges(domain);
						if (!mx.secure) status = "mx-insecure";
						else if (!Array.isArray(mx.exchanges) || !mx.exchanges.some((name) => name.replace(/\.$/u, "").toLowerCase() === hostname)) status = "mx-mismatch";
						else {
							const tlsa = await this.resolver.state(hostname);
							if (tlsa.kind === "none") status = tlsa.authenticated === false ? "tlsa-insecure" : "tlsa-missing";
							else if (tlsa.kind === "tls-only") status = "tlsa-unusable";
							else if (tlsa.kind === "unavailable") status = "dns-error";
							else
								status = tlsa.records.some(
									(entry) => entry.usage === 3 && entry.selector === 1 && entry.matchingType === 1 && Buffer.from(entry.data).toString("hex") === digest,
								)
									? "ready"
									: "tlsa-mismatch";
						}
					} catch {
						status = "dns-error";
					}
				}
				return { hostname, enabled, automated, dnsConfigured, phase, record, status };
			}),
		);
	}
}
