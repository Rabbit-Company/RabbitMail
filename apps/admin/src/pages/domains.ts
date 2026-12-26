import {
	addAlternativeDomain,
	addDomain,
	checkDomainDns,
	checkDomainEndpoints,
	removeAlternativeDomain,
	verifyAlternativeDomain,
	deleteDomain,
	setCatchAll,
	setMtaStsMode,
	setDaneHost,
	daneHosts,
	updateDomain,
	verifyDomain,
	type AdminDomain,
	type DomainDnsRecord,
	type DomainDnsCheck,
	type MtaStsMode,
	type EndpointResult,
	type MtaStsSetting,
	type DmarcDay,
} from "../api.ts";
import { renderChart, type ChartSpec } from "../chart.ts";
import { bytesToGib, escapeHtml, formatBytes, formatCount, formatDate, gibToBytes, usageBar } from "../format.ts";
import { errorMessage, notify, reload, rerender, run, state } from "../state.ts";
import { bindActivity, bindCommon, breadcrumb, chartCard, emptyState, onSubmit, pageHeader, periodFilter, statTile } from "../ui.ts";
import { bindMailboxDialog, mailboxDialog, mailboxTable } from "./mailboxes.ts";

export function endpointProblems(domain: AdminDomain): number {
	return (domain.publicEndpoints?.results ?? []).filter((result) => result.status === "failed" || result.status === "warning").length;
}

function domainStatus(domain: AdminDomain): string {
	const problems = domain.verifiedAt ? endpointProblems(domain) : 0;
	return `${domain.verifiedAt ? `<span class="status status-good">Verified</span>` : `<span class="status status-warning">Waiting for DNS</span>`}${problems > 0 ? ` <span class="status status-warning">${problems === 1 ? "1 address needs attention" : `${formatCount(problems)} addresses need attention`}</span>` : ""}`;
}

const ENDPOINT_LABELS: Record<EndpointResult["status"], string> = {
	ok: "Reachable",
	unpublished: "Not published",
	warning: "Needs attention",
	failed: "Unreachable",
};

const ENDPOINT_PURPOSES: Record<EndpointResult["name"], string> = {
	"mta-sts": "MTA-STS policy for other mail servers",
	autoconfig: "Settings for Thunderbird and other mail apps",
	openpgpkey: "OpenPGP keys for other mail apps",
	autodiscover: "Settings for Outlook",
};

function endpointsCard(domain: AdminDomain): string {
	if (!domain.verifiedAt) {
		return "";
	}

	const check = domain.publicEndpoints;
	const rows = (check?.results ?? [])
		.map(
			(result) => `
          <tr>
            <td><code>${escapeHtml(result.host)}</code><small>${escapeHtml(ENDPOINT_PURPOSES[result.name])}</small></td>
            <td><span class="status ${result.status === "ok" ? "status-good" : result.status === "unpublished" ? "status-paused" : result.status === "warning" ? "status-warning" : "status-critical"}">${ENDPOINT_LABELS[result.status]}</span></td>
            <td>${escapeHtml(result.detail)}</td>
          </tr>`,
		)
		.join("");

	return `
    <section class="card">
      <div class="card-heading dane-heading"><h2>Public addresses</h2><button class="secondary-button" type="button" data-check-endpoints>Check now</button></div>
      <p class="muted">Other mail servers and mail apps fetch these addresses over the internet. RabbitMail fetches them the same way every 6 hours. An unreachable address usually means your reverse proxy or CDN has no site for that name yet. Add one that forwards to RabbitMail, the same way as the web address of this server.</p>
      ${
				check
					? `
      <div class="table-wrap">
        <table class="records-table endpoints-table">
          <thead><tr><th>Address</th><th>Status</th><th>Details</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p class="muted">Last checked ${escapeHtml(formatDate(check.checkedAt))}.</p>`
					: emptyState("Not checked yet", "The first check runs a few minutes after the server starts. Choose Check now to run it right away.")
			}
    </section>
  `;
}

function domainRow(domain: AdminDomain): string {
	return `
    <tr>
      <td><a class="row-link" href="#/domains/${encodeURIComponent(domain.id)}">${escapeHtml(domain.name)}</a></td>
      <td>${domainStatus(domain)}</td>
      <td class="numeric">${formatCount(domain.usage.mailboxes)} of ${formatCount(domain.maxAccounts)}</td>
      <td>
        <span>${escapeHtml(formatBytes(domain.usage.storageUsedBytes))} of ${escapeHtml(formatBytes(domain.storageLimitBytes))}</span>
        ${usageBar(domain.usage.storageUsedBytes, domain.storageLimitBytes)}
      </td>
      <td class="numeric">${formatCount(domain.usage.receivedThisMonth)}</td>
      <td class="numeric">${formatCount(domain.usage.sentThisMonth)}</td>
    </tr>
  `;
}

function domainFields(domain: AdminDomain | null): string {
	return `
    <label>Mailboxes at most
      <input name="maxAccounts" type="number" min="1" max="100000" step="1" required value="${domain?.maxAccounts ?? 100}" />
    </label>
    <label>Storage for the whole domain in GiB
      <input name="storageGiB" type="number" min="0.001" step="0.001" required value="${domain ? bytesToGib(domain.storageLimitBytes) : 50}" />
    </label>
    <label>Sent messages per month for the whole domain
      <input name="monthlySendLimit" type="number" min="0" step="1" required value="${domain?.monthlySendLimit ?? 10000}" />
    </label>
  `;
}

function domainDialog(): string {
	return `
    <dialog id="domain-dialog" class="dialog">
      <form id="domain-form" class="form-stack">
        <h2>Add domain</h2>
        <label>Domain name
          <input name="name" type="text" inputmode="url" autocomplete="off" placeholder="example.com" required />
        </label>
        ${domainFields(null)}
        <p class="hint">You can change these limits at any time. Each mailbox can also get its own lower limits.</p>
        <div class="dialog-actions">
          <button class="text-button" type="button" data-close-dialog>Cancel</button>
          <button class="primary-button" type="submit">Add domain</button>
        </div>
      </form>
    </dialog>
  `;
}

export function domainsPage(): string {
	return `
    ${pageHeader(
			"Domains",
			`${formatCount(state.domains.length)} domains on this server`,
			`<button class="primary-button" type="button" data-open-dialog="domain-dialog">Add domain</button>`,
		)}
    <section class="card flush">
      ${
				state.domains.length === 0
					? emptyState(
							"No domains yet",
							"Add the domain you want to receive mail for. RabbitMail then shows the DNS records to publish.",
							`<button class="primary-button" type="button" data-open-dialog="domain-dialog">Add domain</button>`,
						)
					: `<div class="table-wrap"><table>
            <thead><tr><th>Domain</th><th>Status</th><th class="numeric">Mailboxes</th><th>Storage</th><th class="numeric">Received this month</th><th class="numeric">Sent this month</th></tr></thead>
            <tbody>${state.domains.map(domainRow).join("")}</tbody>
          </table></div>`
			}
    </section>
    ${domainDialog()}
  `;
}

export function bindDomainsPage(root: HTMLElement): void {
	bindCommon(root);
	onSubmit(root, "#domain-form", async (data) => {
		let createdId = "";
		await run(
			async () => {
				const created = await addDomain(
					state.serverUrl,
					String(data.get("name") ?? ""),
					Number(data.get("maxAccounts")),
					gibToBytes(String(data.get("storageGiB"))),
					Number(data.get("monthlySendLimit")),
				);
				createdId = created.id;
				return `${created.name} was added. Publish its DNS records next.`;
			},
			{ navigate: () => `#/domains/${encodeURIComponent(createdId)}` },
		);
	});
}

const dnsChecks = new Map<string, DomainDnsCheck>();

function dnsCheckKey(domainId: string, scope: string, index: number, expected: string): string {
	return JSON.stringify([state.serverUrl, domainId, scope, index, expected]);
}

const DNS_CHECK_LABELS: Record<DomainDnsCheck["check"]["status"], string> = {
	match: "Matches",
	missing: "Missing",
	mismatch: "Different",
	proxy: "Proxy hides CNAME",
	error: "Could not check",
};

function recordTable(records: DomainDnsRecord[], scope?: string, domainId?: string): string {
	const checkable = scope !== undefined && domainId !== undefined;
	return `
    <div class="table-wrap">
      <table class="records-table">
        <thead><tr><th>Type</th><th>Name</th><th>Value</th>${checkable ? "<th>Status</th>" : ""}<th></th></tr></thead>
        <tbody>${records
					.map((record, index) => {
						const value = record.priority === undefined ? record.value : `${record.priority} ${record.value}`;
						const checked = checkable ? dnsChecks.get(dnsCheckKey(domainId, scope, index, record.value)) : undefined;
						const status = checked?.check.status;
						const statusLabel =
							status === "mismatch" && /^v=STSv1;\s*id=/iu.test(record.value)
								? "Update ID"
								: status === "mismatch" && /^v=spf1\s/iu.test(record.value)
									? "Review SPF"
									: status
										? DNS_CHECK_LABELS[status]
										: "";
						return `
            <tr>
              <td><span class="record-type">${record.type}</span></td>
              <td><code>${escapeHtml(record.host)}</code><small>${escapeHtml(record.purpose)}</small></td>
              <td><code class="record-value">${escapeHtml(value)}</code></td>
			  ${
					checkable
						? `<td class="dns-check-cell">${status ? `<span class="status ${status === "match" ? "status-good" : status === "proxy" ? "status-paused" : "status-warning"}">${statusLabel}</span><small>${escapeHtml(checked.check.detail)}</small>${status === "mismatch" && checked.check.observed.length ? `<small class="dns-observed">Found: ${escapeHtml(checked.check.observed[0]!.slice(0, 140))}${checked.check.observed[0]!.length > 140 ? "..." : ""}</small>` : ""}` : `<span class="muted">Not checked</span>`}</td>`
						: ""
				}
              <td class="row-actions"><div class="dns-row-actions"><button class="secondary-button" type="button" data-copy="${escapeHtml(value)}">Copy</button>${checkable ? `<button class="secondary-button" type="button" data-check-dns-scope="${escapeHtml(scope)}" data-check-dns-index="${index}">Check</button>` : ""}</div></td>
            </tr>`;
					})
					.join("")}</tbody>
      </table>
    </div>
  `;
}

function setupSteps(domain: AdminDomain): string {
	const ownership = domain.dns.records.filter((record) => record.phase === "verification");
	const mail = domain.dns.records.filter((record) => record.phase === "native-mail");
	const extras = domain.dns.records.filter((record) => record.phase === "extras");

	return `
    <section class="card">
      <div class="card-heading dane-heading"><h2>DNS setup</h2><button class="secondary-button" type="button" data-check-all-dns>Check all records</button></div>
	  <p class="muted">Checks compare published DNS with the suggested values below. A custom setup can work even when its value is different.</p>
      <ol class="setup-steps">
        <li class="${domain.verifiedAt ? "done" : "current"}">
          <div class="step-heading">
            <strong>Prove that you own ${escapeHtml(domain.name)}</strong>
            ${
							domain.verifiedAt
								? `<span class="status status-good">Done ${escapeHtml(formatDate(domain.verifiedAt))}</span>`
								: `<button class="primary-button" type="button" data-verify-domain>Check DNS now</button>`
						}
          </div>
          ${
						domain.verifiedAt
							? ""
							: `
            <p>Publish this TXT record at your DNS provider, wait a few minutes, then choose Check DNS now.</p>
			${recordTable(ownership, "verification", domain.id)}`
					}
        </li>
        <li class="${domain.verifiedAt ? "current" : "later"}">
          <div class="step-heading"><strong>Send this domain's mail to RabbitMail</strong></div>
          ${
						domain.dns.nativeMailAvailable
							? `<p>Publish these records to receive and send mail for ${escapeHtml(domain.name)}. Before changing MX, make sure port 25 is reachable and reverse DNS of the server matches the mail hostname.</p>`
							: `<div class="warning-card"><strong>Wait before publishing these</strong><p>Incoming and outgoing SMTP are not both turned on for this server yet. Changing MX now would stop mail from arriving.</p></div>`
					}
		  ${recordTable(mail, "native-mail", domain.id)}
        </li>
        ${
					extras.length > 0
						? `
        <li class="${domain.verifiedAt ? "current" : "later"}">
          <div class="step-heading"><strong>Protect delivery and set up mail apps</strong></div>
          <p>These records make other servers deliver to ${escapeHtml(domain.name)} only over verified TLS, send reports about TLS problems, and let Thunderbird, Outlook and other mail apps find their settings from the email address alone. The CNAME names must reach this server through your HTTPS proxy with a valid certificate.</p>
		  ${recordTable(extras, "extras", domain.id)}
        </li>`
						: ""
				}
      </ol>
    </section>
  `;
}

const MODE_LABELS: Record<MtaStsMode, string> = {
	testing: "Testing",
	enforce: "Enforce",
	none: "Off",
};

const SETTING_LABELS: Record<MtaStsSetting, string> = {
	automatic: "Automatic",
	enforce: "Enforce",
	testing: "Testing",
	none: "Off",
};

function transportSecurity(domain: AdminDomain): string {
	const reports = domain.tlsReports;
	const mode = domain.dns.mtaStsMode;
	const setting: MtaStsSetting = domain.dns.mtaStsAutomatic ? "automatic" : mode;
	const total = reports ? reports.successful + reports.failed : 0;
	const rows = (reports?.reports ?? [])
		.map((report) => {
			const failures = report.failures
				.map(
					(failure) =>
						`${escapeHtml(failure.resultType || "failure")} from ${escapeHtml(failure.sendingMtaIp || "unknown")} to ${escapeHtml(failure.receivingMxHostname || "unknown")} (${formatCount(failure.failedSessions)})`,
				)
				.join("<br>");
			return `
          <tr>
            <td><strong>${escapeHtml(report.organization)}</strong><small>${escapeHtml(formatDate(report.endAt))}</small></td>
            <td class="numeric">${formatCount(report.successful)}</td>
            <td class="numeric">${report.failed > 0 ? `<span class="status status-warning">${formatCount(report.failed)}</span>` : "0"}</td>
            <td>${failures || "None"}</td>
          </tr>`;
		})
		.join("");

	return `
    <section class="card">
      <div class="card-heading">
        <h2>Transport security</h2>
        <span class="status ${mode === "enforce" ? "status-good" : "status-paused"}">MTA-STS ${escapeHtml(MODE_LABELS[mode])}${setting === "automatic" ? " (automatic)" : ""}</span>
      </div>
      <form id="mta-sts-form" class="inline-grid mode-form">
        <label>MTA-STS policy
          <select name="mode">
            ${(Object.keys(SETTING_LABELS) as MtaStsSetting[]).map((value) => `<option value="${value}" ${value === setting ? "selected" : ""}>${SETTING_LABELS[value]}</option>`).join("")}
          </select>
        </label>
        <button class="secondary-button" type="submit">Save</button>
      </form>
      <p class="muted">Enforce makes other servers deliver only over TLS with a valid certificate for the MX host, which stops anyone on the path from reading or redirecting mail. Testing only asks them to report TLS problems. Automatic enforces while every MX host offers a trusted certificate that stays valid for at least 14 more days, checked every few hours, and falls back to Testing otherwise. After any change, publish the new _mta-sts id from the DNS records above.</p>
      ${setting === "automatic" && domain.dns.mtaStsDetail ? `<p class="muted">${escapeHtml(mode === "enforce" ? domain.dns.mtaStsDetail : `Testing for now: ${domain.dns.mtaStsDetail}`)}.</p>` : ""}
      ${
				reports && reports.reports.length > 0
					? `
      <p>${formatCount(total)} connections reported in the last 30 days, ${formatCount(reports.failed)} of them failed.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Reporter</th><th class="numeric">Succeeded</th><th class="numeric">Failed</th><th>Failures</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`
					: emptyState("No TLS reports yet", "Large providers send a report about once a day after the _smtp._tls record is published.")
			}
    </section>
  `;
}

const DMARC_CHART: ChartSpec<DmarcDay> = {
	description: "Messages using this domain as sender, as reported by receiving servers",
	lines: [
		{ key: "passed", label: "Passed", color: "var(--series-1)" },
		{ key: "failed", label: "Failed", color: "var(--series-2)" },
	],
	extras: [],
};

function dmarcDays(days: DmarcDay[]): DmarcDay[] {
	const known = new Map(days.map((day) => [day.day, day]));
	const today = new Date();
	return Array.from({ length: 30 }, (_unused, index) => {
		const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 29 + index)).toISOString().slice(0, 10);
		return known.get(day) ?? { day, passed: 0, failed: 0 };
	});
}

function percent(part: number, total: number): string {
	return total > 0 ? `${Math.round((part / total) * 100)}%` : "0%";
}

function dmarcCard(domain: AdminDomain): string {
	const reports = domain.dmarcReports;

	if (!reports) {
		return "";
	}

	const policy = reports.policy;
	const rows = reports.sources
		.map(
			(source) => `
          <tr>
            <td><strong>${escapeHtml(source.sourceIp)}</strong><small>${escapeHtml(source.dkimDomains.length > 0 ? `Signed by ${source.dkimDomains.join(", ")}` : "No valid DKIM signature")}</small></td>
            <td>${escapeHtml(source.headerFrom || domain.name)}<small>${escapeHtml(source.reporters.join(", "))}</small></td>
            <td class="numeric">${formatCount(source.messages)}</td>
            <td class="numeric">${source.failed > 0 ? `<span class="status status-warning">${formatCount(source.failed)}</span>` : "0"}</td>
            <td class="numeric">${percent(source.dkimPassed, source.messages)}</td>
            <td class="numeric">${percent(source.spfPassed, source.messages)}</td>
          </tr>`,
		)
		.join("");

	return `
    <section class="card">
      <div class="card-heading">
        <h2>DMARC reports</h2>
        ${policy ? `<span class="status ${policy === "reject" ? "status-good" : policy === "quarantine" ? "status-paused" : "status-warning"}">Policy ${escapeHtml(policy)}</span>` : ""}
      </div>
      <p class="muted">Mail providers send a daily report about every message that used ${escapeHtml(domain.name)} as its sender, to ${escapeHtml(reports.address)}. Passed messages were signed with DKIM or sent from an address in SPF. Failed ones came from servers that are not yours, which receivers refuse under p=reject, or from a service you use that does not sign with the domain's DKIM key yet and whose mail is refused too until it does.</p>
      ${
				reports.reports > 0
					? `
      <p>${formatCount(reports.messages)} messages in ${formatCount(reports.reports)} reports over the last 30 days. ${formatCount(reports.failed)} failed.</p>
      <div class="activity-chart" data-dmarc-chart></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Sending server</th><th>Sender domain and reporters</th><th class="numeric">Messages</th><th class="numeric">Failed</th><th class="numeric">DKIM</th><th class="numeric">SPF</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`
					: emptyState(
							"No DMARC reports yet",
							`Add rua=mailto:${reports.address} to the DMARC record above. Large providers send the first report within a day.`,
						)
			}
    </section>
  `;
}

const DANE_STATUS: Record<AdminDomain["dane"][number]["status"], string> = {
	off: "Checks off",
	"no-certificate": "SMTP certificate unavailable",
	"resolver-required": "Set RABBITMAIL_DNSSEC_RESOLVER to check DNSSEC",
	"mx-insecure": "MX record is not DNSSEC authenticated",
	"mx-mismatch": "Published MX does not point to this host",
	"tlsa-missing": "TLSA record not found by RabbitMail's resolver",
	"tlsa-insecure": "TLSA answer was not DNSSEC authenticated",
	"tlsa-unusable": "TLSA record format is unsupported",
	"tlsa-mismatch": "Published TLSA does not match the SMTP certificate",
	ready: "DNSSEC and TLSA match",
	"dns-error": "DNS check failed",
};

const DANE_PHASE: Record<AdminDomain["dane"][number]["phase"], string> = {
	idle: "RabbitMail updates DNS automatically when it renews the SMTP certificate. No action is needed after a routine renewal.",
	publishing: "RabbitMail is publishing the next key in DNS. The current certificate stays active.",
	waiting: "RabbitMail is waiting for DNS caches before it switches certificates. Incoming mail keeps using the current key.",
	cleaning: "The new certificate is active. RabbitMail is removing the old DNS record.",
	error: "RabbitMail could not update or verify DNS. The current certificate stays active. Check the certificate page or edge logs.",
};

const DANE_STATUS_HELP: Partial<Record<AdminDomain["dane"][number]["status"], string>> = {
	"tlsa-missing":
		"RabbitMail's DNS resolver has no TLSA answer yet. A recently added record can remain hidden by a cached no-record answer. Wait for the cache to expire, then check again.",
	"tlsa-insecure":
		"RabbitMail's DNS resolver did not validate the TLSA answer. Check DNSSEC for the MX host and the server's RABBITMAIL_DNSSEC_RESOLVER setting.",
	"tlsa-unusable": "A TLSA record exists, but its format cannot protect SMTP delivery. Publish the 3 1 1 record shown below.",
	"dns-error": "RabbitMail's DNS resolver could not complete the DANE lookup. Check that the configured resolver is reachable and validating DNSSEC.",
};

function daneCard(domain: AdminDomain): string {
	if (domain.dane.length === 0) return "";
	return `<section class="card">
		<div class="card-heading dane-heading"><h2>DANE for incoming mail</h2><div class="button-row"><button class="secondary-button" type="button" data-open-dialog="dane-help-dialog">How it works</button><button class="secondary-button" type="button" data-check-dane>Check DNS now</button></div></div>
		<p class="muted">DANE protects incoming mail with a DNS record that matches the SMTP certificate. DNSSEC must be enabled for this domain and each MX host. RabbitMail uses the certificate served on SMTP port 25.</p>
		${domain.dane
			.map(
				(host) => `<div class="alternative">
			<div class="card-heading dane-heading"><h3>${escapeHtml(host.hostname)}</h3><span class="status ${host.automated && host.phase === "error" ? "status-warning" : host.status === "ready" ? "status-good" : host.status === "off" ? "status-paused" : "status-warning"}">${escapeHtml(host.automated && host.phase === "error" ? "Renewal needs attention" : DANE_STATUS[host.status])}</span></div>
			<label class="dane-toggle"><input type="checkbox" data-dane-host="${escapeHtml(host.hostname)}" ${host.enabled ? "checked" : ""} /> Check this MX host's DANE records</label>
			${DANE_STATUS_HELP[host.status] ? `<p class="muted">${escapeHtml(DANE_STATUS_HELP[host.status] ?? "")}</p>` : ""}
			<p class="muted">${host.automated ? escapeHtml(DANE_PHASE[host.phase]) : host.dnsConfigured ? "DNS access is configured, but RabbitMail's automatic certificate is off. Turn it on under Mail apps to automate TLSA updates." : "DNS updates are manual for this host. RabbitMail-issued edge certificates keep the same key on routine renewals, so their TLSA record stays the same. If you replace the key or use certificate files that rotate it, update DNS before switching. Cloudflare or RFC 2136 DNS updates can automate key rotation."}</p>
			${host.record ? recordTable([{ type: "TLSA", host: host.record.host, value: host.record.value, purpose: "DANE-EE: SMTP leaf public key, SHA-256", phase: "extras" }]) : `<p class="muted">Connect the edge or configure a TLS certificate for SMTP to generate this record.</p>`}
		</div>`,
			)
			.join("")}
		<p class="muted">The DNS record controls DANE delivery. Turning checks off here does not remove it. A stale TLSA record can delay incoming mail from DANE senders.</p>
	</section>
	<dialog id="dane-help-dialog" class="dialog">
		<h2>Automatic DANE updates</h2>
		<p>RabbitMail can update the DNS record when it renews its own SMTP certificate. Choose one DNS method for the server that receives mail at each MX host.</p>
		<ol>
			<li>Enable DNSSEC for your mail domain and MX host. Add the DS record at your registrar.</li>
			<li>For Cloudflare, create a token with DNS read and edit access for that zone. For RFC 2136, use a TSIG key that can update this host's TLSA record.</li>
			<li>Set the DNS method and credentials in the server or edge deployment settings. Use RabbitMail's automatic certificate.</li>
		</ol>
		<p>With automatic DNS updates, RabbitMail publishes the new key, waits for DNS caches, then switches certificates and removes the old record. Without them, RabbitMail Edge renews its own certificate with the same key, so the TLSA record stays the same. Plan a key change after a compromise or as part of routine maintenance. Certificates supplied through files need their own DNS update process.</p>
		<div class="dialog-actions"><button class="primary-button" type="button" data-close-dialog>Close</button></div>
	</dialog>`;
}

function alternativesCard(domain: AdminDomain): string {
	const items = domain.alternatives
		.map(
			(alternative) => `
        <div class="alternative">
          <div class="card-heading">
            <h3>${escapeHtml(alternative.name)}</h3>
            ${alternative.verifiedAt ? `<span class="status status-good">Receiving mail</span>` : `<span class="status status-warning">Waiting for DNS</span>`}
          </div>
          ${
						alternative.verifiedAt
							? `<p class="muted">Publish these records if you have not yet. Mail to any address at ${escapeHtml(alternative.name)} then arrives as if it were sent to ${escapeHtml(domain.name)}.</p>`
							: `<p class="muted">Publish the TXT record, wait a few minutes, then choose Check DNS now. Publish the other records after that.</p>`
					}
		  ${recordTable(alternative.records, `alternative:${alternative.name}`, domain.id)}
          <div class="button-row">
            ${alternative.verifiedAt ? "" : `<button class="primary-button" type="button" data-verify-alternative="${escapeHtml(alternative.name)}">Check DNS now</button>`}
            <button class="secondary-button" type="button" data-remove-alternative="${escapeHtml(alternative.name)}">Remove</button>
          </div>
        </div>`,
		)
		.join("");

	return `
    <section class="card">
      <h2>Alternative domains</h2>
      <p class="muted">An alternative domain receives mail for every address of ${escapeHtml(domain.name)}. With example.net as an alternative, mail to anna@example.net arrives in the mailbox anna@${escapeHtml(domain.name)}, and aliases and the catch-all apply too. Alternative domains only receive. Replies are sent from ${escapeHtml(domain.name)}.</p>
      ${items}
      <form id="alternative-form" class="inline-grid mode-form">
        <label>Domain name
          <input name="name" type="text" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="example.net" required />
        </label>
        <button class="secondary-button" type="submit">Add alternative domain</button>
      </form>
    </section>`;
}

export function domainPage(id: string): string {
	const domain = state.domains.find((candidate) => candidate.id === id);

	if (!domain) {
		return `${breadcrumb("#/domains", "Domains")}${emptyState("Domain not found", "It may have been deleted.")}`;
	}

	const members = state.mailboxes.filter((mailbox) => mailbox.domainId === domain.id);

	return `
    ${breadcrumb("#/domains", "Domains")}
    ${pageHeader(domain.name, `Added ${formatDate(domain.createdAt)}`, domainStatus(domain))}
    <div class="stat-grid">
      ${statTile("Mailboxes", formatCount(domain.usage.mailboxes), `of ${formatCount(domain.maxAccounts)}`)}
      ${statTile("Storage", formatBytes(domain.usage.storageUsedBytes), `of ${formatBytes(domain.storageLimitBytes)}`)}
      ${statTile("Received this month", formatCount(domain.usage.receivedThisMonth))}
      ${statTile("Sent this month", formatCount(domain.usage.sentThisMonth), `of ${formatCount(domain.monthlySendLimit)} allowed`)}
    </div>
    ${setupSteps(domain)}
    ${endpointsCard(domain)}
		${daneCard(domain)}
    ${domain.tlsReports ? transportSecurity(domain) : ""}
    ${dmarcCard(domain)}
    ${members.length > 0 ? `${periodFilter()}${chartCard("Activity")}` : ""}
    <section class="card flush">
      <div class="card-heading">
        <h2>Mailboxes</h2>
        <button class="primary-button" type="button" data-open-dialog="mailbox-dialog">Add mailbox</button>
      </div>
      ${members.length > 0 ? mailboxTable(members) : emptyState("No mailboxes yet", `Add the first mailbox for ${domain.name}.`)}
    </section>
    ${
			members.length > 0
				? `
    <section class="card">
      <h2>Catch-all</h2>
      <form id="catch-all-form" class="inline-grid mode-form">
        <label>Mail for unknown addresses
          <select name="accountId">
            <option value="">Reject it</option>
            ${members.map((mailbox) => `<option value="${escapeHtml(mailbox.id)}" ${mailbox.id === domain.catchAll ? "selected" : ""}>Deliver to ${escapeHtml(mailbox.email)}</option>`).join("")}
          </select>
        </label>
        <button class="secondary-button" type="submit">Save</button>
      </form>
      <p class="muted">A catch-all accepts mail for any address at ${escapeHtml(domain.name)} that is not a mailbox or an alias. It also attracts more spam, so prefer aliases when you know the addresses in advance.</p>
    </section>`
				: ""
		}
    ${alternativesCard(domain)}
    <div class="two-columns">
      <section class="card">
        <h2>Domain limits</h2>
        <form id="domain-limits-form" class="form-stack">
          ${domainFields(domain)}
          <button class="primary-button" type="submit">Save limits</button>
        </form>
      </section>
      <section class="card">
        <h2>Delete domain</h2>
        <p class="muted">A domain can be deleted once it has no mailboxes. Remove its DNS records afterwards.</p>
        <button class="danger-button" type="button" data-delete-domain ${members.length > 0 ? "disabled" : ""}>Delete ${escapeHtml(domain.name)}</button>
      </section>
    </div>
    ${mailboxDialog(domain.id)}
  `;
}

export function bindDomainPage(root: HTMLElement, id: string): void {
	bindCommon(root);
	bindMailboxDialog(root);
	const domain = state.domains.find((candidate) => candidate.id === id);

	if (!domain) {
		return;
	}

	bindActivity(root, { kind: "domain", id });
	const dmarcChart = root.querySelector<HTMLElement>("[data-dmarc-chart]");

	if (dmarcChart && domain?.dmarcReports) {
		renderChart(dmarcChart, DMARC_CHART, dmarcDays(domain.dmarcReports.days));
	}

	const checkDns = async (button: HTMLButtonElement, scope?: string, index?: number): Promise<void> => {
		button.disabled = true;
		button.textContent = "Checking...";
		try {
			const [checks] = await Promise.all([
				checkDomainDns(state.serverUrl, id, scope, index),
				scope === undefined && domain.verifiedAt ? checkDomainEndpoints(state.serverUrl, id).then(reload) : null,
			]);
			for (const check of checks) dnsChecks.set(dnsCheckKey(id, check.scope, check.index, check.expected), check);
			const matches = checks.filter((check) => check.check.status === "match").length;
			if (root.isConnected) rerender();
			if (scope === undefined)
				notify(matches === checks.length ? "success" : "error", `${matches} of ${checks.length} DNS records match. Review the results in each row.`);
		} catch (error) {
			if (root.isConnected) {
				button.disabled = false;
				button.textContent = scope === undefined ? "Check all records" : "Check";
			}
			notify("error", errorMessage(error));
		}
	};
	root.querySelector<HTMLButtonElement>("[data-check-endpoints]")?.addEventListener("click", (event) => {
		const button = event.currentTarget as HTMLButtonElement;
		button.disabled = true;
		button.textContent = "Checking...";
		void run(async () => {
			await checkDomainEndpoints(state.serverUrl, id);
		}).finally(() => {
			if (root.isConnected) {
				button.disabled = false;
				button.textContent = "Check now";
			}
		});
	});
	root.querySelector<HTMLButtonElement>("[data-check-all-dns]")?.addEventListener("click", (event) => {
		void checkDns(event.currentTarget as HTMLButtonElement);
	});
	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-check-dns-scope]")) {
		button.addEventListener("click", () => {
			void checkDns(button, button.dataset.checkDnsScope ?? "", Number(button.dataset.checkDnsIndex));
		});
	}
	if (domain.dane.some((host) => host.automated)) {
		const timer = setInterval(async () => {
			if (!root.isConnected) {
				clearInterval(timer);
				return;
			}
			if (document.hidden) return;
			try {
				const next = await daneHosts(state.serverUrl, id);
				if (JSON.stringify(next) !== JSON.stringify(domain.dane) && root.isConnected) {
					domain.dane = next;
					rerender();
				}
			} catch {
				return;
			}
		}, 30_000);
	}
	root.querySelector("[data-check-dane]")?.addEventListener("click", () => run(async () => "DANE records checked"));
	for (const input of root.querySelectorAll<HTMLInputElement>("[data-dane-host]")) {
		input.addEventListener("change", () =>
			run(async () => {
				await setDaneHost(state.serverUrl, id, input.dataset.daneHost ?? "", input.checked);
				return input.checked ? "DANE checks enabled" : "DANE checks disabled";
			}),
		);
	}
	root.querySelector("[data-verify-domain]")?.addEventListener("click", () =>
		run(async () => {
			await verifyDomain(state.serverUrl, id);
			return `${domain.name} is verified`;
		}),
	);
	onSubmit(root, "#domain-limits-form", async (data) => {
		await run(async () => {
			await updateDomain(
				state.serverUrl,
				id,
				Number(data.get("maxAccounts")),
				gibToBytes(String(data.get("storageGiB"))),
				Number(data.get("monthlySendLimit")),
			);
			return "Domain limits saved";
		});
	});
	onSubmit(root, "#catch-all-form", async (data) => {
		const accountId = String(data.get("accountId") ?? "") || null;
		await run(async () => {
			await setCatchAll(state.serverUrl, id, accountId);
			return accountId ? "Catch-all is on" : "Catch-all is off";
		});
	});
	onSubmit(root, "#alternative-form", async (data) => {
		const name = String(data.get("name") ?? "").trim();
		await run(async () => {
			await addAlternativeDomain(state.serverUrl, id, name);
			return `${name} was added. Publish its TXT record next`;
		});
	});

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-verify-alternative]")) {
		const name = button.dataset.verifyAlternative ?? "";
		button.addEventListener("click", () =>
			run(async () => {
				await verifyAlternativeDomain(state.serverUrl, id, name);
				return `${name} now receives mail for ${domain.name}`;
			}),
		);
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-remove-alternative]")) {
		const name = button.dataset.removeAlternative ?? "";
		button.addEventListener("click", () =>
			run(
				async () => {
					await removeAlternativeDomain(state.serverUrl, id, name);
					return `${name} was removed`;
				},
				{
					confirm: {
						title: `Stop receiving mail for ${name}?`,
						message: "Mail sent to addresses at this domain is refused.",
						confirm: "Stop receiving",
						danger: true,
					},
				},
			),
		);
	}

	onSubmit(root, "#mta-sts-form", async (data) => {
		const mode = String(data.get("mode")) as MtaStsSetting;
		await run(async () => {
			await setMtaStsMode(state.serverUrl, id, mode);
			return `MTA-STS is set to ${SETTING_LABELS[mode]}. Publish the new _mta-sts record if its id changed`;
		});
	});
	root.querySelector("[data-delete-domain]")?.addEventListener("click", () =>
		run(
			async () => {
				await deleteDomain(state.serverUrl, id);
				return `${domain.name} was deleted`;
			},
			{ confirm: { title: `Delete ${domain.name}?`, confirm: "Delete domain", danger: true }, navigate: "#/domains" },
		),
	);
}
