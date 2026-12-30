import { applyFilterRules, normalizeFilterText, parseFilterRules, type FilteredMessage, type FilterRule } from "@rabbitmail/protocol";
import type { LocalEntry } from "./local-mail.ts";

export interface FilterHost {
	account: { email: string };
	map: { custom: Array<{ id: string; label: string }> };
	pathOf(folder: string): string | undefined;
	position(folder: string): { uidValidity: number; uidNext: number } | null;
	entries(): LocalEntry[];
	listId(id: string): string;
	setFlag(ids: string[], flag: string, on: boolean): Promise<void>;
	move(ids: string[], folder: string): Promise<void>;
	createFolder(name: string): Promise<string>;
	stored(name: string): Promise<unknown>;
	store(name: string, value: unknown): Promise<void>;
}

interface Mark {
	uidValidity: number;
	uid: number;
}

const RULES = "filter-rules";
const MARK = "filter-mark";
const ROLES = new Set(["inbox", "archive", "junk", "trash", "sent", "drafts"]);

function validMark(value: unknown): value is Mark {
	const mark = value as Partial<Mark> | null;
	return typeof mark === "object" && mark !== null && Number.isSafeInteger(mark.uidValidity) && Number.isSafeInteger(mark.uid);
}

function add(groups: Map<string, string[]>, key: string, id: string): void {
	groups.set(key, [...(groups.get(key) ?? []), id]);
}

export class LocalFilters {
	rules: FilterRule[] = [];
	readonly #host: FilterHost;
	readonly #ignored = new Set<string>();
	#mark: Mark | null = null;
	#running: Promise<number> | undefined;

	private constructor(host: FilterHost) {
		this.#host = host;
	}

	static async open(host: FilterHost): Promise<LocalFilters> {
		const filters = new LocalFilters(host);
		const [rules, mark] = await Promise.all([host.stored(RULES).catch(() => null), host.stored(MARK).catch(() => null)]);

		try {
			filters.rules = parseFilterRules(rules ?? []);
		} catch {
			filters.rules = [];
		}

		filters.#mark = validMark(mark) ? mark : null;
		return filters;
	}

	async save(rules: unknown): Promise<FilterRule[]> {
		const parsed = parseFilterRules(rules);
		await this.#host.store(RULES, parsed);
		this.rules = parsed;
		return [...parsed];
	}

	ignore(messageIds: Iterable<string | null | undefined>): void {
		for (const messageId of messageIds) {
			if (messageId) this.#ignored.add(messageId);
		}
	}

	run(): Promise<number> {
		this.#running ??= this.#run().finally(() => {
			this.#running = undefined;
		});
		return this.#running;
	}

	async #remember(mark: Mark): Promise<void> {
		if (this.#mark?.uidValidity === mark.uidValidity && this.#mark.uid === mark.uid) return;
		this.#mark = mark;
		await this.#host.store(MARK, mark).catch(() => undefined);
	}

	#message(entry: LocalEntry): FilteredMessage {
		const { from, to, cc, subject } = entry.summary;
		return {
			from: normalizeFilterText(from ? `${from.name} <${from.address}>` : ""),
			to: normalizeFilterText([...to, ...cc, this.#host.account.email].join(", ")),
			subject: normalizeFilterText(subject),
			list: normalizeFilterText(this.#host.listId(entry.id)),
		};
	}

	async #folder(name: string): Promise<string> {
		const lower = name.toLowerCase();
		if (ROLES.has(lower) && this.#host.pathOf(lower)) return lower;
		return this.#host.map.custom.find((folder) => folder.label.toLowerCase() === lower)?.id ?? (await this.#host.createFolder(name));
	}

	async #run(): Promise<number> {
		const position = this.#host.position("inbox");
		if (!position) return 0;
		const inbox = this.#host.entries().filter((entry) => entry.folder === "inbox");
		const newest = Math.max(position.uidNext - 1, ...inbox.map((entry) => entry.uid));
		const mark = this.#mark;

		if (!mark || mark.uidValidity !== position.uidValidity) {
			await this.#remember({ uidValidity: position.uidValidity, uid: newest });
			return 0;
		}

		const fresh = inbox.filter((entry) => entry.uid > mark.uid).sort((left, right) => left.uid - right.uid);
		const flags = new Map<string, string[]>();
		const moves = new Map<string, string[]>();
		const touched = new Set<string>();

		for (const entry of this.rules.length > 0 ? fresh : []) {
			if (entry.summary.messageId && this.#ignored.has(entry.summary.messageId)) continue;
			const outcome = applyFilterRules(this.rules, this.#message(entry));
			if (outcome.rules.length === 0) continue;

			for (const flag of outcome.flags) {
				if (!entry.summary.flags.includes(flag)) {
					add(flags, flag, entry.id);
					touched.add(entry.id);
				}
			}

			if (outcome.folder) {
				add(moves, outcome.folder, entry.id);
				touched.add(entry.id);
			}
		}

		for (const [flag, ids] of flags) await this.#host.setFlag(ids, flag, true);

		for (const [name, ids] of moves) {
			const folder = await this.#folder(name);
			if (folder !== "inbox") await this.#host.move(ids, folder);
		}

		for (const entry of fresh) {
			if (entry.summary.messageId) this.#ignored.delete(entry.summary.messageId);
		}

		await this.#remember({ uidValidity: position.uidValidity, uid: newest });
		return touched.size;
	}
}
