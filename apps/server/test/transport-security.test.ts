import { beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { gzipSync } from "node:zlib";
import { parseMtaStsPolicy, parseMtaStsRecord } from "@rabbitmail/smtp";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository, type HostedDomain } from "../src/database/domain-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { MtaStsSettingsRepository, TlsReportRepository } from "../src/database/transport-security-repository.ts";
import { buildDomainDnsGuide } from "../src/services/domain-dns.ts";

function report(policyDomain: string, reportId = "report-1") {
	return {
		"organization-name": "Example Mail Provider",
		"date-range": { "start-datetime": "2026-12-08T00:00:00Z", "end-datetime": "2026-12-08T23:59:59Z" },
		"contact-info": "tls-reports@provider.example",
		"report-id": reportId,
		policies: [
			{
				policy: { "policy-type": "sts", "policy-string": ["version: STSv1"], "policy-domain": policyDomain, "mx-host": ["mail.rabbit.example"] },
				summary: { "total-successful-session-count": 120, "total-failure-session-count": 2 },
				"failure-details": [
					{
						"result-type": "certificate-expired",
						"sending-mta-ip": "203.0.113.9",
						"receiving-mx-hostname": "mail.rabbit.example",
						"failed-session-count": 2,
					},
				],
			},
			{
				policy: { "policy-type": "sts", "policy-domain": "not-hosted.example" },
				summary: { "total-successful-session-count": 5, "total-failure-session-count": 0 },
			},
		],
	};
}

describe("transport security endpoints", () => {
	let database: SQL;
	let domains: DomainRepository;
	let mtaStsSettings: MtaStsSettingsRepository;
	let tlsReports: TlsReportRepository;
	let domain: HostedDomain;
	let app: ReturnType<typeof createServerApp>;

	const get = (path: string, host: string) => app.handle(new Request(`http://localhost${path}`, { headers: { Host: host } }));

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		domains = new DomainRepository(database);
		mtaStsSettings = new MtaStsSettingsRepository(database);
		tlsReports = new TlsReportRepository(database);
		const administrator = (await new AdministratorRepository(database).bootstrap())!.administrator;
		domain = (await domains.markVerified((await domains.create(administrator.id, "example.com")).id))!;
		await domains.create(administrator.id, "pending.example");
		app = createServerApp(
			{
				allowedOrigins: ["https://mail.rabbit.example"],
				smtpHostname: "mail.rabbit.example",
				imapEnabled: true,
				imapPort: 2993,
				imapPublicPort: 993,
				smtpSubmissionEnabled: true,
				smtpSubmissionPort: 2587,
				smtpSubmissionPublicPort: 587,
				smtpSubmissionTlsPort: 2465,
				smtpSubmissionTlsPublicPort: 465,
			},
			{ accounts: new AccountRepository(database), sessions: new SessionRepository(database), domains, mtaStsSettings, tlsReports },
		);
	});

	test("serves the MTA-STS policy only for verified hosted domains", async () => {
		const response = await get("/.well-known/mta-sts.txt", "mta-sts.example.com");
		const policy = await response.text();

		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toStartWith("text/plain");
		expect(parseMtaStsPolicy(policy)).toEqual({ mode: "testing", mx: ["mail.rabbit.example"], maxAge: 86400 });

		await mtaStsSettings.setMode(domain.id, "enforce");
		expect(parseMtaStsPolicy(await (await get("/.well-known/mta-sts.txt", "MTA-STS.example.com:443")).text()).mode).toBe("enforce");

		expect((await get("/.well-known/mta-sts.txt", "mta-sts.pending.example")).status).toBe(404);
		expect((await get("/.well-known/mta-sts.txt", "mta-sts.unknown.example")).status).toBe(404);
		expect((await get("/.well-known/mta-sts.txt", "mail.rabbit.example")).status).toBe(404);
	});

	test("publishes a policy id that follows the policy", async () => {
		const options = {
			mailHostname: "mail.rabbit.example",
			nativeMailAvailable: true,
			imapPublicPort: 993,
			submissionPublicPort: 587,
			submissionTlsPublicPort: 465,
		};
		const before = await buildDomainDnsGuide(domain, options, undefined, mtaStsSettings);
		const idOf = (guide: typeof before) => parseMtaStsRecord([[guide.records.find((record) => record.host === "_mta-sts.example.com")!.value]]);

		expect(before.records.filter((record) => record.phase === "extras").map((record) => `${record.type} ${record.host} ${record.value}`)).toEqual([
			"CNAME mta-sts.example.com mail.rabbit.example",
			`TXT _mta-sts.example.com v=STSv1; id=${idOf(before)}`,
			"TXT _smtp._tls.example.com v=TLSRPTv1; rua=https://mail.rabbit.example/api/v1/tls-reports",
			"CNAME autoconfig.example.com mail.rabbit.example",
			"CNAME openpgpkey.example.com mail.rabbit.example",
			"SRV _autodiscover._tcp.example.com 0 0 443 mail.rabbit.example",
			"SRV _imaps._tcp.example.com 0 1 993 mail.rabbit.example",
			"SRV _submissions._tcp.example.com 0 1 465 mail.rabbit.example",
			"SRV _submission._tcp.example.com 0 1 587 mail.rabbit.example",
		]);
		expect(await buildDomainDnsGuide(domain, options, undefined, mtaStsSettings)).toEqual(before);

		await mtaStsSettings.setMode(domain.id, "enforce");
		const enforced = await buildDomainDnsGuide(domain, options, undefined, mtaStsSettings);
		const withEdges = await buildDomainDnsGuide(domain, { ...options, edgeHosts: ["edge1.rabbit.example"] }, undefined, mtaStsSettings);

		expect(enforced.mtaStsMode).toBe("enforce");
		expect(idOf(enforced)).not.toBe(idOf(before));
		expect(idOf(withEdges)).not.toBe(idOf(enforced));
	});

	test("stores TLS reports for hosted domains once, in JSON or gzip", async () => {
		const post = (body: Uint8Array<ArrayBuffer> | string, type: string) =>
			app.handle(new Request("http://localhost/api/v1/tls-reports", { method: "POST", headers: { "Content-Type": type }, body }));

		expect((await post(Uint8Array.from(gzipSync(JSON.stringify(report("example.com")))), "application/tlsrpt+gzip")).status).toBe(202);
		expect((await post(JSON.stringify(report("example.com")), "application/tlsrpt+json")).status).toBe(202);
		expect((await post(JSON.stringify(report("pending.example", "other")), "application/tlsrpt+json")).status).toBe(202);
		expect((await post("{}", "application/tlsrpt+json")).status).toBe(400);
		expect((await post(Uint8Array.from(gzipSync(Buffer.alloc(20 * 1024 * 1024, " "))), "application/tlsrpt+gzip")).status).toBe(400);
		expect((await post("{}", "application/json")).status).toBe(415);

		const summary = await tlsReports.summary(domain.id, new Date("2026-12-01T00:00:00Z"));
		expect(summary).toMatchObject({ successful: 120, failed: 2 });
		expect(summary.reports).toHaveLength(1);
		expect(summary.reports[0]).toMatchObject({
			organization: "Example Mail Provider",
			policyType: "sts",
			failures: [{ resultType: "certificate-expired", sendingMtaIp: "203.0.113.9", receivingMxHostname: "mail.rabbit.example", failedSessions: 2 }],
		});
		expect(await database`SELECT id FROM rabbitmail_tls_reports`).toHaveLength(1);
	});

	test("tells Thunderbird and Outlook the public settings", async () => {
		const thunderbird = await get("/mail/config-v1.1.xml?emailaddress=info%40example.com", "autoconfig.example.com");
		const body = await thunderbird.text();

		expect(thunderbird.status).toBe(200);
		expect(body).toContain('<incomingServer type="imap">');
		expect(body).toContain("<hostname>mail.rabbit.example</hostname>");
		expect(body).toContain("<port>993</port>");
		expect(body).toContain("<port>587</port>");
		expect(body).toContain("<socketType>STARTTLS</socketType>");
		expect(body.indexOf("<port>465</port>")).toBeGreaterThan(-1);
		expect(body.indexOf("<port>465</port>")).toBeLessThan(body.indexOf("<port>587</port>"));
		expect((await get("/.well-known/autoconfig/mail/config-v1.1.xml", "autoconfig.example.com")).status).toBe(200);
		expect((await get("/mail/config-v1.1.xml?emailaddress=a%40pending.example", "autoconfig.example.com")).status).toBe(404);

		const outlook = await app.handle(
			new Request("http://localhost/autodiscover/autodiscover.xml", {
				method: "POST",
				headers: { "Content-Type": "text/xml" },
				body: `<?xml version="1.0"?><Autodiscover><Request><EMailAddress>Info@Example.com</EMailAddress><AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request></Autodiscover>`,
			}),
		);
		const outlookBody = await outlook.text();

		expect(outlook.status).toBe(200);
		expect(outlookBody).toContain("<LoginName>info@example.com</LoginName>");
		expect(outlookBody).toContain("<Port>993</Port>");
		expect(outlookBody).toContain("<Port>465</Port>");
		expect(outlookBody).toContain("<Encryption>SSL</Encryption>");
	});

	test("answers certificate requests only for names it serves", async () => {
		const allowed = async (name: string) => (await get(`/api/v1/certificate-allowed?domain=${name}`, "localhost")).status;

		expect(await allowed("mta-sts.example.com")).toBe(200);
		expect(await allowed("autoconfig.example.com")).toBe(200);
		expect(await allowed("openpgpkey.example.com")).toBe(200);
		expect(await allowed("mail.rabbit.example")).toBe(200);
		expect(await allowed("mta-sts.pending.example")).toBe(404);
		expect(await allowed("www.example.com")).toBe(404);
	});

	test("shows the public ports to the client", async () => {
		const capabilities = (await (await get("/api/v1/capabilities", "mail.rabbit.example")).json()) as {
			mailAppImap: { port: number };
			mailAppSubmission: { port: number };
		};

		expect(capabilities.mailAppImap.port).toBe(993);
		expect(capabilities.mailAppSubmission.port).toBe(587);
	});
});
