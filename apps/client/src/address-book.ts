import { plural, t } from "./i18n.ts";
import type { ContactInput, ServerContact } from "./api.ts";
import { deleteContact, listContacts, saveContact } from "./backends.ts";
import { icon } from "./icons.ts";
import { toast } from "./toast.ts";
import { confirmDialog } from "./dialog.ts";

interface ContactDraft {
	id: string;
	name: string;
	emails: string;
	phones: string;
	organization: string;
	note: string;
}

const book = {
	loaded: false,
	loading: false,
	items: [] as ServerContact[],
	query: "",
	draft: null as ContactDraft | null,
	busy: false,
	error: "",
};

function escape(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

function initials(contact: ServerContact): string {
	const source = contact.name || contact.organization || contact.emails[0] || "?";
	const words = source.split(/[\s@._-]+/u).filter(Boolean);
	return ((words[0]?.[0] ?? "?") + (words.length > 1 ? (words.at(-1)?.[0] ?? "") : "")).toUpperCase();
}

function lines(value: string): string[] {
	return [
		...new Set(
			value
				.split(/[\n,;]+/u)
				.map((item) => item.trim())
				.filter(Boolean),
		),
	];
}

function matches(contact: ServerContact, query: string): boolean {
	const needle = query.trim().toLowerCase();
	return (
		!needle || [contact.name, contact.organization, contact.note, ...contact.emails, ...contact.phones].some((value) => value.toLowerCase().includes(needle))
	);
}

export function resetAddressBook(): void {
	Object.assign(book, { loaded: false, loading: false, items: [], query: "", draft: null, busy: false, error: "" });
}

export function savedContacts(): readonly ServerContact[] {
	return book.items;
}

export async function loadAddressBook(serverUrl: string, repaint: () => void, quiet = false): Promise<void> {
	if (book.loading) {
		return;
	}

	book.loading = true;
	repaint();

	try {
		book.items = await listContacts(serverUrl);
		book.loaded = true;
	} catch (error) {
		if (!quiet) toast(error instanceof Error ? error.message : t("Contacts could not be loaded."), "error");
	} finally {
		book.loading = false;
		repaint();
	}
}

export async function refreshAddressBook(serverUrl: string, repaint: () => void): Promise<void> {
	if (!book.loaded || book.loading || book.busy || book.draft) {
		return;
	}

	try {
		const items = await listContacts(serverUrl);

		if (book.busy || book.draft || JSON.stringify(items) === JSON.stringify(book.items)) {
			return;
		}

		book.items = items;
		repaint();
	} catch {
		return;
	}
}

export function openContactDraft(name = "", email = ""): void {
	const known = email ? book.items.find((contact) => contact.emails.includes(email.toLowerCase())) : undefined;
	book.error = "";
	book.draft = known
		? { id: known.id, name: known.name, emails: known.emails.join("\n"), phones: known.phones.join("\n"), organization: known.organization, note: known.note }
		: { id: "", name, emails: email, phones: "", organization: "", note: "" };
}

function row(contact: ServerContact): string {
	const email = contact.emails[0];
	const detail = [contact.organization, contact.phones[0]].filter(Boolean).join(" | ");
	return `<article class="contact-row">
      <span class="contact-avatar" aria-hidden="true">${escape(initials(contact))}</span>
      <div class="contact-text"><strong>${escape(contact.name || email || contact.phones[0] || t("Contact"))}</strong>${contact.emails.length > 0 ? `<span>${escape(contact.emails.join(", "))}</span>` : ""}${detail ? `<small>${escape(detail)}</small>` : ""}</div>
      <div class="contact-actions">
        ${email ? `<button type="button" class="icon-button" data-action="write-to" data-address="${escape(email)}" title="${t("Write to {email}", { email: escape(email) })}" aria-label="${t("Write to {email}", { email: escape(email) })}">${icon("mail", 16)}</button>` : ""}
        <button type="button" class="icon-button" data-action="contact-edit" data-id="${escape(contact.id)}" title="${t("Edit contact")}" aria-label="${t("Edit {name}", { name: escape(contact.name || email || "contact") })}">${icon("pen", 16)}</button>
        <button type="button" class="icon-button" data-action="contact-delete" data-id="${escape(contact.id)}" title="${t("Delete contact")}" aria-label="${t("Delete {name}", { name: escape(contact.name || email || "contact") })}" ${book.busy ? "disabled" : ""}>${icon("trash", 16)}</button>
      </div>
    </article>`;
}

function dialog(): string {
	const draft = book.draft;

	if (!draft) {
		return "";
	}

	const title = draft.id ? t("Edit contact") : t("New contact");
	return `<div class="calendar-overlay"><section class="calendar-dialog" role="dialog" aria-modal="true" aria-label="${title}">
    <form data-form="contact" novalidate>
      <header><h2>${title}</h2><button type="button" class="icon-button" data-action="contact-close" aria-label="${t("Close")}">${icon("x", 18)}</button></header>
      <div class="calendar-dialog-body">
        ${book.error ? `<p class="calendar-error" role="alert">${escape(book.error)}</p>` : ""}
        <label>${t("Name")}<input data-contact-field="name" maxlength="200" value="${escape(draft.name)}" autocomplete="off" placeholder="${t("Ana Novak")}"></label>
        <label>${t("Email addresses")}<textarea data-contact-field="emails" rows="2" placeholder="${t("One per line")}">${escape(draft.emails)}</textarea></label>
        <label>${t("Phone numbers")}<textarea data-contact-field="phones" rows="2" placeholder="${t("One per line")}">${escape(draft.phones)}</textarea></label>
        <label>${t("Company")}<input data-contact-field="organization" maxlength="200" value="${escape(draft.organization)}" autocomplete="off"></label>
        <label>${t("Notes")}<textarea data-contact-field="note" maxlength="4000" rows="3">${escape(draft.note)}</textarea></label>
      </div>
      <footer><button type="button" class="secondary-button" data-action="contact-close">${t("Cancel")}</button><button type="submit" class="primary-button" ${book.busy ? "disabled" : ""}>${book.busy ? t("Saving") : t("Save")}</button></footer>
    </form></section></div>`;
}

function listBody(): string {
	const shown = book.items.filter((contact) => matches(contact, book.query));
	return !book.loaded && book.loading
		? `<div class="domain-loading"><span class="auth-spinner"></span><p>${t("Loading contacts")}</p></div>`
		: book.items.length === 0
			? `<div class="scheduled-empty">${icon("contacts", 28)}<h3>${t("No contacts yet")}</h3><p>${t("Add people you write to, or choose Add to contacts in the menu of a message. Phones and other apps can use them through CardDAV.")}</p></div>`
			: shown.length === 0
				? `<div class="scheduled-empty">${icon("search", 28)}<h3>${t("No matches")}</h3><p>${t("No contact matches {query}.", { query: escape(book.query.trim()) })}</p></div>`
				: shown.map(row).join("");
}

export function addressBookScreen(): string {
	return `
    <section class="scheduled-pane contacts-pane">
      <div class="calendar-toolbar">
        <button type="button" class="mobile-menu icon-button" data-action="mobile-navigation" aria-label="${t("Open navigation")}">${icon("menu", 20)}</button>
        <div class="calendar-heading"><span class="eyebrow">${plural(book.items.length, "{count} contact", "{count} contacts")}</span><h2>${t("Contacts")}</h2></div>
        <button type="button" class="primary-button" data-action="contact-new">${icon("plus", 16)}<span>${t("New contact")}</span></button>
      </div>
      ${book.items.length > 0 ? `<label class="contacts-search">${icon("search", 16)}<input type="search" data-contact-search value="${escape(book.query)}" placeholder="${t("Search contacts")}" aria-label="${t("Search contacts")}"></label>` : ""}
      <div class="scheduled-list contacts-list">${listBody()}</div>
      ${dialog()}
    </section>`;
}

export function rememberContactField(root: HTMLElement, target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) {
		return false;
	}

	if (target.dataset.contactSearch !== undefined) {
		book.query = (target as HTMLInputElement).value;
		const list = root.querySelector(".contacts-list");

		if (list) {
			list.innerHTML = listBody();
		}

		return false;
	}

	const name = target.dataset.contactField as keyof ContactDraft | undefined;

	if (name && book.draft && name !== "id") {
		book.draft[name] = (target as HTMLInputElement).value;
	}

	return false;
}

export function closeContactDialog(): boolean {
	if (!book.draft) {
		return false;
	}

	book.draft = null;
	book.error = "";
	return true;
}

export function handleAddressBookAction(action: string, target: HTMLElement, serverUrl: string, repaint: () => void): boolean {
	if (action === "contact-new") {
		openContactDraft();
	} else if (action === "contact-close") {
		closeContactDialog();
	} else if (action === "contact-edit") {
		const contact = book.items.find((item) => item.id === target.dataset.id);

		if (contact) {
			book.error = "";
			book.draft = {
				id: contact.id,
				name: contact.name,
				emails: contact.emails.join("\n"),
				phones: contact.phones.join("\n"),
				organization: contact.organization,
				note: contact.note,
			};
		}
	} else if (action === "contact-delete") {
		const contact = book.items.find((item) => item.id === target.dataset.id);

		if (contact) {
			void confirmDialog({
				title: t("Delete {name}?", { name: contact.name || contact.emails[0] || t("this contact") }),
				message: t("It is also removed from apps that use your contacts through CardDAV."),
				confirm: t("Delete"),
				danger: true,
			}).then((confirmed) => {
				if (confirmed) void remove(contact, serverUrl, repaint);
			});
		}
	} else {
		return false;
	}

	repaint();
	return true;
}

async function remove(contact: ServerContact, serverUrl: string, repaint: () => void): Promise<void> {
	book.busy = true;
	repaint();

	try {
		await deleteContact(serverUrl, contact.id);
		book.items = book.items.filter((item) => item.id !== contact.id);
		toast(t("{name} was deleted.", { name: contact.name || contact.emails[0] || t("The contact") }), "success");
	} catch (error) {
		toast(error instanceof Error ? error.message : t("The contact could not be deleted."), "error");
	} finally {
		book.busy = false;
		repaint();
	}
}

export function submitContactForm(form: string, serverUrl: string, repaint: () => void): boolean {
	if (form !== "contact") {
		return false;
	}

	const draft = book.draft;

	if (!draft || book.busy) {
		return true;
	}

	const input: ContactInput = {
		name: draft.name.trim(),
		emails: lines(draft.emails).map((address) => address.toLowerCase()),
		phones: lines(draft.phones),
		organization: draft.organization.trim(),
		note: draft.note.trim(),
	};
	const invalid = input.emails.find((address) => !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/u.test(address));

	if (invalid) {
		book.error = t("{invalid} is not a valid email address.", { invalid });
		repaint();
		return true;
	}

	if (!input.name && input.emails.length === 0 && input.phones.length === 0 && !input.organization) {
		book.error = t("Add a name, an email address or a phone number.");
		repaint();
		return true;
	}

	void (async () => {
		book.busy = true;
		book.error = "";
		repaint();

		try {
			const saved = await saveContact(serverUrl, draft.id, input);
			book.items = [...book.items.filter((item) => item.id !== saved.id), saved].sort((left, right) =>
				(left.name || left.emails[0] || "").localeCompare(right.name || right.emails[0] || "", undefined, { sensitivity: "base" }),
			);
			book.draft = null;
			toast(t("{name} was saved.", { name: saved.name || saved.emails[0] || t("The contact") }), "success");
		} catch (error) {
			book.error = error instanceof Error ? error.message : t("The contact could not be saved.");
		} finally {
			book.busy = false;
			repaint();
		}
	})();
	return true;
}
