import { activity, type ActivityScope, type MailboxLimits } from "./api.ts";
import { renderActivityChart } from "./chart.ts";
import { bytesToGib, escapeHtml, formatBytes, formatCount, optionalGib, optionalNumber } from "./format.ts";
import { PERIODS, errorMessage, rerender, setPeriod, state } from "./state.ts";

export function pageHeader(title: string, subtitle: string, actions = ""): string {
	return `
    <header class="page-header">
      <div>
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(subtitle)}</p>
      </div>
      <div class="page-actions">${actions}</div>
    </header>
  `;
}

export function breadcrumb(parentHref: string, parentLabel: string): string {
	return `<a class="breadcrumb" href="${parentHref}">${escapeHtml(parentLabel)}</a>`;
}

export function statTile(label: string, value: string, detail = "", href = ""): string {
	const body = `
      <span>${escapeHtml(label)}</span>
      <strong>${escapeHtml(value)}</strong>
      ${detail ? `<small>${escapeHtml(detail)}</small>` : ""}`;
	return href ? `<a class="stat-tile stat-link" href="${escapeHtml(href)}">${body}</a>` : `<article class="stat-tile">${body}</article>`;
}

export function periodFilter(): string {
	return `
    <div class="period-filter" role="group" aria-label="Period">
      ${PERIODS.map(
				(days) => `
        <button type="button" data-period="${days}" aria-pressed="${state.period === days}">
          ${days === 365 ? "1 year" : `${days} days`}
        </button>`,
			).join("")}
    </div>
  `;
}

export function chartCard(title: string): string {
	return `
    <section class="card">
      <h2>${escapeHtml(title)}</h2>
      <div class="activity-chart is-loading" data-activity-chart><p class="muted">Loading activity</p></div>
    </section>
  `;
}

export function bindActivity(root: HTMLElement, scope: ActivityScope): void {
	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-period]")) {
		button.addEventListener("click", () => {
			setPeriod(Number(button.dataset.period));
			rerender();
		});
	}

	const container = root.querySelector<HTMLElement>("[data-activity-chart]");

	if (!container) {
		return;
	}

	activity(state.serverUrl, scope, state.period)
		.then((data) => {
			if (container.isConnected) {
				renderActivityChart(container, data);
			}
		})
		.catch((error: unknown) => {
			container.classList.remove("is-loading");
			container.innerHTML = `<p class="muted">${escapeHtml(errorMessage(error))}</p>`;
		});
}

export function secretBanner(): string {
	const secret = state.secret;

	if (!secret) {
		return "";
	}

	return `
    <div class="secret-banner" role="status">
      <div>
        <strong>${escapeHtml(secret.title)}</strong>
        <p>${escapeHtml(secret.detail)}</p>
      </div>
      <code>${escapeHtml(secret.value)}</code>
      <div class="secret-actions">
        <button class="secondary-button" type="button" data-copy="${escapeHtml(secret.value)}">Copy</button>
        <button class="text-button" type="button" data-dismiss-secret>Done</button>
      </div>
    </div>
  `;
}

export interface LimitDefaults {
	storage: string;
	monthly: string;
	hourly: string;
}

export function serverLimitDefaults(): LimitDefaults {
	const settings = state.settings;

	return {
		storage: settings ? formatBytes(settings.defaultStorageLimitBytes) : "server default",
		monthly: settings ? formatCount(settings.freeMonthlySendLimit) : "server default",
		hourly: settings && (settings.hourlySendLimit ?? 0) > 0 ? formatCount(settings.hourlySendLimit ?? 0) : "no limit",
	};
}

export function limitFields(limits: MailboxLimits | null, defaults: LimitDefaults, title = "Limits"): string {
	const value = (amount: number | null | undefined, convert: (input: number) => string = String) =>
		amount === null || amount === undefined ? "" : convert(amount);

	return `
    <fieldset class="limit-fields">
      ${title ? `<legend>${escapeHtml(title)}</legend>` : ""}
      <p class="hint">Leave a field empty to use the default shown in it.</p>
      <label>Storage in GiB
        <input name="storageGiB" type="number" min="0" step="0.001" inputmode="decimal"
          placeholder="${escapeHtml(defaults.storage)}" value="${value(limits?.storageLimitBytes, bytesToGib)}" />
      </label>
      <label>Sent messages per month
        <input name="monthlySendLimit" type="number" min="0" step="1" inputmode="numeric"
          placeholder="${escapeHtml(defaults.monthly)}" value="${value(limits?.monthlySendLimit)}" />
      </label>
      <label>Sent messages per hour
        <input name="hourlySendLimit" type="number" min="0" step="1" inputmode="numeric"
          placeholder="${escapeHtml(defaults.hourly)}" value="${value(limits?.hourlySendLimit)}" />
      </label>
    </fieldset>
  `;
}

export function readLimits(data: FormData): MailboxLimits {
	return {
		storageLimitBytes: optionalGib(data.get("storageGiB")),
		monthlySendLimit: optionalNumber(data.get("monthlySendLimit")),
		hourlySendLimit: optionalNumber(data.get("hourlySendLimit")),
	};
}

export function emptyState(title: string, detail: string, action = ""): string {
	return `
    <div class="empty-state">
      <strong>${escapeHtml(title)}</strong>
      <p>${escapeHtml(detail)}</p>
      ${action}
    </div>
  `;
}

export function bindCommon(root: HTMLElement): void {
	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
		button.addEventListener("click", async () => {
			try {
				await navigator.clipboard.writeText(button.dataset.copy ?? "");
				button.textContent = "Copied";
			} catch {
				button.textContent = "Select and copy it manually";
			}
		});
	}

	root.querySelector<HTMLButtonElement>("[data-dismiss-secret]")?.addEventListener("click", () => {
		state.secret = null;
		rerender();
	});

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-open-dialog]")) {
		button.addEventListener("click", () => {
			root.querySelector<HTMLDialogElement>(`#${button.dataset.openDialog}`)?.showModal();
		});
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-close-dialog]")) {
		button.addEventListener("click", () => {
			button.closest("dialog")?.close();
		});
	}
}

export function onSubmit(root: HTMLElement, selector: string, handler: (data: FormData, form: HTMLFormElement) => Promise<void>): void {
	for (const form of root.querySelectorAll<HTMLFormElement>(selector)) {
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			const button = form.querySelector<HTMLButtonElement>("button[type=submit]");
			button?.setAttribute("disabled", "");

			try {
				await handler(new FormData(form), form);
			} finally {
				button?.removeAttribute("disabled");
			}
		});
	}
}
