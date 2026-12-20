import { Resolver } from "node:dns/promises";
import type { DomainDnsRecord } from "./domain-dns.ts";

export type DnsCheckStatus = "match" | "missing" | "mismatch" | "proxy" | "error";

export interface DnsRecordCheck {
	status: DnsCheckStatus;
	detail: string;
	observed: string[];
}

export interface DnsRecordResolver {
	resolve4(host: string): Promise<string[]>;
	resolve6(host: string): Promise<string[]>;
	resolveMx(host: string): Promise<Array<{ priority: number; exchange: string }>>;
	resolveTxt(host: string): Promise<string[][]>;
	resolveCname(host: string): Promise<string[]>;
	resolveSrv(host: string): Promise<Array<{ priority: number; weight: number; port: number; name: string }>>;
}

const DEFAULT_RESOLVER = new Resolver({ timeout: 4000, tries: 1 });

function name(value: string): string {
	return value.toLowerCase().replace(/\.$/u, "");
}

function ipv6(value: string): string {
	try {
		return new URL(`http://[${value}]/`).hostname;
	} catch {
		return value.toLowerCase();
	}
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && (error.code === "ENOTFOUND" || error.code === "ENODATA");
}

function result(status: DnsCheckStatus, detail: string, observed: string[] = []): DnsRecordCheck {
	return { status, detail, observed: observed.slice(0, 5) };
}

function compare(values: string[], expected: string, same: (left: string, right: string) => boolean = (left, right) => left === right): DnsRecordCheck {
	if (values.some((value) => same(value, expected))) return result("match", "Published value matches", values);
	return result(values.length ? "mismatch" : "missing", values.length ? "Published value differs from the suggested value" : "No record found", values);
}

export async function checkDnsRecord(record: DomainDnsRecord, resolver: DnsRecordResolver = DEFAULT_RESOLVER): Promise<DnsRecordCheck> {
	try {
		switch (record.type) {
			case "A":
				return compare(await resolver.resolve4(record.host), record.value);
			case "AAAA":
				return compare(await resolver.resolve6(record.host), record.value, (left, right) => ipv6(left) === ipv6(right));
			case "MX": {
				const values = (await resolver.resolveMx(record.host)).map(({ priority, exchange }) => `${priority} ${name(exchange)}`);
				return compare(values, `${record.priority ?? 0} ${name(record.value)}`);
			}
			case "TXT": {
				const values = (await resolver.resolveTxt(record.host)).map((parts) => parts.join(""));
				const prefix = /^(v=(?:spf1|DMARC1|DKIM1|STSv1|TLSRPTv1))\b/iu.exec(record.value)?.[1];
				if (prefix && values.filter((value) => value.toLowerCase().startsWith(prefix.toLowerCase())).length > 1) {
					return result("mismatch", "More than one policy record is published at this name", values);
				}
				return compare(values, record.value);
			}
			case "CNAME": {
				try {
					return compare(await resolver.resolveCname(record.host), record.value, (left, right) => name(left) === name(right));
				} catch (error) {
					if (!missing(error)) throw error;
					const addresses = await Promise.allSettled([resolver.resolve4(record.host), resolver.resolve6(record.host)]);
					const found = addresses.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []));
					if (found.length) return result("proxy", "Name resolves, but its CNAME is hidden. Check the proxy route and HTTPS certificate separately", found);
					if (addresses.some((answer) => answer.status === "rejected" && !missing(answer.reason))) {
						return result("error", "DNS lookup failed. Try again shortly");
					}
					return result("missing", "No CNAME or address found");
				}
			}
			case "SRV": {
				const values = (await resolver.resolveSrv(record.host)).map(
					({ priority, weight, port, name: target }) => `${priority} ${weight} ${port} ${name(target)}`,
				);
				const expected = record.value.trim().replace(/\.$/u, "").toLowerCase();
				return compare(values, expected);
			}
		}
	} catch (error) {
		return missing(error) ? result("missing", "No record found") : result("error", "DNS lookup failed. Try again shortly");
	}
}
