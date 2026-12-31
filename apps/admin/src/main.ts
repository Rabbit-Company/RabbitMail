import { icon } from "./icons.ts";
import "./styles.css";
import { ApiError, adminSession, completeAdminSso, login, logout, passkeySignIn, passkeySignInOptions, ssoSignInProviders, startAdminSso } from "./api.ts";
import { beginSso, readSsoReturn, ssoReturnUrl, takeSsoVerifier } from "./sso.ts";
import { authenticate, isSupported as passkeysSupported } from "@rabbit-company/webauthn/browser";
import { escapeHtml } from "./format.ts";
import { auditPage, bindAuditPage } from "./pages/audit.ts";
import { bindTracePage, tracePage } from "./pages/trace.ts";
import { bindOutgoingPage, outgoingPage } from "./pages/outgoing.ts";
import { bindSharedPage, sharedPage } from "./pages/shared.ts";
import { bindDashboardPage, dashboardPage, dashboardTab } from "./pages/dashboard.ts";
import { bindDomainPage, bindDomainsPage, domainPage, domainsPage } from "./pages/domains.ts";
import { bindEdgePage, bindEdgesPage, edgePage, edgesPage } from "./pages/edges.ts";
import { bindClusterPage, clusterPage } from "./pages/cluster.ts";
import { bindHostingPage, hostingPage } from "./pages/hosting.ts";
import { bindMailboxPage, bindMailboxesPage, mailboxPage, mailboxesPage } from "./pages/mailboxes.ts";
import { bindMailAppsPage, mailAppsPage } from "./pages/mail-apps.ts";
import { bindSettingsPage, settingsPage } from "./pages/settings.ts";
import { bindSpamPage, spamPage } from "./pages/spam.ts";
import { errorMessage, notify, reload, rememberServerUrl, setRenderer, state } from "./state.ts";
import { bindCommon, secretBanner } from "./ui.ts";
import { LOGO_SVG } from "./logo.ts";
import { startTheme } from "./theme.ts";
import { installSelectMenus } from "./select-menu.ts";

const rootElement = document.querySelector<HTMLDivElement>("#root");

if (!rootElement) {
	throw new Error("Application root was not found");
}

const root = rootElement;
installSelectMenus();

interface Route {
	section: string;
	view(): string;
	bind(element: HTMLElement): void;
}

const NAVIGATION = [
	{ label: "", items: [{ section: "dashboard", href: "#/", label: "Dashboard", icon: "dashboard" }] },
	{
		label: "Mail",
		items: [
			{ section: "domains", href: "#/domains", label: "Domains", icon: "globe" },
			{ section: "mailboxes", href: "#/mailboxes", label: "Mailboxes", icon: "inbox" },
			{ section: "shared", href: "#/shared", label: "Shared mailboxes", icon: "users" },
			{ section: "mail-apps", href: "#/mail-apps", label: "Mail apps", icon: "phone" },
		],
	},
	{
		label: "Delivery",
		items: [
			{ section: "outgoing", href: "#/outgoing", label: "Outgoing mail", icon: "send" },
			{ section: "trace", href: "#/trace", label: "Mail trace", icon: "route" },
			{ section: "spam", href: "#/spam", label: "Spam and security", icon: "shield" },
		],
	},
	{
		label: "Servers",
		items: [
			{ section: "edges", href: "#/edges", label: "Edge servers", icon: "server" },
			{ section: "cluster", href: "#/cluster", label: "Cluster", icon: "network" },
		],
	},
	{
		label: "Administration",
		items: [
			{ section: "hosting", href: "#/hosting", label: "Hosting", icon: "key" },
			{ section: "audit", href: "#/audit", label: "Audit log", icon: "history" },
		],
	},
];

function route(): Route {
	const [section = "", id = ""] = location.hash.replace(/^#\/?/u, "").split("/").map(decodeURIComponent);

	switch (section) {
		case "domains":
			return id
				? { section, view: () => domainPage(id), bind: (element) => bindDomainPage(element, id) }
				: { section, view: domainsPage, bind: bindDomainsPage };
		case "mailboxes":
			return id
				? { section, view: () => mailboxPage(id), bind: (element) => bindMailboxPage(element, id) }
				: { section, view: mailboxesPage, bind: bindMailboxesPage };
		case "shared":
			return { section, view: sharedPage, bind: bindSharedPage };
		case "edges":
			return id ? { section, view: () => edgePage(id), bind: (element) => bindEdgePage(element, id) } : { section, view: edgesPage, bind: bindEdgesPage };
		case "cluster":
			return { section, view: clusterPage, bind: bindClusterPage };
		case "mail-apps":
			return { section, view: mailAppsPage, bind: bindMailAppsPage };
		case "spam":
			return { section, view: spamPage, bind: bindSpamPage };
		case "hosting":
			return { section, view: hostingPage, bind: bindHostingPage };
		case "outgoing":
			return { section, view: outgoingPage, bind: bindOutgoingPage };
		case "trace":
			return { section, view: tracePage, bind: bindTracePage };
		case "audit":
			return { section, view: auditPage, bind: bindAuditPage };
		case "settings":
			return { section, view: settingsPage, bind: bindSettingsPage };
		default: {
			const tab = dashboardTab(section === "dashboard" ? id : "");
			return { section: "dashboard", view: () => dashboardPage(tab), bind: (element) => bindDashboardPage(element, tab) };
		}
	}
}

function rabbitMark(): string {
	return `<span class="rabbit-mark">${LOGO_SVG}</span>`;
}

let pendingLogin: { email: string; password: string } | null = null;
let pendingSso: { handoff: string; verifier: string } | null = null;
let signInProviders: Array<{ id: string; name: string }> = [];
let providersFor = "";

function loadSignInProviders(): void {
	const serverUrl = state.serverUrl;

	if (providersFor === serverUrl) {
		return;
	}

	providersFor = serverUrl;
	signInProviders = [];
	void ssoSignInProviders(serverUrl)
		.then((providers) => {
			if (providersFor === serverUrl && !state.session) {
				signInProviders = providers;
				render();
			}
		})
		.catch(() => undefined);
}

async function completePendingSso(code?: string): Promise<boolean> {
	const pending = pendingSso;

	if (!pending) {
		return false;
	}

	try {
		await completeAdminSso(state.serverUrl, pending.handoff, pending.verifier, code);
		pendingSso = null;
		return true;
	} catch (error) {
		if (error instanceof ApiError && error.twoFactorRequired) {
			if (code !== undefined) {
				notify("error", errorMessage(error));
			}

			return false;
		}

		pendingSso = null;
		notify("error", errorMessage(error));
		return false;
	}
}

function passkeyButton(label: string): string {
	return passkeysSupported() && window.isSecureContext ? `<button class="secondary-button" type="button" data-passkey-sign-in>${label}</button>` : "";
}

function loginForm(): string {
	if (pendingSso) {
		return `
      <form id="sso-code-form" class="form-stack">
        <label>Code from your authenticator app
          <input name="code" type="text" autocomplete="one-time-code" spellcheck="false" autocapitalize="off" required autofocus />
        </label>
        <p class="hint">Lost your phone? Enter one of your recovery codes instead.</p>
        <button class="primary-button" type="submit">Verify</button>
        <button class="text-button" type="button" data-restart-login>Use a different account</button>
      </form>
    `;
	}

	if (pendingLogin) {
		return `
      <form id="login-form" class="form-stack">
        <label>Code from your authenticator app
          <input name="code" type="text" autocomplete="one-time-code" spellcheck="false" autocapitalize="off" required autofocus />
        </label>
        <p class="hint">Lost your phone? Enter one of your recovery codes instead.</p>
        <button class="primary-button" type="submit">Verify</button>
        ${passkeyButton("Use a passkey instead")}
        <button class="text-button" type="button" data-restart-login>Use a different account</button>
      </form>
    `;
	}

	return `
    <form id="login-form" class="form-stack">
      <label>Email
        <input name="email" type="email" autocomplete="username" required />
      </label>
      <label>Password
        <input name="password" type="password" autocomplete="current-password" required />
      </label>
      <details class="server-choice">
        <summary>Server address</summary>
        <input name="serverUrl" type="url" value="${escapeHtml(state.serverUrl)}" required aria-label="Server address" />
      </details>
      <button class="primary-button" type="submit">Sign in</button>
      ${passkeyButton("Sign in with a passkey")}
      ${signInProviders.map((provider) => `<button class="secondary-button" type="button" data-sso-sign-in="${escapeHtml(provider.id)}">Sign in with ${escapeHtml(provider.name)}</button>`).join("")}
    </form>
  `;
}

function renderLogin(): void {
	if (!pendingLogin && !pendingSso) {
		loadSignInProviders();
	}

	root.innerHTML = `
    <main class="login-page">
      <section class="login-card">
        <div class="brand-lockup">${rabbitMark()}<span>RabbitMail Server</span></div>
        <h1>${pendingLogin || pendingSso ? "Two-factor sign-in" : "Administration"}</h1>
        <p class="muted">${
					pendingSso
						? "One more step to finish signing in."
						: pendingLogin
							? `Signing in as ${escapeHtml(pendingLogin.email)}`
							: "Sign in with the administrator email and password. The server prints the first password once when it starts for the first time."
				}</p>
        ${loginForm()}
      </section>
    </main>
  `;

	root.querySelector<HTMLButtonElement>("[data-passkey-sign-in]")?.addEventListener("click", async (event) => {
		const button = event.currentTarget as HTMLButtonElement;
		const serverUrl = root.querySelector<HTMLInputElement>("input[name=serverUrl]")?.value;
		button.disabled = true;

		try {
			if (serverUrl) {
				rememberServerUrl(serverUrl);
			}

			const options = await passkeySignInOptions(state.serverUrl);
			let credential;

			try {
				credential = await authenticate(options);
			} catch {
				throw new Error("The passkey request was cancelled or timed out");
			}

			await passkeySignIn(state.serverUrl, credential);
			pendingLogin = null;
			state.session = await adminSession(state.serverUrl);
			await reload();
		} catch (error) {
			if (state.session) {
				loadError = errorMessage(error);
			} else {
				notify("error", errorMessage(error));
			}
		}

		render();
	});

	root.querySelector<HTMLButtonElement>("[data-restart-login]")?.addEventListener("click", () => {
		pendingLogin = null;
		pendingSso = null;
		render();
	});

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-sso-sign-in]")) {
		button.addEventListener("click", async () => {
			const serverUrl = root.querySelector<HTMLInputElement>("input[name=serverUrl]")?.value;
			button.disabled = true;

			try {
				if (serverUrl) {
					rememberServerUrl(serverUrl);
				}

				const challenge = await beginSso(state.serverUrl, "");
				location.assign(await startAdminSso(state.serverUrl, button.dataset.ssoSignIn ?? "", challenge, ssoReturnUrl()));
			} catch (error) {
				notify("error", errorMessage(error));
				button.disabled = false;
			}
		});
	}

	root.querySelector<HTMLFormElement>("#sso-code-form")?.addEventListener("submit", async (event) => {
		event.preventDefault();
		const form = event.currentTarget as HTMLFormElement;
		form.querySelector<HTMLButtonElement>("button[type=submit]")?.setAttribute("disabled", "");

		if (await completePendingSso(String(new FormData(form).get("code") ?? "").trim())) {
			try {
				state.session = await adminSession(state.serverUrl);
				await reload();
			} catch (error) {
				loadError = errorMessage(error);
			}
		}

		render();
	});

	root.querySelector<HTMLFormElement>("#login-form")?.addEventListener("submit", async (event) => {
		event.preventDefault();
		const form = event.currentTarget as HTMLFormElement;
		const data = new FormData(form);
		const button = form.querySelector<HTMLButtonElement>("button[type=submit]");
		button?.setAttribute("disabled", "");
		const attempt = pendingLogin ?? {
			email: String(data.get("email") ?? ""),
			password: String(data.get("password") ?? ""),
		};
		const code = pendingLogin ? String(data.get("code") ?? "").trim() : undefined;

		try {
			if (!pendingLogin) {
				rememberServerUrl(String(data.get("serverUrl") ?? ""));
			}

			await login(state.serverUrl, attempt.email, attempt.password, code);
			pendingLogin = null;
			state.session = await adminSession(state.serverUrl);
			await reload();
		} catch (error) {
			if (error instanceof ApiError && error.twoFactorRequired && !pendingLogin) {
				pendingLogin = attempt;
			} else if (state.session) {
				loadError = errorMessage(error);
			} else {
				notify("error", errorMessage(error));
			}
		}

		render();
	});
}

let loadError = "";
let navigationOpen = false;
const wideScreen = window.matchMedia("(min-width: 861px)");

function setNavigation(open: boolean, focus = true): void {
	navigationOpen = open;
	const toggle = root.querySelector<HTMLButtonElement>("#nav-toggle");
	root.querySelector(".shell")?.classList.toggle("nav-open", open);
	root.querySelector(".content")?.toggleAttribute("inert", open);
	toggle?.setAttribute("aria-expanded", String(open));

	if (focus) {
		(open ? root.querySelector<HTMLButtonElement>("#nav-close") : toggle)?.focus();
	}
}

function renderLoadError(): void {
	root.innerHTML = `
    <main class="login-page">
      <section class="login-card">
        <div class="brand-lockup">${rabbitMark()}<span>RabbitMail Server</span></div>
        <h1>The console could not load</h1>
        <p class="muted">You are still signed in as ${escapeHtml(state.session?.email ?? "")}. ${escapeHtml(loadError || "The server did not answer.")}</p>
        <div class="button-row">
          <button class="primary-button" type="button" data-retry-load>Try again</button>
          <button class="secondary-button" type="button" data-load-sign-out>Sign out</button>
        </div>
      </section>
    </main>
  `;

	root.querySelector<HTMLButtonElement>("[data-retry-load]")?.addEventListener("click", (event) => {
		(event.currentTarget as HTMLButtonElement).disabled = true;
		void start();
	});
	root.querySelector("[data-load-sign-out]")?.addEventListener("click", async () => {
		await logout(state.serverUrl).catch(() => undefined);
		state.session = null;
		state.overview = null;
		loadError = "";
		render();
	});
}

function render(): void {
	if (!state.session) {
		renderLogin();
		return;
	}

	if (!state.overview) {
		renderLoadError();
		return;
	}

	const current = route();
	root.innerHTML = `
    <div class="shell ${navigationOpen ? "nav-open" : ""}">
      <header class="topbar">
        <button id="nav-toggle" class="topbar-button" type="button" aria-label="Open menu" aria-controls="sidebar" aria-expanded="${navigationOpen}">${icon("menu", 22)}</button>
        <div class="brand-lockup inverse">${rabbitMark()}<span>RabbitMail</span></div>
      </header>
      <div class="nav-backdrop" data-nav-close></div>
      <aside class="sidebar" id="sidebar">
        <div class="sidebar-head">
          <div class="brand-lockup inverse">${rabbitMark()}<span>RabbitMail</span></div>
          <button id="nav-close" class="topbar-button" type="button" aria-label="Close menu">${icon("close", 22)}</button>
        </div>
        <nav class="sidebar-sections" aria-label="Sections">
          ${NAVIGATION.map(
						(group, index) => `
            <div class="nav-group" ${group.label ? `role="group" aria-labelledby="nav-group-${index}"` : ""}>
              ${group.label ? `<h2 class="nav-heading" id="nav-group-${index}">${group.label}</h2>` : ""}
              ${group.items
								.map(
									(item) =>
										`<a href="${item.href}" ${item.section === current.section ? `aria-current="page"` : ""}>${icon(item.icon)}<span>${item.label}</span></a>`,
								)
								.join("")}
            </div>`,
					).join("")}
        </nav>
        <div class="sidebar-footer">
          <nav aria-label="Account">
            <a href="#/settings" ${current.section === "settings" ? `aria-current="page"` : ""}>${icon("settings")}<span>Settings</span></a>
            <button id="logout-button" class="sidebar-action" type="button">${icon("signOut")}<span>Sign out</span></button>
          </nav>
          <span class="sidebar-account" title="${escapeHtml(state.session.email)}">${escapeHtml(state.session.email)}</span>
          ${state.serverVersion ? `<span class="sidebar-account sidebar-version">RabbitMail ${escapeHtml(state.serverVersion)}</span>` : ""}
        </div>
      </aside>
      <main class="content" ${navigationOpen ? "inert" : ""}>
        <div id="secret-slot">${secretBanner()}</div>
        <div class="page">${current.view()}</div>
      </main>
    </div>
  `;

	const secretSlot = root.querySelector<HTMLElement>("#secret-slot");

	if (secretSlot) {
		bindCommon(secretSlot);
	}

	root.querySelector("#nav-toggle")?.addEventListener("click", () => setNavigation(true));
	root.querySelector("#nav-close")?.addEventListener("click", () => setNavigation(false));
	root.querySelector("[data-nav-close]")?.addEventListener("click", () => setNavigation(false));

	for (const link of root.querySelectorAll<HTMLAnchorElement>(".sidebar a")) {
		link.addEventListener("click", () => setNavigation(false, false));
	}

	root.querySelector("#logout-button")?.addEventListener("click", async () => {
		await logout(state.serverUrl).catch(() => undefined);
		navigationOpen = false;
		state.session = null;
		state.overview = null;
		state.secret = null;
		render();
	});

	const page = root.querySelector<HTMLElement>(".page");

	if (page) {
		current.bind(page);
	}
}

setRenderer(render);

window.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && navigationOpen) {
		setNavigation(false);
	}
});

wideScreen.addEventListener("change", () => {
	if (wideScreen.matches && navigationOpen) {
		setNavigation(false, false);
	}
});

window.addEventListener("hashchange", () => {
	navigationOpen = false;
	render();
	window.scrollTo(0, 0);
});

async function start(): Promise<void> {
	loadError = "";
	const returned = readSsoReturn();

	if (returned?.handoff) {
		const saved = takeSsoVerifier();

		if (saved) {
			rememberServerUrl(saved.serverUrl);
			pendingSso = { handoff: returned.handoff, verifier: saved.verifier };
			await completePendingSso();
		} else {
			notify("error", "This sign-in was started in another tab or has expired. Start it again");
		}
	} else if (returned?.error) {
		notify("error", returned.error);
	}

	try {
		state.session = await adminSession(state.serverUrl);
		await reload();
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) {
			state.session = null;
		} else if (state.session) {
			loadError = errorMessage(error);
		} else {
			notify("error", errorMessage(error));
		}
	}

	if (returned?.linked && state.session) {
		notify("success", `Your ${returned.linked} sign-in is linked. You can now sign in to this console with it.`);

		if (location.hash !== "#/settings") {
			history.replaceState(history.state, "", "#/settings");
		}
	}

	render();
}

startTheme();
void start();
