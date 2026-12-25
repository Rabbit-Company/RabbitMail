import { escapeHtml, formatBytes, formatCount } from "../format.ts";
import { state } from "../state.ts";
import { bindActivity, bindCommon, chartCard, pageHeader, periodFilter, statTile } from "../ui.ts";
import { endpointProblems } from "./domains.ts";

function checklist(): string {
	const hasDomain = state.domains.length > 0;
	const verified = state.domains.some((domain) => domain.verifiedAt);
	const hasMailbox = state.mailboxes.some((mailbox) => mailbox.domainId);
	const secured = Boolean(state.twoFactor?.enabled);

	if (verified && hasMailbox && secured) {
		return "";
	}

	const step = (done: boolean, title: string, detail: string, href: string, action: string) => `
    <li class="${done ? "done" : ""}">
      <span class="check" aria-hidden="true">${done ? "&#10003;" : ""}</span>
      <div><strong>${escapeHtml(title)}</strong><p>${escapeHtml(detail)}</p></div>
      ${done ? `<span class="status status-good">Done</span>` : `<a class="secondary-button" href="${href}">${escapeHtml(action)}</a>`}
    </li>`;

	return `
    <section class="card">
      <h2>Getting started</h2>
      <ol class="checklist">
        ${step(hasDomain, "Add a domain", "The domain you want to receive mail for.", "#/domains", "Add domain")}
        ${step(verified, "Publish its DNS records", "Open the domain to see the records and check them.", hasDomain ? `#/domains/${encodeURIComponent(state.domains[0]!.id)}` : "#/domains", "Open domain")}
        ${step(hasMailbox, "Add a mailbox", "Pick an address and a password, and it is ready to use.", "#/mailboxes", "Add mailbox")}
        ${step(secured, "Turn on two-factor sign-in", "Ask for a code from your phone when anyone signs in to this console.", "#/settings", "Open settings")}
      </ol>
    </section>
  `;
}

function unreachable(): string {
	const affected = state.domains.filter((domain) => domain.verifiedAt && endpointProblems(domain) > 0);

	if (affected.length === 0) {
		return "";
	}

	return `
    <section class="card flush">
      <div class="card-heading"><h2>Public addresses that need attention</h2><span class="status status-warning">${affected.length === 1 ? "1 domain" : `${formatCount(affected.length)} domains`}</span></div>
      <p class="muted card-intro">Other mail servers or mail apps cannot use some addresses of these domains, usually because the reverse proxy has no site for them. Open a domain to see what to fix.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Domain</th><th class="numeric">Addresses to fix</th></tr></thead>
          <tbody>${affected
						.map(
							(domain) => `
            <tr>
              <td><a class="row-link" href="#/domains/${encodeURIComponent(domain.id)}">${escapeHtml(domain.name)}</a></td>
              <td class="numeric">${formatCount(endpointProblems(domain))}</td>
            </tr>`,
						)
						.join("")}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function blocklisted(): string {
	const report = state.blocklists;

	if (!report || report.listed === 0) {
		return "";
	}

	const listed = report.targets.filter((target) => target.results.some((result) => result.state === "listed"));

	return `
    <section class="card flush">
      <div class="card-heading"><h2>On a blocklist</h2><span class="status status-critical">${report.listed === 1 ? "1 listing" : `${formatCount(report.listed)} listings`}</span></div>
      <p class="muted card-intro">Receiving servers may refuse or junk mail from these. Open Outgoing mail to see why and where to ask for removal.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Address or domain</th><th>Listed on</th></tr></thead>
          <tbody>${listed
						.map(
							(target) => `
            <tr>
              <td><a class="row-link" href="#/outgoing">${escapeHtml(target.value)}</a></td>
              <td>${escapeHtml(
								target.results
									.filter((result) => result.state === "listed")
									.map((result) => result.name)
									.join(", "),
							)}</td>
            </tr>`,
						)
						.join("")}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function busiest(): string {
	const list = [...state.mailboxes]
		.sort((left, right) => right.receivedThisMonth + right.sentThisMonth - (left.receivedThisMonth + left.sentThisMonth))
		.slice(0, 8)
		.filter((mailbox) => mailbox.receivedThisMonth + mailbox.sentThisMonth > 0);

	if (list.length === 0) {
		return "";
	}

	return `
    <section class="card flush">
      <div class="card-heading"><h2>Busiest mailboxes this month</h2><a class="text-button" href="#/mailboxes">All mailboxes</a></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Address</th><th class="numeric">Received</th><th class="numeric">Sent</th></tr></thead>
          <tbody>${list
						.map(
							(mailbox) => `
            <tr>
              <td><a class="row-link" href="#/mailboxes/${encodeURIComponent(mailbox.id)}">${escapeHtml(mailbox.email)}</a></td>
              <td class="numeric">${formatCount(mailbox.receivedThisMonth)}</td>
              <td class="numeric">${formatCount(mailbox.sentThisMonth)}</td>
            </tr>`,
						)
						.join("")}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

export function dashboardPage(): string {
	const overview = state.overview;

	if (!overview) {
		return "";
	}

	return `
    ${pageHeader("Dashboard", "Everything on this server at a glance")}
    ${checklist()}
    ${blocklisted()}
    ${unreachable()}
    <div class="stat-grid">
      ${statTile("Mailboxes", formatCount(overview.mailboxes))}
      ${statTile("Domains", formatCount(overview.domains), `${formatCount(overview.verifiedDomains)} verified`)}
      ${statTile("Storage used", formatBytes(overview.storageUsedBytes))}
      ${statTile("Received this month", formatCount(overview.receivedThisMonth))}
      ${statTile("Sent this month", formatCount(overview.sentThisMonth))}
      ${statTile("Waiting to be delivered", formatCount(overview.queuedDeliveries), "Outgoing messages in the queue", "#/outgoing")}
    </div>
    ${periodFilter()}
    ${chartCard("Mail on this server")}
    ${busiest()}
  `;
}

export function bindDashboardPage(root: HTMLElement): void {
	bindCommon(root);
	bindActivity(root, { kind: "server" });
}
