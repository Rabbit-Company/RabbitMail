export interface DialogOptions {
	title: string;
	message?: string;
	confirm?: string;
	cancel?: string;
	danger?: boolean;
}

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

export function confirmDialog(options: DialogOptions): Promise<boolean> {
	const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
	const id = `confirm-${crypto.randomUUID()}`;
	const dialog = element("dialog", "dialog confirm-dialog");
	dialog.setAttribute("role", "alertdialog");
	dialog.setAttribute("aria-labelledby", `${id}-title`);
	const title = element("h2", undefined, options.title);
	title.id = `${id}-title`;
	dialog.append(title);

	if (options.message) {
		const message = element("p", undefined, options.message);
		message.id = `${id}-message`;
		dialog.setAttribute("aria-describedby", message.id);
		dialog.append(message);
	}

	const actions = element("div", "dialog-actions");
	const cancel = element("button", "secondary-button", options.cancel ?? "Cancel");
	const confirm = element("button", options.danger ? "danger-button" : "primary-button", options.confirm ?? "OK");
	cancel.type = "button";
	confirm.type = "button";
	actions.append(cancel, confirm);
	dialog.append(actions);

	return new Promise((resolve) => {
		let answer = false;
		dialog.addEventListener("close", () => {
			dialog.remove();

			if (previous?.isConnected) {
				previous.focus({ preventScroll: true });
			}

			resolve(answer);
		});
		cancel.addEventListener("click", () => dialog.close());
		confirm.addEventListener("click", () => {
			answer = true;
			dialog.close();
		});
		dialog.addEventListener("click", (event) => {
			if (event.target === dialog) {
				const box = dialog.getBoundingClientRect();
				const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;

				if (!inside) {
					dialog.close();
				}
			}
		});
		document.body.append(dialog);
		dialog.showModal();
		(options.danger ? cancel : confirm).focus();
	});
}
