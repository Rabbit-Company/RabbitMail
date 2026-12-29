import { toSVG } from "@rabbit-company/qrcode";
import { isSupported as passkeysSupported, register as createPasskey } from "@rabbit-company/webauthn/browser";
import {
	addAdminPasskey,
	adminPasskeyOptions,
	beginTwoFactor,
	confirmTwoFactor,
	createAdminToken,
	createMetricsToken,
	createServerWebhook,
	createSsoProvider,
	linkAdminSso,
	removeSsoProvider,
	retryWebCertificates,
	unlinkAdminSso,
	updateSsoProvider,
	type SsoAudience,
	type SsoProvider,
	type SsoProviderInput,
	removeServerWebhook,
	testServerWebhook,
	revokeAdminToken,
	removeAdminPasskey,
	disableTwoFactor,
	regenerateRecoveryCodes,
	testRelay,
	updateCredentials,
	updateMetricsSettings,
	updateRelaySettings,
	updateServerSettings,
	webCertificates,
	type MetricGroup,
	type MetricsView,
	type RelayInput,
	type WebCertificate,
	type WebCertificatesView,
} from "../api.ts";
import { bytesToGib, escapeHtml, formatCount, formatDate, gibToBytes } from "../format.ts";
import { errorMessage, notify, reload, rerender, run, state } from "../state.ts";
import { bindCommon, onSubmit, pageHeader } from "../ui.ts";
import { setThemePreference, themePreference, type ThemePreference } from "../theme.ts";
import { ssoReturnUrl } from "../sso.ts";

export function settingsPage(): string {
	const settings = state.settings;

	if (!settings || !state.session) {
		return "";
	}

	return `
    ${pageHeader("Settings", "Defaults for every mailbox without its own limits, and your sign-in")}
    ${twoFactorInProgress() ? twoFactorCard() : ""}
    <div class="two-columns">
      <section class="card">
        <h2>Mailbox defaults</h2>
        <form id="policy-form" class="form-stack">
          <label>Storage per mailbox outside a domain, in GiB
            <input name="storageGiB" type="number" min="0.001" step="0.001" required value="${bytesToGib(settings.defaultStorageLimitBytes)}" />
          </label>
          <label>Sent messages per month for a mailbox outside a domain
            <input name="freeMonthlySendLimit" type="number" min="0" step="1" required value="${settings.freeMonthlySendLimit}" />
          </label>
          <label>Sent messages per hour for every mailbox
            <input name="hourlySendLimit" type="number" min="0" step="1" required value="${settings.hourlySendLimit ?? 100}" />
          </label>
          <label>Scheduled messages each mailbox can keep waiting
            <input name="scheduledMessageLimit" type="number" min="0" max="10000" step="1" required value="${settings.scheduledMessageLimit ?? 50}" />
          </label>
          <label>Largest message in MiB
            <input name="maxMessageMiB" type="number" min="1" max="150" step="1" required value="${Math.round((settings.maxMessageBytes ?? 33_554_432) / 1024 / 1024)}" />
          </label>
          <label>Days of mail that mail apps can search by text
            <input name="imapSearchDays" type="number" min="0" max="36500" step="1" required value="${settings.imapSearchDays ?? 365}" />
          </label>
          <label class="checkbox-field">
            <input name="registrationRequiresInvite" type="checkbox" ${settings.registrationRequiresInvite ? "checked" : ""} />
            <span>Only people you add or invite can create an account</span>
          </label>
          <p class="hint">Mailboxes in a domain share the domain's storage and monthly allowance. Zero turns the hourly limit, scheduled sending or the search window off. Changes apply within a few seconds.</p>
          <button class="primary-button" type="submit">Save defaults</button>
        </form>
      </section>
      <section class="card">
        <h2>Administrator sign-in</h2>
        <form id="credentials-form" class="form-stack">
          <label>Email
            <input name="email" type="email" autocomplete="username" required value="${escapeHtml(state.session.email)}" />
          </label>
          <label>Current password
            <input name="currentPassword" type="password" autocomplete="current-password" required />
          </label>
          <label>New password
            <input name="newPassword" type="password" autocomplete="new-password" minlength="12" required />
          </label>
          <label>New password again
            <input name="confirmNewPassword" type="password" autocomplete="new-password" minlength="12" required />
          </label>
          <p class="hint">Saving signs every administrator session out, including this one.</p>
          <button class="primary-button" type="submit">Change sign-in</button>
        </form>
      </section>
    </div>
    ${relayCard()}
    ${outboundTlsCard()}
    <section class="card" data-web-certificates hidden></section>
    ${metricsCard()}
    ${privacyCard()}
    ${twoFactorInProgress() ? "" : twoFactorCard()}
    ${twoFactorInProgress() ? "" : passkeyCard()}
    ${twoFactorInProgress() ? "" : adminSsoCard()}
    ${ssoProvidersCard()}
    ${twoFactorInProgress() ? "" : apiTokenCard()}
    ${serverWebhookCard()}
    ${appearanceCard()}
  `;
}

function relayCard(): string {
	const view = state.relay;

	if (!view) {
		return "";
	}

	const relay = view.relay;
	const security = (value: string, label: string) => `<option value="${value}" ${relay.security === value ? "selected" : ""}>${label}</option>`;
	return `
    <section class="card">
      <h2>Outgoing mail relay <span class="status ${relay.enabled ? "status-good" : "status-warning"}">${relay.enabled ? "On" : "Off"}</span></h2>
      <p class="muted">Send mail through an SMTP relay, such as a sending service or a smarthost, instead of delivering it from this server. Useful when your provider blocks port 25 or mail from this address lands in spam.</p>
      <form id="relay-form" class="form-stack">
        <label class="checkbox-field">
          <input name="enabled" type="checkbox" ${relay.enabled ? "checked" : ""} ${view.outboundAvailable ? "" : "disabled"} />
          <span>Send outgoing mail through this relay</span>
        </label>
        <label>Host
          <input name="host" type="text" inputmode="url" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="smtp.example.com" value="${escapeHtml(relay.host)}" />
        </label>
        <label>Port
          <input name="port" type="number" min="1" max="65535" step="1" required value="${relay.port}" />
        </label>
        <label>Encryption
          <select name="security">${security("tls", "TLS from the start, usually port 465")}${security("starttls", "STARTTLS, usually port 587")}</select>
        </label>
        <label>User name
          <input name="username" type="text" autocomplete="off" spellcheck="false" autocapitalize="off" value="${escapeHtml(relay.username)}" />
        </label>
        <label>Password or API key
          <input name="password" type="password" autocomplete="new-password" spellcheck="false" ${relay.hasPassword ? `placeholder="Saved, leave empty to keep it"` : ""} />
        </label>
        <label class="checkbox-field">
          <input name="relayForwarded" type="checkbox" ${relay.relayForwarded ? "checked" : ""} />
          <span>Also send forwarded mail and returned bounces through the relay</span>
        </label>
        <p class="hint">Leave this off for services that only send from domains you verified with them. Forwarded mail keeps its original sender, so they refuse it. It then goes out directly or through the edge servers.</p>
        <p class="hint">${
					view.outboundAvailable
						? "Add every domain you send from to the provider first and publish the DNS records it shows, or it refuses the mail. The provider can read every message it sends for you. Mail between mailboxes on this server never goes through it."
						: "Outgoing mail is turned off on this server."
				}</p>
        <div class="button-row">
          <button class="secondary-button" type="button" data-test-relay>Test connection</button>
          <button class="primary-button" type="submit">Save relay</button>
        </div>
      </form>
    </section>`;
}

const METRIC_GROUP_TEXT: Record<MetricGroup, [string, string]> = {
	received: ["Received mail", "Messages by result, edge and TLS, spam ratings, refused recipients and throttling"],
	sent: ["Sent mail", "Queued messages, recipients and bytes, deliveries, bounces, submissions, forwards and auto-replies"],
	signins: ["Mail app sign-ins", "Failed IMAP and SMTP sign-ins"],
	queue: ["Outgoing queue", "Waiting and retrying deliveries and the age of the oldest one. One database query per scrape"],
	edges: ["Edge servers", "Connection, round trip time, mail app connections and the last SMTP connection of each edge"],
	health: ["Blocklists and certificate", "Listings on each blocklist and when the certificate for mail apps expires"],
	process: ["Server process", "Memory and processor time"],
	storage: ["Mailboxes and storage", "Mailboxes, domains and the size of stored mail. Read at most every 5 minutes, slow with a lot of mail"],
};

function metricsEndpoint(): string {
	return `${state.serverUrl.replace(/\/+$/u, "")}/metrics`;
}

function outboundTlsCard(): string {
	if (!state.settings) {
		return "";
	}

	const required = state.settings.requireOutboundTls ?? false;
	return `
    <section class="card">
      <h2>Outgoing mail encryption <span class="status ${required ? "status-good" : "status-warning"}">${required ? "TLS only" : "When offered"}</span></h2>
      <p class="muted">RabbitMail encrypts the connection to another mail server whenever that server offers TLS, and follows the DANE and MTA-STS rules a domain publishes. Turn this on to never send mail without TLS.</p>
      <form id="outbound-tls-form" class="form-stack">
        <label class="checkbox-field">
          <input name="requireOutboundTls" type="checkbox" ${required ? "checked" : ""} />
          <span>Send mail to other servers only over TLS</span>
        </label>
        <p class="hint">Mail for a server that offers no TLS then returns to its sender instead of going out unencrypted. Edge servers that send mail have to run this RabbitMail version or a newer one. A relay always uses TLS.</p>
        <button class="secondary-button" type="submit">Save</button>
      </form>
    </section>`;
}

const WEB_CERTIFICATE_PAGE = 10;
const WEB_CERTIFICATE_REFRESH_MS = 4000;
const WEB_CERTIFICATE_ORDER: Record<WebCertificate["state"], number> = { failed: 0, waiting: 1, working: 2, ready: 3 };

function webCertificateState(certificate: WebCertificate): string {
	switch (certificate.state) {
		case "ready":
			return `<span class="status status-good">Valid</span>`;
		case "failed":
			return `<span class="status status-critical">Failed</span>`;
		case "waiting":
			return `<span class="status status-warning">No DNS record</span>`;
		default:
			return `<span class="status status-warning">Requesting</span>`;
	}
}

function webCertificateDetail(certificate: WebCertificate): string {
	switch (certificate.state) {
		case "ready":
			return `Valid until ${escapeHtml(formatDate(certificate.notAfter ?? ""))}`;
		case "failed":
			return `${escapeHtml(certificate.error ?? "Unknown error")}${certificate.nextAttemptAt ? `. Next attempt at ${escapeHtml(new Date(certificate.nextAttemptAt).toLocaleTimeString())}` : ""}`;
		case "waiting":
			return "Add the DNS record for this name from the domain page. RabbitMail asks for the certificate once the name points here";
		default:
			return "Let's Encrypt is checking the name. This usually takes less than a minute";
	}
}

function webCertificatesCard(view: WebCertificatesView, page: number): string {
	const certificates = [...view.certificates].sort((left, right) => WEB_CERTIFICATE_ORDER[left.state] - WEB_CERTIFICATE_ORDER[right.state]);
	const failed = certificates.filter((certificate) => certificate.state === "failed").length;
	const pending = certificates.filter((certificate) => certificate.state === "waiting" || certificate.state === "working").length;
	const pages = Math.max(1, Math.ceil(certificates.length / WEB_CERTIFICATE_PAGE));
	const current = Math.min(page, pages - 1);
	const first = current * WEB_CERTIFICATE_PAGE;
	const shown = certificates.slice(first, first + WEB_CERTIFICATE_PAGE);
	const status =
		failed > 0
			? `<span class="status status-critical">${formatCount(failed)} failed</span>`
			: pending > 0
				? `<span class="status status-warning">${formatCount(pending)} pending</span>`
				: `<span class="status status-good">All valid</span>`;
	const rows = shown
		.map(
			(certificate) =>
				`<tr><td><code>${escapeHtml(certificate.hostname)}</code><small>${webCertificateDetail(certificate)}</small></td><td>${webCertificateState(certificate)}</td></tr>`,
		)
		.join("");

	return `
      <h2>HTTPS for the web interface ${status}</h2>
      <p class="muted">RabbitMail answers HTTPS itself. It gets a certificate from Let's Encrypt for its own name and for the mta-sts, autoconfig and openpgpkey names of every verified domain, and renews each one before it expires.</p>
      <div class="table-wrap"><table class="web-certificates"><thead><tr><th>Name</th><th>Certificate</th></tr></thead><tbody>${rows}</tbody></table></div>
      ${
				pages > 1 || failed + pending > 0
					? `<nav class="card-pages" aria-label="Pages of web certificates">
        <span class="muted">${formatCount(first + 1)} to ${formatCount(first + shown.length)} of ${formatCount(certificates.length)}</span>
        <div>
          ${failed + pending > 0 ? `<button class="secondary-button" type="button" data-retry-web-certificates>Try again now</button>` : ""}
          ${
						pages > 1
							? `<button class="secondary-button" type="button" data-web-certificate-page="${current - 1}" ${current === 0 ? "disabled" : ""}>Previous</button>
          <button class="secondary-button" type="button" data-web-certificate-page="${current + 1}" ${current >= pages - 1 ? "disabled" : ""}>Next</button>`
							: ""
					}
        </div>
      </nav>`
					: ""
			}`;
}

async function showWebCertificates(root: HTMLElement): Promise<void> {
	const card = root.querySelector<HTMLElement>("[data-web-certificates]");
	let view = card ? await webCertificates(state.serverUrl).catch(() => null) : null;
	let page = 0;

	if (!card || !view?.enabled) {
		return;
	}

	const draw = (): void => {
		if (!view) {
			return;
		}

		card.innerHTML = webCertificatesCard(view, page);
		card.hidden = false;

		for (const button of card.querySelectorAll<HTMLButtonElement>("[data-web-certificate-page]")) {
			button.addEventListener("click", () => {
				page = Number(button.dataset.webCertificatePage);
				draw();
			});
		}

		card.querySelector("[data-retry-web-certificates]")?.addEventListener("click", () =>
			run(async () => {
				view = await retryWebCertificates(state.serverUrl);
				draw();
				return "Trying the certificates again";
			}),
		);
	};

	draw();
	const timer = setInterval(async () => {
		if (!card.isConnected) {
			clearInterval(timer);
			return;
		}

		if (document.hidden || !view?.certificates.some((certificate) => certificate.state === "working")) {
			return;
		}

		const next = await webCertificates(state.serverUrl).catch(() => null);

		if (next && card.isConnected && JSON.stringify(next) !== JSON.stringify(view)) {
			view = next;
			draw();
		}
	}, WEB_CERTIFICATE_REFRESH_MS);
}

function metricsCard(): string {
	const view = state.metrics;

	if (!view) {
		return "";
	}

	const settings = view.metrics;
	const endpoint = new URL(metricsEndpoint());
	const tokenStatus = settings.hasToken && settings.tokenCreatedAt ? `Token created ${escapeHtml(formatDate(settings.tokenCreatedAt))}.` : "No token yet.";
	const example = [
		"scrape_configs:",
		"  - job_name: rabbitmail",
		"    scrape_interval: 30s",
		`    scheme: ${endpoint.protocol.replace(":", "")}`,
		...(settings.requireToken ? ["    authorization:", "      credentials_file: /etc/prometheus/rabbitmail-token"] : []),
		"    static_configs:",
		`      - targets: ["${endpoint.host}"]`,
	].join("\n");
	return `
    <section class="card">
      <h2>Metrics <span class="status ${settings.enabled ? "status-good" : "status-warning"}">${settings.enabled ? "On" : "Off"}</span></h2>
      <p class="muted">Serve OpenMetrics for Prometheus, Grafana Alloy, VictoriaMetrics and other collectors at <code>${escapeHtml(endpoint.href)}</code>. Each address can read it 60 times a minute, and the result is reused for 5 seconds.</p>
      <form id="metrics-form" class="form-stack">
        <label class="checkbox-field">
          <input name="enabled" type="checkbox" ${settings.enabled ? "checked" : ""} />
          <span>Serve metrics</span>
        </label>
        <label class="checkbox-field">
          <input name="requireToken" type="checkbox" ${settings.requireToken ? "checked" : ""} />
          <span>Require a bearer token</span>
        </label>
        ${
					settings.requireToken
						? `<p class="hint">${tokenStatus} Collectors send it in the <code>Authorization: Bearer</code> header.</p>`
						: `<p class="hint">Without a token anyone who can reach this server can read the metrics, including names of edge servers and how much mail it handles. Turn it off only when a firewall or proxy keeps <code>/metrics</code> private.</p>`
				}
        <fieldset class="metric-groups">
          <legend>What to collect</legend>
          ${view.groups
						.map(
							(group) => `
          <label class="checkbox-field">
            <input name="groups" type="checkbox" value="${group}" ${settings.groups.includes(group) ? "checked" : ""} />
            <span>${escapeHtml(METRIC_GROUP_TEXT[group][0])}<small>${escapeHtml(METRIC_GROUP_TEXT[group][1])}</small></span>
          </label>`,
						)
						.join("")}
        </fieldset>
        <p class="hint">Groups that are off cost nothing. Mail is counted from the moment metrics are on and counters start again from zero when the server restarts.</p>
        <details>
          <summary>Prometheus example</summary>
          <pre class="config-example"><code>${escapeHtml(example)}</code></pre>
        </details>
        <div class="button-row">
          ${settings.requireToken ? `<button class="secondary-button" type="button" data-metrics-token>${settings.hasToken ? "Replace token" : "Create token"}</button>` : ""}
          <button class="primary-button" type="submit">Save metrics</button>
        </div>
      </form>
    </section>`;
}

function showMetricsToken(view: MetricsView): void {
	if (view.token) {
		state.secret = {
			title: "Metrics token",
			detail: "Copy it now. It is shown only once. Collectors send it as a bearer token.",
			value: view.token,
		};
	}
}

function relayInput(data: FormData): RelayInput {
	return {
		enabled: data.get("enabled") === "on",
		host: String(data.get("host") ?? ""),
		port: Number(data.get("port")),
		security: data.get("security") === "starttls" ? "starttls" : "tls",
		username: String(data.get("username") ?? ""),
		password: String(data.get("password") ?? ""),
		relayForwarded: data.get("relayForwarded") === "on",
	};
}

function checkItem(done: boolean, title: string, text: string): string {
	return `<li><span class="status ${done ? "status-good" : "status-warning"}">${done ? "Done" : "Open"}</span><div><strong>${title}</strong><p class="muted">${text}</p></div></li>`;
}

function privacyCard(): string {
	const settings = state.settings;
	const icons = settings?.senderIcons ?? true;
	const hasEdges = state.edges.length > 0;
	return `
    <section class="card">
      <h2>Hide the address of this server</h2>
      <p class="muted">Useful when RabbitMail runs at home behind edge servers and Cloudflare. Nothing here is required when the server has a public address.</p>
      <ul class="check-list">
        ${checkItem(hasEdges, "Receive mail through edge servers", `Other mail servers then only see the edge servers. <a href="#/edges">Edge servers</a>`)}
        ${checkItem((hasEdges && state.edgeSettings.sendThroughEdges) || (state.relay?.relay.enabled ?? false), "Send mail through edge servers or a relay", `Otherwise this server connects to the recipients itself. <a href="#/edges">Edge settings</a> or the outgoing mail relay above.`)}
        ${checkItem(settings?.mailAppsThroughEdges ?? false, "Let mail apps connect through edge servers", `Needed only when people use mail apps outside your network. <a href="#/mail-apps">Mail apps</a>`)}
        ${checkItem(!icons, "Do not load sender logos", "Logos come from the website of each sender, who then sees the address of this server. Turn them off below.")}
      </ul>
      <form id="privacy-form" class="form-stack">
        <label class="checkbox-field">
          <input name="senderIcons" type="checkbox" ${icons ? "checked" : ""} />
          <span>Show sender logos and Gravatar pictures</span>
        </label>
        <p class="hint">DNS lookups still go out from this server. Set UNBOUND_FORWARD_ADDR in the .env file to send them to a resolver you choose. Connected calendars and mail imports also connect from here to the provider a person enters.</p>
        <button class="secondary-button" type="submit">Save</button>
      </form>
    </section>`;
}

function appearanceCard(): string {
	const current = themePreference();
	const choices: Array<[ThemePreference, string]> = [
		["system", "System"],
		["light", "Light"],
		["dark", "Dark"],
	];
	return `
    <section class="card appearance-card">
      <h2>Appearance</h2>
      <p class="muted">System follows the light or dark setting of this device.</p>
      <div class="theme-switch" role="radiogroup" aria-label="Theme">${choices
				.map(([value, label]) => `<button type="button" role="radio" aria-checked="${current === value}" data-theme-choice="${value}">${label}</button>`)
				.join("")}</div>
    </section>`;
}

const codeField = `
  <label>Code from your authenticator app or a recovery code
    <input name="code" type="text" autocomplete="one-time-code" spellcheck="false" autocapitalize="off" required />
  </label>`;

const passwordField = `
  <label>Your password
    <input name="password" type="password" autocomplete="current-password" required />
  </label>`;

function passkeyCard(): string {
	const passkeys = state.passkeys;
	const rows = passkeys
		.map(
			(passkey) => `
          <tr>
            <td><strong>${escapeHtml(passkey.label)}</strong><br /><span class="muted">${escapeHtml(passkey.rpId)}</span></td>
            <td>${escapeHtml(formatDate(passkey.createdAt))}</td>
            <td>${passkey.lastUsedAt ? escapeHtml(formatDate(passkey.lastUsedAt)) : "Not yet"}</td>
            <td class="row-actions"><button class="text-button" type="button" data-remove-passkey="${escapeHtml(passkey.id)}" data-passkey-label="${escapeHtml(passkey.label)}">Remove</button></td>
          </tr>`,
		)
		.join("");
	return `
    <section class="card">
      <h2>Passkeys <span class="status ${passkeys.length > 0 ? "status-good" : "status-warning"}">${passkeys.length > 0 ? formatCount(passkeys.length) : "None"}</span></h2>
      <p class="muted">Sign in to this console with your fingerprint, face, PIN or a security key instead of the password. A passkey cannot be phished and counts as two factors, so it skips the code from your authenticator app. It works only at the address it was added on.</p>
      ${
				rows
					? `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Added</th><th>Last used</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
					: ""
			}
      ${
				passkeysSupported() && window.isSecureContext
					? `<details class="manage-section" ${passkeys.length === 0 ? "open" : ""}>
        <summary>Add a passkey</summary>
        <form id="passkey-form" class="form-stack narrow-form">
          <label>Name of this passkey
            <input name="label" type="text" maxlength="64" placeholder="Work laptop" required />
          </label>
          ${passwordField}
          ${state.twoFactor?.enabled ? codeField : ""}
          <button class="primary-button" type="submit">Add passkey</button>
        </form>
      </details>`
					: `<p class="hint">This browser cannot use passkeys here. Open the console at an https address in a browser that supports them.</p>`
			}
    </section>`;
}

const AUDIENCES: Array<[SsoAudience, string]> = [
	["mailboxes", "Mailboxes"],
	["administrators", "This console"],
	["both", "Mailboxes and this console"],
];

function providerFields(provider?: SsoProvider): string {
	const audience = provider?.audience ?? "mailboxes";
	return `
          <label>Name on the sign-in button
            <input name="name" type="text" maxlength="64" placeholder="Company account" required value="${escapeHtml(provider?.name ?? "")}" />
          </label>
          <label>Issuer
            <input name="issuer" type="url" maxlength="2048" placeholder="https://id.example.com/realms/main" required spellcheck="false" autocapitalize="off" value="${escapeHtml(provider?.issuer ?? "")}" />
          </label>
          <label>Client ID
            <input name="clientId" type="text" maxlength="512" required autocomplete="off" spellcheck="false" autocapitalize="off" value="${escapeHtml(provider?.clientId ?? "")}" />
          </label>
          <label>Client secret
            <input name="clientSecret" type="password" maxlength="4096" autocomplete="new-password" placeholder="${provider?.hasClientSecret ? "Leave empty to keep the saved secret" : "Leave empty for a public client"}" />
          </label>
          ${provider?.hasClientSecret ? `<label class="checkbox-field"><input name="removeSecret" type="checkbox" /><span>Remove the saved secret</span></label>` : ""}
          <label>Used for
            <select name="audience">${AUDIENCES.map(([value, label]) => `<option value="${value}" ${value === audience ? "selected" : ""}>${label}</option>`).join("")}</select>
          </label>
          <label>Mailbox domains that can use it<small>One per line. Leave empty for every domain.</small>
            <textarea name="domains" rows="2" spellcheck="false" placeholder="example.com">${escapeHtml((provider?.domains ?? []).join("\n"))}</textarea>
          </label>
          <label class="checkbox-field">
            <input name="enabled" type="checkbox" ${provider?.enabled === false ? "" : "checked"} />
            <span>Show it on the sign-in screens</span>
          </label>`;
}

function providerInput(data: FormData): SsoProviderInput {
	const secret = String(data.get("clientSecret") ?? "").trim();
	return {
		name: String(data.get("name") ?? "").trim(),
		issuer: String(data.get("issuer") ?? "").trim(),
		clientId: String(data.get("clientId") ?? "").trim(),
		...(secret ? { clientSecret: secret } : data.get("removeSecret") === "on" ? { clientSecret: null } : {}),
		audience: (AUDIENCES.find(([value]) => value === data.get("audience"))?.[0] ?? "mailboxes") as SsoAudience,
		domains: String(data.get("domains") ?? "")
			.split(/[\s,]+/u)
			.filter(Boolean),
		enabled: data.get("enabled") === "on",
	};
}

function ssoProvidersCard(): string {
	const view = state.ssoProviders;

	if (!view) {
		return "";
	}

	const audienceLabel = (audience: SsoAudience) => AUDIENCES.find(([value]) => value === audience)?.[1] ?? audience;
	const rows = view.providers
		.map(
			(provider) => `
          <tr>
            <td><strong>${escapeHtml(provider.name)}</strong><br /><span class="muted">${escapeHtml(provider.issuer)}</span></td>
            <td>${escapeHtml(audienceLabel(provider.audience))}${provider.domains.length > 0 ? `<br /><span class="muted">${escapeHtml(provider.domains.join(", "))}</span>` : ""}</td>
            <td><span class="status ${provider.enabled ? "status-good" : "status-paused"}">${provider.enabled ? "On" : "Off"}</span></td>
            <td class="row-actions"><button class="text-button" type="button" data-remove-sso-provider="${escapeHtml(provider.id)}" data-sso-name="${escapeHtml(provider.name)}">Remove</button></td>
          </tr>`,
		)
		.join("");
	const editors = view.providers
		.map(
			(provider) => `
      <details class="manage-section">
        <summary>Change ${escapeHtml(provider.name)}</summary>
        <form class="form-stack sso-provider-edit" data-provider-id="${escapeHtml(provider.id)}">
          ${providerFields(provider)}
          <p class="hint">Back-channel logout address for the provider: <code>${escapeHtml(provider.logoutUri)}</code>. Changing the issuer or client ID removes every linked sign-in of this provider.</p>
          <button class="primary-button" type="submit">Save changes</button>
        </form>
      </details>`,
		)
		.join("");
	const full = view.providers.length >= view.maxProviders;
	return `
    <section class="card">
      <h2>Single sign-on <span class="status ${view.providers.length > 0 ? "status-good" : "status-paused"}">${view.providers.length > 0 ? formatCount(view.providers.length) : "None"}</span></h2>
      <p class="muted">Let people sign in with an OpenID Connect provider such as Keycloak, Authentik, Authelia, Pocket ID, Zitadel, Entra ID or Google. Everyone links their own account once in their settings, after signing in with their password, so nobody is matched by email address. Zero-access mailboxes still ask for the master password to unlock, two-factor codes are still asked for, and mail apps keep using app passwords.</p>
      <p class="hint">Register this redirect address at the provider: <code>${escapeHtml(view.redirectUri)}</code>. Use the authorization code flow. The client secret is stored encrypted.</p>
      ${
				rows
					? `<div class="table-wrap"><table><thead><tr><th>Provider</th><th>Used for</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
					: ""
			}
      ${editors}
      ${
				full
					? `<p class="hint">You have ${formatCount(view.maxProviders)} providers, the most there can be. Remove one to add another.</p>`
					: `<details class="manage-section" ${view.providers.length === 0 ? "open" : ""}>
        <summary>Add a provider</summary>
        <form id="sso-provider-form" class="form-stack">
          ${providerFields()}
          <button class="primary-button" type="submit">Add provider</button>
        </form>
      </details>`
			}
    </section>`;
}

function adminSsoCard(): string {
	const view = state.adminSso;

	if (!view || (view.providers.length === 0 && view.identities.length === 0)) {
		return "";
	}

	const unlinked = view.providers.filter((provider) => !view.identities.some((identity) => identity.providerId === provider.id));
	const rows = view.identities
		.map(
			(identity) => `
          <tr>
            <td><strong>${escapeHtml(identity.providerName)}</strong><br /><span class="muted">${escapeHtml(identity.label)}</span></td>
            <td>${escapeHtml(formatDate(identity.createdAt))}</td>
            <td>${identity.lastUsedAt ? escapeHtml(formatDate(identity.lastUsedAt)) : "Not yet"}</td>
            <td class="row-actions"><button class="text-button" type="button" data-unlink-sso="${escapeHtml(identity.id)}" data-sso-name="${escapeHtml(identity.providerName)}">Remove</button></td>
          </tr>`,
		)
		.join("");
	return `
    <section class="card">
      <h2>Your single sign-on <span class="status ${view.identities.length > 0 ? "status-good" : "status-paused"}">${view.identities.length > 0 ? formatCount(view.identities.length) : "None"}</span></h2>
      <p class="muted">Sign in to this console with your organization's account instead of the password.${state.twoFactor?.enabled ? " The code from your authenticator app is still asked for." : ""}</p>
      ${
				rows
					? `<div class="table-wrap"><table><thead><tr><th>Provider</th><th>Linked</th><th>Last used</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
					: ""
			}
      ${
				unlinked.length > 0
					? `<details class="manage-section" ${view.identities.length === 0 ? "open" : ""}>
        <summary>Link a sign-in</summary>
        <form id="admin-sso-link-form" class="form-stack narrow-form">
          ${
						unlinked.length > 1
							? `<label>Provider<select name="provider">${unlinked.map((provider) => `<option value="${escapeHtml(provider.id)}">${escapeHtml(provider.name)}</option>`).join("")}</select></label>`
							: `<input type="hidden" name="provider" value="${escapeHtml(unlinked[0]!.id)}" />`
					}
          ${passwordField}
          ${state.twoFactor?.enabled ? codeField : ""}
          <button class="primary-button" type="submit">Link ${unlinked.length > 1 ? "provider" : escapeHtml(unlinked[0]!.name)}</button>
        </form>
      </details>`
					: ""
			}
    </section>`;
}

function tokenAccess(scopes: string[]): string {
	const areas = state.apiTokens?.areas ?? [];
	return scopes
		.map((scope) => {
			const [area, level] = scope.split(":");
			const label = areas.find((candidate) => candidate.id === area)?.label ?? area ?? "";
			return `${label} ${level === "write" ? "read and write" : "read"}`;
		})
		.join(", ");
}

function tokenExpiry(token: { expiresAt: string | null; expired: boolean }): string {
	if (token.expired) {
		return `<span class="status status-critical">Expired</span>`;
	}

	return token.expiresAt ? escapeHtml(formatDate(token.expiresAt)) : "Never";
}

function expiryLabel(days: number): string {
	return days === 365 ? "1 year" : `${days} days`;
}

function apiTokenCard(): string {
	const view = state.apiTokens;

	if (!view) {
		return "";
	}

	const rows = view.tokens
		.map(
			(token) => `
          <tr>
            <td><strong>${escapeHtml(token.name)}</strong><br /><code class="muted">${escapeHtml(token.prefix)}</code></td>
            <td>${escapeHtml(tokenAccess(token.scopes))}${token.allowedAddresses.length > 0 ? `<br /><span class="muted">Only from ${escapeHtml(token.allowedAddresses.join(", "))}</span>` : ""}</td>
            <td>${tokenExpiry(token)}</td>
            <td>${token.lastUsedAt ? `${escapeHtml(formatDate(token.lastUsedAt))}${token.lastUsedAddress ? `<br /><span class="muted">${escapeHtml(token.lastUsedAddress)}</span>` : ""}` : "Not yet"}</td>
            <td class="row-actions"><button class="text-button" type="button" data-revoke-token="${escapeHtml(token.id)}" data-token-name="${escapeHtml(token.name)}">Revoke</button></td>
          </tr>`,
		)
		.join("");
	const full = view.tokens.length >= view.maxTokens;
	return `
    <section class="card">
      <h2>API tokens <span class="status ${view.tokens.length > 0 ? "status-good" : "status-paused"}">${view.tokens.length > 0 ? formatCount(view.tokens.length) : "None"}</span></h2>
      <p class="muted">Let scripts, provisioning tools and hosting panels manage this server through the same API the console uses. They send the token in the <code>Authorization: Bearer</code> header. A token reaches only the parts you allow, every change it makes is written to the audit log with its name, and it can never manage tokens, your sign-in, passkeys, single sign-on, edge servers or licenses, or change the spam filter or the relay. Every endpoint, its fields and the scope it needs are listed in the <a href="${escapeHtml(new URL("/api/v1/admin/docs", state.serverUrl || location.origin).href)}" target="_blank" rel="noopener noreferrer">API reference</a>, and tools such as Postman can import <code>${escapeHtml(new URL("/api/v1/admin/openapi.json", state.serverUrl || location.origin).href)}</code>.</p>
      ${
				rows
					? `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Access</th><th>Expires</th><th>Last used</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
					: ""
			}
      ${
				full
					? `<p class="hint">You have ${formatCount(view.maxTokens)} tokens, the most there can be. Revoke one to create another.</p>`
					: `<details class="manage-section">
        <summary>Create a token</summary>
        <form id="api-token-form" class="form-stack">
          <label>Name
            <input name="name" type="text" maxlength="64" placeholder="Provisioning script" required />
          </label>
          <fieldset class="metric-groups">
            <legend>Access</legend>
            ${view.areas
							.map(
								(area) => `
            <label>${escapeHtml(area.label)}<small>${escapeHtml(area.description)}</small>
              <select name="scope-${escapeHtml(area.id)}">
                <option value="">No access</option>
                <option value="read">Read</option>
                <option value="write">Read and write</option>
              </select>
            </label>`,
							)
							.join("")}
          </fieldset>
          <label>Expires after
            <select name="expiresInDays">
              ${view.expiryDays.map((days) => `<option value="${days}" ${days === 90 ? "selected" : ""}>${expiryLabel(days)}</option>`).join("")}
              <option value="never">Never</option>
            </select>
          </label>
          <label>Allowed addresses, optional
            <textarea name="allowedAddresses" rows="3" spellcheck="false" placeholder="203.0.113.7&#10;2001:db8::/32"></textarea>
          </label>
          <p class="hint">One IP address or network per line, at most ${formatCount(view.maxAllowedAddresses)}. Leave it empty to accept the token from anywhere. Choose read access where it is enough.</p>
          ${passwordField}
          ${state.twoFactor?.enabled ? codeField : ""}
          <button class="primary-button" type="submit">Create token</button>
        </form>
      </details>`
			}
    </section>`;
}

const SERVER_WEBHOOK_EVENTS: Record<string, { label: string; detail: string }> = {
	mailboxes: { label: "Mailboxes", detail: "A mailbox is created or deleted" },
	limits: { label: "Limits", detail: "A mailbox uses 90% of its storage or monthly sending" },
	delivery: { label: "Delivery", detail: "Mail to a domain waits in the queue for an hour, or a mailbox bounces or is reported too often" },
	blocklists: { label: "Blocklists", detail: "A sending address or domain is listed" },
	dns: { label: "DNS", detail: "A record of a verified domain is missing or wrong" },
	certificates: { label: "Certificates", detail: "A certificate expires within 14 days or fails to renew" },
	edges: { label: "Edge servers", detail: "An edge server is offline for 10 minutes" },
};

function serverWebhookCard(): string {
	const view = state.serverWebhooks;

	if (!view) {
		return "";
	}

	const eventText = (events: string[]) => events.map((event) => SERVER_WEBHOOK_EVENTS[event]?.label ?? event).join(", ");
	const rows = view.webhooks
		.map(
			(webhook) => `
          <tr>
            <td class="webhook-url"><strong>${escapeHtml(webhook.url)}</strong><br /><span class="muted">Added ${escapeHtml(formatDate(webhook.createdAt))}</span></td>
            <td>${escapeHtml(eventText(webhook.events))}</td>
            <td>${webhook.lastAttemptAt ? `${escapeHtml(formatDate(webhook.lastAttemptAt))}<br /><span class="muted">${escapeHtml(webhook.lastResult ?? "")}</span>` : "Not yet"}</td>
            <td class="row-actions">
              <button class="text-button" type="button" data-test-webhook="${escapeHtml(webhook.id)}">Test</button>
              <button class="text-button" type="button" data-remove-webhook="${escapeHtml(webhook.id)}" data-webhook-url="${escapeHtml(webhook.url)}">Remove</button>
            </td>
          </tr>`,
		)
		.join("");
	const full = view.webhooks.length >= view.maxWebhooks;
	return `
    <section class="card">
      <h2>Webhooks <span class="status ${view.webhooks.length > 0 ? "status-good" : "status-paused"}">${view.webhooks.length > 0 ? formatCount(view.webhooks.length) : "None"}</span></h2>
      <p class="muted">RabbitMail calls these addresses when something on the server needs attention or changes, so a chat channel, a pager or a hosting panel learns about it right away. A problem is reported once when it starts and once when it is gone. Each request is signed with the webhook's secret following the Standard Webhooks format, and failed calls are retried for about 20 hours. The events and their fields are in the <a href="${escapeHtml(new URL("/api/v1/admin/docs", state.serverUrl || location.origin).href)}#webhook-events" target="_blank" rel="noopener noreferrer">API reference</a>.</p>
      ${
				rows
					? `<div class="table-wrap"><table><thead><tr><th>Address</th><th>Events</th><th>Last call</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
					: ""
			}
      ${
				full
					? `<p class="hint">You have ${formatCount(view.maxWebhooks)} webhooks, the most there can be. Remove one to add another.</p>`
					: `<details class="manage-section">
        <summary>Add a webhook</summary>
        <form id="server-webhook-form" class="form-stack">
          <label>Address that receives events
            <input name="url" type="url" maxlength="2048" placeholder="https://example.com/rabbitmail-server" required />
          </label>
          <fieldset class="metric-groups">
            <legend>Events</legend>
            ${view.events
							.map(
								(event) => `
            <label class="checkbox-field">
              <input name="event-${escapeHtml(event)}" type="checkbox" checked />
              <span>${escapeHtml(SERVER_WEBHOOK_EVENTS[event]?.label ?? event)}<small>${escapeHtml(SERVER_WEBHOOK_EVENTS[event]?.detail ?? "")}</small></span>
            </label>`,
							)
							.join("")}
          </fieldset>
          <button class="primary-button" type="submit">Add webhook</button>
        </form>
      </details>`
			}
    </section>`;
}

function twoFactorInProgress(): boolean {
	return Boolean(state.recoveryCodes || state.enrollment);
}

function twoFactorCard(): string {
	const status = state.twoFactor;

	if (state.recoveryCodes) {
		return `
      <section class="card two-factor-card">
        <h2>Save your recovery codes</h2>
        <p class="muted">Each code signs you in once if your phone is lost. Store them in a password manager or print them. They are not shown again.</p>
        <ol class="recovery-codes">
          ${state.recoveryCodes.map((code) => `<li><code>${escapeHtml(code)}</code></li>`).join("")}
        </ol>
        <div class="button-row">
          <button class="secondary-button" type="button" data-copy="${escapeHtml(state.recoveryCodes.join("\n"))}">Copy all</button>
          <button class="primary-button" type="button" data-recovery-saved>I saved them</button>
        </div>
      </section>
    `;
	}

	if (state.enrollment) {
		return `
      <section class="card two-factor-card">
        <h2>Scan this code</h2>
        <div class="two-factor-setup">
          <div class="qr-code" role="img" aria-label="QR code for your authenticator app">${toSVG(state.enrollment.uri, { margin: 2, dark: "#1d2633", light: "#ffffff" })}</div>
          <div class="form-stack">
            <p class="muted">Open an authenticator app such as Aegis, 2FAS, Google Authenticator or 1Password and scan the code. If you cannot scan it, enter this key instead.</p>
            <div class="secret-key">
              <code>${escapeHtml(state.enrollment.secret.replace(/(.{4})/gu, "$1 ").trim())}</code>
              <button class="text-button" type="button" data-copy="${escapeHtml(state.enrollment.secret)}">Copy</button>
            </div>
            <form id="two-factor-confirm" class="form-stack">
              <label>Code the app shows now
                <input name="code" type="text" inputmode="numeric" pattern="[0-9 ]{6,7}" autocomplete="one-time-code" required />
              </label>
              <div class="button-row">
                <button class="primary-button" type="submit">Turn on</button>
                <button class="text-button" type="button" data-cancel-enrollment>Cancel</button>
              </div>
            </form>
          </div>
        </div>
      </section>
    `;
	}

	if (!status?.enabled) {
		return `
      <section class="card two-factor-card">
        <h2>Two-factor sign-in <span class="status status-warning">Off</span></h2>
        <p class="muted">Ask for a code from your phone after the password, so a leaked password alone cannot open this console.</p>
        <form id="two-factor-setup" class="form-stack narrow-form">
          ${passwordField}
          <button class="primary-button" type="submit">Set up two-factor sign-in</button>
        </form>
      </section>
    `;
	}

	const left = status.recoveryCodesLeft;

	return `
    <section class="card two-factor-card">
      <h2>Two-factor sign-in <span class="status status-good">On</span></h2>
      <p class="muted">${formatCount(left)} unused recovery ${left === 1 ? "code" : "codes"} left.${left <= 3 ? " Make new ones before you run out." : ""}</p>
      <details class="manage-section">
        <summary>Make new recovery codes</summary>
        <form id="two-factor-codes" class="form-stack narrow-form">
          ${passwordField}
          ${codeField}
          <p class="hint">Your old recovery codes stop working.</p>
          <button class="secondary-button" type="submit">Make new codes</button>
        </form>
      </details>
      <details class="manage-section">
        <summary>Turn off two-factor sign-in</summary>
        <form id="two-factor-disable" class="form-stack narrow-form">
          ${passwordField}
          ${codeField}
          <button class="danger-button" type="submit">Turn off</button>
        </form>
      </details>
    </section>
  `;
}

export function bindSettingsPage(root: HTMLElement): void {
	bindCommon(root);
	void showWebCertificates(root);

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-theme-choice]")) {
		button.addEventListener("click", () => {
			const choice = button.dataset.themeChoice;

			if (choice === "system" || choice === "light" || choice === "dark") {
				setThemePreference(choice);
				rerender();
			}
		});
	}

	root.querySelector<HTMLButtonElement>("[data-recovery-saved]")?.addEventListener("click", () => {
		state.recoveryCodes = null;
		rerender();
	});

	root.querySelector<HTMLButtonElement>("[data-cancel-enrollment]")?.addEventListener("click", () => {
		state.enrollment = null;
		rerender();
	});

	onSubmit(root, "#two-factor-setup", async (data) => {
		try {
			state.enrollment = await beginTwoFactor(state.serverUrl, String(data.get("password") ?? ""));
			scrollTo({ top: 0 });
		} catch (error) {
			notify("error", errorMessage(error));
		}

		rerender();
	});

	onSubmit(root, "#two-factor-confirm", async (data) => {
		try {
			state.recoveryCodes = await confirmTwoFactor(state.serverUrl, String(data.get("code") ?? "").replace(/\s/gu, ""));
			state.enrollment = null;
			await reload();
			notify("success", "Two-factor sign-in is on. Other administrator sessions were signed out.");
			scrollTo({ top: 0 });
		} catch (error) {
			notify("error", errorMessage(error));
		}

		rerender();
	});

	onSubmit(root, "#two-factor-codes", async (data) => {
		try {
			state.recoveryCodes = await regenerateRecoveryCodes(state.serverUrl, String(data.get("password") ?? ""), String(data.get("code") ?? ""));
			await reload();
			scrollTo({ top: 0 });
		} catch (error) {
			notify("error", errorMessage(error));
		}

		rerender();
	});

	onSubmit(root, "#two-factor-disable", (data) =>
		run(
			async () => {
				await disableTwoFactor(state.serverUrl, String(data.get("password") ?? ""), String(data.get("code") ?? ""));
				return "Two-factor sign-in is off";
			},
			{ confirm: { title: "Turn off two-factor sign-in?", message: "Only your password will protect this console.", confirm: "Turn off", danger: true } },
		),
	);

	onSubmit(root, "#passkey-form", (data) =>
		run(async () => {
			const label = String(data.get("label") ?? "").trim();
			const options = await adminPasskeyOptions(
				state.serverUrl,
				String(data.get("password") ?? ""),
				state.twoFactor?.enabled ? String(data.get("code") ?? "").trim() : undefined,
			);
			let credential;

			try {
				credential = await createPasskey(options);
			} catch {
				throw new Error("The passkey request was cancelled or timed out");
			}

			state.passkeys = await addAdminPasskey(state.serverUrl, label, credential);
			return `${label} can now sign in to this console`;
		}),
	);

	onSubmit(root, "#sso-provider-form", (data) =>
		run(async () => {
			const input = providerInput(data);
			await createSsoProvider(state.serverUrl, input);
			return `${input.name} was added`;
		}),
	);

	onSubmit(root, ".sso-provider-edit", (data, form) =>
		run(async () => {
			const input = providerInput(data);
			await updateSsoProvider(state.serverUrl, form.dataset.providerId ?? "", input);
			return `${input.name} was saved`;
		}),
	);

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-remove-sso-provider]")) {
		button.addEventListener("click", () =>
			run(
				async () => {
					await removeSsoProvider(state.serverUrl, button.dataset.removeSsoProvider ?? "");
					return "Provider removed";
				},
				{
					confirm: {
						title: `Remove ${button.dataset.ssoName ?? "this provider"}?`,
						message: "Nobody can sign in with it any more, its linked sign-ins are deleted and sessions started with it are signed out.",
						confirm: "Remove provider",
						danger: true,
					},
				},
			),
		);
	}

	onSubmit(root, "#admin-sso-link-form", async (data) => {
		try {
			location.assign(
				await linkAdminSso(
					state.serverUrl,
					String(data.get("provider") ?? ""),
					ssoReturnUrl(),
					String(data.get("password") ?? ""),
					state.twoFactor?.enabled ? String(data.get("code") ?? "").trim() : undefined,
				),
			);
		} catch (error) {
			notify("error", errorMessage(error));
		}
	});

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-unlink-sso]")) {
		button.addEventListener("click", () =>
			run(
				async () => {
					await unlinkAdminSso(state.serverUrl, button.dataset.unlinkSso ?? "");
					return "Sign-in removed";
				},
				{
					confirm: {
						title: `Remove the ${button.dataset.ssoName ?? ""} sign-in?`,
						message: "Sessions started with it are signed out at once. You can link it again later.",
						confirm: "Remove sign-in",
						danger: true,
					},
				},
			),
		);
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-remove-passkey]")) {
		button.addEventListener("click", () =>
			run(
				async () => {
					state.passkeys = await removeAdminPasskey(state.serverUrl, button.dataset.removePasskey ?? "");
					return "Passkey removed";
				},
				{
					confirm: {
						title: `Remove the passkey ${button.dataset.passkeyLabel ?? ""}?`,
						message: "It stops signing in at once.",
						confirm: "Remove passkey",
						danger: true,
					},
				},
			),
		);
	}

	onSubmit(root, "#api-token-form", (data) =>
		run(async () => {
			const scopes = (state.apiTokens?.areas ?? []).flatMap((area) => {
				const level = String(data.get(`scope-${area.id}`) ?? "");
				return level === "read" || level === "write" ? [`${area.id}:${level}`] : [];
			});

			if (scopes.length === 0) {
				throw new Error("Give the token access to at least one part");
			}

			const expiry = String(data.get("expiresInDays") ?? "");
			const name = String(data.get("name") ?? "").trim();
			const created = await createAdminToken(state.serverUrl, {
				name,
				scopes,
				expiresInDays: expiry === "never" ? null : Number(expiry),
				allowedAddresses: String(data.get("allowedAddresses") ?? "")
					.split(/[\s,]+/u)
					.map((line) => line.trim())
					.filter((line) => line.length > 0),
				password: String(data.get("password") ?? ""),
				...(state.twoFactor?.enabled && { code: String(data.get("code") ?? "").trim() }),
			});
			state.secret = {
				title: `API token ${created.token.name}`,
				detail: "Copy it now. It is shown only once. Send it in the Authorization: Bearer header.",
				value: created.secret,
			};
			await reload();
			scrollTo({ top: 0 });
			return `${name} was created`;
		}),
	);

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-revoke-token]")) {
		button.addEventListener("click", () =>
			run(
				async () => {
					await revokeAdminToken(state.serverUrl, button.dataset.revokeToken ?? "");
					await reload();
					return "API token revoked";
				},
				{
					confirm: {
						title: `Revoke the API token ${button.dataset.tokenName ?? ""}?`,
						message: "Anything that uses it stops working at once.",
						confirm: "Revoke token",
						danger: true,
					},
				},
			),
		);
	}

	onSubmit(root, "#server-webhook-form", (data) =>
		run(async () => {
			const events = (state.serverWebhooks?.events ?? []).filter((event) => data.get(`event-${event}`) === "on");

			if (events.length === 0) {
				throw new Error("Choose at least one event");
			}

			const created = await createServerWebhook(state.serverUrl, String(data.get("url") ?? "").trim(), events);
			state.secret = {
				title: `Signing secret for ${created.url}`,
				detail: "Copy it now. It is shown only once. Check the webhook-signature header of each request with it.",
				value: created.secret,
			};
			await reload();
			scrollTo({ top: 0 });
			return "Webhook added";
		}),
	);

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-test-webhook]")) {
		button.addEventListener("click", () =>
			run(async () => {
				const result = await testServerWebhook(state.serverUrl, button.dataset.testWebhook ?? "");
				await reload();

				if (!result.ok) {
					throw new Error(result.result);
				}

				return result.result;
			}),
		);
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-remove-webhook]")) {
		button.addEventListener("click", () =>
			run(
				async () => {
					await removeServerWebhook(state.serverUrl, button.dataset.removeWebhook ?? "");
					await reload();
					return "Webhook removed";
				},
				{
					confirm: {
						title: "Remove this webhook?",
						message: `${button.dataset.webhookUrl ?? ""} stops getting events at once.`,
						confirm: "Remove webhook",
						danger: true,
					},
				},
			),
		);
	}

	onSubmit(root, "#policy-form", (data) =>
		run(async () => {
			await updateServerSettings(state.serverUrl, {
				...state.settings,
				defaultStorageLimitBytes: gibToBytes(String(data.get("storageGiB"))),
				freeMonthlySendLimit: Number(data.get("freeMonthlySendLimit")),
				hourlySendLimit: Number(data.get("hourlySendLimit")),
				scheduledMessageLimit: Number(data.get("scheduledMessageLimit")),
				maxMessageBytes: Math.round(Number(data.get("maxMessageMiB")) * 1024 * 1024),
				imapSearchDays: Number(data.get("imapSearchDays")),
				registrationRequiresInvite: data.get("registrationRequiresInvite") === "on",
			});
			return "Defaults saved";
		}),
	);

	const relayForm = root.querySelector<HTMLFormElement>("#relay-form");

	root.querySelector<HTMLButtonElement>("[data-test-relay]")?.addEventListener("click", async (event) => {
		const button = event.currentTarget as HTMLButtonElement;

		if (!relayForm?.reportValidity()) {
			return;
		}

		button.disabled = true;

		try {
			notify("success", await testRelay(state.serverUrl, relayInput(new FormData(relayForm))));
		} catch (error) {
			notify("error", errorMessage(error));
		} finally {
			button.disabled = false;
		}
	});

	onSubmit(root, "#relay-form", (data) =>
		run(async () => {
			const saved = await updateRelaySettings(state.serverUrl, relayInput(data));
			return saved.relay.enabled
				? `Relay saved. Mail from mailboxes now goes out through ${saved.relay.host}.`
				: "Relay saved. Outgoing mail goes out directly or through the edge servers.";
		}),
	);

	onSubmit(root, "#metrics-form", (data) =>
		run(async () => {
			const saved = await updateMetricsSettings(state.serverUrl, {
				enabled: data.get("enabled") === "on",
				requireToken: data.get("requireToken") === "on",
				groups: data.getAll("groups").map(String) as MetricGroup[],
			});
			showMetricsToken(saved);
			return saved.metrics.enabled ? "Metrics saved and served" : "Metrics saved and turned off";
		}),
	);

	root.querySelector<HTMLButtonElement>("[data-metrics-token]")?.addEventListener("click", () =>
		run(
			async () => {
				showMetricsToken(await createMetricsToken(state.serverUrl));
				return "New metrics token created";
			},
			state.metrics?.metrics.hasToken
				? { confirm: { title: "Replace the metrics token?", message: "Collectors that use the old one stop working.", confirm: "Replace token" } }
				: {},
		),
	);

	onSubmit(root, "#outbound-tls-form", (data) =>
		run(async () => {
			if (!state.settings) {
				return;
			}

			await updateServerSettings(state.serverUrl, { ...state.settings, requireOutboundTls: data.get("requireOutboundTls") === "on" });
			return "Outgoing mail encryption saved";
		}),
	);

	onSubmit(root, "#privacy-form", (data) =>
		run(async () => {
			if (!state.settings) {
				return;
			}

			await updateServerSettings(state.serverUrl, { ...state.settings, senderIcons: data.get("senderIcons") === "on" });
			return "Privacy settings saved";
		}),
	);

	onSubmit(root, "#credentials-form", async (data) => {
		const newPassword = String(data.get("newPassword") ?? "");

		if (newPassword !== String(data.get("confirmNewPassword") ?? "")) {
			notify("error", "The new passwords do not match");
			rerender();
			return;
		}

		try {
			await updateCredentials(state.serverUrl, String(data.get("email") ?? ""), String(data.get("currentPassword") ?? ""), newPassword);
			state.session = null;
			notify("success", "Sign-in changed. Sign in with the new values.");
		} catch (error) {
			notify("error", errorMessage(error));
		}

		rerender();
	});
}
