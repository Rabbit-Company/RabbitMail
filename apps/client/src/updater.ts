import { t } from "./i18n.ts";
import { Channel, invoke } from "@tauri-apps/api/core";
import { nativeApp, openExternal } from "./native.ts";
import { toast } from "./toast.ts";

interface FoundUpdate {
	version: string;
	current: string;
	notes: string | null;
	installable: boolean;
}

interface Progress {
	downloaded: number;
	total: number | null;
}

const releasesUrl = "https://github.com/Rabbit-Company/RabbitMail/releases/latest";
const checkEvery = 12 * 60 * 60 * 1000;
let supported = false;
let checking = false;
let offered = "";

export function desktopUpdateSettings(): string {
	return supported
		? `<section class="domain-section"><div class="domain-section-heading"><div><h3>${t("Desktop updates")}</h3></div><button type="button" class="secondary-button" data-action="check-desktop-updates">${t("Check for updates")}</button></div><p class="domain-help">${t("RabbitMail checks for signed desktop updates twice a day and asks before installing one.")}</p></section>`
		: "";
}

function showUpdate(update: FoundUpdate): void {
	if (document.querySelector(".desktop-update-overlay")) return;
	if (document.querySelector("main > .compose-overlay")) {
		setTimeout(() => showUpdate(update), 2000);
		return;
	}

	const overlay = document.createElement("div");
	overlay.className = "compose-overlay desktop-update-overlay";
	const card = document.createElement("section");
	card.className = "compose-card desktop-update-card";
	card.setAttribute("role", "dialog");
	card.setAttribute("aria-modal", "true");
	card.setAttribute("aria-labelledby", "desktop-update-title");
	const title = document.createElement("h2");
	title.id = "desktop-update-title";
	title.textContent = t("RabbitMail {version} is available", { version: update.version });
	const detail = document.createElement("p");
	detail.textContent = update.installable
		? t("You have {current}. Install the signed update and restart RabbitMail?", { current: update.current })
		: t("You have {current}. Download the new version and install it using your normal package method.", { current: update.current });
	const status = document.createElement("p");
	status.className = "desktop-update-status";
	status.setAttribute("aria-live", "polite");
	const later = document.createElement("button");
	later.className = "secondary-button";
	later.type = "button";
	later.textContent = t("Later");
	const install = document.createElement("button");
	install.className = "primary-button";
	install.type = "button";
	install.textContent = update.installable ? t("Install update") : t("Open downloads");
	let installing = false;
	const close = () => {
		if (installing) return;
		document.removeEventListener("keydown", onKeydown);
		overlay.remove();
	};
	const onKeydown = (event: KeyboardEvent) => {
		if (event.key === "Escape") close();
	};
	later.addEventListener("click", close);
	install.addEventListener("click", async () => {
		if (!update.installable) {
			openExternal(releasesUrl);
			close();
			return;
		}
		installing = true;
		later.disabled = true;
		install.disabled = true;
		status.textContent = t("Downloading update...");
		const progress = new Channel<Progress>();
		progress.onmessage = ({ downloaded, total }) => {
			status.textContent = total ? t("Downloading update: {min}%", { min: Math.min(100, Math.floor((downloaded / total) * 100)) }) : t("Downloading update...");
		};
		try {
			await invoke("update_install", { progress });
			status.textContent = t("Installing update...");
		} catch (error) {
			status.textContent = `${t("Update failed:")} ${error instanceof Error ? error.message : String(error)}`;
			installing = false;
			later.disabled = false;
			install.disabled = false;
		}
	});
	const actions = document.createElement("div");
	actions.className = "desktop-update-actions";
	actions.append(later, install);
	card.append(title, detail);
	if (update.notes) {
		const notes = document.createElement("p");
		notes.className = "desktop-update-notes";
		notes.textContent = update.notes;
		card.append(notes);
	}
	card.append(status, actions);
	overlay.append(card);
	document.body.append(overlay);
	document.addEventListener("keydown", onKeydown);
	install.focus();
}

export async function checkDesktopUpdates(manual = false): Promise<void> {
	if (!supported || checking) return;
	checking = true;
	if (manual) toast(t("Checking for desktop updates..."));
	try {
		const update = await invoke<FoundUpdate | null>("update_check");
		if (!update) {
			if (manual) toast(t("RabbitMail is up to date."), "success");
			return;
		}
		if (manual || offered !== update.version) {
			offered = update.version;
			showUpdate(update);
		}
	} catch (error) {
		if (manual) toast(`${t("Could not check for updates:")} ${error instanceof Error ? error.message : String(error)}`, "error");
	} finally {
		checking = false;
	}
}

export async function startDesktopUpdates(onSupported: () => void): Promise<void> {
	if (!nativeApp) return;
	supported = await invoke<boolean>("update_supported").catch(() => false);
	if (!supported) return;
	onSupported();
	void checkDesktopUpdates();
	setInterval(() => void checkDesktopUpdates(), checkEvery);
}
