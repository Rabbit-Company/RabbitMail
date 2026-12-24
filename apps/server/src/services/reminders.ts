import { addressParser } from "postal-mime";
import type { ReminderRepository, SnoozedMessage } from "../database/reminder-repository.ts";
import { splitMessage } from "../mail/headers.ts";
import type { DeliveredMail } from "./mail-rules.ts";
import type { NewMailNotifier } from "./push-notifier.ts";

export const SNOOZED_MAILBOX = "Snoozed";
export const MAX_SNOOZED_MESSAGES = 1000;
const RETRY_MS = 15 * 60 * 1000;
export const MAX_FOLLOW_UPS = 1000;
export const MAX_REMINDER_DAYS = 366;
const MIN_LEAD_MS = 60_000;
const WOKEN_KEPT_MS = 30 * 24 * 60 * 60_000;
const BATCH = 100;
const UNSNOOZABLE = new Set(["Drafts", "Trash", "Junk", SNOOZED_MAILBOX]);
const MESSAGE_ID = /<([^<>\s]{1,990})>/gu;

export class ReminderError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 404 | 409 | 429,
	) {
		super(message);
		this.name = "ReminderError";
	}
}

export interface ReminderMailbox {
	mailbox(accountId: string, name: string): Promise<{ name: string } | null>;
	createMailbox(accountId: string, name: string): Promise<void>;
	recordMailboxes(accountId: string, recordId: string): Promise<string[]>;
	moveRecords(accountId: string, recordIds: string[], toName: string): Promise<void>;
	returnRecord(accountId: string, recordId: string, fromName: string, toName: string, internalDate: Date, removeFlags?: string[]): Promise<boolean>;
}

export interface ReminderOptions {
	repository: ReminderRepository;
	mailbox: ReminderMailbox;
	accounts: { findById(id: string): Promise<{ id: string; email: string } | null> };
	notifier?: NewMailNotifier;
	log?: (message: string) => void;
}

export interface ReminderOverview {
	snoozed: Array<{ id: string; wakeAt: string; wokeAt: string | null; returnMailbox: string }>;
	followUps: Array<{ hash: string; remindAt: string; dueAt: string | null }>;
}

export function normalizeMessageId(value: string): string | null {
	const match = /^\s*<([^<>\s]{1,990})>\s*$/u.exec(value);
	return match?.[1] ?? null;
}

export async function messageHash(accountId: string, messageId: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${accountId}\n${messageId}`));
	return Buffer.from(digest).toString("hex");
}

export function referencedMessageIds(raw: Uint8Array): string[] {
	const parsed = splitMessage(raw);

	if (!parsed) {
		return [];
	}

	const values = parsed.headers.filter((header) => header.name === "in-reply-to" || header.name === "references").map((header) => header.value);
	return [...new Set(values.flatMap((value) => [...value.matchAll(MESSAGE_ID)].map((match) => match[1]!)))].slice(0, 100);
}

function replyFromSomeoneElse(mail: DeliveredMail): boolean {
	const parsed = splitMessage(mail.raw);

	if (!parsed || mail.junk || !mail.envelope.sender) {
		return false;
	}

	const header = (name: string) => parsed.headers.find((entry) => entry.name === name)?.value ?? "";
	const autoSubmitted = header("auto-submitted").toLowerCase();

	if ((autoSubmitted && autoSubmitted !== "no") || /^multipart\/report\b/iu.test(header("content-type"))) {
		return false;
	}

	const own = new Set([mail.mailbox.email, mail.mailbox.address].map((address) => address.toLowerCase()));
	const from = addressParser(header("from")).flatMap((entry) => ("address" in entry && entry.address ? [entry.address.toLowerCase()] : []));
	return from.length > 0 && !from.every((address) => own.has(address));
}

function checkTime(at: Date, now: Date): void {
	if (!Number.isFinite(at.valueOf())) {
		throw new ReminderError("Give a valid time", 400);
	}

	if (at.valueOf() < now.valueOf() + MIN_LEAD_MS) {
		throw new ReminderError("Pick a time at least a minute from now", 400);
	}

	if (at.valueOf() > now.valueOf() + MAX_REMINDER_DAYS * 24 * 60 * 60_000) {
		throw new ReminderError(`Pick a time within ${MAX_REMINDER_DAYS} days`, 400);
	}
}

export class ReminderService {
	readonly #options: ReminderOptions;
	#timer: ReturnType<typeof setInterval> | null = null;
	#running: Promise<number> | null = null;

	constructor(options: ReminderOptions) {
		this.#options = options;
	}

	async overview(accountId: string): Promise<ReminderOverview> {
		const [snoozed, followUps] = await Promise.all([this.#options.repository.snoozed(accountId), this.#options.repository.followUps(accountId)]);
		return {
			snoozed: snoozed.map((item) => ({ id: item.recordId, wakeAt: item.wakeAt, wokeAt: item.wokeAt, returnMailbox: item.returnMailbox })),
			followUps: followUps.map((item) => ({ hash: item.messageHash, remindAt: item.remindAt, dueAt: item.dueAt })),
		};
	}

	async snooze(accountId: string, recordIds: string[], until: Date, now = new Date()): Promise<number> {
		checkTime(until, now);
		const { repository, mailbox } = this.#options;
		const plans: Array<{ recordId: string; returnMailbox: string; moving: boolean }> = [];

		for (const recordId of recordIds) {
			const current = await mailbox.recordMailboxes(accountId, recordId);

			if (current.length === 0) {
				throw new ReminderError("The message was not found", 404);
			}

			if (current.includes(SNOOZED_MAILBOX)) {
				const existing = await repository.findSnooze(accountId, recordId);
				plans.push({ recordId, returnMailbox: existing?.returnMailbox ?? "INBOX", moving: false });
				continue;
			}

			const from = current[0]!;

			if (UNSNOOZABLE.has(from)) {
				throw new ReminderError(`Messages in ${from} cannot be snoozed`, 409);
			}

			plans.push({ recordId, returnMailbox: from, moving: true });
		}

		if ((await repository.pendingSnoozes(accountId, SNOOZED_MAILBOX)) + plans.filter((plan) => plan.moving).length > MAX_SNOOZED_MESSAGES) {
			throw new ReminderError(`At most ${MAX_SNOOZED_MESSAGES} messages can be snoozed at a time`, 429);
		}

		if (!(await mailbox.mailbox(accountId, SNOOZED_MAILBOX))) {
			try {
				await mailbox.createMailbox(accountId, SNOOZED_MAILBOX);
			} catch (error) {
				if (!(await mailbox.mailbox(accountId, SNOOZED_MAILBOX))) {
					throw new ReminderError(
						error instanceof Error ? `The Snoozed folder could not be created: ${error.message}` : "The Snoozed folder could not be created",
						409,
					);
				}
			}
		}

		for (const plan of plans) {
			await repository.snooze(accountId, plan.recordId, until, plan.returnMailbox, now);
		}

		const moving = plans.filter((plan) => plan.moving).map((plan) => plan.recordId);

		if (moving.length > 0) {
			await mailbox.moveRecords(accountId, moving, SNOOZED_MAILBOX);
		}

		return plans.length;
	}

	async unsnooze(accountId: string, recordIds: string[]): Promise<number> {
		let returned = 0;

		for (const recordId of recordIds) {
			const snoozed = await this.#options.repository.findSnooze(accountId, recordId);
			const current = await this.#options.mailbox.recordMailboxes(accountId, recordId);

			if (current.includes(SNOOZED_MAILBOX)) {
				await this.#options.mailbox.moveRecords(accountId, [recordId], await this.#target(accountId, snoozed?.returnMailbox ?? "INBOX"));
				returned += 1;
			}

			await this.#options.repository.removeSnooze(accountId, recordId);
		}

		return returned;
	}

	async followUp(accountId: string, messageIdValue: string, remindAt: Date, now = new Date()): Promise<string> {
		const messageId = normalizeMessageId(messageIdValue);

		if (!messageId) {
			throw new ReminderError("Give the Message-ID of a sent message", 400);
		}

		checkTime(remindAt, now);
		const hash = await messageHash(accountId, messageId);
		const known = (await this.#options.repository.followUps(accountId)).some((item) => item.messageHash === hash);

		if (!known && (await this.#options.repository.countFollowUps(accountId)) >= MAX_FOLLOW_UPS) {
			throw new ReminderError(`At most ${MAX_FOLLOW_UPS} reminders can be set at a time`, 429);
		}

		await this.#options.repository.setFollowUp(accountId, hash, remindAt, now);
		return hash;
	}

	async cancelFollowUp(accountId: string, hash: string): Promise<boolean> {
		return this.#options.repository.removeFollowUp(accountId, hash);
	}

	async afterDelivery(mail: DeliveredMail): Promise<void> {
		if (!replyFromSomeoneElse(mail)) {
			return;
		}

		const ids = referencedMessageIds(mail.raw);

		if (ids.length > 0) {
			await this.#options.repository.answered(mail.mailbox.id, await Promise.all(ids.map((id) => messageHash(mail.mailbox.id, id))));
		}
	}

	start(intervalMs = 30_000): void {
		if (this.#timer) {
			return;
		}

		const tick = () => {
			void this.runOnce().catch((error: unknown) => {
				console.error("Reminders could not run", error);
			});
		};
		this.#timer = setInterval(tick, intervalMs);
		tick();
	}

	stop(): void {
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = null;
		}
	}

	async drain(): Promise<void> {
		this.stop();
		await this.#running?.catch(() => undefined);
	}

	runOnce(now = new Date()): Promise<number> {
		if (this.#running) {
			return this.#running;
		}

		this.#running = this.#run(now).finally(() => {
			this.#running = null;
		});
		return this.#running;
	}

	async #target(accountId: string, name: string): Promise<string> {
		return name !== SNOOZED_MAILBOX && (await this.#options.mailbox.mailbox(accountId, name)) ? name : "INBOX";
	}

	async #run(now: Date): Promise<number> {
		const woken = new Map<string, number>();
		const due = new Map<string, number>();
		await this.#options.repository.pruneWoken(new Date(now.valueOf() - WOKEN_KEPT_MS));

		for (const item of await this.#options.repository.dueSnoozes(now, BATCH)) {
			if (await this.#wake(item, now)) {
				woken.set(item.accountId, (woken.get(item.accountId) ?? 0) + 1);
			}
		}

		for (const item of await this.#options.repository.dueFollowUps(now, BATCH)) {
			await this.#options.repository.markDue(item.accountId, item.messageHash, now);
			due.set(item.accountId, (due.get(item.accountId) ?? 0) + 1);
		}

		await this.#notify(woken, "snooze");
		await this.#notify(due, "follow-up");
		return [...woken.values(), ...due.values()].reduce((total, count) => total + count, 0);
	}

	async #wake(item: SnoozedMessage, now: Date): Promise<boolean> {
		try {
			const current = await this.#options.mailbox.recordMailboxes(item.accountId, item.recordId);

			if (!current.includes(SNOOZED_MAILBOX)) {
				await this.#options.repository.removeSnooze(item.accountId, item.recordId);
				return false;
			}

			const target = await this.#target(item.accountId, item.returnMailbox);
			await this.#options.mailbox.returnRecord(item.accountId, item.recordId, SNOOZED_MAILBOX, target, now, ["\\Seen"]);
			await this.#options.repository.markWoken(item.accountId, item.recordId, now);
			return true;
		} catch (error) {
			this.#options.log?.(`A snoozed message could not return yet: ${error instanceof Error ? error.message : String(error)}`);
			await this.#options.repository.postpone(item.accountId, item.recordId, new Date(now.valueOf() + RETRY_MS)).catch(() => undefined);
			return false;
		}
	}

	async #notify(counts: Map<string, number>, reason: "snooze" | "follow-up"): Promise<void> {
		for (const [accountId, count] of counts) {
			const account = await this.#options.accounts.findById(accountId).catch(() => null);

			if (account) {
				await this.#options.notifier
					?.newMail({ accountId, mailbox: account.email, count, reason })
					.catch((error: unknown) => console.error("Reminder notification failed", error instanceof Error ? error.message : error));
			}
		}
	}
}
