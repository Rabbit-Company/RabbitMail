import {
	createDomainManagerInvitation,
	createDomainSetupInvitation,
	createLicenseBatch,
	domainManagerInvitations,
	domainSetupInvitations,
	licenses,
	revokeDomainManagerInvitation,
	revokeDomainSetupInvitation,
	revokeLicense,
	type DomainManagerInvitation,
	type DomainSetupInvitation,
	type LicenseKey,
} from "../api.ts";
import { escapeHtml, formatBytes, formatCount, formatDate, gibToBytes } from "../format.ts";
import { errorMessage, notify, rerender, run, state } from "../state.ts";
import { bindCommon, onSubmit, pageHeader } from "../ui.ts";
import type { DialogOptions } from "../dialog.ts";

const data = {
	loaded: false,
	licenses: [] as LicenseKey[],
	setups: [] as DomainSetupInvitation[],
	managers: [] as DomainManagerInvitation[],
};

async function load(): Promise<void> {
	const [nextLicenses, nextSetups, nextManagers] = await Promise.all([
		licenses(state.serverUrl),
		domainSetupInvitations(state.serverUrl),
		domainManagerInvitations(state.serverUrl),
	]);
	data.licenses = nextLicenses;
	data.setups = nextSetups;
	data.managers = nextManagers;
	data.loaded = true;
}

function status(revokedAt: string | null, usedAt: string | null, expiresAt: string | null): string {
	if (revokedAt) {
		return `<span class="status status-paused">Revoked</span>`;
	}

	if (usedAt) {
		return `<span class="status status-good">Used</span>`;
	}

	if (expiresAt && new Date(expiresAt).valueOf() <= Date.now()) {
		return `<span class="status status-paused">Expired</span>`;
	}

	return `<span class="status status-warning">Available</span>`;
}

function available(revokedAt: string | null, usedAt: string | null, expiresAt: string | null): boolean {
	return !revokedAt && !usedAt && !(expiresAt && new Date(expiresAt).valueOf() <= Date.now());
}

function licenseSection(): string {
	return `
    <section class="card">
      <h2>License keys</h2>
      <p class="muted">Keys you sell in a store. A customer redeems one in the RabbitMail app to get more storage for a number of days, or extra sent messages that never expire. Keys work for any account, and for a whole domain when redeemed by one of its mailboxes.</p>
      <form id="license-form" class="inline-grid">
        <label>Type
          <select name="kind"><option value="storage">Storage</option><option value="send">Sent messages</option></select>
        </label>
        <label data-kind="storage">Storage in MB<input name="storageMegabytes" type="number" min="1" step="1" value="10000" /></label>
        <label data-kind="storage">Days<input name="durationDays" type="number" min="1" max="3650" value="30" /></label>
        <label data-kind="send" hidden>Sent messages<input name="sendCredits" type="number" min="1" step="1" value="1000" /></label>
        <label>How many keys<input name="quantity" type="number" min="1" max="1000" step="1" value="1" required /></label>
        <label>Batch name<input name="label" type="text" maxlength="100" placeholder="Store batch December" required /></label>
        <button class="primary-button" type="submit">Create keys</button>
      </form>
      ${
				data.licenses.length === 0
					? ""
					: `
        <div class="table-wrap">
          <table>
            <thead><tr><th>Batch</th><th>Value</th><th>Status</th><th>Created</th><th></th></tr></thead>
            <tbody>${data.licenses
							.map(
								(license) => `
              <tr>
                <td>${escapeHtml(license.label)}</td>
                <td>${
									license.kind === "storage"
										? `${formatCount((license.storageBytes ?? 0) / 1_000_000)} MB for ${license.durationDays} days`
										: `${formatCount(license.sendCredits ?? 0)} sent messages`
								}</td>
                <td>${status(license.revokedAt, license.redeemedAt, null)}</td>
                <td>${escapeHtml(formatDate(license.createdAt))}</td>
                <td class="row-actions">${
									available(license.revokedAt, license.redeemedAt, null)
										? `<button class="text-button danger" type="button" data-revoke-license="${escapeHtml(license.id)}">Revoke</button>`
										: ""
								}</td>
              </tr>`,
							)
							.join("")}
            </tbody>
          </table>
        </div>`
			}
    </section>
  `;
}

function setupSection(): string {
	return `
    <section class="card">
      <h2>Self-service domains</h2>
      <p class="muted">An invitation for a customer to bring their own domain. They create its first mailbox in the RabbitMail app, become the domain manager, and publish the DNS records themselves.</p>
      <form id="setup-form" class="inline-grid">
        <label>Customer or plan<input name="label" type="text" maxlength="100" placeholder="Starter plan" required /></label>
        <label>Mailboxes at most<input name="maxAccounts" type="number" min="1" step="1" value="5" required /></label>
        <label>Storage in GiB<input name="storageGiB" type="number" min="0.001" step="0.001" value="5" required /></label>
        <label>Sent messages per month<input name="monthlySendLimit" type="number" min="0" step="1" value="1000" required /></label>
        <label>Valid for days<input name="validDays" type="number" min="1" max="3650" value="30" /></label>
        <button class="primary-button" type="submit">Create invitation</button>
      </form>
      ${
				data.setups.length === 0
					? ""
					: `
        <div class="table-wrap">
          <table>
            <thead><tr><th>Customer or plan</th><th>Allowance</th><th>Status</th><th></th></tr></thead>
            <tbody>${data.setups
							.map(
								(setup) => `
              <tr>
                <td>${escapeHtml(setup.label)}</td>
                <td>${formatCount(setup.maxAccounts)} mailboxes, ${escapeHtml(formatBytes(setup.storageLimitBytes))}, ${formatCount(setup.monthlySendLimit)} sent per month</td>
                <td>${status(setup.revokedAt, setup.usedAt, setup.expiresAt)}</td>
                <td class="row-actions">${
									available(setup.revokedAt, setup.usedAt, setup.expiresAt)
										? `<button class="text-button danger" type="button" data-revoke-setup="${escapeHtml(setup.id)}">Revoke</button>`
										: ""
								}</td>
              </tr>`,
							)
							.join("")}
            </tbody>
          </table>
        </div>`
			}
    </section>
  `;
}

function managerSection(): string {
	return `
    <section class="card">
      <h2>Domain managers</h2>
      <p class="muted">Hand an existing domain to a customer. Whoever redeems the invitation can add and limit mailboxes for that domain from the RabbitMail app.</p>
      ${
				state.domains.length === 0
					? `<p class="hint">Add a domain first.</p>`
					: `<form id="manager-form" class="inline-grid">
            <label>Domain
              <select name="domainId" required>${state.domains.map((domain) => `<option value="${escapeHtml(domain.id)}">${escapeHtml(domain.name)}</option>`).join("")}</select>
            </label>
            <label>Customer<input name="label" type="text" maxlength="100" placeholder="Customer name" required /></label>
            <label>Valid for days<input name="validDays" type="number" min="1" max="3650" placeholder="No expiry" /></label>
            <button class="primary-button" type="submit">Create invitation</button>
          </form>`
			}
      ${
				data.managers.length === 0
					? ""
					: `
        <div class="table-wrap">
          <table>
            <thead><tr><th>Domain</th><th>Customer</th><th>Status</th><th></th></tr></thead>
            <tbody>${data.managers
							.map(
								(invitation) => `
              <tr>
                <td>${escapeHtml(state.domains.find((domain) => domain.id === invitation.domainId)?.name ?? "Deleted domain")}</td>
                <td>${escapeHtml(invitation.label)}</td>
                <td>${status(invitation.revokedAt, invitation.redeemedAt, invitation.expiresAt)}</td>
                <td class="row-actions">${
									available(invitation.revokedAt, invitation.redeemedAt, invitation.expiresAt)
										? `<button class="text-button danger" type="button" data-revoke-manager="${escapeHtml(invitation.id)}">Revoke</button>`
										: ""
								}</td>
              </tr>`,
							)
							.join("")}
            </tbody>
          </table>
        </div>`
			}
    </section>
  `;
}

export function hostingPage(): string {
	return `
    ${pageHeader("Hosting", "Only needed when you sell mail hosting to customers. A server for yourself, your family or your company can ignore this page.")}
    ${data.loaded ? `${licenseSection()}${setupSection()}${managerSection()}` : `<p class="muted">Loading</p>`}
  `;
}

function action(task: () => Promise<string | void>, confirmText?: DialogOptions): Promise<void> {
	return run(
		async () => {
			const message = await task();
			await load();
			return message;
		},
		confirmText ? { confirm: confirmText } : {},
	);
}

export function bindHostingPage(root: HTMLElement): void {
	bindCommon(root);

	if (!data.loaded) {
		load()
			.catch((error: unknown) => notify("error", errorMessage(error)))
			.finally(() => {
				data.loaded = true;
				rerender();
			});
		return;
	}

	const licenseForm = root.querySelector<HTMLFormElement>("#license-form");
	const syncKind = () => {
		const kind = licenseForm ? new FormData(licenseForm).get("kind") : "storage";
		licenseForm?.querySelectorAll<HTMLElement>("[data-kind]").forEach((field) => {
			field.hidden = field.dataset.kind !== kind;
		});
	};
	licenseForm?.querySelector("select[name=kind]")?.addEventListener("change", syncKind);
	syncKind();

	onSubmit(root, "#license-form", (form) =>
		action(async () => {
			const kind = form.get("kind") === "send" ? "send" : "storage";
			const created = await createLicenseBatch(state.serverUrl, {
				kind,
				storageMegabytes: kind === "storage" ? Number(form.get("storageMegabytes")) : null,
				durationDays: kind === "storage" ? Number(form.get("durationDays")) : null,
				sendCredits: kind === "send" ? Number(form.get("sendCredits")) : null,
				quantity: Number(form.get("quantity")),
				label: String(form.get("label") ?? ""),
			});
			state.secret = {
				title: `${formatCount(created.length)} license keys`,
				detail: "Copy them now. They are shown only once.",
				value: created.map((license) => license.key).join("\n"),
			};
		}),
	);

	onSubmit(root, "#setup-form", (form) =>
		action(async () => {
			const days = String(form.get("validDays") ?? "").trim();
			const created = await createDomainSetupInvitation(state.serverUrl, {
				label: String(form.get("label") ?? ""),
				maxAccounts: Number(form.get("maxAccounts")),
				storageLimitBytes: gibToBytes(String(form.get("storageGiB"))),
				monthlySendLimit: Number(form.get("monthlySendLimit")),
				validDays: days ? Number(days) : null,
			});
			state.secret = {
				title: "Self-service domain invitation",
				detail: "Send it to the customer. It is shown only once.",
				value: created.secret,
			};
		}),
	);

	onSubmit(root, "#manager-form", (form) =>
		action(async () => {
			const days = String(form.get("validDays") ?? "").trim();
			const created = await createDomainManagerInvitation(
				state.serverUrl,
				String(form.get("domainId") ?? ""),
				String(form.get("label") ?? ""),
				days ? Number(days) : null,
			);
			state.secret = {
				title: "Domain manager invitation",
				detail: "Send it to the customer. It is shown only once.",
				value: created.key,
			};
		}),
	);

	const revoke = (selector: string, attribute: string, what: string, task: (id: string) => Promise<void>) => {
		for (const button of root.querySelectorAll<HTMLButtonElement>(selector)) {
			button.addEventListener("click", () =>
				action(
					async () => {
						await task(button.getAttribute(attribute) ?? "");
						return "Revoked";
					},
					{ title: `Revoke this ${what}?`, message: "It stops working immediately.", confirm: "Revoke", danger: true },
				),
			);
		}
	};

	revoke("[data-revoke-license]", "data-revoke-license", "license key", (id) => revokeLicense(state.serverUrl, id));
	revoke("[data-revoke-setup]", "data-revoke-setup", "domain setup invitation", (id) => revokeDomainSetupInvitation(state.serverUrl, id));
	revoke("[data-revoke-manager]", "data-revoke-manager", "domain manager invitation", (id) => revokeDomainManagerInvitation(state.serverUrl, id));
}
