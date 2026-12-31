import { plural, t } from "./i18n.ts";
import {
	cleanLabelName,
	DEFAULT_LABEL_COLOR,
	fallbackLabel,
	keywordForLabel,
	LABEL_COLORS,
	MAX_LABELS,
	validLabelColor,
	type MailLabel,
} from "@rabbitmail/protocol";
import { createLabel, deleteLabel, listLabels, updateLabel, type LabelSummary } from "./api.ts";
import { icon } from "./icons.ts";

export const LABEL_VIEW_PREFIX = "label:";

interface LabelState {
	items: LabelSummary[];
	localKey: string;
	menuFor: string;
	menuThread: boolean;
	busy: boolean;
	drafts: Map<string, { name: string; color: string }>;
}

export const labelState: LabelState = { items: [], localKey: "", menuFor: "", menuThread: false, busy: false, drafts: new Map() };

export function labelFormKey(form: HTMLElement): string {
	return form.dataset.keyword ? `edit:${form.dataset.keyword}` : `create:${form.dataset.message ?? ""}`;
}

export function rememberLabelField(target: EventTarget | null): void {
	const field = target as HTMLInputElement | null;
	const form = field?.closest?.<HTMLFormElement>('form[data-form="label-create"], form[data-form="label-edit"]');

	if (!field || !form || (field.name !== "label-name" && field.name !== "label-color")) {
		return;
	}

	const key = labelFormKey(form);
	const data = new FormData(form);
	labelState.drafts.set(key, { name: String(data.get("label-name") ?? ""), color: String(data.get("label-color") ?? "") });
}

function draft(key: string, name: string, color: string): { name: string; color: string } {
	const saved = labelState.drafts.get(key);
	return { name: saved?.name ?? name, color: saved && validLabelColor(saved.color) ? saved.color : color };
}

const COLOR_NAMES: Record<string, string> = {
	"#d93f3f": t("Red"),
	"#e8833a": t("Orange"),
	"#d4a514": t("Yellow"),
	"#3c9a5f": t("Green"),
	"#2f9db5": t("Teal"),
	"#2f6fec": t("Blue"),
	"#7d55d6": t("Purple"),
	"#c2459a": t("Pink"),
	"#6b7280": t("Gray"),
};

function escape(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

export function labelView(folder: string): string | null {
	return folder.startsWith(LABEL_VIEW_PREFIX) ? folder.slice(LABEL_VIEW_PREFIX.length) : null;
}

export function labelViewId(keyword: string): string {
	return `${LABEL_VIEW_PREFIX}${keyword}`;
}

export function labelFor(keyword: string): MailLabel {
	return labelState.items.find((item) => item.keyword === keyword) ?? fallbackLabel(keyword);
}

export function labelColor(keyword: string): string {
	const color = labelFor(keyword).color;
	return validLabelColor(color) ? color : DEFAULT_LABEL_COLOR;
}

export function setServerLabels(items: LabelSummary[]): void {
	labelState.items = items.filter((item) => validLabelColor(item.color));
}

function savedLocal(): MailLabel[] {
	if (!labelState.localKey) {
		return [];
	}

	try {
		const value = JSON.parse(localStorage.getItem(labelState.localKey) ?? "[]") as unknown;
		return Array.isArray(value)
			? value
					.filter(
						(item): item is MailLabel =>
							typeof item?.keyword === "string" && keywordForLabel(item.name ?? "") !== null && typeof item.name === "string" && validLabelColor(item.color),
					)
					.slice(0, MAX_LABELS)
			: [];
	} catch {
		return [];
	}
}

function storeLocal(items: MailLabel[]): void {
	localStorage.setItem(labelState.localKey, JSON.stringify(items.map(({ keyword, name, color }) => ({ keyword, name, color }))));
}

export function useLocalLabels(accountId: string | null): void {
	labelState.localKey = accountId ? `rabbitmail.labels.${accountId}` : "";
	labelState.items = [];
}

export function countLocalLabels(messages: ReadonlyArray<{ folder: string; unread: boolean; labels?: string[] }>): void {
	if (!labelState.localKey) {
		return;
	}

	const counts = new Map<string, { total: number; unread: number }>();

	for (const message of messages) {
		if (message.folder === "trash" || message.folder === "junk") {
			continue;
		}

		for (const keyword of message.labels ?? []) {
			const current = counts.get(keyword) ?? { total: 0, unread: 0 };
			counts.set(keyword, { total: current.total + 1, unread: current.unread + Number(message.unread) });
		}
	}

	const saved = savedLocal();
	const known = new Set(saved.map((item) => item.keyword));
	const found = [...counts.keys()].filter((keyword) => !known.has(keyword)).sort((left, right) => left.localeCompare(right));
	labelState.items = [...saved.map((item) => ({ ...item, saved: true })), ...found.map((keyword) => ({ ...fallbackLabel(keyword), saved: false }))].map(
		(item) => ({
			...item,
			total: counts.get(item.keyword)?.total ?? 0,
			unread: counts.get(item.keyword)?.unread ?? 0,
		}),
	);
}

export async function refreshLabels(serverUrl: string): Promise<void> {
	if (!labelState.localKey) {
		setServerLabels(await listLabels(serverUrl));
	}
}

function input(nameValue: string, colorValue: string): { name: string; color: string } {
	const name = cleanLabelName(nameValue);

	if (!name) {
		throw new Error(t("Give the label a name of up to 40 characters"));
	}

	return { name, color: validLabelColor(colorValue) ? colorValue : DEFAULT_LABEL_COLOR };
}

export async function addLabel(serverUrl: string, nameValue: string, colorValue: string): Promise<MailLabel> {
	const fields = input(nameValue, colorValue);
	const keyword = keywordForLabel(fields.name);

	if (!keyword) {
		throw new Error(t("Choose a shorter name, or one that does not start with $"));
	}

	if (labelState.items.some((item) => item.saved && (item.keyword === keyword || item.name.toLowerCase() === fields.name.toLowerCase()))) {
		throw new Error(t("There is already a label with this name"));
	}

	if (labelState.localKey) {
		const saved = savedLocal();

		if (saved.length >= MAX_LABELS) {
			throw new Error(t("A mailbox can have up to {limit} labels", { limit: MAX_LABELS }));
		}

		const label = { keyword, ...fields };
		storeLocal([...saved.filter((item) => item.keyword !== keyword), label]);
		labelState.items = [...labelState.items.filter((item) => item.keyword !== keyword), { ...label, saved: true, total: 0, unread: 0 }];
		return label;
	}

	const label = await createLabel(serverUrl, fields);
	labelState.items = [...labelState.items.filter((item) => item.keyword !== label.keyword), { ...label, saved: true, total: 0, unread: 0 }];
	return label;
}

export async function editLabel(serverUrl: string, keyword: string, nameValue: string, colorValue: string): Promise<void> {
	const fields = input(nameValue, colorValue);

	if (labelState.items.some((item) => item.saved && item.keyword !== keyword && item.name.toLowerCase() === fields.name.toLowerCase())) {
		throw new Error(t("There is already a label with this name"));
	}

	if (labelState.localKey) {
		const saved = savedLocal();
		storeLocal(
			saved.some((item) => item.keyword === keyword)
				? saved.map((item) => (item.keyword === keyword ? { keyword, ...fields } : item))
				: [...saved, { keyword, ...fields }],
		);
	} else {
		await updateLabel(serverUrl, keyword, fields);
	}

	labelState.items = labelState.items.map((item) => (item.keyword === keyword ? { ...item, ...fields, saved: true } : item));
}

export async function removeLabel(serverUrl: string, keyword: string): Promise<void> {
	if (labelState.localKey) {
		storeLocal(savedLocal().filter((item) => item.keyword !== keyword));
	} else {
		await deleteLabel(serverUrl, keyword);
	}

	labelState.items = labelState.items.filter((item) => item.keyword !== keyword);
}

export function labelChips(keywords: readonly string[] | undefined, limit = keywords?.length ?? 0, remove?: { message: string; thread: boolean }): string {
	const shown = (keywords ?? []).slice(0, limit);
	const hidden = (keywords?.length ?? 0) - shown.length;
	const chips = shown.map((keyword) => {
		const label = labelFor(keyword);
		const button = remove
			? `<button type="button" data-action="label-remove" data-message="${escape(remove.message)}"${remove.thread ? ` data-thread="1"` : ""} data-keyword="${escape(keyword)}" aria-label="${t("Remove the label {name}", { name: escape(label.name) })}" title="${t("Remove label")}">${icon("x", 11)}</button>`
			: "";
		return `<span class="label-chip" style="--label-color:${labelColor(keyword)}" title="${escape(label.name)}"><i></i><span class="label-name">${escape(label.name)}</span>${button}</span>`;
	});
	return chips.join("") + (hidden > 0 ? `<span class="label-chip label-more">+${hidden}</span>` : "");
}

export function labelNavigation(active: string, unread: (keyword: string) => number, editable: boolean): string {
	if (labelState.items.length === 0 && !editable) {
		return "";
	}

	const items = labelState.items
		.map((item) => {
			const id = labelViewId(item.keyword);
			const count = unread(item.keyword);
			return `<button class="${active === id ? "folder-active" : ""}" data-action="folder" data-folder="${escape(id)}"><span class="label-dot" style="--label-color:${labelColor(item.keyword)}"></span><span title="${escape(item.name)}">${escape(item.name)}</span>${count > 0 ? `<b>${count}</b>` : ""}</button>`;
		})
		.join("");
	const add = editable
		? `<button type="button" class="icon-button" data-action="labels-settings" aria-label="${t("Manage labels")}" title="${t("Manage labels")}">${icon(labelState.items.length ? "settings" : "plus", 14)}</button>`
		: "";
	return `<div class="label-heading"><span>${t("Labels")}</span>${add}</div><nav class="folder-list label-list" aria-label="${t("Labels")}">${items || `<p class="label-empty">${t("Labels let one message sit in several groups at once.")}</p>`}</nav>`;
}

function colorChoices(name: string, selected: string): string {
	return `<div class="label-colors" role="radiogroup" aria-label="${t("Color")}">${LABEL_COLORS.map(
		(color) =>
			`<label title="${COLOR_NAMES[color] ?? color}"><input type="radio" name="${escape(name)}" value="${color}" ${color === selected ? "checked" : ""}><span style="--label-color:${color}"></span><b>${COLOR_NAMES[color] ?? color}</b></label>`,
	).join("")}</div>`;
}

function messages(total: number): string {
	return plural(total, "{count} message", "{count} messages");
}

function nextColor(): string {
	return LABEL_COLORS[labelState.items.length % LABEL_COLORS.length] ?? DEFAULT_LABEL_COLOR;
}

export function labelMenu(messageId: string, applied: ReadonlySet<string>, partly: ReadonlySet<string>, thread: boolean, editable: boolean): string {
	if (labelState.menuFor !== messageId) {
		return "";
	}

	const scope = thread ? ` data-thread="1"` : "";
	const items = labelState.items
		.map((item) => {
			const on = applied.has(item.keyword);
			const mixed = !on && partly.has(item.keyword);
			return `<button type="button" role="menuitemcheckbox" aria-checked="${on ? "true" : mixed ? "mixed" : "false"}" data-action="label-toggle" data-message="${escape(messageId)}"${scope} data-keyword="${escape(item.keyword)}" data-on="${on ? "1" : ""}"><span class="label-check">${on ? icon("check", 13) : mixed ? "<i></i>" : ""}</span><span class="label-dot" style="--label-color:${labelColor(item.keyword)}"></span><span class="label-name" title="${escape(item.name)}">${escape(item.name)}</span></button>`;
		})
		.join("");
	const create = editable
		? `<form class="label-menu-create" data-form="label-create" data-message="${escape(messageId)}"${scope} novalidate><input name="label-name" maxlength="40" placeholder="${t("New label")}" aria-label="${t("New label name")}" autocomplete="off" value="${escape(draft(`create:${messageId}`, "", "").name)}"><input type="hidden" name="label-color" value="${nextColor()}"><button type="submit" class="icon-button" aria-label="${t("Create label and apply it")}" title="${t("Create and apply")}" ${labelState.busy ? "disabled" : ""}>${icon("plus", 14)}</button></form>`
		: "";
	return `<div class="reader-menu label-menu" role="menu" aria-label="${t("Labels")}">${items || `<p class="label-empty">${t("No labels yet")}</p>`}${create}</div>`;
}

export function labelSettingsSection(editable: boolean, count: (keyword: string) => number): string {
	const rows = labelState.items
		.map((item) => {
			const fields = draft(`edit:${item.keyword}`, item.name, labelColor(item.keyword));
			return editable
				? `<form class="label-row" data-form="label-edit" data-keyword="${escape(item.keyword)}" novalidate><span class="label-dot" style="--label-color:${fields.color}"></span><input name="label-name" value="${escape(fields.name)}" maxlength="40" aria-label="${t("Name of {name}", { name: escape(item.name) })}">${colorChoices("label-color", fields.color)}<span class="label-count">${messages(count(item.keyword))}</span><button type="submit" class="secondary-button" ${labelState.busy ? "disabled" : ""}>${t("Save")}</button><button type="button" class="icon-button" data-action="label-delete" data-keyword="${escape(item.keyword)}" aria-label="${t("Delete the label {name}", { name: escape(item.name) })}" title="${t("Delete label")}" ${labelState.busy ? "disabled" : ""}>${icon("trash", 15)}</button></form>`
				: `<div class="label-row"><span class="label-dot" style="--label-color:${labelColor(item.keyword)}"></span><strong>${escape(item.name)}</strong><span class="label-count">${messages(count(item.keyword))}</span></div>`;
		})
		.join("");
	const fresh = draft("create:", "", nextColor());
	const create = editable
		? `<form class="label-row label-create" data-form="label-create" novalidate><span class="label-dot" style="--label-color:${fresh.color}"></span><input name="label-name" maxlength="40" placeholder="${t("New label, for example Receipts")}" aria-label="${t("New label name")}" autocomplete="off" value="${escape(fresh.name)}">${colorChoices("label-color", fresh.color)}<button type="submit" class="primary-button" ${labelState.busy ? "disabled" : ""}>${t("Add label")}</button></form>`
		: "";
	return `<section class="domain-section labels-settings" id="labels-settings">
    <div class="domain-section-heading"><div><span class="eyebrow">${t("Organize")}</span><h3>${t("Labels")}</h3></div></div>
    <p class="domain-help">${t("A message lives in one folder but can have several labels. Labels are saved as IMAP keywords, so Thunderbird tags and labels set here show up in both. The server can read label names, the same way it can read folder names.")}</p>
    <div class="label-rows">${rows || `<p class="label-empty">${t("No labels yet.")}</p>`}</div>
    ${create}
  </section>`;
}
