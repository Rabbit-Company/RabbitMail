import { mailTrace, updateServerSettings, type MailTraceEntry, type MailTraceFilter, type MailTraceSettings } from "../api.ts";
import { escapeHtml, formatBytes, formatCount, formatDate } from "../format.ts";
import { errorMessage, rerender, run, state } from "../state.ts";
import { onSubmit, pageHeader } from "../ui.ts";

const view = {
	entries: [] as MailTraceEntry[],
	settings: null as MailTraceSettings | null,
	filter: { search: "", direction: "", problems: false } as MailTraceFilter,
	loaded: false,
	loadedAt: 0,
	loading: false,
	more: true,
	error: "",
};

const PAGE = 100;

const RESULTS: Record<string, { label: string; tone: "good" | "warning" | "paused" | "critical" }> = {
	stored: { label: "Stored", tone: "good" },
	delivered: { label: "Delivered", tone: "good" },
	relayed: { label: "Relayed", tone: "good" },
	report: { label: "Report stored", tone: "good" },
	junk: { label: "Junk", tone: "warning" },
	partial: { label: "Partly stored", tone: "warning" },
	deferred: { label: "Deferred", tone: "warning" },
	queued: { label: "Queued", tone: "paused" },
	rejected: { label: "Rejected", tone: "critical" },
	refused: { label: "Refused", tone: "critical" },
	failed: { label: "Failed", tone: "critical" },
	bounced: { label: "Bounced", tone: "critical" },
	dropped: { label: "Dropped", tone: "critical" },
	removed: { label: "Removed", tone: "critical" },
	"over-limit": { label: "Over limit", tone: "critical" },
};

function resultBadge(result: string): string {
	const known = RESULTS[result] ?? { label: result || "Unknown", tone: "paused" as const };
	return `<span class="status status-${known.tone}">${escapeHtml(known.label)}</span>`;
}

function senderCell(entry: MailTraceEntry): string {
	if (entry.sender) {
		return escapeHtml(entry.sender);
	}

	return `<span class="muted">${entry.result === "refused" && entry.via ? "Not passed on by the edge server" : "Empty, a delivery report"}</span>`;
}

function detailsCell(entry: MailTraceEntry): string {
	const lines: string[] = [];

	if (entry.detail) {
		lines.push(`<span>${escapeHtml(entry.detail)}</span>`);
	}

	if (entry.remote) {
		lines.push(`<small class="muted">From ${escapeHtml(entry.remote)}${entry.helo ? `, calling itself ${escapeHtml(entry.helo)}` : ""}</small>`);
	}

	const facts = [
		entry.via ? `Through ${escapeHtml(entry.via)}` : "",
		entry.tls === null ? "" : entry.tls ? "Encrypted with TLS" : "Not encrypted",
		entry.rating ? `Rated ${escapeHtml(entry.rating)}` : "",
		entry.attempt !== null ? `Attempt ${formatCount(entry.attempt)}` : "",
		entry.bytes !== null ? formatBytes(entry.bytes) : "",
	].filter(Boolean);

	if (facts.length > 0) {
		lines.push(`<small class="muted">${facts.join(", ")}</small>`);
	}

	if (entry.messageId) {
		lines.push(`<small class="muted">Message <code>${escapeHtml(entry.messageId)}</code></small>`);
	}

	return lines.length > 0 ? `<div class="trace-lines">${lines.join("")}</div>` : `<span class="muted">None</span>`;
}

function entriesTable(): string {
	if (!view.loaded) {
		return `<p class="muted">${view.error ? escapeHtml(view.error) : "Loading the mail trace"}</p>`;
	}

	if (view.entries.length === 0) {
		const filtered = view.filter.search.trim() || view.filter.direction || view.filter.problems;
		return `<p class="muted">${
			filtered
				? "Nothing matches. If you are looking for a message that never arrived, no entry means the sending server has not reached this server or its edge servers yet."
				: view.settings?.mailTraceDays === 0
					? "The mail trace is turned off."
					: "No mail has been received or sent yet."
		}</p>`;
	}

	return `
    <div class="table-wrap">
      <table class="trace-table">
        <thead><tr><th>Time</th><th>Result</th><th>From</th><th>To</th><th>Details</th></tr></thead>
        <tbody>${view.entries
					.map(
						(entry) => `
          <tr>
            <td class="nowrap">${escapeHtml(formatDate(entry.createdAt))}<small class="muted trace-direction">${entry.direction === "in" ? "Incoming" : "Outgoing"}</small></td>
            <td>${resultBadge(entry.result)}</td>
            <td class="trace-address" data-label="From">${senderCell(entry)}</td>
            <td class="trace-address" data-label="To">${entry.recipients.length > 0 ? entry.recipients.map(escapeHtml).join("<br />") : `<span class="muted">None</span>`}</td>
            <td class="trace-details">${detailsCell(entry)}</td>
          </tr>`,
					)
					.join("")}</tbody>
      </table>
    </div>
    ${view.more ? `<div class="button-row"><button class="secondary-button" type="button" data-trace-more ${view.loading ? "disabled" : ""}>Show older entries</button></div>` : ""}`;
}

function filterForm(): string {
	const filter = view.filter;
	return `
    <form id="trace-filter" class="filter-row trace-filter">
      <input name="search" type="search" placeholder="Address, domain, server or message ID" value="${escapeHtml(filter.search)}" aria-label="Search the mail trace" />
      <select name="direction" aria-label="Direction">
        <option value="" ${filter.direction === "" ? "selected" : ""}>Incoming and outgoing</option>
        <option value="in" ${filter.direction === "in" ? "selected" : ""}>Incoming only</option>
        <option value="out" ${filter.direction === "out" ? "selected" : ""}>Outgoing only</option>
      </select>
      <label class="checkbox-field"><input name="problems" type="checkbox" ${filter.problems ? "checked" : ""} /><span>Only problems</span></label>
      <button class="secondary-button" type="submit">Search</button>
    </form>`;
}

function retentionCard(): string {
	const settings = view.settings;

	if (!settings || !state.settings) {
		return "";
	}

	return `
    <section class="card">
      <h2>How long the server keeps this</h2>
      <p class="muted">The trace holds addresses, server names, network addresses and results, never subjects or message content. It is left out of backups. Shorter is better for privacy.</p>
      <form id="trace-retention-form" class="form-stack">
        <label>Days to keep, 0 turns the trace off
          <input name="mailTraceDays" type="number" min="0" max="90" step="1" required value="${settings.mailTraceDays}" />
        </label>
        <label>Most entries to keep
          <input name="mailTraceRows" type="number" min="1000" max="1000000" step="1" required value="${settings.mailTraceRows}" />
        </label>
        <button class="primary-button" type="submit">Save</button>
      </form>
    </section>`;
}

function subtitle(): string {
	const settings = view.settings;

	if (!settings) {
		return "Mail this server received, refused, sent or is still retrying, without its content.";
	}

	return settings.mailTraceDays === 0
		? "Turned off, so nothing is recorded. Turn it on below."
		: `Mail this server received, refused, sent or is still retrying, without its content. Kept for ${formatCount(settings.mailTraceDays)} ${settings.mailTraceDays === 1 ? "day" : "days"}, at most ${formatCount(settings.mailTraceRows)} entries.`;
}

export function tracePage(): string {
	return `
    ${pageHeader("Mail trace", subtitle(), `<button class="secondary-button" type="button" data-trace-refresh ${view.loading ? "disabled" : ""}>Refresh</button>`)}
    <section class="card">
      <h2>Finding a missing message</h2>
      <p class="muted">Search for the recipient address. A refused or rejected entry says why the message was turned away. A deferred entry means the sender retries on its own, often for several days. No entry at all means the sending server never reached this server or its edge servers, so look at the sender's side, such as a delivery delay notice in their mailbox, or at the domain's DNS records.</p>
    </section>
    ${filterForm()}
    <section class="card">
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
		const result = await mailTrace(state.serverUrl, view.filter, older ? view.entries.at(-1)?.createdAt : undefined);
		view.entries = older ? [...view.entries, ...result.entries] : result.entries;
		view.settings = result.settings;
		view.more = result.entries.length === PAGE;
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

function readFilter(form: HTMLFormElement): MailTraceFilter {
	const data = new FormData(form);
	const direction = data.get("direction");
	return {
		search: String(data.get("search") ?? "").slice(0, 320),
		direction: direction === "in" || direction === "out" ? direction : "",
		problems: data.get("problems") === "on",
	};
}

export function bindTracePage(root: HTMLElement): void {
	if (!view.loading && (!view.loaded || Date.now() - view.loadedAt > 30_000)) {
		void load(false);
	}

	root.querySelector("[data-trace-more]")?.addEventListener("click", () => void load(true));
	root.querySelector("[data-trace-refresh]")?.addEventListener("click", () => void load(false));

	const form = root.querySelector<HTMLFormElement>("#trace-filter");
	const apply = () => {
		if (form) {
			view.filter = readFilter(form);
			void load(false);
		}
	};
	form?.addEventListener("submit", (event) => {
		event.preventDefault();
		apply();
	});

	for (const control of form?.querySelectorAll<HTMLInputElement | HTMLSelectElement>("select, input[type=checkbox]") ?? []) {
		control.addEventListener("change", apply);
	}

	onSubmit(root, "#trace-retention-form", (data) =>
		run(async () => {
			await updateServerSettings(state.serverUrl, {
				...state.settings!,
				mailTraceDays: Number(data.get("mailTraceDays")),
				mailTraceRows: Number(data.get("mailTraceRows")),
			});
			view.loadedAt = 0;
			view.loaded = false;
			void load(false);
			return "Saved";
		}),
	);
}
