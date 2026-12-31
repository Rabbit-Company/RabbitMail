import { plural, t } from "./i18n.ts";
import type { VaultRegistration } from "@rabbitmail/protocol";
import { decryptVaultObject, encryptVaultObject, type UnlockedVault } from "@rabbitmail/vault";
import { createPrivateAlias, deletePrivateAlias, listPrivateAliases, updatePrivateAlias, type PrivateAlias, type PrivateAliasState } from "./api.ts";
import { displayDate } from "./date-time-format.ts";
import { icon } from "./icons.ts";
import { toast } from "./toast.ts";
import { confirmDialog } from "./dialog.ts";

export interface AliasContext {
	serverUrl: string;
	accountId: string;
	registration: VaultRegistration;
	vault: UnlockedVault | undefined;
	changed?: () => void;
}

const NOTE_LIMIT = 200;

const book = {
	loaded: false,
	loading: false,
	items: [] as PrivateAlias[],
	domains: [] as string[],
	limit: 100,
	notes: new Map<string, { source: string; text: string | null }>(),
	note: "",
	prefix: "",
	domain: "",
	query: "",
	busy: "",
	editing: "",
	draft: "",
	fresh: "",
	error: "",
};

function escape(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

export function resetPrivateAliases(): void {
	book.loaded = false;
	book.loading = false;
	book.items = [];
	book.domains = [];
	book.notes.clear();
	book.note = "";
	book.prefix = "";
	book.domain = "";
	book.query = "";
	book.busy = "";
	book.editing = "";
	book.draft = "";
	book.fresh = "";
	book.error = "";
}

async function apply(state: PrivateAliasState, context: AliasContext): Promise<void> {
	book.items = [...state.aliases].sort((left, right) =>
		left.createdBy === right.createdBy ? right.createdAt.localeCompare(left.createdAt) : left.createdBy === "user" ? -1 : 1,
	);
	book.domains = state.domains;
	book.limit = state.limit;

	if (!book.domains.includes(book.domain)) {
		book.domain = book.domains[0] ?? "";
	}

	const addresses = new Set(state.aliases.map((alias) => alias.address));

	for (const address of [...book.notes.keys()]) {
		if (!addresses.has(address)) {
			book.notes.delete(address);
		}
	}

	await Promise.all(
		state.aliases.map(async (alias) => {
			if (!alias.note) {
				book.notes.delete(alias.address);
				return;
			}

			const source = JSON.stringify(alias.note);

			if (book.notes.get(alias.address)?.source === source) {
				return;
			}

			let text: string | null = null;

			if (context.vault) {
				try {
					text = new TextDecoder().decode(await decryptVaultObject(context.vault, alias.note));
				} catch {
					text = null;
				}
			}

			book.notes.set(alias.address, { source, text });
		}),
	);
}

export async function loadPrivateAliases(context: AliasContext, repaint: () => void): Promise<void> {
	if (book.loading) {
		return;
	}

	book.loading = true;

	try {
		await apply(await listPrivateAliases(context.serverUrl), context);
		book.error = "";
	} catch (error) {
		book.error = error instanceof Error ? error.message : t("Aliases could not be loaded");
	} finally {
		book.loading = false;
		book.loaded = true;
		repaint();
	}
}

export async function reencryptAliasNotes(context: AliasContext): Promise<number> {
	const vault = context.vault;

	if (!vault) {
		return 0;
	}

	let aliases: PrivateAlias[];

	try {
		aliases = (await listPrivateAliases(context.serverUrl)).aliases;
	} catch {
		return 0;
	}

	const stale = aliases.filter((alias) => alias.createdBy === "user" && alias.note && alias.note.keyId !== context.registration.keyId);
	let failed = 0;

	for (const alias of stale) {
		try {
			const plaintext = await decryptVaultObject(vault, alias.note!);
			const note = await encryptVaultObject(context.registration, { accountId: context.accountId, objectId: alias.address, purpose: "alias-note" }, plaintext);
			plaintext.fill(0);
			await updatePrivateAlias(context.serverUrl, alias.address, { note });
		} catch {
			failed += 1;
		}
	}

	if (stale.length > 0) {
		book.loaded = false;
		book.notes.clear();
	}

	return failed;
}

async function sealNote(context: AliasContext, address: string, text: string) {
	const value = text.trim();
	return value
		? await encryptVaultObject(
				context.registration,
				{ accountId: context.accountId, objectId: address, purpose: "alias-note" },
				new TextEncoder().encode(value),
			)
		: null;
}

function noteText(alias: PrivateAlias): string | null {
	return alias.note ? (book.notes.get(alias.address)?.text ?? null) : "";
}

function activity(alias: PrivateAlias): string {
	const parts = [
		alias.received === 0
			? t("Nothing received yet")
			: alias.lastReceivedAt
				? t("{count} received, last on {date}", { count: alias.received, date: displayDate(new Date(alias.lastReceivedAt)) })
				: t("{count} received", { count: alias.received }),
	];

	if (alias.refused > 0) {
		parts.push(t("{count} refused while off", { count: alias.refused }));
	}

	return parts.join(". ");
}

function matches(alias: PrivateAlias): boolean {
	const query = book.query.trim().toLowerCase();
	return !query || alias.address.includes(query) || (noteText(alias) ?? "").toLowerCase().includes(query);
}

function row(alias: PrivateAlias): string {
	const own = alias.createdBy === "user";
	const busy = book.busy === alias.address;
	const note = noteText(alias);
	const editing = book.editing === alias.address;
	const noteHtml = editing
		? `<form class="alias-note-form" data-form="alias-note" data-address="${escape(alias.address)}">
          <input data-alias-field="draft" value="${escape(book.draft)}" maxlength="${NOTE_LIMIT}" placeholder="${t("What is this address for?")}" aria-label="${t("Note for {address}", { address: escape(alias.address) })}" autocomplete="off">
          <button type="submit" class="secondary-button" ${busy ? "disabled" : ""}>${t("Save")}</button>
          <button type="button" class="text-button" data-action="alias-note-cancel">${t("Cancel")}</button>
        </form>`
		: note === null
			? `<span class="alias-note alias-note-locked">${icon("lock", 13)}${t("Unlock your mailbox to read this note")}</span>`
			: `<span class="alias-note${note ? "" : " alias-note-empty"}">${escape(note || t("No note"))}</span>${own ? `<button type="button" class="text-button" data-action="alias-note-edit" data-address="${escape(alias.address)}">${note ? t("Edit") : t("Add note")}</button>` : ""}`;
	const controls = own
		? `<button type="button" class="alias-switch${alias.enabled ? " on" : ""}" role="switch" aria-checked="${alias.enabled}" aria-label="${alias.enabled ? t("Switch off") : t("Switch on")} ${escape(alias.address)}" data-action="alias-toggle" data-address="${escape(alias.address)}" ${busy ? "disabled" : ""}><span></span></button>
        <button type="button" class="icon-button alias-delete" data-action="alias-delete" data-address="${escape(alias.address)}" aria-label="${t("Delete {address}", { address: escape(alias.address) })}" title="${t("Delete")}" ${busy ? "disabled" : ""}>${icon("trash", 16)}</button>`
		: `<span class="alias-managed">${t("Added by your administrator")}</span>`;

	return `
    <li class="alias-row${alias.enabled ? "" : " alias-off"}${book.fresh === alias.address ? " alias-fresh" : ""}">
      <div class="alias-main">
        <div class="alias-address"><code>${escape(alias.address)}</code><button type="button" class="connection-copy" data-action="alias-copy" data-address="${escape(alias.address)}" aria-label="${t("Copy {address}", { address: escape(alias.address) })}" title="${t("Copy")}">${icon("copy", 14)}</button>${alias.enabled ? "" : `<span class="alias-badge">${t("Off")}</span>`}</div>
        ${own || alias.note ? `<div class="alias-note-line">${noteHtml}</div>` : ""}
        <small>${escape(activity(alias))}</small>
      </div>
      <div class="alias-controls">${controls}</div>
    </li>`;
}

function listBody(): string {
	const shown = book.items.filter(matches);

	if (book.items.length === 0) {
		return `<p class="domain-help alias-empty">${t("You have no aliases yet.")}</p>`;
	}

	return shown.length > 0
		? `<ul class="alias-items">${shown.map(row).join("")}</ul>`
		: `<p class="domain-help alias-empty">${t("No alias matches your search.")}</p>`;
}

export function privateAliasesSection(): string {
	if (!book.loaded) {
		return `<section class="domain-section"><div class="domain-loading"><span class="auth-spinner"></span><p>${t("Loading aliases")}</p></div></section>`;
	}

	if (book.domains.length === 0) {
		return `
      <section class="domain-section">
        <div class="domain-section-heading"><div><span class="eyebrow">${t("Private aliases")}</span><h3>${t("Not available for this mailbox")}</h3></div></div>
        <p class="domain-help">${t("Aliases need a mailbox on a verified domain. Ask your administrator to set one up.")}</p>
      </section>`;
	}

	const own = book.items.filter((alias) => alias.createdBy === "user").length;
	const full = book.items.length >= book.limit;
	const creating = book.busy === "create";
	const domainChoice =
		book.domains.length > 1
			? `<label for="alias-domain"><span>${t("Domain")}</span><select id="alias-domain" data-alias-field="domain">${book.domains
					.map((domain) => `<option value="${escape(domain)}" ${domain === book.domain ? "selected" : ""}>@${escape(domain)}</option>`)
					.join("")}</select></label>`
			: "";

	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">${t("Private aliases")}</span><h3>${t("Hide your address")}</h3></div></div>
      <p class="domain-help">${t("Give every website its own random address. Mail to it arrives in your Inbox and you can reply from it. When an address starts getting spam, switch it off, and you also know which site gave it away. Your own programs can create aliases too, with an API key from Import and apps.")}</p>
      <form class="alias-create" data-form="alias-create">
        <label for="alias-note"><span>${t("Note, only you can read it")}</span><input id="alias-note" data-alias-field="note" value="${escape(book.note)}" maxlength="${NOTE_LIMIT}" placeholder="${t("Online shop")}" autocomplete="off"></label>
        <label for="alias-prefix"><span>${t("Start of the address (optional)")}</span><input id="alias-prefix" data-alias-field="prefix" value="${escape(book.prefix)}" maxlength="24" placeholder="shop" autocomplete="off" spellcheck="false"></label>
        ${domainChoice}
        <button class="primary-button" type="submit" ${creating || full ? "disabled" : ""}>${creating ? t("Creating") : t("Create alias")}</button>
      </form>
      <p class="domain-help">${full ? t("You have reached the limit of {limit} aliases. Delete one to make room.", { limit: book.limit }) : `${t("Leave the start empty for a fully random address. The start is part of the address, so whoever you give it to sees it. Notes are encrypted on this device before they are saved.")} ${plural(own, "You have {count} alias, and a mailbox can have {limit} in total.", "You have {count} aliases, and a mailbox can have {limit} in total.", { limit: book.limit })}`}</p>
      ${book.items.length > 6 ? `<label class="alias-search" for="alias-search">${icon("search", 15)}<input id="alias-search" type="search" data-alias-search value="${escape(book.query)}" placeholder="${t("Search aliases and notes")}" autocomplete="off"></label>` : ""}
      <div class="alias-list">${listBody()}</div>
    </section>`;
}

export function rememberAliasField(root: HTMLElement, target: EventTarget | null): void {
	if (!(target instanceof HTMLElement)) {
		return;
	}

	if (target.dataset.aliasSearch !== undefined) {
		book.query = (target as HTMLInputElement).value;
		const list = root.querySelector(".alias-list");

		if (list) {
			list.innerHTML = listBody();
		}

		return;
	}

	const field = target.dataset.aliasField;
	const value = (target as HTMLInputElement).value;

	if (field === "note") {
		book.note = value;
	} else if (field === "prefix") {
		book.prefix = value;
	} else if (field === "domain") {
		book.domain = value;
	} else if (field === "draft") {
		book.draft = value;
	}
}

async function change(address: string, task: () => Promise<PrivateAliasState>, context: AliasContext, repaint: () => void, success = ""): Promise<boolean> {
	book.busy = address;
	repaint();

	try {
		await apply(await task(), context);
		context.changed?.();

		if (success) {
			toast(success, "success");
		}

		return true;
	} catch (error) {
		toast(error instanceof Error ? error.message : t("The alias could not be changed"), "error");
		return false;
	} finally {
		book.busy = "";
		repaint();
	}
}

export function handleAliasAction(action: string, target: HTMLElement, context: AliasContext, repaint: () => void): boolean {
	const address = target.dataset.address ?? "";
	const alias = book.items.find((item) => item.address === address);

	if (action === "alias-copy" && address) {
		void navigator.clipboard.writeText(address).then(
			() => toast(t("Address copied"), "success"),
			() => toast(t("Could not copy"), "error"),
		);
		return true;
	}

	if (action === "alias-toggle" && alias) {
		void change(
			address,
			() => updatePrivateAlias(context.serverUrl, address, { enabled: !alias.enabled }),
			context,
			repaint,
			alias.enabled ? t("Alias switched off. Mail to it is refused.") : t("Alias switched on"),
		);
		return true;
	}

	if (action === "alias-delete" && alias) {
		void confirmDialog({
			title: t("Delete {address}?", { address }),
			message: t("Mail to it will be refused, and the address can never be used again."),
			confirm: t("Delete alias"),
			danger: true,
		}).then((remove) => {
			if (remove) void change(address, () => deletePrivateAlias(context.serverUrl, address), context, repaint, t("Alias deleted"));
		});
		return true;
	}

	if (action === "alias-note-edit" && alias) {
		book.editing = address;
		book.draft = noteText(alias) ?? "";
		repaint();
		document.querySelector<HTMLInputElement>('[data-alias-field="draft"]')?.focus();
		return true;
	}

	if (action === "alias-note-cancel") {
		book.editing = "";
		book.draft = "";
		repaint();
		return true;
	}

	return false;
}

export function submitAliasForm(form: HTMLFormElement, context: AliasContext, repaint: () => void): boolean {
	if (form.dataset.form === "alias-create") {
		if (book.busy) {
			return true;
		}

		void (async () => {
			book.busy = "create";
			repaint();

			try {
				const state = await createPrivateAlias(context.serverUrl, {
					...(book.domain && { domain: book.domain }),
					...(book.prefix.trim() && { prefix: book.prefix.trim() }),
				});
				const created = state.created;
				const note = book.note.trim();
				await apply(state, context);
				context.changed?.();

				if (created) {
					book.fresh = created.address;
					book.note = "";
					book.prefix = "";
					book.query = "";
					let noteSaved = true;

					if (note) {
						try {
							await apply(await updatePrivateAlias(context.serverUrl, created.address, { note: await sealNote(context, created.address, note) }), context);
						} catch {
							noteSaved = false;
						}
					}

					if (noteSaved) {
						void navigator.clipboard.writeText(created.address).then(
							() => toast(t("{address} is ready and copied", { address: created.address }), "success"),
							() => toast(t("{address} is ready", { address: created.address }), "success"),
						);
					} else {
						toast(t("{address} was created, but its note could not be saved. Add the note again with Edit.", { address: created.address }), "error");
					}
				}
			} catch (error) {
				toast(error instanceof Error ? error.message : t("The alias could not be created"), "error");
			} finally {
				book.busy = "";
				repaint();
			}
		})();
		return true;
	}

	if (form.dataset.form === "alias-note") {
		const address = form.dataset.address ?? "";

		void (async () => {
			const saved = await change(
				address,
				async () => updatePrivateAlias(context.serverUrl, address, { note: await sealNote(context, address, book.draft) }),
				context,
				repaint,
				t("Note saved"),
			);

			if (saved) {
				book.editing = "";
				book.draft = "";
				repaint();
			}
		})();
		return true;
	}

	return false;
}
