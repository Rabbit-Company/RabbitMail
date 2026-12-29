import {
	addMailboxAlias,
	createMailbox,
	deleteMailbox,
	disableMailboxTwoFactor,
	mailboxReputation,
	removeMailboxAlias,
	resetMailboxPassword,
	revokeInvitation,
	setMailboxEnabled,
	updateMailboxLimits,
	type AdminMailbox,
	type SendingReputation,
} from "../api.ts";
import { escapeHtml, formatBytes, formatCount, formatDate, usageBar } from "../format.ts";
import { rerender, run, state } from "../state.ts";
import {
	bindActivity,
	bindCommon,
	breadcrumb,
	chartCard,
	emptyState,
	limitFields,
	onSubmit,
	pageHeader,
	periodFilter,
	readLimits,
	serverLimitDefaults,
	statTile,
} from "../ui.ts";

let search = "";
let domainFilter = "";

function generatedPassword(): string {
	const alphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
	const bytes = crypto.getRandomValues(new Uint8Array(20));
	return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

export function mailboxDialog(domainId = ""): string {
	const options = state.domains
		.map(
			(domain) => `
    <option value="${escapeHtml(domain.name)}" ${domain.id === domainId ? "selected" : ""}>${escapeHtml(domain.name)}</option>`,
		)
		.join("");

	return `
    <dialog id="mailbox-dialog" class="dialog">
      <form id="mailbox-form" class="form-stack">
        <h2>Add mailbox</h2>
        ${state.domains.length === 0 ? `<p class="hint">Add a domain first. Mailboxes always belong to a domain.</p>` : ""}
        <label>Address
          <span class="address-field">
            <input name="localPart" type="text" autocomplete="off" required placeholder="name" pattern="[^@\\s]+" />
            <span>@</span>
            <select name="domain" required>${options}</select>
          </span>
        </label>
        <fieldset class="mode-choice">
          <legend>Mailbox type</legend>
          <label class="choice">
            <input type="radio" name="mode" value="standard" checked />
            <span><strong>Standard</strong>Works with every mail app. You set the password now. The server can read stored mail, as on most mail servers.</span>
          </label>
          <label class="choice">
            <input type="radio" name="mode" value="zero-access" />
            <span><strong>Zero-access</strong>Only the owner's devices can read stored mail. You get an invitation code and the owner sets up the mailbox in the RabbitMail app. Mail apps over IMAP are not available.</span>
          </label>
        </fieldset>
        <div data-mode="standard">
          <label>Password
            <span class="password-field">
              <input name="password" type="text" minlength="10" autocomplete="new-password" value="${generatedPassword()}" />
              <button class="secondary-button" type="button" data-generate-password>New</button>
            </span>
          </label>
          <p class="hint">Give this password to the owner. They can change it in the RabbitMail app.</p>
        </div>
        <div data-mode="zero-access" hidden>
          <label>Invitation valid for days
            <input name="validDays" type="number" min="1" max="30" value="7" />
          </label>
        </div>
        ${limitFields(null, {
					storage: "Shares the domain's storage",
					monthly: "Shares the domain's allowance",
					hourly: serverLimitDefaults().hourly,
				})}
        <div class="dialog-actions">
          <button class="text-button" type="button" data-close-dialog>Cancel</button>
          <button class="primary-button" type="submit" ${state.domains.length === 0 ? "disabled" : ""}>Add mailbox</button>
        </div>
      </form>
    </dialog>
  `;
}

export function bindMailboxDialog(root: HTMLElement): void {
	const form = root.querySelector<HTMLFormElement>("#mailbox-form");

	if (!form) {
		return;
	}

	const sync = () => {
		const mode = new FormData(form).get("mode");

		for (const section of form.querySelectorAll<HTMLElement>("[data-mode]")) {
			section.hidden = section.dataset.mode !== mode;
			section.querySelectorAll("input").forEach((input) => {
				input.required = !section.hidden;
			});
		}
	};

	form.querySelectorAll("input[name=mode]").forEach((input) => input.addEventListener("change", sync));
	sync();
	form.querySelector("[data-generate-password]")?.addEventListener("click", () => {
		const input = form.querySelector<HTMLInputElement>("input[name=password]");

		if (input) {
			input.value = generatedPassword();
		}
	});

	onSubmit(root, "#mailbox-form", async (data) => {
		const email = `${String(data.get("localPart") ?? "").trim()}@${String(data.get("domain") ?? "")}`;
		const limits = readLimits(data);
		const standard = data.get("mode") === "standard";
		const password = String(data.get("password") ?? "");

		await run(async () => {
			const invitation = await createMailbox(
				state.serverUrl,
				standard ? { email, mode: "standard", password, limits } : { email, mode: "zero-access", validDays: Number(data.get("validDays")), limits },
			);

			state.secret = invitation
				? {
						title: `Invitation for ${invitation.email}`,
						detail: "Send this code to the owner. They open the RabbitMail app, choose Create account, and enter it. It is shown only once.",
						value: invitation.secret,
					}
				: {
						title: `${email} is ready`,
						detail: "Give the owner this password. It is shown only once.",
						value: password,
					};
			return invitation ? "Invitation created" : "Mailbox created";
		});
	});
}

function mailboxRow(mailbox: AdminMailbox): string {
	return `
    <tr>
      <td>
        <a class="row-link" href="#/mailboxes/${encodeURIComponent(mailbox.id)}">${escapeHtml(mailbox.email)}</a>
        <small>${mailbox.mode === "standard" ? "Standard" : "Zero-access"}${mailbox.enabled ? "" : ", suspended"}</small>
      </td>
      <td>
        <span>${escapeHtml(formatBytes(mailbox.storageUsedBytes))} of ${escapeHtml(formatBytes(mailbox.effectiveLimits.storageLimitBytes))}</span>
        ${usageBar(mailbox.storageUsedBytes, mailbox.effectiveLimits.storageLimitBytes)}
      </td>
      <td class="numeric">${formatCount(mailbox.receivedThisMonth)}</td>
      <td class="numeric">${formatCount(mailbox.sentThisMonth)}</td>
      <td><span class="status status-${mailbox.enabled ? "good" : "paused"}">${mailbox.enabled ? "Active" : "Suspended"}</span></td>
    </tr>
  `;
}

export function mailboxTable(list: AdminMailbox[]): string {
	return `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Address</th><th>Storage</th><th class="numeric">Received this month</th><th class="numeric">Sent this month</th><th>Status</th></tr></thead>
        <tbody>${list.map(mailboxRow).join("")}</tbody>
      </table>
    </div>
  `;
}

function pendingInvitations(): string {
	const pending = state.invitations.filter((invitation) => !invitation.usedAt && new Date(invitation.expiresAt).valueOf() > Date.now());

	if (pending.length === 0) {
		return "";
	}

	return `
    <section class="card">
      <h2>Waiting for the owner</h2>
      <p class="muted">Zero-access mailboxes appear in the list once the owner has used the invitation.</p>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Address</th><th>Expires</th><th></th></tr></thead>
          <tbody>${pending
						.map(
							(invitation) => `
            <tr>
              <td>${escapeHtml(invitation.email)}</td>
              <td>${escapeHtml(formatDate(invitation.expiresAt))}</td>
              <td class="row-actions"><button class="text-button danger" type="button" data-revoke-invitation="${escapeHtml(invitation.id)}">Cancel invitation</button></td>
            </tr>`,
						)
						.join("")}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

export function mailboxesPage(): string {
	const term = search.trim().toLowerCase();
	const list = state.mailboxes.filter((mailbox) => (!term || mailbox.email.includes(term)) && (!domainFilter || mailbox.domainId === domainFilter));

	return `
    ${pageHeader(
			"Mailboxes",
			`${formatCount(state.mailboxes.length)} mailboxes on this server`,
			`<button class="primary-button" type="button" data-open-dialog="mailbox-dialog">Add mailbox</button>`,
		)}
    <div class="filter-row">
      <input id="mailbox-search" type="search" placeholder="Search addresses" value="${escapeHtml(search)}" aria-label="Search addresses" />
      <select id="mailbox-domain-filter" aria-label="Domain">
        <option value="">All domains</option>
        ${state.domains.map((domain) => `<option value="${escapeHtml(domain.id)}" ${domain.id === domainFilter ? "selected" : ""}>${escapeHtml(domain.name)}</option>`).join("")}
      </select>
    </div>
    <section class="card flush">
      ${
				list.length > 0
					? mailboxTable(list)
					: state.mailboxes.length > 0
						? emptyState("No matching mailboxes", "Try another search or domain.")
						: emptyState(
								"No mailboxes yet",
								"Add a mailbox to start receiving mail.",
								`<button class="primary-button" type="button" data-open-dialog="mailbox-dialog">Add mailbox</button>`,
							)
			}
    </section>
    ${pendingInvitations()}
    ${mailboxDialog()}
  `;
}

export function bindMailboxesPage(root: HTMLElement): void {
	bindCommon(root);
	bindMailboxDialog(root);

	const searchInput = root.querySelector<HTMLInputElement>("#mailbox-search");
	searchInput?.addEventListener("input", () => {
		search = searchInput.value;
		const position = searchInput.selectionStart;
		rerender();
		const next = document.querySelector<HTMLInputElement>("#mailbox-search");
		next?.focus();
		next?.setSelectionRange(position, position);
	});
	root.querySelector<HTMLSelectElement>("#mailbox-domain-filter")?.addEventListener("change", (event) => {
		domainFilter = (event.currentTarget as HTMLSelectElement).value;
		rerender();
	});

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-revoke-invitation]")) {
		button.addEventListener("click", () =>
			run(async () => {
				await revokeInvitation(state.serverUrl, button.dataset.revokeInvitation ?? "");
				return "Invitation cancelled";
			}),
		);
	}
}

function aliasCard(mailbox: AdminMailbox, domainName: string): string {
	const rows = mailbox.aliases
		.map(
			(alias) => `
          <tr>
            <td><strong>${escapeHtml(alias)}</strong></td>
            <td class="numeric"><button class="text-button danger" type="button" data-remove-alias="${escapeHtml(alias)}">Remove</button></td>
          </tr>`,
		)
		.join("");

	return `
    <section class="card">
      <h2>Aliases</h2>
      <p class="muted">Mail to an alias arrives in this mailbox, and the owner can send from it too. Aliases must end in @${escapeHtml(domainName)}.</p>
      ${mailbox.privateAliases > 0 ? `<p class="muted">The owner also has ${mailbox.privateAliases} private ${mailbox.privateAliases === 1 ? "alias" : "aliases"}, which they manage themselves in the web client.</p>` : ""}
      <form id="alias-form" class="inline-grid mode-form">
        <label>New alias
          <input name="address" type="email" required maxlength="320" placeholder="sales@${escapeHtml(domainName)}" autocomplete="off">
        </label>
        <button class="secondary-button" type="submit">Add alias</button>
      </form>
      ${
				rows
					? `<div class="table-wrap">
        <table>
          <thead><tr><th>Address</th><th class="numeric"></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`
					: ""
			}
    </section>
  `;
}

export function mailboxPage(id: string): string {
	const mailbox = state.mailboxes.find((candidate) => candidate.id === id);

	if (!mailbox) {
		return `${breadcrumb("#/mailboxes", "Mailboxes")}${emptyState("Mailbox not found", "It may have been deleted.")}`;
	}

	const domain = state.domains.find((candidate) => candidate.id === mailbox.domainId);
	const defaults = serverLimitDefaults();
	const inherited = domain
		? {
				storage: "Shares the domain's storage",
				monthly: "Shares the domain's allowance",
				hourly: defaults.hourly,
			}
		: defaults;

	return `
    ${breadcrumb("#/mailboxes", "Mailboxes")}
    ${pageHeader(
			mailbox.email,
			`${mailbox.mode === "standard" ? "Standard mailbox" : "Zero-access mailbox"}, created ${formatDate(mailbox.createdAt)}`,
			`<span class="status status-${mailbox.enabled ? "good" : "paused"}">${mailbox.enabled ? "Active" : "Suspended"}</span>`,
		)}
    <div class="stat-grid">
      ${statTile("Storage", formatBytes(mailbox.storageUsedBytes), `of ${formatBytes(mailbox.effectiveLimits.storageLimitBytes)}`)}
      ${statTile("Received this month", formatCount(mailbox.receivedThisMonth))}
      ${statTile("Sent this month", formatCount(mailbox.sentThisMonth), `of ${formatCount(mailbox.effectiveLimits.monthlySendLimit)} allowed`)}
      ${statTile("Hourly send limit", mailbox.effectiveLimits.hourlySendLimit > 0 ? formatCount(mailbox.effectiveLimits.hourlySendLimit) : "No limit")}
      ${statTile("Two-factor sign-in", mailbox.twoFactor ? "On" : "Off")}
    </div>
    <section class="card" data-mailbox-reputation hidden></section>
    ${periodFilter()}
    ${chartCard("Activity")}
    ${domain ? aliasCard(mailbox, domain.name) : ""}
    <div class="two-columns">
      <section class="card">
        <h2>Limits</h2>
        <form id="limits-form" class="form-stack">
          ${limitFields(mailbox.limits, inherited, "")}
          <button class="primary-button" type="submit">Save limits</button>
        </form>
      </section>
      <section class="card">
        <h2>Manage</h2>
        <div class="action-list">
          <div>
            <strong>${mailbox.enabled ? "Suspend" : "Restore"}</strong>
            <p>${
							mailbox.enabled
								? "Signs the owner out and stops accepting mail for this address. Nothing is deleted."
								: "Lets the owner sign in and accepts mail again."
						}</p>
            <button class="secondary-button" type="button" data-toggle-enabled>${mailbox.enabled ? "Suspend mailbox" : "Restore mailbox"}</button>
          </div>
          <div>
            <strong>Reset password</strong>
            <p>Creates a new sign-in password, removes the passkeys that sign in to the mailbox and signs the owner out everywhere. App passwords keep working.</p>
            <button class="secondary-button" type="button" data-reset-password>Reset password</button>
          </div>
          ${
						mailbox.twoFactor
							? `<div>
            <strong>Turn off two-factor sign-in</strong>
            <p>For an owner who lost both the authenticator and the recovery codes. Signs the owner out everywhere so they can sign in with the password alone.</p>
            <button class="secondary-button" type="button" data-disable-two-factor>Turn off two-factor</button>
          </div>`
							: ""
					}
          <div>
            <strong>Delete</strong>
            <p>Removes the mailbox with all of its mail. This cannot be undone.</p>
            <button class="danger-button" type="button" data-delete-mailbox>Delete mailbox</button>
          </div>
        </div>
      </section>
    </div>
  `;
}

function percentText(value: number): string {
	const percent = value * 100;
	return `${Number(percent.toFixed(percent >= 10 ? 0 : percent >= 1 ? 1 : 2))}%`;
}

function reputationCard(reputation: SendingReputation): string {
	const high = reputation.hardBounceRate > reputation.hardBounceRateLimit || reputation.complaintRate > reputation.complaintRateLimit;
	return `
      <h2>Mail sent through the API <span class="status ${high ? "status-warning" : "status-good"}">${high ? "Above a limit" : "Within the limits"}</span></h2>
      <p class="muted">The last ${reputation.days} days. Mail providers start to distrust a sender whose mail often goes to addresses that do not exist or is reported as unwanted. A server webhook for Delivery warns you once a mailbox is above a limit after 100 recipients.</p>
      <div class="stat-grid">
        ${statTile("Recipients", formatCount(reputation.sent))}
        ${statTile("Mailbox does not exist", percentText(reputation.hardBounceRate), `${formatCount(reputation.hardBounced)} recipients, limit ${percentText(reputation.hardBounceRateLimit)}`)}
        ${statTile("Reported as unwanted", percentText(reputation.complaintRate), `${formatCount(reputation.complained)} recipients, limit ${percentText(reputation.complaintRateLimit)}`)}
        ${statTile("Left out", formatCount(reputation.suppressed), "Recipients on the mailbox's suppression list")}
      </div>`;
}

async function showReputation(root: HTMLElement, id: string): Promise<void> {
	const card = root.querySelector<HTMLElement>("[data-mailbox-reputation]");
	const reputation = card ? await mailboxReputation(state.serverUrl, id).catch(() => null) : null;

	if (card?.isConnected && reputation && reputation.sent + reputation.suppressed > 0) {
		card.innerHTML = reputationCard(reputation);
		card.hidden = false;
	}
}

export function bindMailboxPage(root: HTMLElement, id: string): void {
	bindCommon(root);
	const mailbox = state.mailboxes.find((candidate) => candidate.id === id);

	if (!mailbox) {
		return;
	}

	void showReputation(root, id);
	bindActivity(root, { kind: "mailbox", id });
	onSubmit(root, "#limits-form", async (data) => {
		await run(async () => {
			await updateMailboxLimits(state.serverUrl, id, readLimits(data));
			return "Limits saved";
		});
	});
	onSubmit(root, "#alias-form", async (data) => {
		const address = String(data.get("address") ?? "").trim();
		await run(async () => {
			await addMailboxAlias(state.serverUrl, id, address);
			return `${address} now reaches ${mailbox.email}`;
		});
	});
	root.querySelectorAll<HTMLButtonElement>("[data-remove-alias]").forEach((button) =>
		button.addEventListener("click", () =>
			run(
				async () => {
					await removeMailboxAlias(state.serverUrl, id, button.dataset.removeAlias ?? "");
					return `${button.dataset.removeAlias} was removed`;
				},
				{ confirm: { title: `Remove ${button.dataset.removeAlias}?`, message: "Mail to it will be rejected.", confirm: "Remove alias", danger: true } },
			),
		),
	);
	root.querySelector("[data-toggle-enabled]")?.addEventListener("click", () =>
		run(async () => {
			await setMailboxEnabled(state.serverUrl, id, !mailbox.enabled);
			return mailbox.enabled ? "Mailbox suspended" : "Mailbox restored";
		}),
	);
	root.querySelector("[data-reset-password]")?.addEventListener("click", () =>
		run(
			async () => {
				const password = await resetMailboxPassword(state.serverUrl, id);
				state.secret = {
					title: `New password for ${mailbox.email}`,
					detail: "Give it to the owner. It is shown only once.",
					value: password,
				};
			},
			{
				confirm: {
					title: `Reset the password of ${mailbox.email}?`,
					message: "The owner is signed out everywhere and their passkeys stop signing in.",
					confirm: "Reset password",
					danger: true,
				},
			},
		),
	);
	root.querySelector("[data-disable-two-factor]")?.addEventListener("click", () =>
		run(
			async () => {
				await disableMailboxTwoFactor(state.serverUrl, id);
				return `Two-factor sign-in is off for ${mailbox.email}`;
			},
			{
				confirm: {
					title: `Turn off two-factor sign-in for ${mailbox.email}?`,
					message: "Make sure the request really comes from the owner.",
					confirm: "Turn off",
					danger: true,
				},
			},
		),
	);
	root.querySelector("[data-delete-mailbox]")?.addEventListener("click", () =>
		run(
			async () => {
				await deleteMailbox(state.serverUrl, id);
				return `${mailbox.email} was deleted`;
			},
			{
				confirm: {
					title: `Delete ${mailbox.email}?`,
					message: "The mailbox and all of its mail are deleted. This cannot be undone.",
					confirm: "Delete mailbox",
					danger: true,
				},
				navigate: "#/mailboxes",
			},
		),
	);
}
