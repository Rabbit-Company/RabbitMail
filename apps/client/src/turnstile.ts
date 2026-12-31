import { t } from "./i18n.ts";
import { beginNativeTurnstileNavigation, endNativeTurnstileNavigation } from "./native.ts";

export type TurnstileAction = "login" | "register" | "admin_login";

const CACHE_MS = 5 * 60_000;
const TIMEOUT_MS = 2 * 60_000;
const required = new Map<string, { value: Promise<boolean>; until: number }>();
let active: Promise<string> | null = null;

function base(serverUrl: string): string {
	return new URL(serverUrl.replace(/\/+$/u, "") || "/", location.href).href.replace(/\/+$/u, "");
}

export function turnstileRequired(serverUrl: string): Promise<boolean> {
	const key = base(serverUrl);
	const cached = required.get(key);

	if (cached && cached.until > Date.now()) {
		return cached.value;
	}

	const value = fetch(`${key}/api/v1/capabilities`, { credentials: "omit" })
		.then((response) => (response.ok ? response.json() : {}))
		.then((body: { turnstile?: unknown }) => body.turnstile === true)
		.catch(() => false);
	required.set(key, { value, until: Date.now() + CACHE_MS });
	return value;
}

export function markTurnstileRequired(serverUrl: string): void {
	required.set(base(serverUrl), { value: Promise.resolve(true), until: Date.now() + CACHE_MS });
}

export async function turnstileFields(serverUrl: string, action: TurnstileAction): Promise<{ turnstileToken?: string }> {
	return (await turnstileRequired(serverUrl)) ? { turnstileToken: await solveTurnstile(serverUrl, action) } : {};
}

export function solveTurnstile(serverUrl: string, action: TurnstileAction): Promise<string> {
	if (active) {
		return active.then(
			() => solveTurnstile(serverUrl, action),
			() => solveTurnstile(serverUrl, action),
		);
	}

	const page = new URL(`${base(serverUrl)}/turnstile`);
	page.searchParams.set("action", action);
	page.searchParams.set("origin", location.origin);
	page.searchParams.set("theme", document.documentElement.dataset.theme === "dark" ? "dark" : "light");

	active = beginNativeTurnstileNavigation(page.href)
		.catch(() => {
			throw new Error(t("The security check could not open. Try again"));
		})
		.then(
			() =>
				new Promise<string>((resolve, reject) => {
					const overlay = document.createElement("div");
					overlay.className = "turnstile-overlay";
					const card = document.createElement("div");
					card.className = "turnstile-card";
					card.setAttribute("role", "dialog");
					card.setAttribute("aria-modal", "true");
					card.setAttribute("aria-labelledby", "turnstile-title");
					const title = document.createElement("h2");
					title.id = "turnstile-title";
					title.textContent = t("Checking that you are not a robot");
					const note = document.createElement("p");
					note.textContent = t("This usually takes a moment. If a box appears, tick it to continue.");
					const frame = document.createElement("iframe");
					frame.className = "turnstile-frame";
					frame.title = t("Security check");
					frame.src = page.href;
					const cancel = document.createElement("button");
					cancel.type = "button";
					cancel.className = "secondary-button";
					cancel.textContent = t("Cancel");
					card.append(title, note, frame, cancel);
					overlay.append(card);
					const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;

					let finished = false;
					const finish = (error: Error | null, token = "") => {
						if (finished) return;
						finished = true;
						window.removeEventListener("message", receive);
						document.removeEventListener("keydown", escape, true);
						clearTimeout(timer);
						overlay.remove();
						previous?.focus();

						if (error) {
							reject(error);
						} else {
							resolve(token);
						}
					};
					const receive = (event: MessageEvent) => {
						const data = event.data as { source?: unknown; token?: unknown; expired?: unknown; error?: unknown } | null;

						if (event.source !== frame.contentWindow || event.origin !== page.origin || data?.source !== "rabbitmail-turnstile") {
							return;
						}

						if (typeof data.token === "string" && data.token) {
							finish(null, data.token);
						} else if (data.expired) {
							frame.contentWindow?.postMessage("rabbitmail-turnstile-reset", page.origin);
						} else if (data.error) {
							finish(new Error(t("The check that you are not a robot could not finish. Try again")));
						}
					};
					const escape = (event: KeyboardEvent) => {
						if (event.key === "Escape") {
							event.stopPropagation();
							finish(new Error(t("The check was cancelled")));
						}
					};
					const timer = setTimeout(() => finish(new Error(t("The check that you are not a robot took too long. Try again"))), TIMEOUT_MS);
					cancel.addEventListener("click", () => finish(new Error(t("The check was cancelled"))));
					window.addEventListener("message", receive);
					document.addEventListener("keydown", escape, true);
					document.body.append(overlay);
					cancel.focus();
				}),
		)
		.finally(async () => {
			await endNativeTurnstileNavigation();
			active = null;
		});

	return active;
}
