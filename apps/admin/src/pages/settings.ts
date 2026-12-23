import { toSVG } from "@rabbit-company/qrcode";
import {
	beginTwoFactor,
	confirmTwoFactor,
	disableTwoFactor,
	regenerateRecoveryCodes,
	testRelay,
	updateCredentials,
	updateRelaySettings,
	updateServerSettings,
	type RelayInput,
} from "../api.ts";
import { bytesToGib, escapeHtml, formatCount, gibToBytes } from "../format.ts";
import { errorMessage, notify, reload, rerender, run, state } from "../state.ts";
import { bindCommon, onSubmit, pageHeader } from "../ui.ts";
import { setThemePreference, themePreference, type ThemePreference } from "../theme.ts";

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
    ${privacyCard()}
    ${twoFactorInProgress() ? "" : twoFactorCard()}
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
			{ confirm: "Turn off two-factor sign-in? Only your password will protect this console." },
		),
	);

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
