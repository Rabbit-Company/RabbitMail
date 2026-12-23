import "./secure.css";
import type { PasswordKdfParameters } from "@rabbitmail/protocol";
import { protectedAccessToken, type ProtectedEnvelope } from "@rabbitmail/vault";
import { mailFrameDocument } from "./html-mail.ts";
import { icon } from "./icons.ts";
import { LOGO_SVG } from "./logo.ts";
import { decodeProtectedPayload, type ProtectedPayload } from "./protected-mail.ts";

interface MessageInfo {
	senderName: string;
	sender: string;
	recipient: string;
	hint: string | null;
	expiresAt: string;
	kdf: PasswordKdfParameters;
	attemptsLeft: number;
	repliesLeft: number;
}

type Stage = "loading" | "missing" | "incomplete" | "locked" | "open";

const root = document.querySelector<HTMLElement>("#secure")!;
const link = /^\/s\/([A-Za-z0-9_-]{16,64})\/?$/u.exec(location.pathname)?.[1] ?? "";
const secret = /^#([A-Za-z0-9_-]{43})$/u.exec(location.hash)?.[1] ?? "";

const state = {
	stage: "loading" as Stage,
	info: null as MessageInfo | null,
	error: "",
	busy: false,
	showPassword: false,
	access: "",
	message: null as ProtectedPayload | null,
	reply: "",
	replyBusy: false,
	replyError: "",
	replySent: "",
};

function escape(value: string): string {
	return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
}

function humanSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function longDate(value: string): string {
	const date = new Date(value);
	return Number.isNaN(date.valueOf()) ? "" : date.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}

function dateTime(value: string): string {
	const date = new Date(value);
	return Number.isNaN(date.valueOf()) ? "" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function senderLabel(info: MessageInfo): string {
	return info.senderName || info.sender;
}

function applyTheme(): void {
	let stored = "";

	try {
		stored = localStorage.getItem("rabbitmail.theme") ?? "";
	} catch {
		stored = "";
	}

	const dark = stored === "dark" || (stored !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
	document.documentElement.dataset.theme = dark ? "dark" : "light";
	const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');

	if (meta) {
		meta.content = dark ? "#0f1420" : "#f3f5fa";
	}
}

async function api<T>(path: string, body?: unknown): Promise<T> {
	const response = await fetch(`/api/v1/protected/${link}${path}`, {
		method: body === undefined ? "GET" : "POST",
		credentials: "omit",
		cache: "no-store",
		...(body !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
	});
	const result = (await response.json().catch(() => ({}))) as { error?: string };

	if (!response.ok) {
		const error = new Error(
			response.status === 429 ? "Too many attempts from your network. Wait a minute and try again" : result.error || "Something went wrong",
		);
		(error as Error & { status?: number }).status = response.status;
		throw error;
	}

	return result as T;
}

function brand(): string {
	return `<header class="secure-brand">${LOGO_SVG}<span>RabbitMail</span></header>`;
}

function footer(): string {
	return `<p class="secure-footnote">${icon("lock", 14)}<span>The message is decrypted in this browser. The password never leaves it, and the server only keeps the encrypted copy until it expires.</span></p>`;
}

function errorBox(message: string): string {
	return message ? `<p class="secure-error" role="alert">${icon("alert", 16)}<span>${escape(message)}</span></p>` : "";
}

function noticeView(title: string, text: string): string {
	return `${brand()}<section class="secure-card secure-notice"><span class="secure-badge">${icon("shieldAlert", 22)}</span><h1>${escape(title)}</h1><p>${escape(text)}</p></section>`;
}

function lockedView(info: MessageInfo): string {
	const who = info.senderName ? `<strong>${escape(info.senderName)}</strong> <span>${escape(info.sender)}</span>` : `<strong>${escape(info.sender)}</strong>`;
	return `${brand()}<section class="secure-card">
		<span class="secure-badge">${icon("lock", 22)}</span>
		<h1>Password-protected message</h1>
		<p class="secure-from">${who}</p>
		<p class="secure-meta">Sent to ${escape(info.recipient)}. You can open it until ${escape(longDate(info.expiresAt))}.</p>
		<form class="secure-form" data-form="unlock">
			<label for="secure-password">Password</label>
			<div class="secure-password">
				<input id="secure-password" name="password" type="${state.showPassword ? "text" : "password"}" autocomplete="off" autocapitalize="off" spellcheck="false" required ${state.busy ? "disabled" : ""} autofocus>
				<button type="button" class="secure-icon-button" data-action="toggle-password" aria-label="${state.showPassword ? "Hide password" : "Show password"}" aria-pressed="${state.showPassword}">${icon("eye", 17)}</button>
			</div>
			${info.hint ? `<p class="secure-hint">${icon("info", 15)}<span><b>Hint from ${escape(senderLabel(info))}:</b> ${escape(info.hint)}</span></p>` : ""}
			${errorBox(state.error)}
			<button type="submit" class="secure-primary" ${state.busy ? "disabled" : ""}>${state.busy ? `<span class="secure-spinner" aria-hidden="true"></span>Unlocking` : `${icon("key", 17)}Open message`}</button>
			<small class="secure-attempts">${info.attemptsLeft < 10 ? `${info.attemptsLeft} ${info.attemptsLeft === 1 ? "attempt" : "attempts"} left before the link stops working.` : "Ask the sender for the password if you do not have it."}</small>
		</form>
	</section>${footer()}`;
}

function bodyView(message: ProtectedPayload): string {
	if (message.html) {
		return `<div class="secure-body"><iframe class="secure-frame" title="Message content" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" srcdoc="${escape(mailFrameDocument(message.html, false))}"></iframe></div>`;
	}

	return `<div class="secure-text">${escape(message.text)}</div>`;
}

function openView(info: MessageInfo, message: ProtectedPayload): string {
	const attachments = message.attachments
		.map(
			(attachment, index) =>
				`<li><span class="secure-file">${icon("paperclip", 15)}</span><span class="secure-file-name"><strong title="${escape(attachment.name)}">${escape(attachment.name)}</strong><small>${humanSize(attachment.content.byteLength)}</small></span><button type="button" class="secure-secondary" data-action="download" data-index="${index}">${icon("download", 15)}Download</button></li>`,
		)
		.join("");
	const repliesLeft = info.repliesLeft;
	const reply =
		repliesLeft > 0
			? `<form class="secure-reply" data-form="reply">
				<h2>${icon("reply", 17)}Reply securely</h2>
				<p>Your reply goes to ${escape(senderLabel(info))}'s RabbitMail inbox from ${escape(info.recipient)}. It is delivered like a normal email, so the reply itself is not password protected.</p>
				<textarea name="reply" rows="5" maxlength="20000" placeholder="Write your reply" aria-label="Reply" ${state.replyBusy ? "disabled" : ""}>${escape(state.reply)}</textarea>
				${errorBox(state.replyError)}
				${state.replySent ? `<p class="secure-success" role="status">${icon("check", 16)}<span>${escape(state.replySent)}</span></p>` : ""}
				<div class="secure-reply-actions"><small>${repliesLeft} ${repliesLeft === 1 ? "reply" : "replies"} left</small><button type="submit" class="secure-primary" ${state.replyBusy ? "disabled" : ""}>${state.replyBusy ? `<span class="secure-spinner" aria-hidden="true"></span>Sending` : `${icon("send", 16)}Send reply`}</button></div>
			</form>`
			: `<div class="secure-reply">${state.replySent ? `<p class="secure-success" role="status">${icon("check", 16)}<span>${escape(state.replySent)}</span></p>` : ""}<p>No more replies can be sent through this link.</p></div>`;
	return `${brand()}<article class="secure-card secure-message">
		<header class="secure-message-header">
			<h1>${escape(message.subject || "(no subject)")}</h1>
			<p class="secure-from">${info.senderName ? `<strong>${escape(info.senderName)}</strong> <span>${escape(info.sender)}</span>` : `<strong>${escape(info.sender)}</strong>`}</p>
			<p class="secure-meta">${message.sentAt ? `${escape(dateTime(message.sentAt))}. ` : ""}Available until ${escape(longDate(info.expiresAt))}.</p>
		</header>
		${bodyView(message)}
		${attachments ? `<ul class="secure-attachments" aria-label="Attachments">${attachments}</ul>` : ""}
		${reply}
	</article>${footer()}`;
}

function render(): void {
	const focused = document.activeElement instanceof HTMLTextAreaElement ? document.activeElement.selectionStart : null;

	if (state.stage === "loading") {
		root.innerHTML = `${brand()}<section class="secure-card secure-notice"><span class="secure-spinner large" aria-hidden="true"></span><p>Loading the message</p></section>`;
	} else if (state.stage === "missing") {
		root.innerHTML = noticeView(
			"This message is not available",
			state.error || "It may have expired, been withdrawn by the sender, or been locked after too many wrong passwords. Ask the sender to send it again.",
		);
	} else if (state.stage === "incomplete") {
		root.innerHTML = noticeView(
			"This link is incomplete",
			"Open the whole link from the email, including the part after the # sign. Some mail apps cut long links in two.",
		);
	} else if (state.stage === "locked" && state.info) {
		root.innerHTML = lockedView(state.info);
		root.querySelector<HTMLInputElement>("#secure-password")?.focus();
	} else if (state.stage === "open" && state.info && state.message) {
		root.innerHTML = openView(state.info, state.message);
		const frame = root.querySelector<HTMLIFrameElement>(".secure-frame");
		frame?.addEventListener("load", () => {
			const height = frame.contentDocument?.documentElement.scrollHeight ?? 0;
			frame.style.height = `${Math.min(Math.max(height + 4, 60), 20000)}px`;
		});
		const area = root.querySelector<HTMLTextAreaElement>(".secure-reply textarea");

		if (area && focused !== null) {
			area.focus();
			area.setSelectionRange(focused, focused);
		}
	}
}

async function unlock(password: string): Promise<void> {
	if (!state.info || !password) {
		return;
	}

	state.busy = true;
	state.error = "";
	render();

	try {
		const key = await protectedAccessToken(password, secret, state.info.kdf);
		const { envelope } = await api<{ envelope: ProtectedEnvelope }>("/open", { access: key.access });
		state.message = decodeProtectedPayload(await key.open(envelope));
		state.access = key.access;
		state.stage = "open";
		document.title = state.message.subject ? `${state.message.subject.slice(0, 80)}` : "Protected message";
	} catch (error) {
		const status = (error as { status?: number }).status;

		if (status === 404) {
			state.stage = "missing";
			state.error = error instanceof Error ? error.message : "";
		} else {
			state.error = error instanceof Error ? error.message : "The message could not be opened";

			if (status === 403 && state.info) {
				const left = /(\d+) attempts? (?:is|are) left/u.exec(state.error)?.[1];
				state.info = { ...state.info, attemptsLeft: left ? Number(left) : state.info.attemptsLeft - 1 };
			}
		}
	} finally {
		state.busy = false;
		render();
	}
}

async function sendReply(): Promise<void> {
	const text = state.reply.trim();

	if (!state.info || !state.message || !text) {
		state.replyError = text ? "" : "Write a reply before sending";
		render();
		return;
	}

	state.replyBusy = true;
	state.replyError = "";
	state.replySent = "";
	render();

	try {
		const result = await api<{ repliesLeft: number }>("/reply", { access: state.access, text });
		state.info = { ...state.info, repliesLeft: result.repliesLeft };
		state.reply = "";
		state.replySent = `Your reply was delivered to ${senderLabel(state.info)}.`;
	} catch (error) {
		if ((error as { status?: number }).status === 404) {
			state.stage = "missing";
		}

		state.replyError = error instanceof Error ? error.message : "The reply could not be sent";
	} finally {
		state.replyBusy = false;
		render();
	}
}

function download(index: number): void {
	const attachment = state.message?.attachments[index];

	if (!attachment) {
		return;
	}

	const url = URL.createObjectURL(new Blob([attachment.content.slice()], { type: "application/octet-stream" }));
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = attachment.name.replace(/[\\/:*?"<>|\u0000-\u001f]+/gu, "_");
	document.body.append(anchor);
	anchor.click();
	anchor.remove();
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

root.addEventListener("submit", (event) => {
	const form = event.target as HTMLFormElement;
	event.preventDefault();

	if (form.dataset.form === "unlock") {
		void unlock(new FormData(form).get("password")?.toString() ?? "");
	} else if (form.dataset.form === "reply") {
		state.reply = new FormData(form).get("reply")?.toString() ?? "";
		void sendReply();
	}
});

root.addEventListener("input", (event) => {
	const target = event.target;

	if (target instanceof HTMLTextAreaElement && target.name === "reply") {
		state.reply = target.value;
	}
});

root.addEventListener("click", (event) => {
	const button = (event.target as Element).closest<HTMLElement>("[data-action]");

	if (!button) {
		return;
	}

	if (button.dataset.action === "toggle-password") {
		const input = root.querySelector<HTMLInputElement>("#secure-password");
		state.showPassword = !state.showPassword;

		if (input) {
			input.type = state.showPassword ? "text" : "password";
			button.setAttribute("aria-pressed", String(state.showPassword));
			button.setAttribute("aria-label", state.showPassword ? "Hide password" : "Show password");
			input.focus();
		}
	} else if (button.dataset.action === "download") {
		download(Number(button.dataset.index));
	}
});

async function start(): Promise<void> {
	applyTheme();
	matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);

	if (!link) {
		state.stage = "missing";
		render();
		return;
	}

	if (!secret) {
		state.stage = "incomplete";
		render();
		return;
	}

	render();

	try {
		state.info = await api<MessageInfo>("");
		state.stage = "locked";
	} catch (error) {
		state.stage = "missing";
		state.error = (error as { status?: number }).status === 404 ? "" : error instanceof Error ? error.message : "";
	}

	render();
}

void start();
