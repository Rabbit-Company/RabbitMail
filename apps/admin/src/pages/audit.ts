import { auditLog, updateServerSettings, type AuditEntry } from "../api.ts";
import { escapeHtml, formatCount, formatDate } from "../format.ts";
import { errorMessage, rerender, run, state } from "../state.ts";
import { onSubmit, pageHeader } from "../ui.ts";

const view = {
	entries: [] as AuditEntry[],
	loaded: false,
	loadedAt: 0,
	loading: false,
	more: true,
	error: "",
};

const PAGE = 100;

function actorCell(entry: AuditEntry): string {
	if (entry.actorKind === "system") {
		return `<span class="muted">Server</span>`;
	}

	const role = entry.actorKind === "administrator" ? "Administrator" : "Domain manager or mailbox";
	return `<span title="${role}">${escapeHtml(entry.actor)}</span><small class="muted audit-role">${role}</small>`;
}

function entriesTable(): string {
	if (!view.loaded) {
		return `<p class="muted">${view.error ? escapeHtml(view.error) : "Loading the audit log"}</p>`;
	}

	if (view.entries.length === 0) {
		return `<p class="muted">Nothing has been changed yet.</p>`;
	}

	return `
    <div class="table-wrap">
      <table class="audit-table">
        <thead><tr><th>Time</th><th>Who</th><th>What</th><th>Affected</th><th>Address</th></tr></thead>
        <tbody>${view.entries
					.map(
						(entry) => `
          <tr>
            <td class="nowrap">${escapeHtml(formatDate(entry.createdAt))}</td>
            <td>${actorCell(entry)}</td>
            <td>${escapeHtml(entry.action)}</td>
            <td>${entry.target ? escapeHtml(entry.target) : `<span class="muted">None</span>`}</td>
            <td class="nowrap">${entry.address ? escapeHtml(entry.address) : `<span class="muted">Unknown</span>`}</td>
          </tr>`,
					)
					.join("")}</tbody>
      </table>
    </div>
    ${view.more ? `<div class="button-row"><button class="secondary-button" type="button" data-audit-more ${view.loading ? "disabled" : ""}>Show older entries</button></div>` : ""}`;
}

function retentionCard(): string {
	const settings = state.settings;

	if (!settings) {
		return "";
	}

	return `
    <section class="card">
      <h2>How long the server keeps this</h2>
      <p class="muted">Sign-in history and failed attempts are deleted after the time you set here, and so is the audit log. Shorter is better for privacy. Backups leave the sign-in history out.</p>
      <form id="retention-form" class="form-stack">
        <label>Days of sign-in history for each mailbox
          <input name="signInHistoryDays" type="number" min="1" max="365" step="1" required value="${settings.signInHistoryDays ?? 30}" />
        </label>
        <label>Browsers and app passwords listed for each mailbox
          <input name="signInHistoryRows" type="number" min="5" max="500" step="1" required value="${settings.signInHistoryRows ?? 30}" />
        </label>
        <label>Days of audit log
          <input name="auditLogDays" type="number" min="1" max="3650" step="1" required value="${settings.auditLogDays ?? 90}" />
        </label>
        <label>Most audit log entries to keep
          <input name="auditLogRows" type="number" min="100" max="1000000" step="1" required value="${settings.auditLogRows ?? 10_000}" />
        </label>
        <label class="checkbox-field">
          <input name="signInAlerts" type="checkbox" ${(settings.signInAlerts ?? true) ? "checked" : ""} />
          <span>Email people when their account signs in from a new browser, or when someone has their password but not their two-factor code</span>
        </label>
        <p class="hint">Wrong passwords never send an email. Bots try them all day, so they are only counted once a day for each mailbox and protocol. Addresses that do not belong to a mailbox are not stored at all.</p>
        <button class="primary-button" type="submit">Save</button>
      </form>
    </section>`;
}

export function auditPage(): string {
	const settings = state.settings;
	return `
    ${pageHeader("Audit log", `Who changed domains, mailboxes, licenses, API keys and server settings. Kept for ${settings?.auditLogDays ?? 90} days, at most ${formatCount(settings?.auditLogRows ?? 10_000)} entries.`)}
    <section class="card">
      <h2>Changes</h2>
      ${entriesTable()}
    </section>
    ${retentionCard()}
  `;
}

async function load(older: boolean): Promise<void> {
	if (view.loading) {
		return;
	}

	view.loading = true;

	try {
		const entries = await auditLog(state.serverUrl, older ? view.entries.at(-1)?.createdAt : undefined);
		view.entries = older ? [...view.entries, ...entries] : entries;
		view.more = entries.length === PAGE;
		view.loaded = true;
		view.loadedAt = Date.now();
		view.error = "";
	} catch (error) {
		view.error = errorMessage(error);
	} finally {
		view.loading = false;
	}

	rerender();
}

export function bindAuditPage(root: HTMLElement): void {
	if (!view.loading && (!view.loaded || Date.now() - view.loadedAt > 30_000)) {
		void load(false);
	}

	root.querySelector("[data-audit-more]")?.addEventListener("click", () => void load(true));

	onSubmit(root, "#retention-form", (data) =>
		run(async () => {
			await updateServerSettings(state.serverUrl, {
				...state.settings!,
				signInHistoryDays: Number(data.get("signInHistoryDays")),
				signInHistoryRows: Number(data.get("signInHistoryRows")),
				auditLogDays: Number(data.get("auditLogDays")),
				auditLogRows: Number(data.get("auditLogRows")),
				signInAlerts: data.get("signInAlerts") === "on",
			});
			view.loadedAt = 0;
			return "Saved";
		}),
	);
}
