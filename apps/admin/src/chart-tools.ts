import { icon } from "./icons.ts";

export interface ExpandedView {
	tools: HTMLElement;
	body: HTMLElement;
}

interface Expanded extends ExpandedView {
	key: string;
	dialog: HTMLDialogElement;
}

let expanded: Expanded | null = null;

export function setTool(button: HTMLButtonElement, name: string, label: string): void {
	button.title = label;
	button.setAttribute("aria-label", label);
	button.innerHTML = icon(name, 17);
}

export function toolButton(name: string, label: string): HTMLButtonElement {
	const button = document.createElement("button");
	button.type = "button";
	button.className = "chart-tool";
	setTool(button, name, label);
	return button;
}

export function fileName(...parts: string[]): string {
	const name = parts
		.join(" ")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
	return `${name || "chart"}.csv`;
}

export function downloadCsv(name: string, rows: ReadonlyArray<ReadonlyArray<string | number | null>>): void {
	const cell = (value: string | number | null): string => {
		const text = value === null ? "" : String(value);
		return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
	};
	const url = URL.createObjectURL(new Blob([`${rows.map((row) => row.map(cell).join(",")).join("\r\n")}\r\n`], { type: "text/csv;charset=utf-8" }));
	const link = document.createElement("a");
	link.href = url;
	link.download = name;
	document.body.append(link);
	link.click();
	link.remove();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function expandedView(key: string): ExpandedView | null {
	return expanded?.key === key ? expanded : null;
}

export function closeExpanded(): void {
	expanded?.dialog.close();
}

export function expand(key: string, title: string): ExpandedView {
	closeExpanded();
	const dialog = document.createElement("dialog");
	dialog.className = "chart-dialog";
	dialog.setAttribute("aria-label", title);
	const head = document.createElement("div");
	head.className = "chart-dialog-head";
	const heading = document.createElement("h2");
	heading.textContent = title;
	const tools = document.createElement("div");
	tools.className = "chart-tools";
	const close = toolButton("close", "Close full screen");
	const body = document.createElement("div");
	body.className = "chart-dialog-body";
	head.append(heading, tools, close);
	dialog.append(head, body);
	close.addEventListener("click", () => dialog.close());
	dialog.addEventListener("close", () => {
		dialog.remove();

		if (expanded?.dialog === dialog) {
			expanded = null;
		}

		document.querySelector<HTMLElement>(`[data-expand="${CSS.escape(key)}"]`)?.focus();
	});
	document.body.append(dialog);
	dialog.showModal();
	expanded = { key, dialog, tools, body };
	return expanded;
}

export function expandedHeight(reserved: number): number {
	return Math.max(240, Math.min(680, window.innerHeight - reserved));
}

window.addEventListener("hashchange", closeExpanded);
