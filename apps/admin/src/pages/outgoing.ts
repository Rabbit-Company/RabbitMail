import {
	blocklists,
	checkBlocklists,
	outgoingQueue,
	removeQueued,
	retryQueued,
	type BlocklistReport,
	type BlocklistResult,
	type BlocklistTarget,
	type QueueEntry,
	type QueueSelection,
	type QueueView,
} from "../api.ts";
import { escapeHtml, formatBytes, formatCount, formatDate } from "../format.ts";
import { errorMessage, notify, rerender, state } from "../state.ts";
import { pageHeader, statTile } from "../ui.ts";
import { confirmDialog } from "../dialog.ts";

const LIMIT = 200;

const view = {
	queue: null as QueueView | null,
	report: null as BlocklistReport | null,
	search: "",
	loadedAt: 0,
	loading: false,
	checking: false,
	busy: false,
	error: "",
};

function plural(count: number, one: string, many: string): string {
	return `${formatCount(count)} ${count === 1 ? one : many}`;
}

function resultBadge(result: BlocklistResult): string {
	const tone = result.state === "listed" ? "critical" : result.state === "clear" ? "good" : "paused";
	const title = result.state === "unavailable" ? ` title="${escapeHtml(result.detail)}"` : "";
	return `<span class="status status-${tone}"${title}>${escapeHtml(result.name)}</span>`;
}

function targetRow(target: BlocklistTarget): string {
	const listed = target.results.filter((result) => result.state === "listed");
	return `
    <tr>
      <td class="trace-address"><strong>${escapeHtml(target.value)}</strong><small class="muted trace-direction">${escapeHtml(target.sources.join(", "))}</small></td>
      <td>
        <div class="blocklist-badges">${target.results.map(resultBadge).join("")}</div>
        ${listed
					.map(
						(result) => `
          <p class="blocklist-reason"><strong>${escapeHtml(result.name)}</strong> ${escapeHtml(result.detail)}. <a href="${escapeHtml(result.lookupUrl)}" target="_blank" rel="noopener noreferrer">Look it up and ask for removal</a></p>`,
					)
					.join("")}
      </td>
    </tr>`;
}

function routeText(report: BlocklistReport): string {
	const relay = report.relayForMailboxes
		? " Mail from mailboxes leaves through the relay host, so only forwarded mail and delivery reports leave from these addresses."
		: "";

	switch (report.route) {
		case "edges":
			return `Mail leaves through the edge servers, so their addresses are checked, together with your domains.${relay}`;
		case "relay":
			return "All mail leaves through the relay host, whose provider looks after its sending addresses, so only your domains are checked.";
		case "off":
			return "This server does not send mail itself, so only your domains are checked.";
		default:
			return `Mail leaves from this server's own addresses, so they are checked, together with your domains.${relay}`;
	}
}

function blocklistCard(): string {
	const report = view.report;

	if (!report) {
		return `<section class="card"><h2>Blocklists</h2><p class="muted">${view.error ? escapeHtml(view.error) : "Loading"}</p></section>`;
	}

	if (!report.enabled) {
		return `
      <section class="card">
        <h2>Blocklists</h2>
        <p class="muted">Blocklist checks are turned off with RABBITMAIL_BLOCKLIST_CHECKS=false.</p>
      </section>`;
	}

	const badge =
		report.checkedAt === null
			? `<span class="status status-paused">Not checked yet</span>`
			: report.listed > 0
				? `<span class="status status-critical">${report.listed === 1 ? "1 listing" : `${formatCount(report.listed)} listings`}</span>`
				: report.lists.some((list) => !list.working)
					? `<span class="status status-warning">Not fully checked</span>`
					: `<span class="status status-good">Not listed</span>`;
	const broken = report.lists.filter((list) => !list.working);
	const checking = view.checking || report.checking;

	return `
    <section class="card flush">
      <div class="card-heading"><h2>Blocklists</h2>${badge}</div>
      <p class="muted card-intro">Many receiving servers refuse or junk mail from addresses and domains on these lists, so a listing is a common reason mail suddenly stops arriving. ${escapeHtml(routeText(report))} The server checks every 6 hours.</p>
      ${
				report.targets.length > 0
					? `<div class="table-wrap"><table class="trace-table blocklist-table"><thead><tr><th>Address or domain</th><th>Lists</th></tr></thead><tbody>${report.targets.map(targetRow).join("")}</tbody></table></div>`
					: report.checkedAt
						? `<p class="muted card-intro">There was nothing to check.</p>`
						: ""
			}
      ${
				broken.length > 0
					? `<div class="card-intro blocklist-broken"><p><strong>Could not check ${broken.length === 1 ? "1 list" : `${formatCount(broken.length)} lists`}</strong></p><ul>${broken.map((list) => `<li><strong>${escapeHtml(list.name)}</strong> ${escapeHtml(list.detail)}</li>`).join("")}</ul></div>`
					: ""
			}
      ${report.notes.length > 0 ? `<ul class="card-intro muted blocklist-notes">${report.notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("")}</ul>` : ""}
      <div class="card-intro button-row blocklist-footer">
        <span class="muted">${report.checkedAt ? `Last checked ${escapeHtml(formatDate(report.checkedAt))}` : "The first check runs a few minutes after the server starts."}</span>
        <button class="secondary-button" type="button" data-blocklist-check ${checking ? "disabled" : ""}>${checking ? "Checking" : "Check now"}</button>
      </div>
    </section>`;
}

function destinationsCard(queue: QueueView): string {
	const summary = queue.summary;

	if (!summary || summary.destinations.length === 0) {
		return "";
	}

	return `
    <section class="card flush">
      <div class="card-heading"><h2>Waiting by destination</h2><button class="secondary-button" type="button" data-queue-retry-all ${view.busy ? "disabled" : ""}>Retry everything now</button></div>
      <p class="muted card-intro">The server retries on its own, waiting longer each time, and gives up after 3 days with a notice to the sender. When a destination was down and is back, retry now instead of waiting.</p>
      <div class="table-wrap">
        <table class="trace-table queue-table">
          <thead><tr><th>Destination</th><th class="numeric">Waiting</th><th>Waiting since</th><th>Last answer</th><th></th></tr></thead>
          <tbody>${summary.destinations
						.map(
							(destination) => `
            <tr>
              <td class="trace-address"><strong>${escapeHtml(destination.domain)}</strong></td>
              <td class="numeric trace-count" data-label="Waiting">${formatCount(destination.recipients)}</td>
              <td class="nowrap">${escapeHtml(formatDate(destination.oldestAt))}</td>
              <td class="trace-details">${destination.lastError ? escapeHtml(destination.lastError) : `<span class="muted">Not tried yet</span>`}</td>
              <td class="row-actions">
                <button class="text-button" type="button" data-queue-retry-domain="${escapeHtml(destination.domain)}" ${view.busy ? "disabled" : ""}>Retry now</button>
                <button class="text-button danger" type="button" data-queue-remove-domain="${escapeHtml(destination.domain)}" data-count="${destination.recipients}" ${view.busy ? "disabled" : ""}>Remove all</button>
              </td>
            </tr>`,
						)
						.join("")}</tbody>
        </table>
      </div>
      ${summary.destinations.length === 20 ? `<p class="muted card-intro">Showing the 20 destinations with the most mail waiting.</p>` : ""}
    </section>`;
}

function nextAttempt(entry: QueueEntry): string {
	if (entry.sending) {
		return `<span class="status status-paused">Sending now</span>`;
	}

	return Date.parse(entry.nextAttemptAt) <= Date.now() ? "Next try any moment" : `Next try ${escapeHtml(formatDate(entry.nextAttemptAt))}`;
}

function entriesCard(queue: QueueView): string {
	const entries = queue.entries;
	const filtered = view.search.trim() !== "";

	return `
    <section class="card">
      <h2>Messages waiting</h2>
      <form id="queue-filter" class="filter-row trace-filter">
        <input name="search" type="search" placeholder="Address, domain or message ID" value="${escapeHtml(view.search)}" aria-label="Search the queue" />
        <button class="secondary-button" type="submit">Search</button>
      </form>
      ${
				entries.length === 0
					? `<p class="muted">${filtered ? "Nothing waiting matches." : "Nothing is waiting. Every message was delivered or returned to its sender."}</p>`
					: `
      <div class="table-wrap">
        <table class="trace-table queue-table">
          <thead><tr><th>Queued</th><th>From</th><th>To</th><th>Attempts</th><th>Last answer</th><th></th></tr></thead>
          <tbody>${entries
						.map(
							(entry) => `
            <tr>
              <td class="nowrap">${escapeHtml(formatDate(entry.createdAt))}<small class="muted trace-direction">${escapeHtml(formatBytes(entry.sizeBytes))}</small></td>
              <td class="trace-address" data-label="From">${entry.sender ? escapeHtml(entry.sender) : `<span class="muted">Empty, a delivery report</span>`}</td>
              <td class="trace-address" data-label="To">${escapeHtml(entry.recipient)}</td>
              <td class="trace-details"><div class="trace-lines"><span>${entry.attempts === 0 ? "Not tried yet" : plural(entry.attempts, "attempt", "attempts")}</span><small class="muted">${nextAttempt(entry)}</small><small class="muted">Gives up ${escapeHtml(formatDate(entry.expiresAt))}</small></div></td>
              <td class="trace-details"><div class="trace-lines"><span>${entry.lastError ? escapeHtml(entry.lastError) : `<span class="muted">None yet</span>`}</span><small class="muted">Message <code>${escapeHtml(entry.headerMessageId)}</code></small></div></td>
              <td class="row-actions">
                <button class="text-button" type="button" data-queue-retry="${escapeHtml(entry.id)}" ${view.busy || entry.sending ? "disabled" : ""}>Retry now</button>
                <button class="text-button danger" type="button" data-queue-remove="${escapeHtml(entry.id)}" data-recipient="${escapeHtml(entry.recipient)}" ${view.busy || entry.sending ? "disabled" : ""}>Remove</button>
              </td>
            </tr>`,
						)
						.join("")}</tbody>
        </table>
      </div>
      ${entries.length === LIMIT ? `<p class="muted">Showing the oldest ${formatCount(LIMIT)}. Search to find others.</p>` : ""}`
			}
    </section>`;
}

function queueSection(): string {
	const queue = view.queue;

	if (!queue) {
		return view.report ? `<section class="card"><p class="muted">${view.error ? escapeHtml(view.error) : "Loading the queue"}</p></section>` : "";
	}

	if (!queue.available) {
		return `
      <section class="card">
        <h2>Queue</h2>
        <p class="muted">This server does not send mail itself, so nothing waits here. Turn on RABBITMAIL_SMTP_OUTBOUND_ENABLED to send mail from mailboxes.</p>
      </section>`;
	}

	const summary = queue.summary;
	return `
    <div class="stat-grid">
      ${statTile("Waiting to be delivered", formatCount(summary?.recipients ?? 0), summary ? plural(summary.messages, "message", "messages") : "")}
      ${statTile("Waiting since", summary?.oldestAt ? formatDate(summary.oldestAt) : "Nothing waiting")}
      ${statTile("Destinations", formatCount(summary?.destinations.length ?? 0), summary && summary.destinations.length === 20 ? "Top 20 shown" : "")}
    </div>
    ${destinationsCard(queue)}
    ${entriesCard(queue)}`;
}

export function outgoingPage(): string {
	return `
    ${pageHeader("Outgoing mail", "Mail waiting to be sent, and whether other servers trust the addresses and domains it comes from.", `<button class="secondary-button" type="button" data-outgoing-refresh ${view.loading ? "disabled" : ""}>Refresh</button>`)}
    ${blocklistCard()}
    ${queueSection()}
  `;
}

async function load(): Promise<void> {
	if (view.loading) {
		return;
	}

	view.loading = true;

	try {
		const [queue, report] = await Promise.all([outgoingQueue(state.serverUrl, view.search), blocklists(state.serverUrl)]);
		view.queue = queue;
		view.report = report;
		view.loadedAt = Date.now();
		view.error = "";
	} catch (error) {
		view.error = errorMessage(error);
	} finally {
		view.loading = false;
	}

	rerender();
}

async function act(action: () => Promise<number>, done: (count: number) => string): Promise<void> {
	view.busy = true;
	rerender();

	try {
		notify("success", done(await action()));
	} catch (error) {
		notify("error", errorMessage(error));
	} finally {
		view.busy = false;
	}

	view.loadedAt = 0;
	await load();
}

function retry(selection: QueueSelection): void {
	void act(
		() => retryQueued(state.serverUrl, selection),
		(count) => (count === 0 ? "Nothing to retry, it may be sending right now" : `Retrying ${plural(count, "delivery", "deliveries")} now`),
	);
}

function remove(selection: Exclude<QueueSelection, { all: true }>, title: string, message: string): void {
	void confirmDialog({ title, message, confirm: "Remove", danger: true }).then((confirmed) => {
		if (!confirmed) {
			return;
		}

		void act(
			() => removeQueued(state.serverUrl, selection),
			(count) => (count === 0 ? "Nothing was removed, it may be sending right now or delivered already" : `Removed ${plural(count, "delivery", "deliveries")}`),
		);
	});
}

export function bindOutgoingPage(root: HTMLElement): void {
	if (!view.loading && Date.now() - view.loadedAt > 15_000) {
		void load();
	}

	root.querySelector("[data-outgoing-refresh]")?.addEventListener("click", () => void load());

	root.querySelector("[data-blocklist-check]")?.addEventListener("click", async () => {
		view.checking = true;
		rerender();

		try {
			view.report = await checkBlocklists(state.serverUrl);
			notify("success", view.report.listed > 0 ? "Checked, and something is listed" : "Checked");
		} catch (error) {
			notify("error", errorMessage(error));
		} finally {
			view.checking = false;
		}

		rerender();
	});

	root.querySelector<HTMLFormElement>("#queue-filter")?.addEventListener("submit", (event) => {
		event.preventDefault();
		view.search = String(new FormData(event.currentTarget as HTMLFormElement).get("search") ?? "").slice(0, 320);
		view.loadedAt = 0;
		void load();
	});

	root.querySelector("[data-queue-retry-all]")?.addEventListener("click", () => retry({ all: true }));

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-queue-retry-domain]")) {
		button.addEventListener("click", () => retry({ domain: button.dataset.queueRetryDomain! }));
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-queue-retry]")) {
		button.addEventListener("click", () => retry({ ids: [button.dataset.queueRetry!] }));
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-queue-remove-domain]")) {
		button.addEventListener("click", () => {
			const count = Number(button.dataset.count ?? "0");
			remove(
				{ domain: button.dataset.queueRemoveDomain! },
				`Remove all ${plural(count, "message", "messages")} waiting for ${button.dataset.queueRemoveDomain}?`,
				"They will not be sent, and the senders are not told.",
			);
		});
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-queue-remove]")) {
		button.addEventListener("click", () =>
			remove({ ids: [button.dataset.queueRemove!] }, `Remove the message to ${button.dataset.recipient}?`, "It will not be sent, and the sender is not told."),
		);
	}
}
