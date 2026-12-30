import { addressParser, decodeWords } from "postal-mime";
import { applyFilterRules, normalizeFilterText, type FilteredMessage, type FilterRule } from "@rabbitmail/protocol";
import { splitMessage } from "../mail/headers.ts";
import type { DeliveryFiler, DeliveryFiling } from "./inbound-mail-delivery.ts";

export {
	applyFilterRules,
	FilterRuleError,
	MAX_FILTER_RULES,
	parseFilterRules,
	type FilterActions,
	type FilterCondition,
	type FilteredMessage,
	type FilterField,
	type FilterOperator,
	type FilterOutcome,
	type FilterRule,
} from "@rabbitmail/protocol";

function decoded(value: string): string {
	try {
		return decodeWords(value);
	} catch {
		return value;
	}
}

function addresses(value: string): string {
	try {
		return addressParser(decoded(value), { flatten: true })
			.map((entry) => `${entry.name ?? ""} <${entry.address ?? ""}>`)
			.join(", ");
	} catch {
		return decoded(value);
	}
}

export function filteredMessage(raw: Uint8Array, recipient: string): FilteredMessage {
	const headers = splitMessage(raw)?.headers ?? [];
	const values = (...names: string[]) => headers.filter((entry) => names.includes(entry.name)).map((entry) => entry.value);
	return {
		from: normalizeFilterText(values("from").map(addresses).join(", ")),
		to: normalizeFilterText([...values("to", "cc").map(addresses), recipient].join(", ")),
		subject: normalizeFilterText(values("subject").map(decoded).join(" ")),
		list: normalizeFilterText(values("list-id").map(decoded).join(" ")),
	};
}

export interface FilterRuleSource {
	get(accountId: string): Promise<FilterRule[]>;
}

export interface FilterFolders {
	mailbox(accountId: string, name: string): Promise<unknown>;
	createMailbox(accountId: string, name: string): Promise<void>;
}

export class FilterRuleFiler implements DeliveryFiler {
	readonly #rules: FilterRuleSource;
	readonly #folders: FilterFolders;

	constructor(rules: FilterRuleSource, folders: FilterFolders) {
		this.#rules = rules;
		this.#folders = folders;
	}

	async file(accountId: string, raw: Uint8Array, recipient: string): Promise<DeliveryFiling | null> {
		const rules = await this.#rules.get(accountId);

		if (rules.length === 0) {
			return null;
		}

		const outcome = applyFilterRules(rules, filteredMessage(raw, recipient));

		if (outcome.rules.length === 0) {
			return null;
		}

		if (outcome.folder && !(await this.#folders.mailbox(accountId, outcome.folder))) {
			await this.#folders.createMailbox(accountId, outcome.folder).catch(() => undefined);
		}

		return { folder: outcome.folder, flags: outcome.flags };
	}
}
