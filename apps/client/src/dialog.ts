import { t } from "./i18n.ts";
export interface DialogOptions {
	title: string;
	message?: string;
	code?: string;
	confirm?: string;
	cancel?: string;
	danger?: boolean;
}

export interface PromptOptions extends DialogOptions {
	label: string;
	value?: string;
	placeholder?: string;
	type?: "text" | "url" | "password";
	check?: string;
}

export interface PassphraseAnswer {
	value: string;
	checked: boolean;
}

interface OpenDialog {
	overlay: HTMLElement;
	finish: (value: string | null) => void;
}

interface Answer {
	value: string;
	checked: boolean;
}

let open: OpenDialog | null = null;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);

	if (className) {
		node.className = className;
	}

	if (text !== undefined) {
		node.textContent = text;
	}

	return node;
}

function focusable(container: HTMLElement): HTMLElement[] {
	return [...container.querySelectorAll<HTMLElement>("button, input")].filter((node) => !node.hasAttribute("disabled"));
}

function show(options: DialogOptions, field?: Omit<PromptOptions, keyof DialogOptions>): Promise<Answer | null> {
	open?.finish(null);
	const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const id = `app-dialog-${crypto.randomUUID()}`;
	const overlay = element("div", "compose-overlay app-dialog-overlay");
	const card = element("section", "compose-card app-dialog");
	card.setAttribute("role", field ? "dialog" : "alertdialog");
	card.setAttribute("aria-modal", "true");
	card.setAttribute("aria-labelledby", `${id}-title`);
	const title = element("h2", undefined, options.title);
	title.id = `${id}-title`;
	card.append(title);

	if (options.message) {
		const message = element("p", undefined, options.message);
		message.id = `${id}-message`;
		card.setAttribute("aria-describedby", message.id);
		card.append(message);
	}

	if (options.code) {
		card.append(element("code", "app-dialog-code", options.code));
	}

	let input: HTMLInputElement | null = null;

	if (field) {
		const label = element("label", "app-dialog-field");
		input = element("input");
		input.type = field.type ?? "text";
		input.value = field.value ?? "";
		input.placeholder = field.placeholder ?? "";
		input.spellcheck = false;
		input.autocomplete = "off";
		input.setAttribute("autocapitalize", "off");
		label.append(element("span", undefined, field.label), input);
		card.append(label);
	}

	let check: HTMLInputElement | null = null;

	if (field?.check) {
		const label = element("label", "app-dialog-check");
		check = element("input");
		check.type = "checkbox";
		label.append(check, element("span", undefined, field.check));
		card.append(label);
	}

	const actions = element("div", "app-dialog-actions");
	const cancel = element("button", "secondary-button", options.cancel ?? t("Cancel"));
	const confirm = element("button", options.danger ? "danger-button" : "primary-button", options.confirm ?? "OK");
	cancel.type = "button";
	confirm.type = "button";
	actions.append(cancel, confirm);
	card.append(actions);
	overlay.append(card);

	return new Promise((resolve) => {
		const keys = (event: KeyboardEvent) => {
			event.stopPropagation();

			if (event.key === "Escape") {
				event.preventDefault();
				finish(null);
			} else if (event.key === "Enter" && event.target === input) {
				event.preventDefault();
				finish(input?.value ?? "");
			} else if (event.key === "Tab") {
				const nodes = focusable(card);
				const index = nodes.indexOf(document.activeElement as HTMLElement);
				const next = event.shiftKey ? (index <= 0 ? nodes.length - 1 : index - 1) : index === nodes.length - 1 ? 0 : index + 1;
				event.preventDefault();
				nodes[next]?.focus();
			}
		};
		const finish = (value: string | null) => {
			if (open?.overlay !== overlay) {
				return;
			}

			open = null;
			window.removeEventListener("keydown", keys, true);
			overlay.remove();

			if (previous?.isConnected) {
				previous.focus({ preventScroll: true });
			}

			resolve(value === null ? null : { value, checked: check?.checked ?? false });
		};

		open = { overlay, finish };
		window.addEventListener("keydown", keys, true);
		cancel.addEventListener("click", () => finish(null));
		confirm.addEventListener("click", () => finish(input ? input.value : ""));
		overlay.addEventListener("pointerdown", (event) => {
			if (event.target === overlay) {
				finish(null);
			}
		});
		document.body.append(overlay);
		(input ?? (options.danger ? cancel : confirm)).focus();
		input?.select();
	});
}

export async function confirmDialog(options: DialogOptions): Promise<boolean> {
	return (await show(options)) !== null;
}

export async function promptDialog(options: PromptOptions): Promise<string | null> {
	const { label, value, placeholder, type, check: _check, ...rest } = options;
	const answer = await show(rest, { label, ...(value !== undefined && { value }), ...(placeholder !== undefined && { placeholder }), ...(type && { type }) });
	return answer ? answer.value : null;
}

export function passphraseDialog(options: Omit<PromptOptions, "type" | "value" | "placeholder">): Promise<PassphraseAnswer | null> {
	const { label, check, ...rest } = options;
	return show(rest, { label, type: "password", ...(check && { check }) });
}

export function cancelDialog(): boolean {
	if (!open) {
		return false;
	}

	open.finish(null);
	return true;
}
