import { gunzipSync } from "node:zlib";
import type { Context, Web } from "@rabbit-company/web";
import type { DomainRepository, HostedDomain } from "../database/domain-repository.ts";
import type { MtaStsSettingsRepository, TlsReport, TlsReportFailure, TlsReportRepository } from "../database/transport-security-repository.ts";
import { domainMailHost } from "../services/domain-dns.ts";
import { mailExchangeHosts, mtaStsPolicyText } from "../services/transport-security.ts";

export interface TransportSecurityConfig {
	mailHostname?: string;
	mailAppHost?: () => string;
	imapPublicPort: number | null;
	submissionPublicPort: number | null;
	submissionTlsPublicPort?: number | null;
}

export interface TransportSecurityServices {
	domains: DomainRepository;
	mtaStsSettings: MtaStsSettingsRepository;
	tlsReports: TlsReportRepository;
	edgeManager?: { hostnames(): string[] };
}

const MAX_REPORT_BYTES = 1024 * 1024;
const MAX_EXPANDED_REPORT_BYTES = 10 * 1024 * 1024;
const MAX_AUTODISCOVER_BYTES = 16 * 1024;
const MAX_POLICIES_PER_REPORT = 100;

function requestHost(context: Context): string {
	return (context.req.headers.get("host") ?? "").trim().toLowerCase().replace(/:\d+$/u, "").replace(/\.$/u, "");
}

async function verifiedDomain(services: TransportSecurityServices, name: string): Promise<HostedDomain | null> {
	try {
		const domain = await services.domains.findByName(name);
		return domain?.verifiedAt ? domain : null;
	} catch {
		return null;
	}
}

function xml(value: string | number): string {
	return String(value).replace(/[&<>"']/gu, (character) => `&#${character.charCodeAt(0)};`);
}

function text(value: unknown, limit: number): string {
	return typeof value === "string"
		? value
				.replace(/[^\x20-\x7e]+/gu, " ")
				.trim()
				.slice(0, limit)
		: "";
}

function sessions(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function timestamp(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}

	const parsed = new Date(value);
	return Number.isNaN(parsed.valueOf()) ? null : parsed.toISOString();
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export interface ParsedTlsReport {
	policyDomain: string;
	report: TlsReport;
}

export function parseTlsReport(document: unknown): ParsedTlsReport[] {
	const root = record(document);
	const range = record(root?.["date-range"]);
	const startAt = timestamp(range?.["start-datetime"]);
	const endAt = timestamp(range?.["end-datetime"]);
	const organization = text(root?.["organization-name"], 200);
	const reportId = text(root?.["report-id"], 200);
	const policies = root?.policies;

	if (!startAt || !endAt || !organization || !reportId || !Array.isArray(policies)) {
		throw new TypeError("The report is not a TLS report");
	}

	return policies.slice(0, MAX_POLICIES_PER_REPORT).flatMap((entry) => {
		const item = record(entry);
		const policy = record(item?.policy);
		const summary = record(item?.summary);
		const policyDomain = text(policy?.["policy-domain"], 253).toLowerCase();

		if (!policy || !summary || !policyDomain) {
			return [];
		}

		const failures: TlsReportFailure[] = (Array.isArray(item?.["failure-details"]) ? (item["failure-details"] as unknown[]) : []).flatMap((detail) => {
			const failure = record(detail);
			return failure
				? [
						{
							resultType: text(failure["result-type"], 64),
							sendingMtaIp: text(failure["sending-mta-ip"], 64),
							receivingMxHostname: text(failure["receiving-mx-hostname"], 253),
							failedSessions: sessions(failure["failed-session-count"]),
							reason: text(failure["failure-reason-code"] ?? failure["additional-information"], 200),
						},
					]
				: [];
		});

		return [
			{
				policyDomain,
				report: {
					organization,
					reportId,
					startAt,
					endAt,
					policyType: text(policy["policy-type"], 16) || "unknown",
					successful: sessions(summary["total-successful-session-count"]),
					failed: sessions(summary["total-failure-session-count"]),
					failures,
				},
			},
		];
	});
}

function thunderbirdConfig(domain: string, mailHost: string, config: TransportSecurityConfig): string {
	const server = (tag: string, type: string, port: number, socket: string) =>
		`    <${tag} type="${type}">
      <hostname>${xml(mailHost)}</hostname>
      <port>${port}</port>
      <socketType>${socket}</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </${tag}>`;

	return `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="${xml(domain)}">
    <domain>${xml(domain)}</domain>
    <displayName>${xml(domain)}</displayName>
    <displayShortName>${xml(domain)}</displayShortName>
${[
	config.imapPublicPort ? server("incomingServer", "imap", config.imapPublicPort, "SSL") : "",
	config.submissionTlsPublicPort ? server("outgoingServer", "smtp", config.submissionTlsPublicPort, "SSL") : "",
	config.submissionPublicPort ? server("outgoingServer", "smtp", config.submissionPublicPort, "STARTTLS") : "",
]
	.filter(Boolean)
	.join("\n")}
  </emailProvider>
</clientConfig>
`;
}

function outlookConfig(email: string, mailHost: string, config: TransportSecurityConfig): string {
	const protocols = [
		config.imapPublicPort
			? `      <Protocol>
        <Type>IMAP</Type>
        <Server>${xml(mailHost)}</Server>
        <Port>${config.imapPublicPort}</Port>
        <DomainRequired>off</DomainRequired>
        <LoginName>${xml(email)}</LoginName>
        <SPA>off</SPA>
        <SSL>on</SSL>
        <AuthRequired>on</AuthRequired>
      </Protocol>`
			: "",
		config.submissionTlsPublicPort
			? `      <Protocol>
        <Type>SMTP</Type>
        <Server>${xml(mailHost)}</Server>
        <Port>${config.submissionTlsPublicPort}</Port>
        <DomainRequired>off</DomainRequired>
        <LoginName>${xml(email)}</LoginName>
        <SPA>off</SPA>
        <Encryption>SSL</Encryption>
        <AuthRequired>on</AuthRequired>
        <UsePOPAuth>off</UsePOPAuth>
        <SMTPLast>off</SMTPLast>
      </Protocol>`
			: config.submissionPublicPort
				? `      <Protocol>
        <Type>SMTP</Type>
        <Server>${xml(mailHost)}</Server>
        <Port>${config.submissionPublicPort}</Port>
        <DomainRequired>off</DomainRequired>
        <LoginName>${xml(email)}</LoginName>
        <SPA>off</SPA>
        <Encryption>TLS</Encryption>
        <AuthRequired>on</AuthRequired>
        <UsePOPAuth>off</UsePOPAuth>
        <SMTPLast>off</SMTPLast>
      </Protocol>`
				: "",
	].filter(Boolean);

	return `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">
  <Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a">
    <Account>
      <AccountType>email</AccountType>
      <Action>settings</Action>
${protocols.join("\n")}
    </Account>
  </Response>
</Autodiscover>
`;
}

function emailAddress(value: string | null | undefined): { address: string; domain: string } | null {
	const address = (value ?? "").trim().toLowerCase();
	const at = address.lastIndexOf("@");
	return at > 0 && address.length <= 320 && !/[\s<>"&']/u.test(address) ? { address, domain: address.slice(at + 1) } : null;
}

export function registerTransportSecurityRoutes(app: Web, config: TransportSecurityConfig, services: TransportSecurityServices): void {
	const mailAppsOffered = Boolean(config.imapPublicPort || config.submissionPublicPort);

	app.get("/.well-known/mta-sts.txt", async (context) => {
		const host = requestHost(context);
		const domain = host.startsWith("mta-sts.") ? await verifiedDomain(services, host.slice("mta-sts.".length)) : null;

		if (!domain) {
			return new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
		}

		const hosts = mailExchangeHosts(domainMailHost(domain, config.mailHostname), services.edgeManager?.hostnames() ?? []);
		const policy = mtaStsPolicyText(await services.mtaStsSettings.mode(domain.id, hosts), hosts);
		return new Response(policy, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "max-age=300" } });
	});

	app.post("/api/v1/tls-reports", async (context) => {
		const type = (context.req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();

		if (type !== "application/tlsrpt+gzip" && type !== "application/tlsrpt+json") {
			return context.json({ error: "Content-Type must be application/tlsrpt+gzip or application/tlsrpt+json" }, 415);
		}

		const body = new Uint8Array(await context.req.arrayBuffer());

		if (body.length > MAX_REPORT_BYTES) {
			return context.json({ error: "The report is too large" }, 413);
		}

		let parsed: ParsedTlsReport[];

		try {
			const json = type === "application/tlsrpt+gzip" ? gunzipSync(body, { maxOutputLength: MAX_EXPANDED_REPORT_BYTES }) : body;
			parsed = parseTlsReport(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json)));
		} catch {
			return context.json({ error: "The report could not be read" }, 400);
		}

		for (const entry of parsed) {
			const domain = await verifiedDomain(services, entry.policyDomain);

			if (domain) {
				await services.tlsReports.add(domain.id, entry.report);
			}
		}

		return context.json({ received: true }, 202);
	});

	const autoconfig = async (context: Context) => {
		const fromQuery = emailAddress(context.query().get("emailaddress"));
		const host = requestHost(context);
		const name = fromQuery?.domain ?? (host.startsWith("autoconfig.") ? host.slice("autoconfig.".length) : host);
		const domain = mailAppsOffered ? await verifiedDomain(services, name) : null;

		if (!domain) {
			return new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
		}

		return new Response(thunderbirdConfig(domain.name, config.mailAppHost?.() || domainMailHost(domain, config.mailHostname), config), {
			headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "max-age=3600" },
		});
	};
	app.get("/mail/config-v1.1.xml", autoconfig);
	app.get("/.well-known/autoconfig/mail/config-v1.1.xml", autoconfig);

	const autodiscover = async (context: Context) => {
		const body = await context.req.text();
		const email = body.length <= MAX_AUTODISCOVER_BYTES ? emailAddress(body.match(/<EMailAddress>([^<]{1,320})<\/EMailAddress>/iu)?.[1]) : null;
		const domain = email && mailAppsOffered ? await verifiedDomain(services, email.domain) : null;

		if (!email || !domain) {
			return new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
		}

		return new Response(outlookConfig(email.address, config.mailAppHost?.() || domainMailHost(domain, config.mailHostname), config), {
			headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "no-store" },
		});
	};
	app.post("/autodiscover/autodiscover.xml", autodiscover);
	app.post("/Autodiscover/Autodiscover.xml", autodiscover);

	app.get("/api/v1/certificate-allowed", async (context) => {
		const name = (context.query().get("domain") ?? "").trim().toLowerCase().replace(/\.$/u, "");
		const prefix = ["mta-sts.", "autoconfig.", "openpgpkey."].find((candidate) => name.startsWith(candidate));
		const allowed = name === config.mailHostname || (prefix !== undefined && (await verifiedDomain(services, name.slice(prefix.length))) !== null);
		return new Response(null, { status: allowed ? 200 : 404 });
	});
}
