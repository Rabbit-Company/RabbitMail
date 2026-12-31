import { t } from "./i18n.ts";
export type ToastKind = "success" | "error" | "info";

const DURATION: Record<ToastKind, number> = { success: 4500, info: 5000, error: 8000 };
const MAX_TOASTS = 4;
let stack: HTMLElement | undefined;

function container(): HTMLElement {
	if (stack?.isConnected) {
		return stack;
	}

	stack = document.createElement("section");
	stack.className = "toast-stack";
	stack.setAttribute("aria-label", t("Notifications"));
	document.body.append(stack);
	return stack;
}

function dismiss(element: HTMLElement): void {
	if (element.dataset.leaving) {
		return;
	}

	element.dataset.leaving = "true";
	element.classList.add("toast-leaving");
	const remove = () => element.remove();
	element.addEventListener("animationend", remove, { once: true });
	setTimeout(remove, 400);
}

export function toast(text: string, kind: ToastKind = "info"): void {
	const message = text.trim();

	if (!message) {
		return;
	}

	const host = container();

	for (const existing of host.querySelectorAll<HTMLElement>(".toast")) {
		if (existing.dataset.text === message && !existing.dataset.leaving) {
			dismiss(existing);
		}
	}

	const element = document.createElement("div");
	element.className = `toast toast-${kind}`;
	element.dataset.text = message;
	element.setAttribute("role", kind === "error" ? "alert" : "status");
	const body = document.createElement("p");
	body.textContent = message;
	const close = document.createElement("button");
	close.type = "button";
	close.className = "toast-close";
	close.setAttribute("aria-label", t("Dismiss notification"));
	close.textContent = "×";
	close.addEventListener("click", () => dismiss(element));
	const progress = document.createElement("span");
	progress.className = "toast-progress";
	progress.style.animationDuration = `${DURATION[kind]}ms`;
	element.append(body, close, progress);
	host.append(element);

	let remaining = DURATION[kind];
	let started = Date.now();
	let timer = setTimeout(() => dismiss(element), remaining);

	element.addEventListener("mouseenter", () => {
		clearTimeout(timer);
		remaining -= Date.now() - started;
		element.classList.add("toast-paused");
	});
	element.addEventListener("mouseleave", () => {
		started = Date.now();
		element.classList.remove("toast-paused");
		timer = setTimeout(() => dismiss(element), Math.max(1200, remaining));
	});

	const visible = [...host.querySelectorAll<HTMLElement>(".toast:not(.toast-leaving)")];

	for (const old of visible.slice(0, Math.max(0, visible.length - MAX_TOASTS))) {
		dismiss(old);
	}
}
