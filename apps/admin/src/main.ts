import { icon } from "./icons.ts";
import "./styles.css";
import { ApiError, adminSession, login, logout } from "./api.ts";
import { escapeHtml } from "./format.ts";
import { bindDashboardPage, dashboardPage } from "./pages/dashboard.ts";
import { bindDomainPage, bindDomainsPage, domainPage, domainsPage } from "./pages/domains.ts";
import { bindEdgePage, bindEdgesPage, edgePage, edgesPage } from "./pages/edges.ts";
import { bindHostingPage, hostingPage } from "./pages/hosting.ts";
import { bindMailboxPage, bindMailboxesPage, mailboxPage, mailboxesPage } from "./pages/mailboxes.ts";
import { bindMailAppsPage, mailAppsPage } from "./pages/mail-apps.ts";
import { bindSettingsPage, settingsPage } from "./pages/settings.ts";
import { bindSpamPage, spamPage } from "./pages/spam.ts";
import { errorMessage, notify, reload, rememberServerUrl, setRenderer, state } from "./state.ts";
import { bindCommon, secretBanner } from "./ui.ts";
import { LOGO_SVG } from "./logo.ts";
import { startTheme } from "./theme.ts";

const rootElement = document.querySelector<HTMLDivElement>("#root");

if (!rootElement) {
	throw new Error("Application root was not found");
}

const root = rootElement;

interface Route {
	section: string;
	view(): string;
	bind(element: HTMLElement): void;
}

const NAVIGATION = [
	{ section: "dashboard", href: "#/", label: "Dashboard", icon: "dashboard" },
	{ section: "domains", href: "#/domains", label: "Domains", icon: "globe" },
	{ section: "mailboxes", href: "#/mailboxes", label: "Mailboxes", icon: "inbox" },
	{ section: "edges", href: "#/edges", label: "Edge servers", icon: "server" },
	{ section: "mail-apps", href: "#/mail-apps", label: "Mail apps", icon: "phone" },
	{ section: "spam", href: "#/spam", label: "Spam and security", icon: "shield" },
	{ section: "hosting", href: "#/hosting", label: "Hosting", icon: "key" },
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
		case "edges":
			return id ? { section, view: () => edgePage(id), bind: (element) => bindEdgePage(element, id) } : { section, view: edgesPage, bind: bindEdgesPage };
		case "mail-apps":
			return { section, view: mailAppsPage, bind: bindMailAppsPage };
		case "spam":
			return { section, view: spamPage, bind: bindSpamPage };
		case "hosting":
			return { section, view: hostingPage, bind: bindHostingPage };
		case "settings":
			return { section, view: settingsPage, bind: bindSettingsPage };
		default:
			return { section: "dashboard", view: dashboardPage, bind: bindDashboardPage };
	}
}

function rabbitMark(): string {
	return `<span class="rabbit-mark">${LOGO_SVG}</span>`;
}

function noticeBanner(): string {
	const notice = state.notice;

	return notice && notice.message
		? `<div class="notice notice-${notice.kind}" role="${notice.kind === "error" ? "alert" : "status"}">
        <span>${escapeHtml(notice.message)}</span>
        <button class="text-button" type="button" data-dismiss-notice aria-label="Dismiss">Close</button>
      </div>`
		: "";
}

let pendingLogin: { email: string; password: string } | null = null;

function loginForm(): string {
	if (pendingLogin) {
		return `
      <form id="login-form" class="form-stack">
        <label>Code from your authenticator app
          <input name="code" type="text" autocomplete="one-time-code" spellcheck="false" autocapitalize="off" required autofocus />
        </label>
        <p class="hint">Lost your phone? Enter one of your recovery codes instead.</p>
        <button class="primary-button" type="submit">Verify</button>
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
    </form>
  `;
}

function renderLogin(): void {
	root.innerHTML = `
    <main class="login-page">
      <section class="login-card">
        <div class="brand-lockup">${rabbitMark()}<span>RabbitMail Server</span></div>
        <h1>${pendingLogin ? "Two-factor sign-in" : "Administration"}</h1>
        <p class="muted">${
					pendingLogin
						? `Signing in as ${escapeHtml(pendingLogin.email)}`
						: "Sign in with the administrator email and password. The server prints the first password once when it starts for the first time."
				}</p>
        ${noticeBanner()}
        ${loginForm()}
      </section>
    </main>
  `;

	root.querySelector<HTMLButtonElement>("[data-restart-login]")?.addEventListener("click", () => {
		pendingLogin = null;
		state.notice = null;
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
			state.notice = null;
		} catch (error) {
			if (error instanceof ApiError && error.twoFactorRequired && !pendingLogin) {
				pendingLogin = attempt;
				state.notice = null;
			} else {
				notify("error", errorMessage(error));
			}
		}

		render();
	});
}

function render(): void {
	if (!state.session || !state.overview) {
		renderLogin();
		return;
	}

	const current = route();
	root.innerHTML = `
    <div class="shell">
      <aside class="sidebar">
        <div class="brand-lockup inverse">${rabbitMark()}<span>RabbitMail</span></div>
        <nav aria-label="Sections">
          ${NAVIGATION.map(
						(item) => `
            <a href="${item.href}" ${item.section === current.section ? `aria-current="page"` : ""}>${icon(item.icon)}<span>${item.label}</span></a>`,
					).join("")}
        </nav>
        <div class="sidebar-footer">
          <nav aria-label="Account">
            <a href="#/settings" ${current.section === "settings" ? `aria-current="page"` : ""}>${icon("settings")}<span>Settings</span></a>
            <button id="logout-button" class="sidebar-action" type="button">${icon("signOut")}<span>Sign out</span></button>
          </nav>
          <span class="sidebar-account" title="${escapeHtml(state.session.email)}">${escapeHtml(state.session.email)}</span>
        </div>
      </aside>
      <main class="content">
        ${noticeBanner()}
        <div id="secret-slot">${secretBanner()}</div>
        <div class="page">${current.view()}</div>
      </main>
    </div>
  `;

	const secretSlot = root.querySelector<HTMLElement>("#secret-slot");

	if (secretSlot) {
		bindCommon(secretSlot);
	}

	root.querySelector("[data-dismiss-notice]")?.addEventListener("click", () => {
		state.notice = null;
		render();
	});
	root.querySelector("#logout-button")?.addEventListener("click", async () => {
		await logout(state.serverUrl).catch(() => undefined);
		state.session = null;
		state.overview = null;
		state.notice = null;
		state.secret = null;
		render();
	});

	const page = root.querySelector<HTMLElement>(".page");

	if (page) {
		current.bind(page);
	}
}

setRenderer(render);

window.addEventListener("hashchange", () => {
	if (!state.keepNotice) {
		state.notice = null;
	}

	state.keepNotice = false;

	render();
	window.scrollTo(0, 0);
});

async function start(): Promise<void> {
	try {
		state.session = await adminSession(state.serverUrl);
		await reload();
	} catch (error) {
		if (!(error instanceof ApiError && error.status === 401)) {
			notify("error", errorMessage(error));
		}
	}

	render();
}

startTheme();
void start();
