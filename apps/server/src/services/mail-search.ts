import type { UnlockedVault } from "@rabbitmail/vault";
import type { VaultObjectRecord, VaultObjectRepository } from "../database/vault-object-repository.ts";
import type { ImapMailboxStore } from "../imap/mailbox-store.ts";
import { splitMessage } from "../mail/headers.ts";
import { readMessageContent } from "../mail/message-content.ts";

export type SearchField = "any" | "from" | "to" | "subject";

export interface SearchTerm {
	field: SearchField;
	text: string;
}

export interface SearchPage {
	records: VaultObjectRecord[];
	next: number | null;
	scanned: number;
}

export interface MailSearchOptions {
	pageSize?: number;
	maxScan?: number;
	budgetMs?: number;
	maxHits?: number;
}

const FIELDS = new Set(["from", "to", "subject"]);

export function normalizeSearchText(value: string): string {
	return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

export function parseSearchQuery(query: string): SearchTerm[] {
	const terms: SearchTerm[] = [];

	for (const match of query.matchAll(/(?:([a-z]+):)?(?:"([^"]*)"|(\S+))/giu)) {
		const prefix = match[1]?.toLowerCase();
		const field: SearchField = prefix && FIELDS.has(prefix) ? (prefix as SearchField) : "any";
		const raw = match[2] ?? match[3] ?? "";
		const text = normalizeSearchText(prefix && field === "any" ? `${match[1]}:${raw}` : raw).trim();

		if (text) {
			terms.push({ field, text });
		}
	}

	return terms.slice(0, 20);
}

export interface SearchableMessage {
	from: string;
	to: string;
	subject: string;
	body: string;
}

export function matchesSearch(message: SearchableMessage, terms: SearchTerm[]): boolean {
	return terms.every((term) => {
		if (term.field === "any") {
			return message.from.includes(term.text) || message.to.includes(term.text) || message.subject.includes(term.text) || message.body.includes(term.text);
		}

		return message[term.field].includes(term.text);
	});
}

export class MailSearch {
	readonly #objects: VaultObjectRepository;
	readonly #store: ImapMailboxStore;
	readonly #options: Required<MailSearchOptions>;
	readonly #busy = new Set<string>();

	constructor(objects: VaultObjectRepository, store: ImapMailboxStore, options: MailSearchOptions = {}) {
		this.#objects = objects;
		this.#store = store;
		this.#options = { pageSize: 200, maxScan: 2000, budgetMs: 5000, maxHits: 100, ...options };
	}

	busy(accountId: string): boolean {
		return this.#busy.has(accountId);
	}

	async search(accountId: string, vault: UnlockedVault, query: string, offset: number): Promise<SearchPage> {
		const terms = parseSearchQuery(query);
		const records: VaultObjectRecord[] = [];
		const started = Date.now();
		let position = offset;
		let scanned = 0;

		if (terms.length === 0) {
			return { records, next: null, scanned };
		}

		this.#busy.add(accountId);

		try {
			const done = () => scanned >= this.#options.maxScan || records.length >= this.#options.maxHits || Date.now() - started >= this.#options.budgetMs;

			while (!done()) {
				const page = await this.#objects.list(accountId, this.#options.pageSize, position);

				for (const record of page) {
					if (done()) {
						break;
					}

					position += 1;

					if (record.descriptor.purpose !== "message") {
						continue;
					}

					scanned += 1;

					if (await this.#matches(accountId, vault, record.id, terms)) {
						records.push(record);
					}
				}

				if (page.length < this.#options.pageSize && !done()) {
					return { records, next: null, scanned };
				}
			}

			const more = await this.#objects.list(accountId, 1, position);
			return { records, next: more.length > 0 ? position : null, scanned };
		} finally {
			this.#busy.delete(accountId);
		}
	}

	async #matches(accountId: string, vault: UnlockedVault, recordId: string, terms: SearchTerm[]): Promise<boolean> {
		let raw: Buffer | null = null;

		try {
			raw = await this.#store.load(accountId, vault, recordId);

			if (!raw) {
				return false;
			}

			const headers = splitMessage(raw)?.headers ?? [];
			const content = await readMessageContent(raw);
			const recipients = headers
				.filter((entry) => entry.name === "to" || entry.name === "cc" || entry.name === "delivered-to")
				.map((entry) => entry.value)
				.join(" ");
			return matchesSearch(
				{
					from: normalizeSearchText(`${content.fromName} ${content.from}`),
					to: normalizeSearchText(recipients),
					subject: normalizeSearchText(content.subject),
					body: normalizeSearchText(`${content.text}\n${content.attachments.map((attachment) => attachment.name).join("\n")}`),
				},
				terms,
			);
		} catch {
			return false;
		} finally {
			raw?.fill(0);
		}
	}
}
