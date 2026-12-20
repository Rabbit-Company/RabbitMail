import { describe, expect, test } from "bun:test";
import type { HostedDomain } from "../src/database/domain-repository.ts";
import { domainDnsGuide } from "../src/services/domain-dns.ts";

const domain: HostedDomain = {
	id: "11111111-1111-4111-8111-111111111111",
	name: "example.com",
	verificationToken: "verification-token",
	verifiedAt: null,
	createdBy: "administrator",
	createdAt: "2026-10-06T10:00:00.000Z",
	updatedAt: "2026-10-06T10:00:00.000Z",
	maxAccounts: 5,
	storageLimitBytes: 1024,
	monthlySendLimit: 100,
};

describe("domain DNS guide", () => {
	test("shows the active default selector and keeps the previous record for old mail", () => {
		const guide = domainDnsGuide(domain, {
			mailHostname: "mail.provider.example",
			mailPublicIpv4: "203.0.113.10",
			nativeMailAvailable: true,
			dkim: { selector: "default", legacySelector: "rm202610", publicKey: "PUBLICKEY" },
		});
		const summary = guide.records.map((record) => `${record.type} ${record.host} ${record.value}`);

		expect(guide.nativeMailAvailable).toBe(true);
		expect(summary).toEqual([
			"TXT _rabbitmail-challenge.example.com verification-token",
			"MX example.com mail.provider.example",
			"TXT example.com v=spf1 mx -all",
			"TXT _dmarc.example.com v=DMARC1; p=quarantine; adkim=s; aspf=s",
			"TXT default._domainkey.example.com v=DKIM1; k=rsa; p=PUBLICKEY",
			"TXT rm202610._domainkey.example.com v=DKIM1; k=rsa; p=PUBLICKEY",
		]);
		expect(guide.records.find((record) => record.host === "rm202610._domainkey.example.com")?.purpose).toContain("signed before");
	});

	test("shows one DKIM record when the signing selector is default", () => {
		const guide = domainDnsGuide(domain, { dkim: { selector: "default", publicKey: "PUBLICKEY" } });
		expect(guide.records.filter((record) => record.host.endsWith("._domainkey.example.com"))).toEqual([
			{
				type: "TXT",
				host: "default._domainkey.example.com",
				value: "v=DKIM1; k=rsa; p=PUBLICKEY",
				purpose: "Publishes the key that signs outgoing mail",
				phase: "native-mail",
			},
		]);
	});

	test("falls back to a per-domain mail host and never advertises unserved policies", () => {
		const guide = domainDnsGuide(domain, {
			mailHostname: "localhost",
			mailPublicIpv4: "203.0.113.10",
			mailPublicIpv6: "2001:db8::10",
		});
		const text = JSON.stringify(guide.records);

		expect(guide.records.filter((record) => record.type === "A" || record.type === "AAAA")).toHaveLength(2);
		expect(guide.records.find((record) => record.type === "MX")?.value).toBe("mail.example.com");
		expect(text).not.toContain("mta-sts");
		expect(text).not.toContain("TLSRPT");
		expect(text).not.toContain("p=reject");
		expect(text).not.toContain("rua=");
	});
});
