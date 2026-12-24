import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { deflateRawSync, gzipSync } from "node:zlib";
import { createVault } from "@rabbitmail/vault";
import type { InboundEnvelope } from "@rabbitmail/smtp";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DmarcReportRepository, MAX_DMARC_REPORTS_PER_DAY } from "../src/database/dmarc-report-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DmarcReportError, expandReportFile, parseDmarcReport, parseXml, unzipFirstXml } from "../src/mail/dmarc-report.ts";
import { LocalInbound } from "../src/mail/local-inbound.ts";
import { DmarcReportCollector } from "../src/services/dmarc-reports.ts";
import { domainDnsGuide } from "../src/services/domain-dns.ts";
import type { InboundDeliveryResult, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";

function reportXml(options: { domain?: string; reportId?: string; end?: number; namespace?: boolean } = {}): string {
	const end = options.end ?? Math.floor(Date.UTC(2027, 0, 14) / 1000);
	const open = options.namespace ? '<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0">' : "<feedback>";
	return `<?xml version="1.0" encoding="UTF-8" ?>
${open}
  <report_metadata>
    <org_name>google.com</org_name>
    <email>noreply-dmarc-support@google.com</email>
    <report_id>${options.reportId ?? "1234567890"}</report_id>
    <date_range><begin>${end - 86400}</begin><end>${end}</end></date_range>
  </report_metadata>
  <policy_published><domain>${options.domain ?? "example.com"}</domain><adkim>s</adkim><aspf>s</aspf><p>quarantine</p><sp>quarantine</sp><pct>100</pct></policy_published>
  <record>
    <row><source_ip>203.0.113.10</source_ip><count>40</count><policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row>
    <identifiers><header_from>example.com</header_from></identifiers>
    <auth_results><dkim><domain>example.com</domain><result>pass</result><selector>default</selector></dkim><spf><domain>example.com</domain><result>pass</result></spf></auth_results>
  </record>
  <record>
    <row><source_ip>198.51.100.7</source_ip><count>3</count><policy_evaluated><disposition>quarantine</disposition><dkim>fail</dkim><spf>fail</spf></policy_evaluated></row>
    <identifiers><header_from>example.com</header_from></identifiers>
    <auth_results><spf><domain>spammer.example</domain><result>pass</result></spf></auth_results>
  </record>
  <record>
    <row><source_ip>not-an-ip</source_ip><count>9</count></row>
  </record>
</feedback>`;
}

function zip(name: string, content: Uint8Array): Uint8Array {
	const data = deflateRawSync(content);
	const fileName = Buffer.from(name, "latin1");
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(8, 8);
	local.writeUInt32LE(data.length, 18);
	local.writeUInt32LE(content.length, 22);
	local.writeUInt16LE(fileName.length, 26);
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(8, 10);
	central.writeUInt32LE(data.length, 20);
	central.writeUInt32LE(content.length, 24);
	central.writeUInt16LE(fileName.length, 28);
	central.writeUInt32LE(0, 42);
	const centralOffset = local.length + fileName.length + data.length;
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(central.length + fileName.length, 12);
	end.writeUInt32LE(centralOffset, 16);
	return new Uint8Array(Buffer.concat([local, fileName, data, central, fileName, end]));
}

function reportEmail(to: string, attachment: Uint8Array, filename = "google.com!example.com!1!2.zip", type = "application/zip"): Uint8Array {
	const body = Buffer.from(attachment).toString("base64").replace(/.{76}/gu, "$&\r\n");
	return new TextEncoder().encode(
		[
			"From: noreply-dmarc-support@google.com",
			`To: ${to}`,
			"Subject: Report domain: example.com Submitter: google.com",
			"MIME-Version: 1.0",
			`Content-Type: ${type}; name="${filename}"`,
			`Content-Disposition: attachment; filename="${filename}"`,
			"Content-Transfer-Encoding: base64",
			"",
			body,
			"",
		].join("\r\n"),
	);
}

class Mailboxes implements InboundMailDelivery {
	delivered: string[][] = [];

	async acceptsRecipient(email: string): Promise<boolean> {
		return email.endsWith("@example.com");
	}

	async deliver(envelope: InboundEnvelope): Promise<InboundDeliveryResult> {
		this.delivered.push(envelope.recipients);
		return { id: "stored", recipients: envelope.recipients.map((email) => ({ email, delivered: true })) };
	}
}

describe("DMARC report parsing", () => {
	test("reads the reporter, the policy and every valid record", () => {
		for (const namespace of [false, true]) {
			const report = parseDmarcReport(reportXml({ namespace }));
			expect(report).toMatchObject({
				orgName: "google.com",
				reportId: "1234567890",
				domain: "example.com",
				policy: "quarantine",
				endAt: "2027-01-14T00:00:00.000Z",
			});
			expect(report.records).toEqual([
				{
					sourceIp: "203.0.113.10",
					count: 40,
					disposition: "none",
					dkim: "pass",
					spf: "pass",
					headerFrom: "example.com",
					dkimDomains: ["example.com"],
					spfDomain: "example.com",
				},
				{
					sourceIp: "198.51.100.7",
					count: 3,
					disposition: "quarantine",
					dkim: "fail",
					spf: "fail",
					headerFrom: "example.com",
					dkimDomains: [],
					spfDomain: "spammer.example",
				},
			]);
		}
	});

	test("refuses document types, broken XML and files that are not reports", () => {
		expect(() => parseXml('<!DOCTYPE x [<!ENTITY a "aaaa">]><feedback>&a;</feedback>')).toThrow(DmarcReportError);
		expect(() => parseXml("<feedback><record></feedback>")).toThrow("not valid XML");
		expect(() => parseXml("<feedback>text</other>")).toThrow("not valid XML");
		expect(() => parseDmarcReport("<html><body>hello</body></html>")).toThrow("not a DMARC aggregate report");
		expect(() => parseDmarcReport(reportXml().replace("<org_name>google.com</org_name>", ""))).toThrow("missing");
		expect(parseXml("<a>&lt;&#65;&#x42;&amp;<![CDATA[<raw>]]></a>").children[0]?.text).toBe("<AB&<raw>");
	});

	test("unpacks gzip and zip attachments and refuses oversized ones", () => {
		const xml = new TextEncoder().encode(reportXml());
		expect(new TextDecoder().decode(expandReportFile("r.xml.gz", "application/gzip", gzipSync(xml))!)).toBe(reportXml());
		expect(new TextDecoder().decode(expandReportFile("r.zip", "application/zip", zip("report.xml", xml))!)).toBe(reportXml());
		expect(expandReportFile("notes.txt", "text/plain", new TextEncoder().encode("hello"))).toBeNull();
		expect(() => unzipFirstXml(zip("readme.txt", xml))).toThrow("does not contain an XML report");
		expect(() => expandReportFile("bomb.gz", "application/gzip", gzipSync(new Uint8Array(40 * 1024 * 1024)))).toThrow(DmarcReportError);
	});
});

describe("DMARC report collection", () => {
	let database: SQL;
	let reports: DmarcReportRepository;
	let collector: DmarcReportCollector;
	let domainId: string;
	let mailboxes: Mailboxes;
	let inbound: LocalInbound;
	const logs: string[] = [];

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const administrator = await new AdministratorRepository(database).bootstrap();
		const domains = new DomainRepository(database);
		const limits = { maxAccounts: 5, storageLimitBytes: 1024 * 1024, monthlySendLimit: 100 };
		const domain = await domains.create(administrator!.administrator.id, "example.com", limits);
		domainId = domain.id;
		await domains.markVerified(domain.id);
		await domains.create(administrator!.administrator.id, "unverified.example", limits);
		reports = new DmarcReportRepository(database);
		logs.length = 0;
		collector = new DmarcReportCollector(database, reports, (message) => logs.push(message));
		mailboxes = new Mailboxes();
		inbound = new LocalInbound(mailboxes);
		inbound.useReportCollector(collector);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const envelope = (recipients: string[]): InboundEnvelope => ({
		sender: "noreply-dmarc-support@google.com",
		recipients,
		remoteAddress: "192.0.2.1",
		helo: "mail.google.com",
	});

	test("stores reports sent to the report address instead of a mailbox", async () => {
		expect(await inbound.acceptsRecipient("DMARC-Reports@example.com")).toBe("accept");
		expect(await inbound.acceptsRecipient("dmarc-reports@unverified.example")).toBe("reject");

		const reply = await inbound.receive(
			envelope(["dmarc-reports@example.com"]),
			reportEmail("dmarc-reports@example.com", zip("report.xml", new TextEncoder().encode(reportXml()))),
		);
		expect(reply.code).toBe(250);
		expect(mailboxes.delivered).toEqual([]);

		const summary = await reports.summary(domainId, new Date("2027-01-01T00:00:00Z"));
		expect(summary).toMatchObject({ reports: 1, messages: 43, passed: 40, failed: 3, policy: "quarantine" });
		expect(summary.days).toEqual([{ day: "2027-01-14", passed: 40, failed: 3 }]);
		expect(summary.sources[0]).toMatchObject({ sourceIp: "198.51.100.7", failed: 3, dkimPassed: 0, reporters: ["google.com"] });
		expect(summary.sources[1]).toMatchObject({ sourceIp: "203.0.113.10", passed: 40, dkimDomains: ["example.com"] });
	});

	test("delivers the other recipients of the same message normally", async () => {
		const reply = await inbound.receive(
			envelope(["dmarc-reports@example.com", "info@example.com"]),
			reportEmail("dmarc-reports@example.com", gzipSync(new TextEncoder().encode(reportXml())), "report.xml.gz", "application/gzip"),
		);

		expect(reply.code).toBe(250);
		expect(mailboxes.delivered).toEqual([["info@example.com"]]);
		expect((await reports.summary(domainId, new Date(0))).reports).toBe(1);
	});

	test("ignores duplicates, reports for other domains and unreadable files without asking for a retry", async () => {
		const send = (xml: string) =>
			inbound.receive(
				envelope(["dmarc-reports@example.com"]),
				reportEmail("dmarc-reports@example.com", gzipSync(new TextEncoder().encode(xml)), "r.xml.gz", "application/gzip"),
			);

		expect((await send(reportXml())).code).toBe(250);
		expect((await send(reportXml())).code).toBe(250);
		expect((await send(reportXml({ domain: "victim.example", reportId: "other" }))).code).toBe(250);
		expect((await send("<feedback><broken>")).code).toBe(250);

		expect((await reports.summary(domainId, new Date(0))).reports).toBe(1);
		expect(logs.some((line) => line.includes("victim.example"))).toBe(true);
		expect(logs.some((line) => line.includes("not valid XML"))).toBe(true);
	});

	test("leaves the address to a mailbox or alias that owns it", async () => {
		await new AccountRepository(database).create({
			email: "dmarc-reports@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: (await createVault("client-only master password")).registration,
		});

		expect(await collector.accepts("dmarc-reports@example.com")).toBe(false);
		expect(await collector.addresses()).toEqual([]);
		await inbound.receive(
			envelope(["dmarc-reports@example.com"]),
			reportEmail("dmarc-reports@example.com", zip("report.xml", new TextEncoder().encode(reportXml()))),
		);
		expect(mailboxes.delivered).toEqual([["dmarc-reports@example.com"]]);
	});

	test("lists report addresses for edge servers", async () => {
		expect(await collector.addresses()).toEqual(["dmarc-reports@example.com"]);
	});

	test("limits stored reports per domain and day and removes old ones", async () => {
		const now = new Date("2027-01-15T12:00:00Z");

		for (let index = 0; index < MAX_DMARC_REPORTS_PER_DAY; index += 1) {
			expect(await reports.add(domainId, { ...parseDmarcReport(reportXml({ reportId: `r${index}` })), records: [] }, now)).toBe("added");
		}

		expect(await reports.add(domainId, parseDmarcReport(reportXml({ reportId: "extra" })), now)).toBe("limited");
		expect(await reports.add(domainId, parseDmarcReport(reportXml({ reportId: "next-day" })), new Date("2027-01-16T13:00:00Z"))).toBe("added");

		await reports.prune(new Date("2027-08-01T00:00:00Z"));
		expect((await reports.summary(domainId, new Date(0))).reports).toBe(0);
	});

	test("asks for reports in the suggested DMARC record", () => {
		const records = domainDnsGuide({ id: domainId, name: "example.com", verifiedAt: new Date().toISOString() } as never, {
			dmarcReports: true,
			dkim: { selector: "default", publicKey: "PUBLICKEY" },
		}).records;
		expect(records.find((record) => record.host === "_dmarc.example.com")?.value).toBe(
			"v=DMARC1; p=reject; adkim=s; aspf=s; rua=mailto:dmarc-reports@example.com",
		);
	});
});
