import {
	ApiError,
	clusterState,
	createClusterJoinCode,
	disableCluster,
	enableCluster,
	joinCluster,
	makeClusterLeader,
	removeClusterMember,
	type ClusterMember,
	type ClusterSetup,
	type ClusterView,
} from "../api.ts";
import { confirmDialog } from "../dialog.ts";
import { escapeHtml, formatCount } from "../format.ts";
import { errorMessage, notify, reload, rerender, run, state } from "../state.ts";
import { bindCommon, emptyState, onSubmit, pageHeader, statTile } from "../ui.ts";

const REFRESH_MS = 5000;
const BEHIND_LIMIT = 100;
const CLOCK_LIMIT_MS = 2000;
const RESTART_WAIT_MS = 90_000;
const WITNESS_PORT = 8026;
const WITNESS_RELEASES = "https://github.com/Rabbit-Company/Cluster-JS/releases/latest";
let restarting: string | null = null;

const SUBTITLE = "Several RabbitMail servers that hold the same data and take over for each other";

function confirmFields(): string {
	return `
          <label>Your password
            <input name="password" type="password" autocomplete="current-password" required />
          </label>
          ${
						state.twoFactor?.enabled
							? `<label>Code from your authenticator app or a recovery code
            <input name="code" type="text" autocomplete="one-time-code" spellcheck="false" autocapitalize="off" required />
          </label>`
							: ""
					}`;
}

function confirmValues(data: FormData): [string, string | undefined] {
	return [String(data.get("password") ?? ""), state.twoFactor?.enabled ? String(data.get("code") ?? "").trim() : undefined];
}

function sleep(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function afterChange(selfRestart: boolean, wanted: boolean, waiting: string, done: string): Promise<void> {
	if (!selfRestart) {
		notify("success", "Saved. Restart the server to finish.");
		return;
	}

	restarting = waiting;
	rerender();
	const deadline = Date.now() + RESTART_WAIT_MS;
	let outcome: "done" | "signed-out" | "late" = "late";
	await sleep(1500);

	while (Date.now() < deadline) {
		try {
			if ((await clusterState(state.serverUrl)).enabled === wanted) {
				outcome = "done";
				break;
			}
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) {
				outcome = "signed-out";
				break;
			}
		}

		await sleep(1000);
	}

	restarting = null;

	if (outcome === "signed-out") {
		state.session = null;
		notify("success", done);
	} else if (outcome === "done") {
		await reload().catch(() => undefined);
		notify("success", done);
	} else {
		notify("error", "The server did not come back in time. Look at its log.");
	}

	rerender();
}

async function change(action: () => Promise<boolean>, wanted: boolean, waiting: string, done: string): Promise<void> {
	try {
		await afterChange(await action(), wanted, waiting, done);
	} catch (error) {
		notify("error", errorMessage(error));
	}
}

function setupForms(setup: ClusterSetup): string {
	if (!setup.available) {
		return `<div class="notice notice-error" role="status"><span>${escapeHtml(setup.reason ?? "A cluster cannot be turned on for this server.")}</span></div>`;
	}

	if (setup.locked) {
		return `<section class="card"><p class="hint">RABBITMAIL_CLUSTER is set to false in the environment of this server. Remove that setting to manage the cluster here.</p></section>`;
	}

	return `
    <section class="card">
      <h2>Start a cluster with this server</h2>
      <p class="muted">Everything this server holds stays and becomes the start of the cluster. The server restarts, which takes a few seconds.</p>
      <form id="cluster-enable" class="form-stack narrow-form">
        <label>Address other servers reach this one at
          <input name="address" type="text" maxlength="260" placeholder="203.0.113.10:${setup.port}" value="${escapeHtml(setup.suggestedAddress ?? "")}" spellcheck="false" autocapitalize="off" required />
        </label>
        <p class="hint">Use an address that belongs to this server alone, such as its public IP address, with port ${setup.port}. Open that port between your servers and keep it closed to everyone else.</p>
        ${confirmFields()}
        <button class="primary-button" type="submit">Turn on cluster</button>
      </form>
    </section>
    <section class="card">
      <h2>Join this server to a cluster</h2>
      <p class="muted">For a new server without domains or mail. It receives a copy of everything, and from then on you sign in to this console with an administrator of the cluster.</p>
      <form id="cluster-join" class="form-stack narrow-form">
        <label>Join code from the Cluster page of the leading server
          <input name="joinCode" type="text" maxlength="600" spellcheck="false" autocapitalize="off" autocomplete="off" required />
        </label>
        <label>Address other servers reach this one at
          <input name="address" type="text" maxlength="260" placeholder="Found by the cluster" spellcheck="false" autocapitalize="off" />
        </label>
        <p class="hint">Leave the address empty to use the one the cluster sees this server connect from. Fill it in when the servers reach each other through another address.</p>
        ${confirmFields()}
        <button class="primary-button" type="submit">Join cluster</button>
      </form>
    </section>
  `;
}

function turnOffSection(cluster: ClusterView, locked: boolean): string {
	if (cluster.members.length !== 1) {
		return "";
	}

	if (locked) {
		return `<section class="card"><p class="hint">The cluster is turned on with RABBITMAIL_CLUSTER in the environment of this server, so it is turned off there as well.</p></section>`;
	}

	return `
    <details class="card setup-guide">
      <summary><h2>Turn the cluster off</h2><small>Back to one server</small></summary>
      <p class="muted">This server goes on alone with everything it holds. It restarts, which takes a few seconds.</p>
      <form id="cluster-disable" class="form-stack narrow-form">
        ${confirmFields()}
        <button class="danger-button" type="submit">Turn off cluster</button>
      </form>
    </details>
  `;
}

function command(lines: string[]): string {
	const text = lines.join("\n");
	return `
    <div class="command">
      <pre class="config-example"><code>${escapeHtml(text)}</code></pre>
      <button class="secondary-button" type="button" data-copy="${escapeHtml(text)}">Copy</button>
    </div>
  `;
}

function showWitnessGuide(code: string, port: number): void {
	const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const dialog = document.createElement("dialog");
	dialog.className = "dialog guide-dialog";
	dialog.setAttribute("aria-labelledby", "witness-guide-title");
	dialog.innerHTML = `
    <h2 id="witness-guide-title">Add a witness</h2>
    <p>A witness holds no mail and only helps choose the leader, so two servers and a witness carry on when any one of them stops. Run it on a third machine, in another place than your servers if you can.</p>
    <ol class="guide-steps">
      <li>
        <strong>Start it on the third machine.</strong>
        <div class="theme-switch" role="radiogroup" aria-label="How to run the witness">
          <button type="button" role="radio" aria-checked="true" data-witness-way="compose">Docker Compose</button>
          <button type="button" role="radio" aria-checked="false" data-witness-way="docker">Docker</button>
          <button type="button" role="radio" aria-checked="false" data-witness-way="program">Program</button>
        </div>
        <div data-witness-panel="compose">
          <p>Save this as <code>docker-compose.yml</code> in an empty folder and run <code>docker compose up -d</code> there.</p>
          ${command([
						"services:",
						"  witness:",
						"    image: rabbitcompany/cluster-witness",
						"    restart: unless-stopped",
						"    environment:",
						`      CLUSTER_JOIN: "${code}"`,
						"    ports:",
						`      - "${WITNESS_PORT}:${WITNESS_PORT}"`,
						"    volumes:",
						"      - witness-data:/data",
						"",
						"volumes:",
						"  witness-data:",
					])}
        </div>
        <div data-witness-panel="docker" hidden>
          <p>Run this one command.</p>
          ${command([
						"docker run -d --name cluster-witness --restart unless-stopped \\",
						`  -p ${WITNESS_PORT}:${WITNESS_PORT} -v cluster-witness:/data \\`,
						`  -e CLUSTER_JOIN=${code} \\`,
						"  rabbitcompany/cluster-witness",
					])}
        </div>
        <div data-witness-panel="program" hidden>
          <p>A single program with nothing to install, here for Linux on x64. The <a href="${WITNESS_RELEASES}" target="_blank" rel="noopener noreferrer">release page</a> has it for other systems.</p>
          ${command([
						`curl -LO ${WITNESS_RELEASES}/download/cluster-witness-linux-x64`,
						"chmod +x cluster-witness-linux-x64",
						`CLUSTER_JOIN=${code} ./cluster-witness-linux-x64 --data ./witness-data`,
					])}
        </div>
      </li>
      <li>
        <strong>Open the ports.</strong>
        <p>The servers reach the witness on port ${WITNESS_PORT}, and the witness reaches the servers on port ${port}. Open them between these machines and keep them closed to everyone else.</p>
      </li>
      <li>
        <strong>Watch it appear.</strong>
        <p>Within a few seconds the witness shows in the list on this page as Witness and Connected. The code in the commands works once and for one hour. After that the witness keeps its place in its data folder and needs no code.</p>
      </li>
    </ol>
    <div class="dialog-actions"><button class="primary-button" type="button" data-close>Done</button></div>
  `;
	bindCommon(dialog);

	for (const button of dialog.querySelectorAll<HTMLButtonElement>("[data-witness-way]")) {
		button.addEventListener("click", () => {
			for (const other of dialog.querySelectorAll<HTMLButtonElement>("[data-witness-way]")) {
				other.setAttribute("aria-checked", String(other === button));
			}

			for (const panel of dialog.querySelectorAll<HTMLElement>("[data-witness-panel]")) {
				panel.hidden = panel.dataset.witnessPanel !== button.dataset.witnessWay;
			}
		});
	}

	dialog.querySelector("[data-close]")?.addEventListener("click", () => dialog.close());
	dialog.addEventListener("close", () => {
		dialog.remove();

		if (previous?.isConnected) {
			previous.focus({ preventScroll: true });
		}
	});
	document.body.append(dialog);
	dialog.showModal();
	dialog.querySelector<HTMLButtonElement>("[data-close]")?.focus({ preventScroll: true });
}

function memberRole(member: ClusterMember): string {
	if (member.leader) {
		return "Leader";
	}

	return member.kind === "witness" ? "Witness" : "Server";
}

function memberState(member: ClusterMember): string {
	if (!member.connected) {
		return `<span class="status status-critical">Offline</span>`;
	}

	if (member.kind === "node" && !member.leader && (member.behind === null || member.behind > BEHIND_LIMIT)) {
		return `<span class="status status-warning">Catching up</span>`;
	}

	return `<span class="status status-good">${member.kind === "witness" ? "Connected" : "In sync"}</span>`;
}

function memberRow(member: ClusterMember): string {
	const behind = member.kind === "witness" || member.leader ? "" : member.behind === null ? "Unknown" : formatCount(member.behind);
	const latency = member.leader || member.roundTripMs === null ? "" : `${formatCount(Math.round(member.roundTripMs))} ms`;
	const canLead = member.kind === "node" && !member.leader && member.connected && member.behind !== null && member.behind <= BEHIND_LIMIT;

	return `
    <tr>
      <td>
        <strong>${escapeHtml(member.id)}</strong>
        ${member.address ? `<small class="muted">${escapeHtml(member.address)}</small>` : ""}
      </td>
      <td>${memberRole(member)}</td>
      <td>${memberState(member)}</td>
      <td>${member.voter ? "Yes" : "No"}</td>
      <td class="numeric">${escapeHtml(behind)}</td>
      <td class="numeric">${escapeHtml(latency)}</td>
      <td>${escapeHtml(member.version ?? "")}</td>
      <td class="row-actions">
        ${canLead ? `<button class="text-button" type="button" data-make-leader="${escapeHtml(member.id)}">Make leader</button>` : ""}
        ${member.leader ? "" : `<button class="text-button danger" type="button" data-remove-member="${escapeHtml(member.id)}">Remove</button>`}
      </td>
    </tr>
  `;
}

function resilience(cluster: ClusterView): { value: string; detail: string } {
	const servers = cluster.members.filter((member) => member.kind === "node").length;
	const voters = cluster.members.filter((member) => member.voter).length;
	const spare = Math.floor((voters - 1) / 2);

	if (servers === 1) {
		return { value: "No failure", detail: "Add a second server to keep a full copy elsewhere" };
	}

	if (spare === 0) {
		return { value: "No failure", detail: "A second server holds a copy but cannot take over on its own. Add a witness or a third server" };
	}

	return { value: spare === 1 ? "1 failure" : `${formatCount(spare)} failures`, detail: `${formatCount(voters)} voters choose the leader` };
}

function problems(cluster: ClusterView): string[] {
	const found: string[] = [];
	const versions = new Set(cluster.members.map((member) => member.version).filter((version): version is string => version !== null));

	if (cluster.degraded) {
		found.push("No other server holds a copy right now. Changes are kept on the leading server alone until one returns.");
	}

	if (versions.size > 1) {
		found.push("The servers run different versions. Upgrade the others first and the leading server last.");
	}

	for (const member of cluster.members) {
		if (member.connected && member.clockOffsetMs !== null && Math.abs(member.clockOffsetMs) > CLOCK_LIMIT_MS) {
			found.push(`The clock of ${member.id} is ${formatCount(Math.round(Math.abs(member.clockOffsetMs) / 1000))} seconds off. Turn on time sync there.`);
		}
	}

	if (!cluster.address) {
		found.push(
			"This server has no address the other servers reach it at, so it cannot make join codes. Set RABBITMAIL_CLUSTER_ADDRESS to its host and port and restart.",
		);
	}

	return found;
}

function setupGuide(open: boolean, enabled: boolean, port: number): string {
	return `
    <details class="card setup-guide" ${open ? "open" : ""}>
      <summary><h2>${enabled ? "Add a server" : "How a cluster is set up"}</h2><small>${enabled ? "Three steps" : "Four steps"}</small></summary>
      <ol class="guide-steps">
        ${
					enabled
						? ""
						: `<li>
          <strong>Turn the cluster on for this server.</strong>
          <p>Use the form above. Everything this server holds stays and becomes the start of the cluster.</p>
        </li>`
				}
        <li>
          <strong>Prepare the new server.</strong>
          <p>Install the same RabbitMail version on it with an empty data folder and the same mail hostname. The servers talk to each other on port ${port}, so open it between them and keep it closed to everyone else.</p>
        </li>
        <li>
          <strong>Join it with a code.</strong>
          <p>Create a join code on this page. Start the new server with the code in <code>CLUSTER_JOIN</code>, or start it without and paste the code on its own Cluster page. It receives a copy of everything, takes the storage settings of the cluster and follows from then on. The code works once and for one hour.</p>
        </li>
        <li>
          <strong>Run three, or two and a witness.</strong>
          <p>Two servers cannot tell a stopped leader from a broken link, so the second never takes over on its own. A third server solves that. So does a witness, a small program on a third machine that holds no mail and only helps choose the leader. ${enabled ? "Add witness on this page shows how to start one." : "Once the cluster is on, Add witness on this page shows how to start one."}</p>
        </li>
      </ol>
      <p class="hint">Every server takes web, SMTP and IMAP connections and passes them to the leader, so DNS and MX records can name all of them.</p>
    </details>
  `;
}

export function clusterPage(): string {
	const current = state.cluster;

	if (restarting) {
		return `
      ${pageHeader("Cluster", SUBTITLE)}
      <section class="card flush">${emptyState("The server is restarting", `${restarting} This page comes back on its own in a few seconds.`)}</section>
    `;
	}

	if (!current) {
		return `
      ${pageHeader("Cluster", SUBTITLE)}
      <section class="card flush">${emptyState("Not available", "This server is older than the console and has no cluster support.")}</section>
    `;
	}

	if (!current.enabled) {
		return `
      ${pageHeader("Cluster", SUBTITLE)}
      <section class="card flush">
        ${emptyState("This server runs on its own", "A cluster keeps a full copy of the database and the stored mail on every server and moves the lead to another one when a server stops.")}
      </section>
      ${current.setup ? setupForms(current.setup) : ""}
      ${setupGuide(false, false, current.setup?.port ?? 8026)}
    `;
	}

	const cluster = current.cluster;
	const connected = cluster.members.filter((member) => member.connected).length;
	const leader = cluster.members.find((member) => member.leader);
	const safety = resilience(cluster);
	const files = cluster.files;

	return `
    ${pageHeader(
			"Cluster",
			`${formatCount(connected)} of ${formatCount(cluster.members.length)} connected`,
			`<button class="secondary-button" type="button" data-add-witness ${cluster.address ? "" : "disabled"}>Add witness</button>
       <button class="primary-button" type="button" data-join-code ${cluster.address ? "" : "disabled"}>Create join code</button>`,
		)}
    ${problems(cluster)
			.map((problem) => `<div class="notice notice-error" role="status"><span>${escapeHtml(problem)}</span></div>`)
			.join("")}
    <div class="stat-grid">
      ${statTile("Leader", leader?.id ?? "None", leader ? "Runs the mail services" : "The servers are choosing one")}
      ${statTile("Survives", safety.value, safety.detail)}
      ${statTile(
				"Stored mail",
				!files ? "Shared bucket" : files.queued === 0 && files.adopted ? "In sync" : `${formatCount(files.queued)} to copy`,
				!files ? "Every server reads the same bucket" : files.adopted ? "Files are copied to every server" : "Recording the files that were here before",
			)}
    </div>
    <section class="card flush">
      <div class="table-wrap"><table class="cluster-table">
        <thead><tr><th>Server</th><th>Role</th><th>State</th><th>Votes</th><th class="numeric">Changes behind</th><th class="numeric">Latency</th><th>Version</th><th></th></tr></thead>
        <tbody>${cluster.members.map(memberRow).join("")}</tbody>
      </table></div>
    </section>
    ${setupGuide(cluster.members.length === 1, true, Number(cluster.address?.slice(cluster.address.lastIndexOf(":") + 1)) || 8026)}
    ${turnOffSection(cluster, current.locked === true)}
  `;
}

function statusKey(current: typeof state.cluster): string {
	if (!current?.enabled) {
		return String(current?.enabled);
	}

	const cluster = current.cluster;
	return [
		cluster.leaderId,
		cluster.degraded,
		cluster.files?.adopted,
		cluster.files?.queued,
		...cluster.members.map((member) =>
			[
				member.id,
				member.voter,
				member.connected,
				member.leader,
				member.version,
				member.behind === null ? "?" : member.behind > BEHIND_LIMIT,
				member.clockOffsetMs !== null && Math.abs(member.clockOffsetMs) > CLOCK_LIMIT_MS,
			].join(":"),
		),
	].join("|");
}

function keepFresh(root: HTMLElement): void {
	const timer = setInterval(async () => {
		if (!root.isConnected) {
			clearInterval(timer);
			return;
		}

		if (document.hidden || root.querySelector("dialog[open]")) {
			return;
		}

		try {
			const next = await clusterState(state.serverUrl);
			const changed = statusKey(next) !== statusKey(state.cluster);
			state.cluster = next;

			if (changed && root.isConnected) {
				rerender();
			}
		} catch {
			return;
		}
	}, REFRESH_MS);
}

export function bindClusterPage(root: HTMLElement): void {
	bindCommon(root);

	if (restarting) {
		return;
	}

	onSubmit(root, "#cluster-enable", async (data) => {
		const [password, code] = confirmValues(data);
		await change(
			() => enableCluster(state.serverUrl, String(data.get("address") ?? "").trim(), password, code),
			true,
			"The cluster is being turned on and the server restarts.",
			"The cluster is on. Create a join code to add a server",
		);
	});

	onSubmit(root, "#cluster-join", async (data) => {
		const sure = await confirmDialog({
			title: "Join this server to the cluster?",
			message: "Everything on this server is replaced with a copy of the cluster, including the administrators of this console.",
			confirm: "Join cluster",
			danger: true,
		});

		if (!sure) {
			return;
		}

		const [password, code] = confirmValues(data);
		const address = String(data.get("address") ?? "").trim();
		await change(
			() => joinCluster(state.serverUrl, String(data.get("joinCode") ?? "").trim(), address || undefined, password, code),
			true,
			"This server is joining the cluster and restarts.",
			"This server joined the cluster. Sign in with an administrator of the cluster",
		);
	});

	onSubmit(root, "#cluster-disable", async (data) => {
		const sure = await confirmDialog({
			title: "Turn the cluster off?",
			message: "This server goes on alone. Servers you add later start a new cluster and receive a fresh copy.",
			confirm: "Turn off",
			danger: true,
		});

		if (!sure) {
			return;
		}

		const [password, code] = confirmValues(data);
		await change(
			() => disableCluster(state.serverUrl, password, code),
			false,
			"The cluster is being turned off and the server restarts.",
			"The cluster is off and this server runs on its own",
		);
	});

	if (!state.cluster?.enabled) {
		return;
	}

	keepFresh(root);

	root.querySelector("[data-add-witness]")?.addEventListener("click", () =>
		run(async () => {
			const address = (state.cluster?.enabled ? state.cluster.cluster.address : null) ?? "";
			showWitnessGuide(await createClusterJoinCode(state.serverUrl), Number(address.slice(address.lastIndexOf(":") + 1)) || 8026);
		}),
	);

	root.querySelector("[data-join-code]")?.addEventListener("click", () =>
		run(async () => {
			const code = await createClusterJoinCode(state.serverUrl);
			state.secret = {
				title: "Join code for one new server",
				detail:
					"Put it in CLUSTER_JOIN on the new machine and start it, or paste it on the Cluster page of a new server. The code works once and for one hour.",
				value: code,
			};
		}),
	);

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-make-leader]")) {
		const id = button.dataset.makeLeader ?? "";
		button.addEventListener("click", () =>
			run(
				async () => {
					await makeClusterLeader(state.serverUrl, id);
					return `${id} leads the cluster now`;
				},
				{
					confirm: {
						title: `Make ${id} the leader?`,
						message: "The lead moves without losing changes. Mail and sign-ins pause for a few seconds while the services start there.",
						confirm: "Make leader",
					},
				},
			),
		);
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-remove-member]")) {
		const id = button.dataset.removeMember ?? "";
		button.addEventListener("click", () =>
			run(
				async () => {
					await removeClusterMember(state.serverUrl, id);
					return `${id} was removed from the cluster`;
				},
				{
					confirm: {
						title: `Remove ${id}?`,
						message: "Stop that server first. It no longer receives changes, and to bring it back you empty its data folder and join it again with a new code.",
						confirm: "Remove",
						danger: true,
					},
				},
			),
		);
	}
}
