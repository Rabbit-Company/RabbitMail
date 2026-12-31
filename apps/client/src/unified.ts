import { t } from "./i18n.ts";
import { decodeMailSummary, type MailSummary } from "@rabbitmail/protocol";
import { decryptVaultObject, deriveLocalStorageKey, unlockVaultWithKey, type UnlockedVault } from "@rabbitmail/vault";
import { mailboxApi, type MailboxApi, type MailboxEntry } from "./api.ts";
import { LocalMailbox } from "./local-mail.ts";
import type { SavedMailbox } from "./mailboxes.ts";
import { SummaryCache } from "./summary-cache.ts";

export interface UnifiedRow {
	slot: string;
	id: string;
	sender: string;
	address: string;
	subject: string;
	preview: string;
	encrypted: boolean;
	attachment: boolean;
	loaded: boolean;
	flags: string[];
	time: number;
	connected: boolean;
}

export type UnifiedStatus = "loading" | "ready" | "locked" | "signed-out" | "error";

export interface UnifiedSource {
	readonly slot: string;
	readonly email: string;
	status: UnifiedStatus;
	rows: UnifiedRow[];
	more: boolean;
	unread: number | null;
	refresh(light?: boolean): Promise<void>;
	older(): Promise<void>;
	flag(id: string, flag: string, on: boolean): Promise<void>;
	close(): void;
}

export interface UnifiedOptions {
	keptVault(slot: string): UnlockedVault | undefined;
	entry(id: string, summary: MailSummary): MailboxEntry;
	changed(): void;
	api?(serverUrl: string, slot: string): MailboxApi;
}

const SUMMARY_BATCH = 100;
const FILING_ROUNDS = 5;
const FULL_REFRESH_MS = 5 * 60_000;

export function rowTime(summary: MailSummary | null, fallback: string): number {
	return Date.parse(summary?.date ?? summary?.internalDate ?? fallback) || Date.parse(fallback) || 0;
}

export function unifiedHorizon(lists: Array<{ times: number[]; more: boolean }>): number {
	let horizon = 0;

	for (const list of lists) {
		if (!list.more || list.times.length === 0) {
			continue;
		}

		horizon = Math.max(
			horizon,
			list.times.reduce((oldest, time) => Math.min(oldest, time), Number.POSITIVE_INFINITY),
		);
	}

	return horizon;
}

export function withFlag(flags: string[], flag: string, on: boolean): string[] {
	const others = flags.filter((item) => item.toLowerCase() !== flag.toLowerCase());
	return on ? [...others, flag] : others;
}

export function unifiedRow(slot: string, id: string, summary: MailSummary | null, flags: string[], time: number, connected: boolean): UnifiedRow {
	return {
		slot,
		id,
		sender: summary?.from?.name || summary?.from?.address || (summary ? t("Unknown sender") : t("Not loaded yet")),
		address: summary?.from?.address ?? "",
		subject: summary ? summary.subject || t("No subject") : t("Open this mailbox to load the message"),
		preview: summary?.preview ?? "",
		encrypted: summary?.encrypted ?? false,
		attachment: (summary?.attachments.length ?? 0) > 0,
		loaded: summary !== null,
		flags,
		time,
		connected,
	};
}

function newestFirst(rows: UnifiedRow[]): UnifiedRow[] {
	return rows.sort((left, right) => right.time - left.time);
}

class ServerSource implements UnifiedSource {
	readonly slot: string;
	readonly email: string;
	status: UnifiedStatus = "loading";
	rows: UnifiedRow[] = [];
	more = false;
	unread: number | null = null;
	readonly #api: MailboxApi;
	readonly #keptVault: () => UnlockedVault | undefined;
	readonly #entry: (id: string, summary: MailSummary) => MailboxEntry;
	readonly #entries = new Map<string, MailboxEntry>();
	readonly #connected = new Map<string, string[]>();
	readonly #summaries = new Map<string, MailSummary>();
	#vault: UnlockedVault | undefined;
	#cache: SummaryCache | undefined;
	#next: string | null = null;
	#pages = 0;
	#running: Promise<void> | undefined;
	#again: boolean | undefined;
	#seen = "";
	#loadedAt = 0;
	#closed = false;

	constructor(mailbox: SavedMailbox, api: MailboxApi, keptVault: () => UnlockedVault | undefined, entry: (id: string, summary: MailSummary) => MailboxEntry) {
		this.slot = mailbox.slot;
		this.email = mailbox.email;
		this.#api = api;
		this.#keptVault = keptVault;
		this.#entry = entry;
	}

	refresh(light = false): Promise<void> {
		if (this.#running) {
			this.#again = this.#again === undefined ? light : this.#again && light;
			return this.#running;
		}

		this.#running = this.#reload(light).finally(() => {
			this.#running = undefined;
		});
		return this.#running;
	}

	async #reload(light: boolean): Promise<void> {
		let next: boolean | undefined = light;

		while (next !== undefined && !this.#closed) {
			this.#again = undefined;

			try {
				await this.#load(next);
			} catch {
				if (!this.#closed) {
					this.status = "error";
				}
			}

			next = this.#again;
		}
	}

	async older(): Promise<void> {
		await this.#running;
		const vault = this.#vault;

		if (!this.#next || !vault || this.#closed) {
			return;
		}

		const page = await this.#api.inbox(this.#next);

		if (this.#closed || vault !== this.#vault) {
			return;
		}

		for (const entry of page.messages) {
			this.#entries.set(entry.id, entry);
		}

		this.#next = page.next;
		this.#pages += 1;
		await this.#summarize(vault);
		this.#publish();
	}

	async flag(id: string, flag: string, on: boolean): Promise<void> {
		const entry = this.#entries.get(id);
		const connected = this.#connected.get(id);
		const before = entry?.flags ?? connected;

		if (!before) {
			return;
		}

		const set = (flags: string[]) => {
			if (entry) {
				this.#entries.set(id, { ...entry, flags });
			} else {
				this.#connected.set(id, flags);
			}

			this.#publish();
		};
		set(withFlag(before, flag, on));

		try {
			await this.#api.flags([id], on ? [flag] : [], on ? [] : [flag], !entry);
		} catch (error) {
			set(before);
			throw error;
		}
	}

	close(): void {
		this.#closed = true;
		this.#cache?.close();
		this.#cache = undefined;
	}

	#clear(status: UnifiedStatus): void {
		this.status = status;
		this.rows = [];
		this.more = false;
		this.unread = null;
		this.#entries.clear();
		this.#connected.clear();
		this.#summaries.clear();
		this.#vault = undefined;
		this.#seen = "";
		this.#loadedAt = 0;
		this.#next = null;
		this.#pages = 0;
		this.#cache?.close();
		this.#cache = undefined;
	}

	async #open(): Promise<UnlockedVault | undefined> {
		const account = await this.#api.account();

		if (this.#closed) {
			return undefined;
		}

		if (!account) {
			this.#clear("signed-out");
			return undefined;
		}

		const keyId = account.vaultRegistration.keyId;
		const kept = account.mode === "standard" ? this.#vault : this.#keptVault();
		const vault =
			kept?.keyId === keyId ? kept : account.mode === "standard" ? await unlockVaultWithKey(account.vaultRegistration, await this.#api.vaultKey()) : undefined;

		if (this.#closed) {
			return undefined;
		}

		if (!vault) {
			this.#clear("locked");
			return undefined;
		}

		if (vault !== this.#vault) {
			const shown = this.rows;
			this.#clear("loading");
			this.rows = shown;
			this.#vault = vault;
			this.#cache = await SummaryCache.open(account.id, vault.keyId, await deriveLocalStorageKey(vault, "message summaries"));
		}

		return vault;
	}

	async #load(light: boolean): Promise<void> {
		if (light && this.status === "locked" && !this.#keptVault()) {
			return;
		}

		const vault = light && this.status === "ready" && this.#vault ? this.#vault : await this.#open();

		if (!vault || this.#closed) {
			return;
		}

		const filed = await this.#file(vault).catch(() => undefined);

		if (this.#closed || vault !== this.#vault) {
			return;
		}

		if (filed === null) {
			this.#clear("signed-out");
			return;
		}

		if (light && filed !== undefined && filed === this.#seen && Date.now() - this.#loadedAt < FULL_REFRESH_MS) {
			return;
		}

		const [page, connected] = await Promise.all([this.#api.inbox(null), this.#api.connected().catch(() => [])]);
		const listed = new Set(page.messages.map((entry) => entry.id));
		const oldest = page.next === null ? "" : (page.messages.at(-1)?.internalDate ?? "");

		for (const [id, entry] of this.#entries) {
			if (!listed.has(id) && entry.internalDate >= oldest) {
				this.#entries.delete(id);
			}
		}

		for (const entry of page.messages) {
			this.#entries.set(entry.id, entry);
		}

		if (this.#pages <= 1) {
			this.#next = page.next;
			this.#pages = 1;
		}

		const inbox = connected.filter((state) => state.folder.toUpperCase() === "INBOX");
		this.#connected.clear();

		if (inbox.length > 0) {
			const recent = new Set((await this.#api.otherRecords()).filter((record) => record.descriptor.purpose === "message").map((record) => record.id));

			for (const state of inbox) {
				if (recent.has(state.id)) {
					this.#connected.set(state.id, state.flags);
				}
			}
		}

		await this.#summarize(vault);

		if (this.#closed || vault !== this.#vault) {
			return;
		}

		this.#publish();
		this.status = "ready";
		this.#seen = filed ?? "";
		this.#loadedAt = Date.now();
	}

	async #file(vault: UnlockedVault): Promise<string | null> {
		let overview = await this.#api.overview();

		for (let round = 0; overview && round < FILING_ROUNDS && !this.#closed; round += 1) {
			const waiting = overview.unindexed.filter((record) => record.descriptor.purpose === "message").map((record) => record.id);

			if (waiting.length === 0) {
				break;
			}

			await this.#fetch(vault, waiting);
			const entries = waiting.flatMap((id) => {
				const summary = this.#summaries.get(id);
				return summary ? [this.#entry(id, summary)] : [];
			});

			if (entries.length === 0 || this.#closed) {
				break;
			}

			for (let start = 0; start < entries.length; start += SUMMARY_BATCH) {
				await this.#api.index(entries.slice(start, start + SUMMARY_BATCH));
			}

			overview = await this.#api.overview();
		}

		if (!overview) {
			return null;
		}

		const inbox = overview.folders.find((folder) => folder.specialUse === "\\Inbox" || folder.name.toUpperCase() === "INBOX");
		const waiting = overview.unindexed.filter((record) => record.descriptor.purpose === "message").length;
		this.unread = (inbox?.unread ?? 0) + waiting;
		return `${inbox?.total ?? 0}:${inbox?.unread ?? 0}:${waiting}`;
	}

	async #summarize(vault: UnlockedVault): Promise<void> {
		const wanted = [...this.#entries.keys(), ...this.#connected.keys()];
		const known = new Set(wanted);

		for (const id of [...this.#summaries.keys()]) {
			if (!known.has(id)) {
				this.#summaries.delete(id);
			}
		}

		await this.#fetch(vault, wanted);
	}

	async #fetch(vault: UnlockedVault, wanted: string[]): Promise<void> {
		const missing = wanted.filter((id) => !this.#summaries.has(id));
		const cached = (await this.#cache?.getMany(missing).catch(() => undefined)) ?? new Map<string, MailSummary>();

		for (const [id, summary] of cached) {
			this.#summaries.set(id, summary);
		}

		const remaining = missing.filter((id) => !this.#summaries.has(id));

		for (let start = 0; start < remaining.length && !this.#closed; start += SUMMARY_BATCH) {
			const batch = remaining.slice(start, start + SUMMARY_BATCH);
			const fetched: Array<[string, MailSummary]> = [];
			const encrypted = await this.#api.summaries(batch).catch(() => ({}) as Awaited<ReturnType<MailboxApi["summaries"]>>);
			await Promise.all(
				batch.map(async (id) => {
					const object = encrypted[id];

					if (!object) {
						return;
					}

					try {
						const plaintext = await decryptVaultObject(vault, object);
						const summary = decodeMailSummary(plaintext);
						plaintext.fill(0);
						this.#summaries.set(id, summary);
						fetched.push([id, summary]);
					} catch {
						return;
					}
				}),
			);
			await this.#cache?.putMany(fetched).catch(() => undefined);
		}
	}

	#publish(): void {
		const rows: UnifiedRow[] = [];

		for (const entry of this.#entries.values()) {
			const summary = this.#summaries.get(entry.id) ?? null;
			rows.push(unifiedRow(this.slot, entry.id, summary, entry.flags, rowTime(summary, entry.internalDate), false));
		}

		for (const [id, flags] of this.#connected) {
			const summary = this.#summaries.get(id);

			if (summary) {
				rows.push(unifiedRow(this.slot, id, summary, flags, rowTime(summary, ""), true));
			}
		}

		this.rows = newestFirst(rows);
		this.more = this.#next !== null;
	}
}

class DeviceSource implements UnifiedSource {
	readonly slot: string;
	readonly email: string;
	status: UnifiedStatus = "loading";
	rows: UnifiedRow[] = [];
	more = false;
	unread: number | null = null;
	readonly #changed: () => void;
	#mailbox: LocalMailbox | undefined;
	#listed = false;
	#running: Promise<void> | undefined;
	#closed = false;

	constructor(mailbox: SavedMailbox, changed: () => void) {
		this.slot = mailbox.slot;
		this.email = mailbox.email;
		this.#changed = changed;
	}

	refresh(): Promise<void> {
		this.#running ??= this.#load()
			.catch(() => {
				if (!this.#closed) {
					this.status = "error";
				}
			})
			.finally(() => {
				this.#running = undefined;
			});
		return this.#running;
	}

	async older(): Promise<void> {
		await this.#running;
		const mailbox = this.#mailbox;

		if (!mailbox || this.#closed) {
			return;
		}

		await mailbox.sync("inbox", true);
		this.#publish(mailbox);
	}

	async flag(id: string, flag: string, on: boolean): Promise<void> {
		const mailbox = this.#mailbox;

		if (!mailbox) {
			return;
		}

		try {
			await mailbox.setFlag([id], flag, on);
		} finally {
			this.#publish(mailbox);
		}
	}

	close(): void {
		this.#closed = true;
		this.#mailbox?.close();
		this.#mailbox = undefined;
	}

	async #load(): Promise<void> {
		const mailbox = this.#mailbox ?? (await LocalMailbox.open(this.slot));

		if (this.#closed) {
			if (mailbox !== this.#mailbox) {
				mailbox.close();
			}

			return;
		}

		if (!this.#mailbox) {
			this.#mailbox = mailbox;
			this.#publish(mailbox);
			mailbox.watch((event) => {
				if (event.kind === "changed") {
					void this.refresh().then(this.#changed);
				}
			});
		}

		if (!this.#listed || !mailbox.pathOf("inbox")) {
			await mailbox.refreshFolders();
			this.#listed = true;
		}

		await mailbox.sync("inbox");
		await mailbox.refreshCounts().catch(() => undefined);

		if (this.#closed) {
			return;
		}

		this.#publish(mailbox);
		this.status = "ready";
	}

	#publish(mailbox: LocalMailbox): void {
		this.rows = newestFirst(
			mailbox
				.entries()
				.filter((entry) => entry.folder === "inbox")
				.map((entry) => unifiedRow(this.slot, entry.id, entry.summary, entry.summary.flags, rowTime(entry.summary, ""), false)),
		);
		this.more = mailbox.hasOlder("inbox");
		this.unread = mailbox.count("inbox", true);
	}
}

export class UnifiedInbox {
	readonly #sources = new Map<string, UnifiedSource>();
	readonly #options: UnifiedOptions;

	constructor(options: UnifiedOptions) {
		this.#options = options;
	}

	#create(mailbox: SavedMailbox): UnifiedSource {
		const source =
			mailbox.kind === "imap"
				? new DeviceSource(mailbox, this.#options.changed)
				: new ServerSource(
						mailbox,
						(this.#options.api ?? mailboxApi)(mailbox.serverUrl, mailbox.slot),
						() => this.#options.keptVault(mailbox.slot),
						this.#options.entry,
					);
		this.#sources.set(mailbox.slot, source);
		return source;
	}

	update(mailboxes: SavedMailbox[], active: string): void {
		const wanted = mailboxes.filter((mailbox) => !mailbox.shared && mailbox.slot !== active);

		for (const [slot, source] of this.#sources) {
			if (!wanted.some((mailbox) => mailbox.slot === slot && mailbox.email === source.email)) {
				source.close();
				this.#sources.delete(slot);
			}
		}

		for (const mailbox of wanted) {
			if (!this.#sources.has(mailbox.slot)) {
				void this.#create(mailbox).refresh().then(this.#options.changed);
			}
		}
	}

	seed(mailbox: SavedMailbox, rows: UnifiedRow[]): void {
		if (mailbox.shared || this.#sources.has(mailbox.slot)) {
			return;
		}

		const source = this.#create(mailbox);
		source.rows = newestFirst([...rows]);
		void source.refresh().then(this.#options.changed);
	}

	release(slot: string): void {
		this.#sources.get(slot)?.close();
		this.#sources.delete(slot);
	}

	sources(): UnifiedSource[] {
		return [...this.#sources.values()];
	}

	source(slot: string): UnifiedSource | undefined {
		return this.#sources.get(slot);
	}

	async refresh(slot?: string, light = false): Promise<void> {
		const targets = slot === undefined ? this.sources() : this.sources().filter((source) => source.slot === slot);

		if (targets.length === 0) {
			return;
		}

		await Promise.all(targets.map((source) => source.refresh(light)));
		this.#options.changed();
	}

	async older(horizon: number): Promise<void> {
		const bounding = this.sources().filter(
			(source) => source.more && source.rows.reduce((oldest, row) => Math.min(oldest, row.time), Number.POSITIVE_INFINITY) >= horizon,
		);
		await Promise.all(bounding.map((source) => source.older().catch(() => undefined)));
		this.#options.changed();
	}

	close(): void {
		for (const source of this.#sources.values()) {
			source.close();
		}

		this.#sources.clear();
	}
}
