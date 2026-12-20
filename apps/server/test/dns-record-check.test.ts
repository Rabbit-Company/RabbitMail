import { describe, expect, test } from "bun:test";
import { checkDnsRecord, type DnsRecordResolver } from "../src/services/dns-record-check.ts";
import type { DomainDnsRecord } from "../src/services/domain-dns.ts";

const record = (type: DomainDnsRecord["type"], host: string, value: string, priority?: number): DomainDnsRecord => ({
	type,
	host,
	value,
	...(priority !== undefined && { priority }),
	purpose: "Test record",
	phase: "extras",
});

const notFound = () => Object.assign(new Error("No record"), { code: "ENODATA" });

function resolver(overrides: Partial<DnsRecordResolver> = {}): DnsRecordResolver {
	return {
		resolve4: async () => [],
		resolve6: async () => [],
		resolveMx: async () => [],
		resolveTxt: async () => [],
		resolveCname: async () => [],
		resolveSrv: async () => [],
		...overrides,
	};
}

describe("domain DNS record checks", () => {
	test("matches MX, split TXT, CNAME and SRV records as DNS returns them", async () => {
		const dns = resolver({
			resolveMx: async () => [{ priority: 10, exchange: "MAIL.EXAMPLE.ORG." }],
			resolveTxt: async () => [["v=DKIM1; k=rsa; p=", "PUBLICKEY"]],
			resolveCname: async () => ["mail.example.org."],
			resolveSrv: async () => [{ priority: 0, weight: 0, port: 443, name: "MAIL.EXAMPLE.ORG." }],
		});
		expect((await checkDnsRecord(record("MX", "example.org", "mail.example.org", 10), dns)).status).toBe("match");
		expect((await checkDnsRecord(record("TXT", "default._domainkey.example.org", "v=DKIM1; k=rsa; p=PUBLICKEY"), dns)).status).toBe("match");
		expect((await checkDnsRecord(record("CNAME", "mta-sts.example.org", "mail.example.org"), dns)).status).toBe("match");
		expect((await checkDnsRecord(record("SRV", "_autodiscover._tcp.example.org", "0 0 443 mail.example.org"), dns)).status).toBe("match");
	});

	test("reports a hidden CNAME as unverified when a proxy supplies addresses", async () => {
		const dns = resolver({
			resolveCname: async () => {
				throw notFound();
			},
			resolve4: async () => ["203.0.113.10"],
			resolve6: async () => {
				throw notFound();
			},
		});
		const checked = await checkDnsRecord(record("CNAME", "mta-sts.example.org", "mail.example.org"), dns);
		expect(checked.status).toBe("proxy");
		expect(checked.detail).toContain("CNAME is hidden");
	});

	test("distinguishes a missing record, a changed record and a DNS failure", async () => {
		expect((await checkDnsRecord(record("A", "mail.example.org", "203.0.113.10"), resolver())).status).toBe("missing");
		expect((await checkDnsRecord(record("A", "mail.example.org", "203.0.113.10"), resolver({ resolve4: async () => ["203.0.113.20"] }))).status).toBe(
			"mismatch",
		);
		expect(
			(
				await checkDnsRecord(
					record("A", "mail.example.org", "203.0.113.10"),
					resolver({
						resolve4: async () => {
							throw new Error("DNS timed out");
						},
					}),
				)
			).status,
		).toBe("error");
	});

	test("flags multiple SPF records even if the expected value is present", async () => {
		const dns = resolver({ resolveTxt: async () => [["v=spf1 mx -all"], ["v=spf1 include:other.example -all"]] });
		const checked = await checkDnsRecord(record("TXT", "example.org", "v=spf1 mx -all"), dns);
		expect(checked.status).toBe("mismatch");
		expect(checked.detail).toContain("More than one");
	});
});
