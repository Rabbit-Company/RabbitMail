import { serverStats, type ServerStatsView, type StatsRange } from "../api.ts";
import { escapeHtml, formatBytes, formatCount } from "../format.ts";
import { icon } from "../icons.ts";
import { errorMessage, reload, rerender, state } from "../state.ts";
import { closeExpanded } from "../chart-tools.ts";
import { formatValue, renderTimeChart, sparkline, type TimeChart, type Unit } from "../timechart.ts";
import { bindActivity, bindCommon, pageHeader, periodFilter, statTile } from "../ui.ts";
import { endpointProblems } from "./domains.ts";

export type DashboardTab = "overview" | "mail" | "security" | "system";

const RANGE_KEY = "rabbitmail.admin.range";
const REFRESH_MS = 60_000;

const TABS: Array<{ id: DashboardTab; label: string; href: string; subtitle: string }> = [
	{ id: "overview", label: "Overview", href: "#/", subtitle: "Everything on this server at a glance" },
	{ id: "mail", label: "Mail", href: "#/dashboard/mail", subtitle: "What came in, what went out and where it ended up" },
	{ id: "security", label: "Security", href: "#/dashboard/security", subtitle: "Spam, refused mail and failed sign-ins" },
	{ id: "system", label: "Server", href: "#/dashboard/system", subtitle: "Memory, processor, storage and the outgoing queue" },
];

const RANGES: Array<{ id: StatsRange; label: string; before: string }> = [
	{ id: "24h", label: "24 hours", before: "the 24 hours before" },
	{ id: "7d", label: "7 days", before: "the 7 days before" },
	{ id: "30d", label: "30 days", before: "the 30 days before" },
];

const SERIES = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)"] as const;

const view = {
	range: RANGES.find((range) => range.id === localStorage.getItem(RANGE_KEY))?.id ?? ("24h" as StatsRange),
	stats: null as ServerStatsView | null,
	loadedAt: 0,
	attempted: null as StatsRange | null,
	loading: false,
	missing: false,
	error: "",
};

let refreshTimer: ReturnType<typeof setTimeout> | undefined;

export function dashboardTab(value: string): DashboardTab {
	return TABS.find((tab) => tab.id === value)?.id ?? "overview";
}

let stepsOpen = false;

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

	const done = [hasDomain, verified, hasMailbox, secured].filter(Boolean).length;

	return `
    <details class="card setup-guide" data-checklist ${stepsOpen ? "open" : ""}>
      <summary><h2>Getting started</h2><small>${done} of 4 done</small></summary>
      <ol class="checklist">
        ${step(hasDomain, "Add a domain", "The domain you want to receive mail for.", "#/domains", "Add domain")}
        ${step(verified, "Publish its DNS records", "Open the domain to see the records and check them.", hasDomain ? `#/domains/${encodeURIComponent(state.domains[0]!.id)}` : "#/domains", "Open domain")}
        ${step(hasMailbox, "Add a mailbox", "Pick an address and a password, and it is ready to use.", "#/mailboxes", "Add mailbox")}
        ${step(secured, "Turn on two-factor sign-in", "Ask for a code from your phone when anyone signs in to this console.", "#/settings", "Open settings")}
      </ol>
    </details>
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

type Tone = "neutral" | "good" | "bad";

interface Tile {
	label: string;
	value: string;
	detail?: string;
	series?: string;
	values?: Array<number | null>;
	change?: { current: number | null | undefined; previous: number | null | undefined; up: Tone };
	href?: string;
}

function total(stats: ServerStatsView | null, ...names: string[]): number {
	return names.reduce((sum, name) => sum + (stats?.totals[name] ?? 0), 0);
}

function before(stats: ServerStatsView | null, ...names: string[]): number {
	return names.reduce((sum, name) => sum + (stats?.previous[name] ?? 0), 0);
}

function share(part: number, whole: number): number | null {
	return whole > 0 ? (part / whole) * 100 : null;
}

function change(tile: Tile): string {
	const current = tile.change?.current;
	const previous = tile.change?.previous;

	if (current === null || current === undefined || previous === null || previous === undefined || previous <= 0) {
		return "";
	}

	const percent = ((current - previous) / previous) * 100;
	const rounded = Math.abs(percent) >= 100 ? Math.round(Math.abs(percent)) : Number(Math.abs(percent).toFixed(1));

	if (rounded === 0) {
		return `<span class="delta delta-neutral">No change</span>`;
	}

	const up = percent > 0;
	const tone = tile.change!.up === "neutral" ? "neutral" : (tile.change!.up === "good") === up ? "good" : "bad";
	const period = RANGES.find((range) => range.id === view.range)!.before;
	return `<span class="delta delta-${tone}" title="Compared with ${period}">${icon(up ? "trendUp" : "trendDown", 13)}<span class="delta-word">${up ? "Up" : "Down"} </span>${rounded}%</span>`;
}

function trendTile(tile: Tile): string {
	const line = view.stats ? sparkline(tile.values ?? (tile.series ? (view.stats.series[tile.series] ?? []) : [])) : "";
	const foot = change(tile) + line;
	const content = `
      <span>${escapeHtml(tile.label)}</span>
      <strong>${escapeHtml(tile.value)}</strong>
      ${tile.detail ? `<small>${escapeHtml(tile.detail)}</small>` : ""}
      ${foot ? `<div class="tile-foot">${foot}</div>` : ""}`;
	return tile.href
		? `<a class="stat-tile trend-tile stat-link" href="${escapeHtml(tile.href)}">${content}</a>`
		: `<article class="stat-tile trend-tile">${content}</article>`;
}

function counted(name: string, label: string, up: Tone = "neutral", detail = ""): Tile {
	const stats = view.stats;
	return {
		label,
		value: stats ? formatCount(total(stats, name)) : "",
		detail,
		series: name,
		change: { current: stats?.totals[name], previous: stats?.previous[name], up },
	};
}

function measured(name: string, label: string, unit: Unit, up: Tone = "neutral", detail = ""): Tile {
	const stats = view.stats;
	const value = stats?.totals[name];
	return {
		label,
		value: value === null || value === undefined ? "No data" : formatValue(value, unit),
		detail,
		series: name,
		change: { current: value, previous: stats?.previous[name], up },
	};
}

function chartCard(id: string, title: string, note = ""): string {
	return `
    <section class="card chart-card">
      <div class="card-heading chart-heading"><h2>${escapeHtml(title)}</h2><div class="chart-tools" data-chart-tools></div></div>
      ${note ? `<p class="muted card-note">${escapeHtml(note)}</p>` : ""}
      <div class="time-chart" data-chart="${id}" data-title="${escapeHtml(title)}"><p class="muted chart-empty">${view.missing ? "This server does not keep history" : view.error ? escapeHtml(view.error) : "Loading"}</p></div>
    </section>`;
}

function barList(title: string, note: string, rows: Array<{ label: string; value: number }>): string {
	const highest = Math.max(1, ...rows.map((row) => row.value));
	return `
    <section class="card bar-card">
      <h2>${escapeHtml(title)}</h2>
      ${note ? `<p class="muted card-note">${escapeHtml(note)}</p>` : ""}
      <ul class="bar-list">${rows
				.map(
					(row) => `
        <li>
          <span>${escapeHtml(row.label)}</span>
          <span class="bar-track"><i style="width: ${((row.value / highest) * 100).toFixed(2)}%"></i></span>
          <strong>${view.stats ? formatCount(row.value) : ""}</strong>
        </li>`,
				)
				.join("")}
      </ul>
    </section>`;
}

function line(stats: ServerStatsView, description: string, unit: Unit, kind: TimeChart["kind"], series: Array<[string, string]>, sum = false): TimeChart {
	return {
		kind,
		description,
		unit,
		sum,
		start: stats.start,
		step: stats.step,
		series: series.map(([name, label], index) => ({ label, color: SERIES[index]!, values: stats.series[name] ?? [] })),
	};
}

const SIGN_INS = ["signInWeb", "signInImap", "signInSmtp", "signInDav", "signInJmap", "signInAdmin"];
const LIMITS = ["limitedAddress", "limitedRecipient", "limitedMemory"];

function together(stats: ServerStatsView | null, names: readonly string[]): Array<number | null> {
	return (stats?.series[names[0]!] ?? []).map((_, index) => names.reduce((sum, name) => sum + (stats?.series[name]?.[index] ?? 0), 0));
}

function charts(stats: ServerStatsView): Record<string, TimeChart> {
	const combined: ServerStatsView = { ...stats, series: { ...stats.series, limited: together(stats, LIMITS), signIns: together(stats, SIGN_INS) } };
	return {
		messages: {
			...line(
				stats,
				"Mail received and sent",
				"count",
				"area",
				[
					["received", "Received"],
					["sent", "Sent"],
				],
				true,
			),
			height: 300,
		},
		incoming: line(
			stats,
			"Incoming mail by what happened to it",
			"count",
			"bars",
			[
				["received", "Inbox"],
				["junk", "Junk"],
				["rejected", "Rejected"],
				["deferred", "Asked to retry"],
			],
			true,
		),
		outgoing: line(
			stats,
			"Outgoing delivery attempts by result",
			"count",
			"bars",
			[
				["delivered", "Delivered"],
				["deliveryDeferred", "Will retry"],
				["bounced", "Bounced"],
			],
			true,
		),
		volume: line(
			stats,
			"Size of mail received and sent",
			"bytes",
			"line",
			[
				["receivedBytes", "Received"],
				["sentBytes", "Sent"],
			],
			true,
		),
		threats: line(
			combined,
			"Mail and sign-ins that were turned away",
			"count",
			"bars",
			[
				["rejected", "Rejected as spam"],
				["refusedRecipients", "Unknown recipients"],
				["limited", "Rate limited"],
				["signIns", "Failed sign-ins"],
			],
			true,
		),
		memory: line(stats, "Memory used by the server", "bytes", "line", [
			["memory", "Memory"],
			["heap", "JavaScript heap"],
		]),
		processor: line(stats, "Processor time used by the server, where 100% is one core", "percent", "area", [["cpuPercent", "Processor"]]),
		storageTime: line(stats, "Time to read and write stored mail", "ms", "line", [
			["blobReadMs", "Read"],
			["blobWriteMs", "Write"],
		]),
		database: line(stats, "Time the database takes to answer", "ms", "line", [["databaseMs", "Database"]]),
		queue: line(stats, "Outgoing deliveries waiting", "count", "line", [
			["queue", "Waiting"],
			["queueRetrying", "Retrying"],
		]),
		stored: line(stats, "Size of all stored mail", "bytes", "line", [["storage", "Stored mail"]]),
	};
}

function uptime(seconds: number): string {
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const part = (amount: number, unit: string) => `${amount} ${unit}${amount === 1 ? "" : "s"}`;
	return days > 0 ? `${part(days, "day")} ${part(hours, "hour")}` : hours > 0 ? `${part(hours, "hour")} ${part(minutes, "minute")}` : part(minutes, "minute");
}

function controls(tab: DashboardTab): string {
	return `
    <div class="dashboard-bar">
      <nav class="tab-bar" aria-label="Dashboard pages">
        ${TABS.map((item) => `<a href="${item.href}" ${item.id === tab ? `aria-current="page"` : ""}>${item.label}</a>`).join("")}
      </nav>
      <div class="dashboard-range">
        <div class="period-filter" role="group" aria-label="Time range">
          ${RANGES.map((range) => `<button type="button" data-range="${range.id}" aria-pressed="${view.range === range.id}">${range.label}</button>`).join("")}
        </div>
        <button class="secondary-button icon-only" type="button" data-refresh-stats aria-label="Refresh" title="Refresh">${icon("refresh", 16)}</button>
      </div>
    </div>`;
}

function overviewTab(): string {
	const overview = state.overview!;
	const stats = view.stats;
	const received = total(stats, "received");
	const junk = total(stats, "junk");
	const clean = share(received, received + junk);
	const range = RANGES.find((item) => item.id === view.range)!.label;

	return `
    ${checklist()}
    ${blocklisted()}
    ${unreachable()}
    <div class="stat-grid trend-grid">
      ${trendTile(counted("received", "Received", "neutral", "Mail that reached an inbox"))}
      ${trendTile(counted("sent", "Sent", "neutral", "Recipients of mail sent from here"))}
      ${trendTile({ label: "Waiting to be delivered", value: formatCount(overview.queuedDeliveries), detail: "Outgoing messages in the queue", series: "queue", href: "#/outgoing" })}
      ${trendTile({
				label: "Storage used",
				value: formatBytes(overview.storageUsedBytes),
				detail: "All stored mail",
				series: "storage",
				change: { current: stats?.totals.storage, previous: stats?.previous.storage, up: "neutral" },
			})}
    </div>
    <div class="dashboard-split">
      ${chartCard("messages", "Messages")}
      <div class="dashboard-side">
        <section class="card clean-card">
          <h2>Clean mail</h2>
          <strong class="hero-figure">${clean === null ? "No mail" : `${Number(clean.toFixed(1))}%`}</strong>
          <p class="muted">Share of delivered mail in the last ${range} that went to an inbox and not to the junk folder.</p>
        </section>
        ${barList("Turned away", "", [
					{ label: "Rejected as spam", value: total(stats, "rejected") },
					{ label: "Put in junk", value: junk },
					{ label: "Unknown recipients", value: total(stats, "refusedRecipients") },
					{ label: "Rate limited", value: total(stats, ...LIMITS) },
					{ label: "Failed sign-ins", value: total(stats, ...SIGN_INS) },
				])}
      </div>
    </div>
    <div class="stat-grid">
      ${statTile("Mailboxes", formatCount(overview.mailboxes), "", "#/mailboxes")}
      ${statTile("Domains", formatCount(overview.domains), `${formatCount(overview.verifiedDomains)} verified`, "#/domains")}
      ${statTile("Received this month", formatCount(overview.receivedThisMonth))}
      ${statTile("Sent this month", formatCount(overview.sentThisMonth))}
    </div>
    ${busiest()}
  `;
}

function mailTab(): string {
	return `
    <div class="stat-grid trend-grid">
      ${trendTile(counted("received", "Received", "neutral", "Mail that reached an inbox"))}
      ${trendTile(counted("junk", "Put in junk", "neutral", "Delivered to the junk folder"))}
      ${trendTile(counted("sent", "Sent", "neutral", "Recipients of mail sent from here"))}
      ${trendTile(counted("delivered", "Delivered", "good", "Accepted by the receiving server"))}
      ${trendTile(counted("deliveryDeferred", "Will retry", "bad", "Delivery attempts put off"))}
      ${trendTile(counted("bounced", "Bounced", "bad", "Deliveries that failed for good"))}
    </div>
    <div class="chart-grid-two">
      ${chartCard("incoming", "Incoming mail", "Rejected and asked to retry count messages that never reached a mailbox.")}
      ${chartCard("outgoing", "Outgoing deliveries", "Counted per recipient and attempt, so a retry shows up more than once.")}
    </div>
    ${chartCard("volume", "Mail volume", "Size of the messages received and sent.")}
    <section class="card">
      <div class="card-heading"><h2>Mail by day</h2>${periodFilter()}</div>
      <div class="activity-chart is-loading" data-activity-chart><p class="muted">Loading activity</p></div>
    </section>
  `;
}

function securityTab(): string {
	const stats = view.stats;
	const secure = share(total(stats, "tls"), total(stats, "tls", "plain"));
	const secureBefore = share(before(stats, "tls"), before(stats, "tls", "plain"));
	const failed = SIGN_INS;

	return `
    <div class="stat-grid trend-grid">
      ${trendTile(counted("rejected", "Rejected as spam", "neutral", "Refused before delivery"))}
      ${trendTile(counted("junk", "Put in junk", "neutral", "Delivered to the junk folder"))}
      ${trendTile({
				label: "Failed sign-ins",
				value: stats ? formatCount(total(stats, ...failed)) : "",
				detail: "Mail apps, webmail and this console",
				values: together(stats, SIGN_INS),
				change: { current: stats ? total(stats, ...failed) : null, previous: stats ? before(stats, ...failed) : null, up: "bad" },
			})}
      ${trendTile({
				label: "Rate limited",
				value: stats ? formatCount(total(stats, ...LIMITS)) : "",
				detail: "Messages asked to come back later",
				values: together(stats, LIMITS),
				change: { current: stats ? total(stats, ...LIMITS) : null, previous: stats ? before(stats, ...LIMITS) : null, up: "neutral" },
			})}
      ${trendTile({
				label: "Received over TLS",
				value: secure === null ? "No mail" : `${Number(secure.toFixed(1))}%`,
				detail: "Incoming connections that were encrypted",
				change: { current: secure, previous: secureBefore, up: "good" },
			})}
    </div>
    ${chartCard("threats", "Threats stopped")}
    <div class="chart-grid-two">
      ${barList("Failed sign-ins", "Where wrong passwords were tried.", [
				{ label: "Webmail", value: total(stats, "signInWeb") },
				{ label: "IMAP", value: total(stats, "signInImap") },
				{ label: "SMTP", value: total(stats, "signInSmtp") },
				{ label: "Calendars and contacts", value: total(stats, "signInDav") },
				{ label: "JMAP", value: total(stats, "signInJmap") },
				{ label: "This console and its API", value: total(stats, "signInAdmin") },
			])}
      ${barList("How senders were rated", "The rating RabbitMail gave each incoming message.", [
				{ label: "Trusted", value: total(stats, "trusted") },
				{ label: "Neutral", value: total(stats, "neutral") },
				{ label: "Suspicious", value: total(stats, "suspicious") },
				{ label: "Dangerous", value: total(stats, "dangerous") },
			])}
    </div>
    <p class="muted dashboard-links">Change what gets rejected in <a href="#/spam">Spam and security</a>. Changes made in this console are in the <a href="#/audit">Audit log</a>.</p>
  `;
}

function systemTab(): string {
	const stats = view.stats;

	return `
    <div class="stat-grid trend-grid">
      ${trendTile({ label: "Memory", value: stats ? formatBytes(stats.now.memoryBytes) : "", detail: "Held by the server right now", series: "memory" })}
      ${trendTile(measured("cpuPercent", "Processor", "percent", "neutral", "Average, where 100% is one core"))}
      ${trendTile(measured("databaseMs", "Database response", "ms", "bad", "Average time to answer"))}
      ${trendTile(measured("blobReadMs", "Stored mail read", "ms", "bad", "Average time to read a message"))}
      ${trendTile(measured("blobWriteMs", "Stored mail write", "ms", "bad", "Average time to save a message"))}
      ${trendTile({ label: "Running for", value: stats ? uptime(stats.now.uptimeSeconds) : "", detail: state.serverVersion ? `RabbitMail ${state.serverVersion}` : "" })}
    </div>
    <div class="chart-grid-two">
      ${chartCard("memory", "Memory")}
      ${chartCard("processor", "Processor")}
      ${chartCard("storageTime", "Stored mail response time")}
      ${chartCard("database", "Database response time")}
      ${chartCard("queue", "Outgoing queue")}
      ${chartCard("stored", "Stored mail")}
    </div>
  `;
}

export function dashboardPage(tab: DashboardTab = "overview"): string {
	if (!state.overview) {
		return "";
	}

	const current = TABS.find((item) => item.id === tab)!;
	return `
    ${pageHeader("Dashboard", current.subtitle)}
    ${controls(tab)}
    ${view.missing ? `<section class="card"><p class="muted">This server does not keep history yet. Update RabbitMail Server to see the charts.</p></section>` : ""}
    ${tab === "mail" ? mailTab() : tab === "security" ? securityTab() : tab === "system" ? systemTab() : overviewTab()}
  `;
}

async function load(refreshOverview: boolean): Promise<void> {
	if (view.loading) {
		return;
	}

	view.loading = true;
	const range = view.range;

	try {
		const [stats] = await Promise.all([serverStats(state.serverUrl, range), refreshOverview ? reload() : Promise.resolve()]);

		if (range === view.range) {
			view.stats = stats;
			view.missing = stats === null;
			view.error = "";
		}
	} catch (error) {
		view.error = errorMessage(error);
	} finally {
		view.loading = false;
		view.attempted = range;
		view.loadedAt = Date.now();
	}

	rerender();
}

function schedule(root: HTMLElement, delay: number): void {
	clearTimeout(refreshTimer);
	refreshTimer = setTimeout(
		() => {
			if (!root.isConnected) {
				return;
			}

			if (document.hidden) {
				schedule(root, REFRESH_MS);
			} else {
				void load(false);
			}
		},
		Math.max(1000, delay),
	);
}

function chooseRange(id: string): void {
	const range = RANGES.find((item) => item.id === id)?.id ?? "24h";

	if (range !== view.range) {
		view.range = range;
		localStorage.setItem(RANGE_KEY, range);
		rerender();
	}
}

export function bindDashboardPage(root: HTMLElement, tab: DashboardTab = "overview"): void {
	bindCommon(root);

	root.querySelector<HTMLDetailsElement>("[data-checklist]")?.addEventListener("toggle", (event) => {
		stepsOpen = (event.currentTarget as HTMLDetailsElement).open;
	});

	if (tab === "mail") {
		bindActivity(root, { kind: "server" });
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-range]")) {
		button.addEventListener("click", () => chooseRange(button.dataset.range ?? ""));
	}

	if (view.error || view.missing) {
		closeExpanded();
	}

	root.querySelector<HTMLButtonElement>("[data-refresh-stats]")?.addEventListener("click", (event) => {
		(event.currentTarget as HTMLButtonElement).disabled = true;
		void load(true);
	});

	const stats = view.stats;

	if (stats && stats.range === view.range) {
		const defined = charts(stats);

		for (const container of root.querySelectorAll<HTMLElement>("[data-chart]")) {
			const chart = defined[container.dataset.chart ?? ""];

			if (chart) {
				renderTimeChart(container, chart, {
					id: container.dataset.chart ?? "",
					title: container.dataset.title ?? "",
					tools: container.closest(".chart-card")?.querySelector<HTMLElement>("[data-chart-tools]") ?? null,
					ranges: { current: view.range, items: RANGES, select: chooseRange },
				});
			}
		}
	}

	root.classList.toggle("is-refreshing", Boolean(stats) && stats?.range !== view.range);
	const age = Date.now() - view.loadedAt;

	if (view.attempted === view.range && age < REFRESH_MS) {
		schedule(root, REFRESH_MS - age);
	} else if (!view.loading) {
		clearTimeout(refreshTimer);
		void load(false);
	}
}
