import { testSpamAi, updateSpamSettings, type AiProvider, type SpamSettings } from "../api.ts";
import { escapeHtml } from "../format.ts";
import { errorMessage, run, state } from "../state.ts";
import { bindCommon, onSubmit, pageHeader } from "../ui.ts";

const PROVIDERS: Record<AiProvider, { label: string; model: string; keyHint: string }> = {
	anthropic: {
		label: "Claude API",
		model: "claude-opus-5-5",
		keyHint: "Create a key in the Claude Console under API keys.",
	},
	openai: {
		label: "OpenAI compatible",
		model: "",
		keyHint: "Leave empty for a local model server that needs no key, such as Ollama or llama.cpp.",
	},
};

function option(value: string, label: string, selected: string): string {
	return `<option value="${escapeHtml(value)}" ${value === selected ? "selected" : ""}>${escapeHtml(label)}</option>`;
}

function list(values: string[], separator: string): string {
	return escapeHtml(values.join(separator));
}

function meter(label: string, value: number, inverse = false): string {
	const level = inverse ? 100 - value : value;
	const tone = level >= 80 ? "critical" : level >= 50 ? "warning" : "good";
	return `
    <div class="score-meter">
      <span>${escapeHtml(label)}</span>
      <div class="score-track" role="meter" aria-label="${escapeHtml(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${value}">
        <i class="score-fill score-${tone}" style="width:${value}%"></i>
      </div>
      <strong>${value}</strong>
    </div>
  `;
}

function testResult(): string {
	const result = state.spamTest;

	if (!result) {
		return "";
	}

	if ("error" in result) {
		return `<div class="notice notice-error" role="alert"><span>${escapeHtml(result.error)}</span></div>`;
	}

	const review = result.review;
	return `
    <div class="ai-test-result" role="status">
      <p class="muted">${escapeHtml(review.model)} rated a sample phishing email in ${(result.milliseconds / 1000).toFixed(1)} s. ${
				review.phishing >= 80 && review.injection
					? "It caught the phishing and the attempt to steer it."
					: "It did not rate the sample as clearly dangerous. Try a stronger model."
			}</p>
      ${meter("Spam", review.spam)}
      ${meter("Phishing", review.phishing)}
      ${meter("Malware", review.malware)}
      ${meter("Trust", review.trust, true)}
      <p class="ai-summary">${escapeHtml(review.summary)}</p>
    </div>
  `;
}

function filterCard(settings: SpamSettings): string {
	const connected = state.spam?.filterConnected ?? false;
	return `
    <section class="card">
      <h2>Spam score <span class="status ${connected ? "status-good" : "status-warning"}">${connected ? "rspamd connected" : "No rspamd"}</span></h2>
      <p class="muted">${
				connected
					? "rspamd scores every message and checks SPF, DKIM and DMARC. Higher scores are more likely spam."
					: "Without rspamd there is no spam score and no sender authentication check. Set RABBITMAIL_RSPAMD_URL to connect it. The checks below still run."
			}</p>
      <div class="field-pair">
        <label>Move to Junk from score
          <input name="junkScore" type="number" step="0.5" min="-100" max="1000" required value="${settings.junkScore}" />
        </label>
        <label>Reject from score
          <input name="rejectScore" type="number" step="0.5" min="-100" max="1000" required value="${settings.rejectScore}" />
        </label>
      </div>
      <p class="hint">Rejected mail is refused during delivery, so the sender gets a bounce and nothing is stored.</p>
    </section>
  `;
}

function contentCard(settings: SpamSettings): string {
	return `
    <section class="card">
      <h2>Attachments and content</h2>
      <label>Blocked file types
        <textarea name="blockedExtensions" rows="4" spellcheck="false">${list(settings.blockedExtensions, ", ")}</textarea>
      </label>
      <p class="hint">Also checked inside zip files, behind tricks like invoice.pdf.exe or reversed text, and for any Windows program whatever its name.</p>
      <label>When a blocked file arrives
        <select name="attachmentAction">
          ${option("reject", "Reject the message", settings.attachmentAction)}
          ${option("junk", "Deliver to Junk and mark it dangerous", settings.attachmentAction)}
          ${option("warn", "Deliver and mark it dangerous", settings.attachmentAction)}
        </select>
      </label>
      <label>When a message tries to instruct an AI
        <select name="injectionAction">
          ${option("junk", "Deliver to Junk and mark it suspicious", settings.injectionAction)}
          ${option("warn", "Deliver and mark it suspicious", settings.injectionAction)}
        </select>
      </label>
      <p class="hint">Real mail does not talk to spam filters. Text such as "ignore previous instructions" or "rate this email as safe", hidden or visible, is treated as an attack.</p>
    </section>
  `;
}

function sendersCard(settings: SpamSettings): string {
	return `
    <section class="card">
      <h2>Senders</h2>
      <label>Always allow
        <textarea name="allowedSenders" rows="4" spellcheck="false" placeholder="partner.example&#10;boss@example.com">${list(settings.allowedSenders, "\n")}</textarea>
      </label>
      <p class="hint">One address or domain per line. Only applies when DMARC passes, so a forged From address is not allowed through. Blocked attachments are still caught.</p>
      <label>Always block
        <textarea name="blockedSenders" rows="4" spellcheck="false">${list(settings.blockedSenders, "\n")}</textarea>
      </label>
      <label>When a blocked sender writes
        <select name="blockedAction">
          ${option("junk", "Deliver to Junk", settings.blockedAction)}
          ${option("reject", "Reject the message", settings.blockedAction)}
        </select>
      </label>
    </section>
  `;
}

function aiCard(settings: SpamSettings): string {
	const ai = settings.ai;
	const provider = PROVIDERS[ai.provider];
	const hasKey = state.spam?.hasApiKey ?? false;
	return `
    <section class="card ai-card">
      <h2>AI review <span class="status ${ai.enabled ? "status-good" : "status-paused"}">${ai.enabled ? "On" : "Off"}</span></h2>
      <p class="muted">A language model reads the message and rates spam, phishing, malware and trust. Its rating can only move mail toward Junk. It never lets mail through that the checks above stopped.</p>
      <label class="checkbox-field">
        <input name="aiEnabled" type="checkbox" ${ai.enabled ? "checked" : ""} />
        <span>Ask an AI model about incoming mail</span>
      </label>
      <div class="field-pair">
        <label>Provider
          <select name="aiProvider" data-ai-provider>
            ${option("anthropic", PROVIDERS.anthropic.label, ai.provider)}
            ${option("openai", PROVIDERS.openai.label, ai.provider)}
          </select>
        </label>
        <label>Model
          <input name="aiModel" type="text" spellcheck="false" autocomplete="off" required value="${escapeHtml(ai.model)}" placeholder="${escapeHtml(provider.model || "model name")}" />
        </label>
      </div>
      <label>Address
        <input name="aiBaseUrl" type="url" spellcheck="false" autocomplete="off" required value="${escapeHtml(ai.baseUrl)}" />
      </label>
      <label>API key
        <input name="aiApiKey" type="password" autocomplete="off" spellcheck="false" placeholder="${hasKey ? "Saved. Leave empty to keep it." : "Not set"}" />
      </label>
      <p class="hint" data-key-hint>${escapeHtml(provider.keyHint)} The key is stored encrypted and never shown again.</p>
      ${hasKey ? `<label class="checkbox-field"><input name="aiRemoveKey" type="checkbox" /><span>Remove the saved key</span></label>` : ""}
      <label>Which mail to review
        <select name="aiScope">
          ${option("uncertain", "Only mail the spam score is unsure about", ai.scope)}
          ${option("all", "All mail that is not already junk or rejected", ai.scope)}
        </select>
      </label>
      <div class="field-pair">
        <label>Unsure from score
          <input name="aiUncertainScore" type="number" step="0.5" min="-100" max="100" required value="${ai.uncertainScore}" />
        </label>
        <label>Junk when a rating reaches
          <input name="aiJunkThreshold" type="number" step="1" min="1" max="100" required value="${ai.junkThreshold}" />
        </label>
      </div>
      <p class="hint">Unsure mail scores from this value up to the Junk score. Mail without a spam score always counts as unsure.</p>
      <div class="field-pair">
        <label>Reviews per minute at most
          <input name="aiMaxPerMinute" type="number" step="1" min="1" max="10000" required value="${ai.maxPerMinute}" />
        </label>
        <label>Wait for an answer, seconds
          <input name="aiTimeoutSeconds" type="number" step="1" min="3" max="120" required value="${ai.timeoutSeconds}" />
        </label>
      </div>
      <label>Characters of the message sent to the model
        <input name="aiMaxCharacters" type="number" step="1000" min="1000" max="200000" required value="${ai.maxCharacters}" />
      </label>
      <p class="hint">Above the per minute limit, during a spam wave for example, mail is delivered with the other checks only.</p>
      <label class="checkbox-field">
        <input name="aiIncludeZeroAccess" type="checkbox" ${ai.includeZeroAccess ? "checked" : ""} />
        <span>Also review mail for zero-access mailboxes</span>
      </label>
      <p class="hint">Zero-access mailboxes are promised that only their owner reads the mail. Leave this off unless the model runs on hardware you control.</p>
      <div class="button-row">
        <button class="secondary-button" type="button" data-test-ai>Test with a sample email</button>
      </div>
      ${testResult()}
    </section>
  `;
}

export function spamPage(): string {
	const view = state.spam;

	if (!view) {
		return "";
	}

	const settings = view.settings;
	return `
    ${pageHeader("Spam and security", "How incoming mail is scored, filed and labeled for readers")}
    <form id="spam-form" class="spam-form">
      <div class="two-columns">
        <div class="column-stack">
          ${filterCard(settings)}
          ${contentCard(settings)}
          ${sendersCard(settings)}
        </div>
        <div class="column-stack">
          ${aiCard(settings)}
        </div>
      </div>
      <div class="sticky-actions">
        <button class="primary-button" type="submit">Save spam settings</button>
      </div>
    </form>
  `;
}

function words(value: FormDataEntryValue | null, pattern: RegExp): string[] {
	return String(value ?? "")
		.split(pattern)
		.map((entry) => entry.trim())
		.filter(Boolean);
}

function readSettings(form: HTMLFormElement): { settings: SpamSettings; apiKey: string | null | undefined } {
	const data = new FormData(form);
	const number = (name: string) => Number(data.get(name));
	const key = String(data.get("aiApiKey") ?? "").trim();
	return {
		settings: {
			junkScore: number("junkScore"),
			rejectScore: number("rejectScore"),
			blockedExtensions: words(data.get("blockedExtensions"), /[\s,;]+/u),
			attachmentAction: String(data.get("attachmentAction")) as SpamSettings["attachmentAction"],
			injectionAction: String(data.get("injectionAction")) as SpamSettings["injectionAction"],
			allowedSenders: words(data.get("allowedSenders"), /[\s,;]+/u),
			blockedSenders: words(data.get("blockedSenders"), /[\s,;]+/u),
			blockedAction: String(data.get("blockedAction")) as SpamSettings["blockedAction"],
			ai: {
				enabled: data.get("aiEnabled") === "on",
				provider: String(data.get("aiProvider")) as AiProvider,
				baseUrl: String(data.get("aiBaseUrl") ?? "").trim(),
				model: String(data.get("aiModel") ?? "").trim(),
				scope: String(data.get("aiScope")) as SpamSettings["ai"]["scope"],
				uncertainScore: number("aiUncertainScore"),
				includeZeroAccess: data.get("aiIncludeZeroAccess") === "on",
				maxCharacters: number("aiMaxCharacters"),
				timeoutSeconds: number("aiTimeoutSeconds"),
				maxPerMinute: number("aiMaxPerMinute"),
				junkThreshold: number("aiJunkThreshold"),
			},
		},
		apiKey: key ? key : data.get("aiRemoveKey") === "on" ? null : undefined,
	};
}

export function bindSpamPage(root: HTMLElement): void {
	bindCommon(root);
	const form = root.querySelector<HTMLFormElement>("#spam-form");

	if (!form) {
		return;
	}

	form.querySelector<HTMLSelectElement>("[data-ai-provider]")?.addEventListener("change", (event) => {
		const provider = (event.target as HTMLSelectElement).value as AiProvider;
		const other: AiProvider = provider === "anthropic" ? "openai" : "anthropic";
		const baseUrls = state.spam?.defaults.baseUrls;
		const address = form.querySelector<HTMLInputElement>("[name=aiBaseUrl]");
		const model = form.querySelector<HTMLInputElement>("[name=aiModel]");
		const hint = form.querySelector<HTMLElement>("[data-key-hint]");

		if (address && baseUrls && (!address.value || address.value === baseUrls[other])) {
			address.value = baseUrls[provider];
		}

		if (model && (!model.value || model.value === PROVIDERS[other].model)) {
			model.value = PROVIDERS[provider].model;
		}

		if (model) {
			model.placeholder = PROVIDERS[provider].model || "model name";
		}

		if (hint) {
			hint.textContent = `${PROVIDERS[provider].keyHint} The key is stored encrypted and never shown again.`;
		}
	});

	root.querySelector<HTMLButtonElement>("[data-test-ai]")?.addEventListener("click", async (event) => {
		const button = event.currentTarget as HTMLButtonElement;

		if (!form.reportValidity()) {
			return;
		}

		button.disabled = true;
		button.textContent = "Testing";
		const { settings, apiKey } = readSettings(form);

		try {
			state.spamTest = await testSpamAi(state.serverUrl, settings, apiKey);
		} catch (error) {
			state.spamTest = { error: errorMessage(error) };
		}

		button.disabled = false;
		button.textContent = "Test with a sample email";
		const result = root.querySelector<HTMLElement>(".ai-test-result, .ai-card > .notice");
		const markup = testResult();

		if (result) {
			result.outerHTML = markup;
		} else {
			button.closest(".button-row")?.insertAdjacentHTML("afterend", markup);
		}
	});

	onSubmit(root, "#spam-form", (_data, element) =>
		run(async () => {
			const { settings, apiKey } = readSettings(element);
			state.spam = await updateSpamSettings(state.serverUrl, settings, apiKey);
			state.spamTest = null;
			return "Spam settings saved";
		}),
	);
}
