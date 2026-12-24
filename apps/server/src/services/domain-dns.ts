import { resolveTxt } from "node:dns/promises";
import type { HostedDomain } from "../database/domain-repository.ts";
import type { MtaStsMode } from "@rabbitmail/smtp";
import { DEFAULT_DKIM_SELECTOR, type DkimKeyProvider, type DkimPublicKey } from "../database/dkim-key-repository.ts";
import type { MtaStsSettingsRepository } from "../database/transport-security-repository.ts";
import { dmarcReportAddress } from "./dmarc-reports.ts";
import { mailExchangeHosts, mtaStsPolicyId, mtaStsPolicyText, tlsReportUri } from "./transport-security.ts";

export interface DomainDnsVerifier {
	verifyOwnership(domain: Pick<HostedDomain, "name" | "verificationToken">): Promise<boolean>;
}

export interface DomainDnsRecord {
	type: "A" | "AAAA" | "MX" | "TXT" | "CNAME" | "SRV";
	host: string;
	value: string;
	priority?: number;
	purpose: string;
	phase: "verification" | "native-mail" | "extras";
}

export interface DomainDnsGuide {
	ownershipVerified: boolean;
	nativeMailAvailable: boolean;
	mtaStsMode: MtaStsMode;
	mtaStsAutomatic: boolean;
	mtaStsDetail: string | null;
	records: DomainDnsRecord[];
}

export interface DomainDnsGuideOptions {
	dmarcReports?: boolean;
	mailPublicIpv4?: string;
	mailPublicIpv6?: string;
	mailHostname?: string;
	mailAppHostname?: string;
	nativeMailAvailable?: boolean;
	edgeHosts?: string[];
	sendThroughEdges?: boolean;
	dkim?: DkimPublicKey;
	mtaSts?: { mode: MtaStsMode; id: string; automatic?: boolean; detail?: string | null };
	imapPublicPort?: number | null;
	submissionPublicPort?: number | null;
	submissionTlsPublicPort?: number | null;
}

export function domainMailHost(domain: HostedDomain, mailHostname: string | undefined): string {
	return mailHostname && mailHostname !== "localhost" ? mailHostname : `mail.${domain.name}`;
}

export function ownershipHost(domain: Pick<HostedDomain, "name">): string {
	return `_rabbitmail-challenge.${domain.name}`;
}

export class SystemDomainDnsVerifier implements DomainDnsVerifier {
	async verifyOwnership(domain: Pick<HostedDomain, "name" | "verificationToken">): Promise<boolean> {
		try {
			const records = await resolveTxt(ownershipHost(domain));
			return records.some((parts) => parts.join("") === domain.verificationToken);
		} catch {
			return false;
		}
	}
}

export function alternativeDomainRecords(
	domain: HostedDomain,
	alternative: Pick<HostedDomain, "name" | "verificationToken">,
	options: Pick<DomainDnsGuideOptions, "mailHostname" | "edgeHosts"> = {},
): DomainDnsRecord[] {
	return [
		{
			type: "TXT",
			host: ownershipHost(alternative),
			value: alternative.verificationToken,
			purpose: "Proves control of the domain",
			phase: "verification",
		},
		...mailExchangeHosts(domainMailHost(domain, options.mailHostname), options.edgeHosts ?? []).map((host): DomainDnsRecord => ({
			type: "MX",
			host: alternative.name,
			value: host,
			priority: 10,
			purpose: `Routes mail for ${alternative.name} to the mailboxes of ${domain.name}`,
			phase: "native-mail",
		})),
		{
			type: "TXT",
			host: alternative.name,
			value: "v=spf1 -all",
			purpose: "Says that this domain never sends mail",
			phase: "native-mail",
		},
		{
			type: "TXT",
			host: `_dmarc.${alternative.name}`,
			value: "v=DMARC1; p=reject; adkim=s; aspf=s",
			purpose: "Asks receivers to refuse mail that pretends to come from this domain",
			phase: "native-mail",
		},
	];
}

export function domainDnsGuide(domain: HostedDomain, options: DomainDnsGuideOptions = {}): DomainDnsGuide {
	const sharedHost = options.mailHostname && options.mailHostname !== "localhost" ? options.mailHostname : undefined;
	const mailHost = domainMailHost(domain, options.mailHostname);
	const mailAppHost = options.mailAppHostname || mailHost;
	const records: DomainDnsRecord[] = [
		{
			type: "TXT",
			host: ownershipHost(domain),
			value: domain.verificationToken,
			purpose: "Proves control of the domain",
			phase: "verification",
		},
	];

	if (!sharedHost && options.mailPublicIpv4) {
		records.push({
			type: "A",
			host: mailHost,
			value: options.mailPublicIpv4,
			purpose: "Routes the mail hostname over IPv4",
			phase: "native-mail",
		});
	}

	if (!sharedHost && options.mailPublicIpv6) {
		records.push({
			type: "AAAA",
			host: mailHost,
			value: options.mailPublicIpv6,
			purpose: "Routes the mail hostname over IPv6",
			phase: "native-mail",
		});
	}

	const edgeHosts = options.edgeHosts ?? [];

	if (edgeHosts.length > 0) {
		for (const edgeHost of edgeHosts) {
			records.push({
				type: "MX",
				host: domain.name,
				value: edgeHost,
				priority: 10,
				purpose: "Routes inbound mail to an edge server, which passes it to RabbitMail Server",
				phase: "native-mail",
			});
		}
	} else {
		records.push({
			type: "MX",
			host: domain.name,
			value: mailHost,
			priority: 10,
			purpose: "Routes inbound mail to RabbitMail Server",
			phase: "native-mail",
		});
	}

	const edgesSend = edgeHosts.length > 0 && options.sendThroughEdges === true;
	records.push(
		{
			type: "TXT",
			host: domain.name,
			value: edgeHosts.length > 0 && !edgesSend ? `v=spf1 mx a:${mailHost} -all` : "v=spf1 mx -all",
			purpose: edgesSend
				? "Authorizes only the edge servers to send mail"
				: edgeHosts.length > 0
					? "Authorizes the edge servers and RabbitMail Server to send mail"
					: "Authorizes only the domain MX host to send mail",
			phase: "native-mail",
		},
		{
			type: "TXT",
			host: `_dmarc.${domain.name}`,
			value: `v=DMARC1; p=${options.dkim ? "reject" : "quarantine"}; adkim=s; aspf=s${options.dmarcReports ? `; rua=mailto:${dmarcReportAddress(domain.name)}` : ""}`,
			purpose: `${options.dkim ? "Asks receivers to refuse mail that pretends to come from this domain" : "Asks receivers to treat unauthenticated mail as suspicious"}${options.dmarcReports ? " and to send daily reports to RabbitMail" : ""}. ${options.dkim ? "Other services that send as this domain need its DKIM key first" : "Change p to reject once the domain signs with DKIM"}`,
			phase: "native-mail",
		},
	);

	if (options.dkim) {
		const value = `v=DKIM1; k=rsa; p=${options.dkim.publicKey}`;
		records.push({
			type: "TXT",
			host: `${options.dkim.selector}._domainkey.${domain.name}`,
			value,
			purpose: "Publishes the key that signs outgoing mail",
			phase: "native-mail",
		});

		if (options.dkim.legacySelector && options.dkim.legacySelector !== DEFAULT_DKIM_SELECTOR) {
			records.push({
				type: "TXT",
				host: `${options.dkim.legacySelector}._domainkey.${domain.name}`,
				value,
				purpose: "Keep this record for mail signed before the selector changed to default",
				phase: "native-mail",
			});
		}
	}

	if (options.mtaSts) {
		records.push(
			{
				type: "CNAME",
				host: `mta-sts.${domain.name}`,
				value: mailHost,
				purpose: "Serves the MTA-STS policy over HTTPS. Your proxy needs a certificate for this name",
				phase: "extras",
			},
			{
				type: "TXT",
				host: `_mta-sts.${domain.name}`,
				value: `v=STSv1; id=${options.mtaSts.id}`,
				purpose: "Tells other servers to deliver only over verified TLS. The id changes with the policy, so update it when this page shows a new one",
				phase: "extras",
			},
			{
				type: "TXT",
				host: `_smtp._tls.${domain.name}`,
				value: `v=TLSRPTv1; rua=${tlsReportUri(mailHost)}`,
				purpose: "Asks other servers to report TLS problems, which appear on this page",
				phase: "extras",
			},
			{
				type: "CNAME",
				host: `autoconfig.${domain.name}`,
				value: mailHost,
				purpose: "Lets Thunderbird and other mail apps find their settings. Your proxy needs a certificate for this name",
				phase: "extras",
			},
			{
				type: "CNAME",
				host: `openpgpkey.${domain.name}`,
				value: mailHost,
				purpose: "Lets other mail apps find the OpenPGP keys your users publish. Your proxy needs a certificate for this name",
				phase: "extras",
			},
			{
				type: "SRV",
				host: `_autodiscover._tcp.${domain.name}`,
				value: `0 0 443 ${mailHost}`,
				purpose: "Lets Outlook find its settings",
				phase: "extras",
			},
		);

		if (options.imapPublicPort) {
			records.push({
				type: "SRV",
				host: `_imaps._tcp.${domain.name}`,
				value: `0 1 ${options.imapPublicPort} ${mailAppHost}`,
				purpose: "Points mail apps to IMAP",
				phase: "extras",
			});
		}

		if (options.submissionTlsPublicPort) {
			records.push({
				type: "SRV",
				host: `_submissions._tcp.${domain.name}`,
				value: `0 1 ${options.submissionTlsPublicPort} ${mailAppHost}`,
				purpose: "Points mail apps to SMTP with TLS for sending",
				phase: "extras",
			});
		}

		if (options.submissionPublicPort) {
			records.push({
				type: "SRV",
				host: `_submission._tcp.${domain.name}`,
				value: `0 1 ${options.submissionPublicPort} ${mailAppHost}`,
				purpose: "Points mail apps to SMTP for sending",
				phase: "extras",
			});
		}
	}

	return {
		ownershipVerified: domain.verifiedAt !== null,
		nativeMailAvailable: options.nativeMailAvailable ?? false,
		mtaStsMode: options.mtaSts?.mode ?? "testing",
		mtaStsAutomatic: options.mtaSts?.automatic ?? false,
		mtaStsDetail: options.mtaSts?.detail ?? null,
		records,
	};
}

export async function buildDomainDnsGuide(
	domain: HostedDomain,
	options: Omit<DomainDnsGuideOptions, "dkim" | "mtaSts">,
	dkimKeys?: DkimKeyProvider,
	mtaStsSettings?: MtaStsSettingsRepository,
): Promise<DomainDnsGuide> {
	let mtaSts: DomainDnsGuideOptions["mtaSts"];

	if (mtaStsSettings) {
		const hosts = mailExchangeHosts(domainMailHost(domain, options.mailHostname), options.edgeHosts ?? []);
		const decision = await mtaStsSettings.decide(domain.id, hosts);
		mtaSts = { ...decision, id: await mtaStsPolicyId(mtaStsPolicyText(decision.mode, hosts)) };
	}

	return domainDnsGuide(domain, {
		dmarcReports: true,
		...(mtaSts && { mtaSts }),
		...(options.imapPublicPort && { imapPublicPort: options.imapPublicPort }),
		...(options.submissionPublicPort && { submissionPublicPort: options.submissionPublicPort }),
		...(options.submissionTlsPublicPort && { submissionTlsPublicPort: options.submissionTlsPublicPort }),
		...(options.mailPublicIpv4 && { mailPublicIpv4: options.mailPublicIpv4 }),
		...(options.mailPublicIpv6 && { mailPublicIpv6: options.mailPublicIpv6 }),
		...(options.mailHostname && { mailHostname: options.mailHostname }),
		...(options.mailAppHostname && { mailAppHostname: options.mailAppHostname }),
		nativeMailAvailable: options.nativeMailAvailable ?? false,
		...(options.edgeHosts && { edgeHosts: options.edgeHosts }),
		...(options.sendThroughEdges && { sendThroughEdges: true }),
		...(dkimKeys && { dkim: await dkimKeys.ensure(domain.id) }),
	});
}
