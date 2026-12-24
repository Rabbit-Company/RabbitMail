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

function policyRecord(value: string, prefix: string): boolean {
	if (!value.toLowerCase().startsWith(prefix.toLowerCase())) return false;
	return value.length === prefix.length || /^[\s;]/u.test(value.slice(prefix.length));
}

function spfDetail(expected: string, published: string): string | null {
	const suggested = expected.trim().split(/\s+/u);
	const actual = published.trim().split(/\s+/u);
	if (suggested.at(-1)?.toLowerCase() !== actual.at(-1)?.toLowerCase()) return null;
	const suggestedMechanisms = suggested.slice(1, -1).map((token) => token.toLowerCase());
	const actualMechanisms = actual.slice(1, -1);
	if (!suggestedMechanisms.every((token) => actualMechanisms.some((item) => item.toLowerCase() === token))) return null;
	const extra = actualMechanisms.filter((item) => !suggestedMechanisms.includes(item.toLowerCase()));
	if (extra.length === 1 && /^a:[^\s]+$/iu.test(extra[0]!)) {
		return `SPF also allows ${extra[0]!.slice(2)} to send mail. Keep it only if that server sends for this domain`;
	}
	return extra.length ? `Published SPF has extra sending rules (${extra.join(", ")}). Keep them only if those sources send mail for this domain` : null;
}

function dmarcTags(value: string): Map<string, string> {
	return new Map(
		value
			.split(";")
			.map((part) => part.trim())
			.filter(Boolean)
			.map((part) => {
				const equals = part.indexOf("=");
				return [part.slice(0, equals).trim().toLowerCase(), part.slice(equals + 1).trim()] as const;
			}),
	);
}

function dmarcCheck(expected: string, published: string): DnsRecordCheck {
	const suggested = dmarcTags(expected);
	const actual = dmarcTags(published);
	const policy = (actual.get("p") ?? "").toLowerCase();

	if (policy !== "quarantine" && policy !== "reject") {
		return result("mismatch", "The policy must be p=reject, or receivers will accept forged mail from this domain", [published]);
	}

	if (policy === "quarantine" && (suggested.get("p") ?? "").toLowerCase() === "reject") {
		return result("mismatch", "Published p=quarantine only moves forged mail to spam. Change it to p=reject so receivers refuse it", [published]);
	}

	for (const tag of ["adkim", "aspf"]) {
		const wanted = suggested.get(tag);

		if (wanted && (actual.get(tag) ?? "r").toLowerCase() !== wanted.toLowerCase()) {
			return result("mismatch", `Published ${tag} differs from the suggested ${tag}=${wanted}`, [published]);
		}
	}

	const wantedReports = suggested.get("rua");
	const reports = (actual.get("rua") ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase().replace(/!.*$/u, ""))
		.filter(Boolean);

	if (wantedReports && !reports.includes(wantedReports.toLowerCase())) {
		return result("mismatch", `Add ${wantedReports} to rua so RabbitMail receives the daily DMARC reports for this domain`, [published]);
	}

	return result("match", policy === "reject" ? "Published policy rejects forged mail" : "Published value matches", [published]);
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
				const relevant = prefix ? values.filter((value) => policyRecord(value, prefix)) : values;
				if (prefix && relevant.length === 0) return result("missing", `No ${prefix} record found`, values);
				if (prefix && relevant.length > 1) {
					return result("mismatch", "More than one policy record is published at this name", values);
				}
				if (prefix?.toLowerCase() === "v=dmarc1") return dmarcCheck(record.value, relevant[0]!);
				const checked = compare(relevant, record.value);
				if (checked.status !== "mismatch") return checked;
				if (prefix?.toLowerCase() === "v=spf1") {
					const detail = spfDetail(record.value, relevant[0]!);
					if (detail) return result("mismatch", detail, relevant);
				}
				if (prefix?.toLowerCase() === "v=stsv1") {
					return result(
						"mismatch",
						"The MTA-STS ID in DNS differs from the policy RabbitMail serves now. Update this TXT value so senders discover the current policy",
						relevant,
					);
				}
				return checked;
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
