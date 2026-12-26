import {
	createSharedMailbox,
	removeSharedMember,
	setSharedMember,
	setSharedMemberName,
	sharedMailboxes,
	type SharedMailboxView,
	type SharedRole,
} from "../api.ts";
import { escapeHtml, formatDate } from "../format.ts";
import { errorMessage, notify, rerender, state } from "../state.ts";
import { onSubmit, pageHeader } from "../ui.ts";
import { confirmDialog } from "../dialog.ts";

const view = {
	items: [] as SharedMailboxView[],
	loaded: false,
	loading: false,
	error: "",
};

const ROLES: Record<SharedRole, { label: string; detail: string }> = {
	read: { label: "Read and sort", detail: "Read, flag, move and snooze" },
	reply: { label: "Read and reply", detail: "Also send, delete and keep drafts" },
	manage: { label: "Manage", detail: "Also filters, auto-reply, forwarding and the signature" },
};

function roleOptions(selected: SharedRole): string {
	return (Object.keys(ROLES) as SharedRole[])
		.map((role) => `<option value="${role}" ${role === selected ? "selected" : ""}>${ROLES[role].label}</option>`)
		.join("");
}

function membersTable(shared: SharedMailboxView): string {
	if (shared.members.length === 0) {
		return `<p class="muted">Nobody can open this mailbox yet. Add the first member below.</p>`;
	}

	return `
    <div class="table-wrap">
      <table>
        <thead><tr><th>Member</th><th>Access</th><th>Added</th><th></th></tr></thead>
        <tbody>${shared.members
					.map(
						(member) => `
          <tr>
            <td>${escapeHtml(member.email)}${member.displayName ? `<small class="muted shared-member-name">${escapeHtml(member.displayName)}</small>` : ""}</td>
            <td><select data-shared-role="${escapeHtml(shared.id)}" data-member-email="${escapeHtml(member.email)}" aria-label="Access for ${escapeHtml(member.email)}">${roleOptions(member.role)}</select></td>
            <td class="nowrap">${escapeHtml(formatDate(member.createdAt))}</td>
            <td class="row-actions"><button class="text-button danger" type="button" data-remove-member="${escapeHtml(member.id)}" data-shared="${escapeHtml(shared.id)}" data-member-email="${escapeHtml(member.email)}">Remove</button></td>
          </tr>`,
					)
					.join("")}
        </tbody>
      </table>
    </div>`;
}

function sharedCard(shared: SharedMailboxView): string {
	const domain = shared.email.slice(shared.email.indexOf("@") + 1);
	return `
    <section class="card">
      <div class="card-heading">
        <h2>${escapeHtml(shared.email)}</h2>
        <span class="status ${shared.members.length > 0 ? "status-good" : "status-paused"}">${shared.members.length} ${shared.members.length === 1 ? "member" : "members"}</span>
      </div>
      ${shared.displayName ? `<p class="muted">Sends as ${escapeHtml(shared.displayName)}</p>` : ""}
      ${membersTable(shared)}
      <form class="inline-grid shared-member-form" data-add-member="${escapeHtml(shared.id)}">
        <label>Mailbox on ${escapeHtml(domain)}
          <input name="email" type="email" required autocomplete="off" placeholder="name@${escapeHtml(domain)}" />
        </label>
        <label>Access
          <select name="role">${roleOptions("reply")}</select>
        </label>
        <button class="secondary-button" type="submit">Add member</button>
      </form>
      <label class="checkbox-field">
        <input type="checkbox" data-member-name="${escapeHtml(shared.id)}" ${shared.showMemberName ? "checked" : ""} />
        <span>Show who replied, for example Ana from ${escapeHtml(shared.displayName || shared.email.slice(0, shared.email.indexOf("@")))}</span>
      </label>
      <p class="hint">To delete this mailbox and its mail, open it on the Mailboxes page.</p>
    </section>`;
}

export function sharedPage(): string {
	const hosted = state.domains.filter((domain) => domain.verifiedAt);
	return `
    ${pageHeader("Shared mailboxes", "Addresses like support@ or billing@ that several people open from their own mailbox, with the same read status, folders and drafts for everyone.")}
    <section class="card">
      <h2>Add a shared mailbox</h2>
      <p class="muted">Nobody signs in to a shared mailbox. Members open it from their own standard mailbox on the same domain, and replies come from the shared address. Zero-access mailboxes cannot be members, because their mail is locked to one person's key.</p>
      <form id="shared-create-form" class="inline-grid shared-create-form">
        <label>Address
          <input name="email" type="email" required autocomplete="off" placeholder="support@${escapeHtml(hosted[0]?.name ?? "example.com")}" />
        </label>
        <label>Name on sent mail
          <input name="displayName" type="text" maxlength="200" autocomplete="off" placeholder="Example Support" />
        </label>
        <button class="primary-button" type="submit">Add shared mailbox</button>
      </form>
    </section>
    ${
			!view.loaded
				? `<section class="card"><p class="muted">${view.error ? escapeHtml(view.error) : "Loading shared mailboxes"}</p></section>`
				: view.items.length === 0
					? `<section class="card"><p class="muted">There are no shared mailboxes yet.</p></section>`
					: view.items.map(sharedCard).join("")
		}
    <section class="card">
      <h2>What members can do</h2>
      <dl class="shared-roles">${(Object.keys(ROLES) as SharedRole[]).map((role) => `<div><dt>${ROLES[role].label}</dt><dd>${ROLES[role].detail}</dd></div>`).join("")}</dl>
      <p class="hint">Members never see the shared mailbox's passwords, app passwords, sign-ins or settings outside their role. Removing a member closes the mailbox on all of their devices right away.</p>
    </section>
  `;
}

function replace(updated: SharedMailboxView): void {
	const index = view.items.findIndex((item) => item.id === updated.id);
	view.items =
		index === -1
			? [...view.items, updated].sort((a, b) => a.email.localeCompare(b.email))
			: view.items.map((item) => (item.id === updated.id ? updated : item));
}

async function change(task: () => Promise<SharedMailboxView>, message: string): Promise<void> {
	try {
		replace(await task());
		notify("success", message);
	} catch (error) {
		notify("error", errorMessage(error));
	}

	rerender();
}

async function load(): Promise<void> {
	view.loading = true;

	try {
		view.items = await sharedMailboxes(state.serverUrl);
		view.loaded = true;
		view.error = "";
	} catch (error) {
		view.error = errorMessage(error);
	} finally {
		view.loading = false;
	}

	rerender();
}

export function bindSharedPage(root: HTMLElement): void {
	if (!view.loaded && !view.loading) {
		void load();
	}

	onSubmit(root, "#shared-create-form", async (data, form) => {
		const email = String(data.get("email") ?? "").trim();
		await change(async () => {
			const created = await createSharedMailbox(state.serverUrl, email, String(data.get("displayName") ?? "").trim());
			form.reset();
			return created;
		}, `${email} was added`);
	});

	onSubmit(root, "[data-add-member]", async (data, form) => {
		const email = String(data.get("email") ?? "").trim();
		await change(
			() => setSharedMember(state.serverUrl, form.dataset.addMember ?? "", email, String(data.get("role")) as SharedRole),
			`${email} can open it now`,
		);
	});

	for (const select of root.querySelectorAll<HTMLSelectElement>("[data-shared-role]")) {
		select.addEventListener("change", () =>
			change(
				() => setSharedMember(state.serverUrl, select.dataset.sharedRole ?? "", select.dataset.memberEmail ?? "", select.value as SharedRole),
				"Access changed",
			),
		);
	}

	for (const button of root.querySelectorAll<HTMLButtonElement>("[data-remove-member]")) {
		button.addEventListener("click", () => {
			void confirmDialog({
				title: `Remove ${button.dataset.memberEmail}?`,
				message: "The shared mailbox closes on their devices.",
				confirm: "Remove member",
				danger: true,
			}).then((confirmed) => {
				if (confirmed) {
					void change(
						() => removeSharedMember(state.serverUrl, button.dataset.shared ?? "", button.dataset.removeMember ?? ""),
						`${button.dataset.memberEmail} was removed`,
					);
				}
			});
		});
	}

	for (const input of root.querySelectorAll<HTMLInputElement>("[data-member-name]")) {
		input.addEventListener("change", () =>
			change(
				() => setSharedMemberName(state.serverUrl, input.dataset.memberName ?? "", input.checked),
				input.checked ? "Replies show the member's name" : "Replies show only the shared name",
			),
		);
	}
}
