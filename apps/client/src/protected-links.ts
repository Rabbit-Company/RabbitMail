import { listProtectedMessages, revokeProtectedMessage, type ProtectedMessageSummary } from "./api.ts";
import { icon } from "./icons.ts";
import { toast } from "./toast.ts";
import { confirmDialog } from "./dialog.ts";

const links = {
	loaded: false,
	loading: false,
	error: "",
	busy: "",
	items: [] as ProtectedMessageSummary[],
};

function escape(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

function day(value: string): string {
	return new Date(value).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export function resetProtectedLinks(): void {
	links.loaded = false;
	links.loading = false;
	links.error = "";
	links.busy = "";
	links.items = [];
}

export async function loadProtectedLinks(serverUrl: string, repaint: () => void): Promise<void> {
	if (links.loading) {
		return;
	}

	links.loading = true;

	try {
		links.items = await listProtectedMessages(serverUrl);
		links.error = "";
	} catch (error) {
		links.error = error instanceof Error ? error.message : "Secure links could not be loaded";
	} finally {
		links.loaded = true;
		links.loading = false;
		repaint();
	}
}

function row(message: ProtectedMessageSummary): string {
	const opened = message.links.filter((link) => link.openedAt).length;
	const replies = message.links.reduce((total, link) => total + link.replies, 0);
	const recipients = message.links
		.map(
			(link) =>
				`<span class="protected-recipient${link.openedAt ? " opened" : ""}" title="${link.openedAt ? `Opened ${escape(day(link.openedAt))}` : "Not opened yet"}">${link.openedAt ? icon("check", 12) : ""}${escape(link.recipient)}</span>`,
		)
		.join("");
	const status = [
		message.links.length === 0 ? "No working links left" : `Opened by ${opened} of ${message.links.length}`,
		...(replies > 0 ? [`${replies} ${replies === 1 ? "reply" : "replies"}`] : []),
		`expires ${day(message.expiresAt)}`,
	].join(", ");
	return `<li class="protected-row"><div class="protected-main"><div class="protected-recipients">${recipients || `<span class="protected-recipient">No recipients</span>`}</div><small>Sent ${escape(day(message.createdAt))} from ${escape(message.sender)}. ${escape(status)}.</small></div><button type="button" class="secondary-button protected-withdraw" data-action="protected-revoke" data-id="${escape(message.id)}" ${links.busy === message.id ? "disabled" : ""}>${icon("trash", 14)}<span>${links.busy === message.id ? "Withdrawing" : "Withdraw"}</span></button></li>`;
}

export function protectedLinksSection(): string {
	const body = !links.loaded
		? `<div class="domain-loading"><span class="auth-spinner"></span><p>Loading secure links</p></div>`
		: links.error
			? `<p class="domain-help">${escape(links.error)}</p>`
			: links.items.length === 0
				? `<p class="domain-help alias-empty">You have no active password-protected messages.</p>`
				: `<ul class="alias-items">${links.items.map(row).join("")}</ul>`;
	return `
    <section class="domain-section">
      <div class="domain-section-heading"><div><span class="eyebrow">Password-protected messages</span><h3>Secure links</h3></div></div>
      <p class="domain-help">Messages you sent with Password protect, and who has opened them. Withdraw a message to delete it from the server at once, so its links stop working.</p>
      ${body}
    </section>`;
}

export function handleProtectedAction(action: string, target: HTMLElement, serverUrl: string, repaint: () => void): boolean {
	const id = target.dataset.id ?? "";

	if (action !== "protected-revoke" || !id) {
		return false;
	}

	void confirmDialog({
		title: "Withdraw this message?",
		message: "Its links stop working for every recipient, and this cannot be undone.",
		confirm: "Withdraw",
		danger: true,
	}).then((withdraw) => {
		if (withdraw) withdrawProtected(id, serverUrl, repaint);
	});
	return true;
}

function withdrawProtected(id: string, serverUrl: string, repaint: () => void): void {
	links.busy = id;
	repaint();
	void revokeProtectedMessage(serverUrl, id)
		.then((items) => {
			links.items = items;
			toast("Message withdrawn", "success");
		})
		.catch((error: unknown) => toast(error instanceof Error ? error.message : "The message could not be withdrawn", "error"))
		.finally(() => {
			links.busy = "";
			repaint();
		});
}
