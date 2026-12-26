import { addEdge, edgeActivity, edges, removeEdge, updateEdgeSettings, type EdgeServer, type EdgeTrafficDay } from "../api.ts";
import { renderChart, type ChartSpec } from "../chart.ts";
import { escapeHtml, formatBytes, formatCount, formatDate } from "../format.ts";
import { errorMessage, rerender, run, setPeriod, state } from "../state.ts";
import { bindCommon, breadcrumb, chartCard, emptyState, onSubmit, pageHeader, periodFilter, statTile } from "../ui.ts";

interface EdgeChartDay {
	day: string;
	accepted: number;
	refused: number;
	deferred: number;
	held: number;
	connections: number;
}

const EDGE_CHART: ChartSpec<EdgeChartDay> = {
	description: "Mail accepted and refused by this edge server per day",
	lines: [
		{ key: "accepted", label: "Accepted", color: "var(--series-1)" },
		{ key: "refused", label: "Refused", color: "var(--series-2)" },
	],
	extras: [
		{ key: "deferred", label: "Deferred", detail: "Deferred, senders retry later" },
		{ key: "held", label: "Held", detail: "Held on the edge while this server was away" },
		{ key: "connections", label: "Connections" },
	],
};

interface SendingChartDay {
	day: string;
	sent: number;
	failed: number;
	deferred: number;
}

const SENDING_CHART: ChartSpec<SendingChartDay> = {
	description: "Mail this edge server delivered for you and mail it could not deliver per day",
	lines: [
		{ key: "sent", label: "Delivered", color: "var(--series-1)" },
		{ key: "failed", label: "Bounced", color: "var(--series-2)" },
	],
	extras: [{ key: "deferred", label: "Deferred", detail: "Deferred, RabbitMail retries later" }],
};

const REFRESH_MS = 15_000;

function edgeStatus(edge: EdgeServer): string {
	switch (edge.status.state) {
		case "online":
			return `<span class="status status-good">Online</span>`;
		case "connecting":
			return `<span class="status status-warning">Connecting</span>`;
		default:
			return `<span class="status status-critical">Offline</span>`;
	}
}

function latency(edge: EdgeServer): string {
	return edge.status.state === "online" && edge.status.latencyMs !== null ? `${formatCount(edge.status.latencyMs)} ms` : "Not connected";
}

function refused(edge: EdgeServer): number {
	return edge.trafficThisMonth.refused + edge.trafficThisMonth.recipientsRefused;
}

function edgeRow(edge: EdgeServer): string {
	return `
    <tr>
      <td>
        <a class="row-link" href="#/edges/${encodeURIComponent(edge.id)}">${escapeHtml(edge.name)}</a>
        ${edge.name !== edge.hostname ? `<small class="muted">${escapeHtml(edge.hostname)}</small>` : ""}
      </td>
      <td>${edgeStatus(edge)}</td>
      <td class="numeric">${escapeHtml(latency(edge))}</td>
      <td class="numeric">${formatCount(edge.trafficThisMonth.accepted)}</td>
      <td class="numeric">${formatCount(refused(edge))}</td>
      <td class="numeric">${formatCount(edge.trafficThisMonth.deferred)}</td>
      <td class="numeric">${formatCount(edge.trafficThisMonth.sent)}</td>
    </tr>
  `;
}

function setupGuide(open: boolean): string {
	return `
    <details class="card setup-guide" ${open ? "open" : ""}>
      <summary><h2>Set up an edge server</h2><small>Five steps on a small VPS</small></summary>
      <ol class="guide-steps">
        <li>
          <strong>Rent a small VPS that allows mail on port 25.</strong>
          <p>Give it a host name such as <code>mx1.example.com</code> with A and AAAA records, ask the provider to set its reverse DNS to the same name, and open ports 25, 80 and 8025. Open 993, 465 and 587 too if mail apps should connect through it.</p>
        </li>
        <li>
          <strong>Start the edge.</strong>
          <p>Put the two files from <code>rabbitmail-edge-deploy.zip</code> on the VPS, set <code>EDGE_HOSTNAME</code> in its <code>.env</code> and run <code>docker compose up -d</code>. The edge gets its certificate from Let's Encrypt on its own over port 80. Then <code>docker compose logs edge</code> shows the pairing code.</p>
        </li>
        <li>
          <strong>Add it here.</strong>
          <p>Enter the host name and the pairing code. This server connects to the edge, so your own network needs no open ports.</p>
        </li>
        <li>
          <strong>Publish the new MX records.</strong>
          <p>Each domain page then lists the edge servers as its MX hosts.</p>
        </li>
        <li>
          <strong>Send through the edges if your home network blocks port 25.</strong>
          <p>Turn on sending under Edge settings on this page and publish the new SPF record from each domain page. Receivers check that the reverse DNS of the edge address matches its host name.</p>
        </li>
      </ol>
    </details>
  `;
}

function settingsCard(): string {
	const settings = state.edgeSettings;
	const ready = state.edges.filter((edge) => edge.status.state === "online" && edge.status.sendsMail).length;
	const relay = state.relay?.relay;
	const relayHint = !relay?.enabled
		? ""
		: relay.relayForwarded
			? " All outgoing mail goes through the relay under Settings, so this has no effect while the relay is on."
			: " Mail from mailboxes goes through the relay under Settings, so only forwarded mail and returned bounces use the edge servers.";
	const sendingHint = !settings.outboundAvailable
		? "Outgoing mail is turned off on this server."
		: settings.sendThroughEdges
			? `${
					ready > 0
						? `${formatCount(ready)} edge ${ready === 1 ? "server is" : "servers are"} ready to send. RabbitMail picks the least busy one and queues mail while none is online.`
						: "No edge server is ready to send. RabbitMail keeps outgoing mail queued until one comes online."
				}${relayHint}`
			: relay?.enabled
				? relay.relayForwarded
					? "All outgoing mail goes through the relay under Settings, so this has no effect while the relay is on."
					: "Mail from mailboxes goes through the relay under Settings. Forwarded mail and returned bounces leave from this server itself. Turn this on to send them through the edge servers instead."
				: "This server delivers outgoing mail itself. Turn this on when your network blocks port 25 or has a poor reputation, then update SPF on each domain page.";

	return `
    <section class="card">
      <h2>Edge settings</h2>
      <form id="edge-settings-form" class="form-stack">
        <label class="checkbox-field">
          <input name="sendThroughEdges" type="checkbox" ${settings.sendThroughEdges ? "checked" : ""} ${settings.outboundAvailable ? "" : "disabled"} />
          <span>Send outgoing mail through the edge servers</span>
        </label>
        <p class="hint">${sendingHint}</p>
        <label class="checkbox-field">
          <input name="holdMail" type="checkbox" ${settings.holdMail ? "checked" : ""} />
          <span>Let edge servers hold mail while this server is away</span>
        </label>
        <p class="hint">${
					settings.holdMail
						? "Edge servers accept mail for existing addresses during an outage, seal it to a key only this server has, and pass it on when the link returns."
						: "Senders retry on their own during an outage, usually for several days. Holding mail on the edges covers longer outages and gets mail in sooner."
				}</p>
        <button class="secondary-button" type="submit">Save</button>
      </form>
    </section>
  `;
}

function edgeDialog(): string {
	return `
    <dialog id="edge-dialog" class="dialog">
      <form id="edge-form" class="form-stack">
        <h2>Add edge server</h2>
        <label>Address
          <input name="address" type="text" inputmode="url" autocomplete="off" spellcheck="false" placeholder="mx1.example.com" required />
        </label>
        <label>Pairing code
          <input name="pairingCode" type="text" autocomplete="off" spellcheck="false" placeholder="rme_" required />
        </label>
        <label>Name <span class="muted">optional</span>
          <input name="name" type="text" autocomplete="off" maxlength="100" placeholder="Frankfurt" />
        </label>
        <p class="hint">RabbitMail checks the address and the code before it saves the edge server.</p>
        <div class="dialog-actions">
          <button class="text-button" type="button" data-close-dialog>Cancel</button>
          <button class="primary-button" type="submit">Add edge server</button>
        </div>
      </form>
    </dialog>
  `;
}

export function edgesPage(): string {
	const online = state.edges.filter((edge) => edge.status.state === "online").length;

	return `
    ${pageHeader(
			"Edge servers",
			state.edges.length === 0
				? "Servers that receive mail on the internet and pass it to this one"
				: `${formatCount(online)} of ${formatCount(state.edges.length)} online`,
			`<button class="primary-button" type="button" data-open-dialog="edge-dialog">Add edge server</button>`,
		)}
    <section class="card flush">
      ${
				state.edges.length === 0
					? emptyState(
							"No edge servers yet",
							"An edge server on a VPS can take your MX records, so this server can run at home without open ports.",
							`<button class="primary-button" type="button" data-open-dialog="edge-dialog">Add edge server</button>`,
						)
					: `<div class="table-wrap"><table>
            <thead><tr><th>Edge server</th><th>Status</th><th class="numeric">Latency</th><th class="numeric">Accepted this month</th><th class="numeric">Refused</th><th class="numeric">Deferred</th><th class="numeric">Sent this month</th></tr></thead>
            <tbody>${state.edges.map(edgeRow).join("")}</tbody>
          </table></div>`
			}
    </section>
    ${state.edges.length > 0 ? settingsCard() : ""}
    ${setupGuide(state.edges.length === 0)}
    ${edgeDialog()}
  `;
}

function statusKey(list: EdgeServer[]): string {
	return list.map((edge) => `${edge.id}:${edge.status.state}:${edge.status.sendsMail}:${edge.status.error ?? ""}`).join("|");
}

function keepFresh(root: HTMLElement): void {
	const timer = setInterval(async () => {
		if (!root.isConnected) {
			clearInterval(timer);
			return;
		}

		if (document.hidden || root.querySelector("dialog[open]") || root.contains(document.activeElement)) {
			return;
		}

		try {
			const next = await edges(state.serverUrl);
			const changed = statusKey(next.edges) !== statusKey(state.edges);
			state.edges = next.edges;
			state.edgeSettings = next.settings;

			if (changed && root.isConnected) {
				rerender();
			}
		} catch {
			return;
		}
	}, REFRESH_MS);
}

export function bindEdgesPage(root: HTMLElement): void {
	bindCommon(root);
	keepFresh(root);
	onSubmit(root, "#edge-settings-form", (data) =>
		run(async () => {
			const before = state.edgeSettings;
			const next = await updateEdgeSettings(state.serverUrl, {
				sendThroughEdges: before.outboundAvailable && data.get("sendThroughEdges") === "on",
				holdMail: data.get("holdMail") === "on",
			});
			state.edgeSettings = next;
			return next.sendThroughEdges !== before.sendThroughEdges ? "Edge settings saved. Update SPF on each domain page." : "Edge settings saved";
		}),
	);
	onSubmit(root, "#edge-form", async (data) => {
		let createdId = "";
		await run(
			async () => {
				const created = await addEdge(
					state.serverUrl,
					String(data.get("name") ?? ""),
					String(data.get("address") ?? ""),
					String(data.get("pairingCode") ?? ""),
				);
				createdId = created.id;
				return `${created.name} was added. Publish its MX records from each domain page.`;
			},
			{ navigate: () => (createdId ? `#/edges/${encodeURIComponent(createdId)}` : "#/edges") },
		);
	});
}

function detail(label: string, value: string): string {
	return `<div><dt>${escapeHtml(label)}</dt><dd>${value}</dd></div>`;
}

export function edgePage(id: string): string {
	const edge = state.edges.find((candidate) => candidate.id === id);

	if (!edge) {
		return `${breadcrumb("#/edges", "Edge servers")}${emptyState("Edge server not found", "It may have been removed.")}`;
	}

	const status = edge.status;
	const traffic = edge.trafficThisMonth;

	return `
    ${breadcrumb("#/edges", "Edge servers")}
    ${pageHeader(edge.name, `Added ${formatDate(edge.createdAt)}`, edgeStatus(edge))}
    ${
			status.state !== "online" && status.error
				? `<div class="notice notice-error" role="status"><span>${escapeHtml(status.error)}. RabbitMail keeps trying to reconnect, and senders retry their mail meanwhile.</span></div>`
				: ""
		}
    <div class="stat-grid">
      ${statTile("Latency", latency(edge), status.connectedAt ? `Connected since ${formatDate(status.connectedAt)}` : "")}
      ${statTile("Accepted this month", formatCount(traffic.accepted), traffic.held > 0 ? `${formatBytes(traffic.bytes)}, ${formatCount(traffic.held)} held while away` : formatBytes(traffic.bytes))}
      ${statTile("Refused this month", formatCount(refused(edge)), `${formatCount(traffic.recipientsRefused)} for unknown addresses`)}
      ${statTile("Deferred this month", formatCount(traffic.deferred), "Senders retry these")}
      ${statTile("Sent this month", formatCount(traffic.sent), `${formatCount(traffic.sendFailed)} bounced, ${formatCount(traffic.sendDeferred)} deferred`)}
    </div>
    ${periodFilter()}
    ${chartCard("Incoming mail")}
    <section class="card">
      <h2>Outgoing mail</h2>
      <div class="activity-chart is-loading" data-sending-chart><p class="muted">Loading activity</p></div>
    </section>
    <div class="two-columns">
      <section class="card">
        <h2>Connection</h2>
        <dl class="detail-list">
          ${detail("Mail host name", `<code>${escapeHtml(edge.hostname)}</code>`)}
          ${detail("Link address", `<code>${escapeHtml(edge.address)}</code>`)}
          ${detail("Edge version", escapeHtml(status.version ?? "Unknown until it connects"))}
          ${detail("Sends mail", status.state === "online" ? (status.sendsMail ? "Yes" : "No, sending is turned off on the edge") : "Unknown until it connects")}
          ${detail("Mail apps", status.state === "online" ? (status.relaysMailApps ? `${formatCount(status.mailAppConnections)} connected now` : "Not passed on by this edge") : "Unknown until it connects")}
          ${detail("Last heard from", escapeHtml(status.lastSeenAt ? formatDate(status.lastSeenAt) : "Not yet"))}
          ${detail("Last SMTP connection", lastConnection(edge))}
        </dl>
      </section>
      <section class="card">
        <h2>Remove edge server</h2>
        <p class="muted">Take its MX record out of DNS first and wait a day, so no sender still delivers to it. Removing it here ends the link and deletes its statistics.</p>
        <button class="danger-button" type="button" data-remove-edge>Remove ${escapeHtml(edge.name)}</button>
      </section>
    </div>
  `;
}

function lastConnection(edge: EdgeServer): string {
	const QUIET_MS = 60 * 60 * 1000;

	if (!edge.lastConnectionAt) {
		return escapeHtml(edge.status.state === "online" ? "None since this server started" : "Unknown until it connects");
	}

	const quiet = Date.now() - Date.parse(edge.lastConnectionAt) > QUIET_MS;
	return `${escapeHtml(formatDate(edge.lastConnectionAt))}${
		quiet
			? `<small class="muted edge-quiet">Mail servers and bots connect to port 25 all day, so a quiet hour can mean a firewall in front of this edge blocks it.</small>`
			: ""
	}`;
}

function chartDays(data: EdgeTrafficDay[]): EdgeChartDay[] {
	return data.map((day) => ({
		day: day.day,
		accepted: day.accepted,
		refused: day.refused + day.recipientsRefused,
		deferred: day.deferred,
		held: day.held,
		connections: day.connections,
	}));
}

export function bindEdgePage(root: HTMLElement, id: string): void {
	bindCommon(root);
	const edge = state.edges.find((candidate) => candidate.id === id);

	if (!edge) {
		return;
	}

	keepFresh(root);

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-period]")) {
		button.addEventListener("click", () => {
			setPeriod(Number(button.dataset.period));
			rerender();
		});
	}

	const incoming = root.querySelector<HTMLElement>("[data-activity-chart]");
	const outgoing = root.querySelector<HTMLElement>("[data-sending-chart]");
	const containers = [incoming, outgoing].filter((container): container is HTMLElement => container !== null);

	edgeActivity(state.serverUrl, id, state.period)
		.then((data) => {
			if (incoming?.isConnected) {
				renderChart(incoming, EDGE_CHART, chartDays(data));
			}

			if (outgoing?.isConnected) {
				renderChart(
					outgoing,
					SENDING_CHART,
					data.map((day) => ({
						day: day.day,
						sent: day.sent,
						failed: day.sendFailed,
						deferred: day.sendDeferred,
					})),
				);
			}
		})
		.catch((error: unknown) => {
			for (const container of containers) {
				container.classList.remove("is-loading");
				container.innerHTML = `<p class="muted">${escapeHtml(errorMessage(error))}</p>`;
			}
		});

	root.querySelector("[data-remove-edge]")?.addEventListener("click", () =>
		run(
			async () => {
				await removeEdge(state.serverUrl, id);
				return `${edge.name} was removed`;
			},
			{
				confirm: {
					title: `Remove ${edge.name}?`,
					message: "Mail that still arrives there will be deferred until you remove its MX record.",
					confirm: "Remove edge server",
					danger: true,
				},
				navigate: "#/edges",
			},
		),
	);
}
