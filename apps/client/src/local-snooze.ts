import { t } from "./i18n.ts";
import type { LocalEntry } from "./local-mail.ts";

export interface SnoozeRecord {
	messageId: string;
	wakeAt: string;
	returnPath: string;
	wokeAt: string | null;
}

export interface SnoozeHost {
	pathOf(folder: string): string | undefined;
	folderId(path: string): string;
	entry(id: string): LocalEntry | undefined;
	entries(): LocalEntry[];
	move(ids: string[], folder: string): Promise<void>;
	setFlag(ids: string[], flag: string, on: boolean): Promise<void>;
	findByMessageId(folder: string, messageId: string, deep?: boolean): Promise<string[]>;
	createFolder(name: string): Promise<string>;
	stored(name: string): Promise<unknown>;
	store(name: string, value: unknown): Promise<void>;
}

export interface SnoozeView {
	wakeAt: string;
	wokeAt: string | null;
	returnMailbox: string;
}

const NAME = "snoozed";
const FOLDER = "snoozed";
const KEEP_WOKEN = 7 * 24 * 60 * 60_000;

function validRecord(value: unknown): value is SnoozeRecord {
	const record = value as Partial<SnoozeRecord> | null;
	return (
		typeof record === "object" &&
		record !== null &&
		typeof record.messageId === "string" &&
		typeof record.returnPath === "string" &&
		typeof record.wakeAt === "string" &&
		!Number.isNaN(Date.parse(record.wakeAt)) &&
		(record.wokeAt === null || typeof record.wokeAt === "string")
	);
}

export class LocalSnooze {
	records: SnoozeRecord[] = [];
	readonly #host: SnoozeHost;
	#waking: Promise<string[]> | undefined;

	private constructor(host: SnoozeHost) {
		this.#host = host;
	}

	static async open(host: SnoozeHost): Promise<LocalSnooze> {
		const snooze = new LocalSnooze(host);
		const stored = await host.stored(NAME).catch(() => null);
		snooze.records = Array.isArray(stored) ? stored.filter(validRecord) : [];
		return snooze;
	}

	async #save(records: SnoozeRecord[]): Promise<void> {
		await this.#host.store(NAME, records);
		this.records = records;
	}

	#target(path: string): string {
		const folder = this.#host.folderId(path);
		return this.#host.pathOf(folder) === path && folder !== FOLDER ? folder : "inbox";
	}

	next(): number | null {
		const times = this.records.filter((record) => !record.wokeAt).map((record) => Date.parse(record.wakeAt));
		return times.length > 0 ? Math.min(...times) : null;
	}

	view(): Map<string, SnoozeView> {
		const records = new Map(this.records.map((record) => [record.messageId, record]));
		const view = new Map<string, SnoozeView>();
		if (records.size === 0) return view;

		for (const entry of this.#host.entries()) {
			const record = entry.summary.messageId ? records.get(entry.summary.messageId) : undefined;

			if (record && (entry.folder === FOLDER) === (record.wokeAt === null)) {
				view.set(entry.id, { wakeAt: record.wakeAt, wokeAt: record.wokeAt, returnMailbox: record.returnPath });
			}
		}

		return view;
	}

	async snooze(ids: string[], at: Date): Promise<string[]> {
		const entries = ids
			.map((id) => this.#host.entry(id))
			.filter((entry): entry is LocalEntry => entry !== undefined && entry.folder !== FOLDER && Boolean(entry.summary.messageId));

		if (entries.length === 0) {
			throw new Error(t("This message has no Message-ID, so it cannot be snoozed"));
		}

		if (!this.#host.pathOf(FOLDER)) {
			await this.#host.createFolder("Snoozed");
		}

		if (!this.#host.pathOf(FOLDER)) {
			throw new Error(t("The Snoozed folder could not be created on the mail server"));
		}

		const previous = this.records;
		const snoozing = new Set(entries.map((entry) => entry.summary.messageId!));
		await this.#save([
			...previous.filter((record) => !snoozing.has(record.messageId)),
			...entries.map((entry): SnoozeRecord => ({ messageId: entry.summary.messageId!, wakeAt: at.toISOString(), returnPath: entry.path, wokeAt: null })),
		]);

		try {
			await this.#host.move(
				entries.map((entry) => entry.id),
				FOLDER,
			);
		} catch (error) {
			await this.#save(previous).catch(() => undefined);
			throw error;
		}

		return entries.map((entry) => entry.id);
	}

	async unsnooze(ids: string[]): Promise<Map<string, string>> {
		const pending = new Map(this.records.filter((record) => !record.wokeAt).map((record) => [record.messageId, record]));
		const returning = new Map<string, string>();
		const groups = new Map<string, string[]>();
		const done = new Set<string>();

		for (const id of ids) {
			const entry = this.#host.entry(id);
			if (!entry || entry.folder !== FOLDER) continue;
			const record = entry.summary.messageId ? pending.get(entry.summary.messageId) : undefined;
			const target = record ? this.#target(record.returnPath) : "inbox";
			returning.set(id, target);
			groups.set(target, [...(groups.get(target) ?? []), id]);
			if (record) done.add(record.messageId);
		}

		for (const [target, moving] of groups) await this.#host.move(moving, target);

		if (done.size > 0) {
			await this.#save(this.records.filter((record) => record.wokeAt !== null || !done.has(record.messageId)));
		}

		return returning;
	}

	wake(now = Date.now()): Promise<string[]> {
		this.#waking ??= this.#wake(now).finally(() => {
			this.#waking = undefined;
		});
		return this.#waking;
	}

	async #wake(now: number): Promise<string[]> {
		if (!this.#host.pathOf("inbox")) return [];
		const gone = !this.#host.pathOf(FOLDER);
		const kept = this.records.filter((record) => (record.wokeAt ? now - Date.parse(record.wokeAt) < KEEP_WOKEN : !gone || Date.parse(record.wakeAt) > now));

		if (kept.length !== this.records.length) {
			await this.#save(kept).catch(() => undefined);
		}

		if (gone) return [];
		const woken: string[] = [];

		for (const record of this.records.filter((item) => !item.wokeAt && Date.parse(item.wakeAt) <= now)) {
			const ids = await this.#host.findByMessageId(FOLDER, record.messageId, true);

			if (ids.length === 0) {
				await this.#save(this.records.filter((item) => item !== record));
				continue;
			}

			const target = this.#target(record.returnPath);
			await this.#host.move(ids, target);
			await this.#save(this.records.map((item) => (item === record ? { ...record, wokeAt: new Date(now).toISOString() } : item)));
			woken.push(record.messageId);
			const back = await this.#host.findByMessageId(target, record.messageId).catch(() => []);
			await this.#host.setFlag(back, "\\Seen", false).catch(() => undefined);
		}

		return woken;
	}
}
