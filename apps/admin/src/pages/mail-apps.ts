import { mailApps, retryCertificate, updateServerSettings, type MailAppsView } from "../api.ts";
import { escapeHtml, formatCount, formatDate } from "../format.ts";
import { rerender, run, state } from "../state.ts";
import { bindCommon, onSubmit, pageHeader } from "../ui.ts";

const REFRESH_MS = 4000;

function working(view: MailAppsView): boolean {
	return view.certificate !== null && view.certificate.state !== "ready";
}

function certificateStatus(view: MailAppsView): string {
	const certificate = view.certificate;

	if (!certificate) {
		return view.ownCertificateExpiresAt
			? `<span class="status status-good">Your own certificate</span>`
			: `<span class="status status-critical">No certificate</span>`;
	}

	switch (certificate.state) {
		case "ready":
			return `<span class="status status-good">Ready</span>`;
		case "failed":
			if (/DANE|TLSA|Cloudflare|RFC 2136/u.test(certificate.error ?? "") && certificate.notAfter && Date.parse(certificate.notAfter) > Date.now()) {
				return `<span class="status status-warning">DNS needs attention</span>`;
			}
			return `<span class="status status-critical">Failed</span>`;
		default:
			return `<span class="status status-warning">Requesting</span>`;
	}
}

function certificateText(view: MailAppsView): string {
	const certificate = view.certificate;

	if (!certificate) {
		return view.ownCertificateExpiresAt
			? `RabbitMail uses the certificate from TLS_DIRECTORY, valid until ${escapeHtml(formatDate(view.ownCertificateExpiresAt))}. Whatever put it there has to renew it.`
			: "Mail apps cannot connect until there is a certificate. Turn on the automatic certificate on this page.";
	}

	if (certificate.state === "ready") {
		return `The certificate for <code>${escapeHtml(certificate.hostname)}</code> is valid until ${escapeHtml(formatDate(certificate.notAfter ?? ""))}. RabbitMail renews it well before then, when Let's Encrypt suggests.`;
	}

	if (certificate.state === "failed") {
		if (/DANE|TLSA|Cloudflare|RFC 2136/u.test(certificate.error ?? "")) {
			return `RabbitMail could not update or verify the DANE DNS record for <code>${escapeHtml(certificate.hostname)}</code>. ${certificate.notAfter ? `The current certificate expires on ${escapeHtml(formatDate(certificate.notAfter))}.` : "No certificate is active yet."} RabbitMail will retry. ${certificate.nextAttemptAt ? `The next attempt is at ${escapeHtml(new Date(certificate.nextAttemptAt).toLocaleTimeString([], { timeStyle: "short" }))}.` : ""}`;
		}
		return `The last request for <code>${escapeHtml(certificate.hostname)}</code> failed. Check the DNS records and that port 80 is reachable. ${certificate.nextAttemptAt ? `The next attempt is at ${escapeHtml(new Date(certificate.nextAttemptAt).toLocaleTimeString([], { timeStyle: "short" }))}.` : ""}`;
	}

	return `Let's Encrypt is checking <code>${escapeHtml(certificate.hostname)}</code>. This usually takes less than a minute.`;
}

function dnsCard(view: MailAppsView, relay: boolean): string {
	const host = escapeHtml(view.host);

	if (!relay) {
		return `
    <section class="card">
      <h2>DNS and ports</h2>
      <p class="muted">Point <code>${host}</code> to this server and open ports 993, 465 and 587. The automatic certificate also needs port 80 of that name to reach RabbitMail. A reverse proxy that gets its own certificates, such as BurrowGate, answers these checks itself, so let mail apps connect through an edge server instead.</p>
    </section>`;
	}

	const hosts = state.edges.map((edge) => `<code>${escapeHtml(edge.hostname)}</code>`);
	const records =
		hosts.length === 1
			? `Add a CNAME record for <code>${host}</code> that points to ${hosts[0]}.`
			: `Add an A and an AAAA record for <code>${host}</code> with the addresses of every edge server: ${hosts.join(", ")}.`;
	return `
    <section class="card">
      <h2>DNS and ports</h2>
	  ${view.host === view.defaultHost ? `<div class="warning-card"><strong>Check this host name before changing DNS</strong><p>If <code>${host}</code> also serves your website or admin console, enter a separate mail app name above before pointing it to an edge. Replacing its current DNS record could move web traffic away from your server.</p></div>` : ""}
      <p class="muted">${records} If you use Cloudflare, set these records to DNS only, because its proxy does not carry mail apps.</p>
      <p class="muted">Open ports 993, 465, 587 and 80 on each edge server. Your own network needs no open ports for this.</p>
    </section>`;
}

export function mailAppsPage(): string {
	const view = state.mailApps;
	const settings = state.settings;

	if (!view || !settings) {
		return "";
	}

	const relay = settings.mailAppsThroughEdges ?? false;
	const relaying = state.edges.filter((edge) => edge.status.state === "online" && edge.status.relaysMailApps);
	const connections = relaying.reduce((total, edge) => total + edge.status.mailAppConnections, 0);
	const relayHint =
		state.edges.length === 0
			? "Add an edge server first. Then people can use mail apps from anywhere while the address of this server stays hidden."
			: relay
				? relaying.length > 0
					? `${formatCount(relaying.length)} edge ${relaying.length === 1 ? "server passes" : "servers pass"} mail apps on, with ${formatCount(connections)} open ${connections === 1 ? "connection" : "connections"} now.`
					: "No edge server that passes mail apps on is online."
				: "Mail apps connect to the edge servers, which pass the encrypted connection on. The edge servers cannot read it, and the address of this server stays hidden.";

	return `
    ${pageHeader("Mail apps", "Thunderbird, Outlook, Apple Mail and phones")}
    <div class="two-columns">
      <section class="card">
        <h2>Connection</h2>
        <form id="mail-apps-form" class="form-stack">
          <label>Host name that mail apps use
            <input name="mailAppHost" type="text" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="${escapeHtml(view.defaultHost)}" value="${escapeHtml(settings.mailAppHost ?? "")}" />
          </label>
          <p class="hint">Leave it empty to use ${escapeHtml(view.defaultHost)}. Use a separate name, such as imap.example.com, when the website is behind Cloudflare.</p>
          <label class="checkbox-field">
            <input name="mailAppsThroughEdges" type="checkbox" ${relay ? "checked" : ""} ${state.edges.length > 0 || relay ? "" : "disabled"} />
            <span>Let mail apps connect through the edge servers</span>
          </label>
          <p class="hint">${relayHint}</p>
          <label class="checkbox-field">
            <input name="automaticCertificate" type="checkbox" ${settings.automaticCertificate ? "checked" : ""} />
            <span>Get and renew the certificate automatically</span>
          </label>
          <p class="hint">RabbitMail requests a free certificate from Let's Encrypt and renews it on its own. Turning this on accepts the Let's Encrypt terms of service.</p>
          <label>Email for certificate problems (optional)
            <input name="certificateEmail" type="email" autocomplete="off" value="${escapeHtml(settings.certificateEmail ?? "")}" />
          </label>
          <button class="primary-button" type="submit">Save</button>
        </form>
      </section>
      <div class="card-stack">
        <section class="card">
          <h2>Certificate ${certificateStatus(view)}</h2>
          <p class="muted">${certificateText(view)}</p>
          ${view.certificate?.state === "failed" ? `<p class="hint">Reported problem: ${escapeHtml(view.certificate.error ?? "Unknown error")}</p><button class="secondary-button" type="button" data-retry-certificate>Try again now</button>` : ""}
        </section>
        ${dnsCard(view, relay)}
        <section class="card">
          <h2>For your users</h2>
          <p class="muted">Each person creates an app password in the web client under Account and domain settings. Mail apps work with standard mailboxes only, because the server has to read the mail to hand it to the app.</p>
        </section>
      </div>
    </div>
  `;
}

function keepFresh(root: HTMLElement): void {
	const timer = setInterval(async () => {
		if (!root.isConnected || !state.mailApps || !working(state.mailApps)) {
			clearInterval(timer);
			return;
		}

		if (document.hidden || root.querySelector("form")?.contains(document.activeElement)) {
			return;
		}

		try {
			const next = await mailApps(state.serverUrl);
			const changed = JSON.stringify(next) !== JSON.stringify(state.mailApps);
			state.mailApps = next;

			if (changed && root.isConnected) {
				rerender();
			}
		} catch {
			return;
		}
	}, REFRESH_MS);
}

export function bindMailAppsPage(root: HTMLElement): void {
	bindCommon(root);
	keepFresh(root);

	root.querySelector("[data-retry-certificate]")?.addEventListener("click", () =>
		run(async () => {
			await retryCertificate(state.serverUrl);
			return "Requesting the certificate again";
		}),
	);

	onSubmit(root, "#mail-apps-form", (data) =>
		run(async () => {
			const settings = state.settings;

			if (!settings) {
				return;
			}

			const relay = data.get("mailAppsThroughEdges") === "on";
			await updateServerSettings(state.serverUrl, {
				...settings,
				mailAppHost: String(data.get("mailAppHost") ?? "")
					.trim()
					.toLowerCase(),
				mailAppsThroughEdges: relay,
				automaticCertificate: data.get("automaticCertificate") === "on",
				certificateEmail: String(data.get("certificateEmail") ?? "").trim(),
			});
			return "Mail app settings saved";
		}),
	);
}
