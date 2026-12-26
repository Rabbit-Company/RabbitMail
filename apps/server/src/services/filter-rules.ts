import { addressParser, decodeWords } from "postal-mime";
import { isLabelKeyword } from "@rabbitmail/protocol";
import { splitMessage } from "../mail/headers.ts";
import { normalizeSearchText } from "./mail-search.ts";
import type { DeliveryFiler, DeliveryFiling } from "./inbound-mail-delivery.ts";

export type FilterField = "from" | "to" | "subject" | "list";
export type FilterOperator = "contains" | "not-contains" | "is";

export interface FilterCondition {
	field: FilterField;
	operator: FilterOperator;
	value: string;
}

export interface FilterActions {
	folder: string | null;
	markRead: boolean;
	star: boolean;
	trash: boolean;
	labels: string[];
}

export interface FilterRule {
	id: string;
	name: string;
	enabled: boolean;
	match: "all" | "any";
	conditions: FilterCondition[];
	actions: FilterActions;
	stop: boolean;
}

export interface FilteredMessage {
	from: string;
	to: string;
	subject: string;
	list: string;
}

export interface FilterOutcome {
	folder: string | null;
	flags: string[];
	rules: string[];
}

export const MAX_FILTER_RULES = 100;
const MAX_CONDITIONS = 10;
const FIELDS = new Set<FilterField>(["from", "to", "subject", "list"]);
const OPERATORS = new Set<FilterOperator>(["contains", "not-contains", "is"]);
const FOLDER_NAME = /^[^\0-\x1f\x7f*%"\\]{1,200}$/u;

export class FilterRuleError extends Error {}

function record(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown, max: number, name: string): string {
	if (typeof value !== "string" || value.trim().length === 0 || value.length > max || /[\0-\x1f\x7f]/u.test(value)) {
		throw new FilterRuleError(`${name} is missing or too long`);
	}

	return value.trim();
}

function flag(value: unknown, name: string): boolean {
	if (typeof value !== "boolean") {
		throw new FilterRuleError(`${name} must be true or false`);
	}

	return value;
}

function condition(value: unknown): FilterCondition {
	const item = record(value);

	if (!item || !FIELDS.has(item.field as FilterField) || !OPERATORS.has(item.operator as FilterOperator)) {
		throw new FilterRuleError("A condition is invalid");
	}

	return { field: item.field as FilterField, operator: item.operator as FilterOperator, value: text(item.value, 200, "A condition value") };
}

function rule(value: unknown): FilterRule {
	const item = record(value);
	const actions = record(item?.actions);

	if (!item || !actions || !Array.isArray(item.conditions) || item.conditions.length < 1 || item.conditions.length > MAX_CONDITIONS) {
		throw new FilterRuleError(`Each rule needs from 1 to ${MAX_CONDITIONS} conditions and its actions`);
	}

	if (typeof item.id !== "string" || !/^[a-zA-Z0-9-]{1,64}$/u.test(item.id)) {
		throw new FilterRuleError("A rule id is invalid");
	}

	if (item.match !== "all" && item.match !== "any") {
		throw new FilterRuleError("A rule must match all or any of its conditions");
	}

	const folder = actions.folder === null || actions.folder === undefined || actions.folder === "" ? null : text(actions.folder, 200, "The folder");

	if (folder !== null && (!FOLDER_NAME.test(folder) || folder.split("/").some((part) => !part.trim()))) {
		throw new FilterRuleError("The folder name is invalid");
	}

	if (
		actions.labels !== undefined &&
		(!Array.isArray(actions.labels) || actions.labels.length > 10 || !actions.labels.every((item) => typeof item === "string" && isLabelKeyword(item)))
	) {
		throw new FilterRuleError("A rule can add up to 10 labels");
	}

	const parsed: FilterRule = {
		id: item.id,
		name: text(item.name, 100, "The rule name"),
		enabled: flag(item.enabled, "Enabled"),
		match: item.match,
		conditions: item.conditions.map(condition),
		actions: {
			folder,
			markRead: flag(actions.markRead, "Mark as read"),
			star: flag(actions.star, "Star"),
			trash: flag(actions.trash, "Move to Trash"),
			labels: [...new Set((actions.labels as string[] | undefined) ?? [])],
		},
		stop: flag(item.stop, "Stop"),
	};

	if (!parsed.actions.folder && !parsed.actions.markRead && !parsed.actions.star && !parsed.actions.trash && parsed.actions.labels.length === 0) {
		throw new FilterRuleError(`The rule ${parsed.name} does nothing`);
	}

	return parsed;
}

export function parseFilterRules(value: unknown): FilterRule[] {
	if (!Array.isArray(value) || value.length > MAX_FILTER_RULES) {
		throw new FilterRuleError(`Send up to ${MAX_FILTER_RULES} rules`);
	}

	const rules = value.map(rule);

	if (new Set(rules.map((item) => item.id)).size !== rules.length) {
		throw new FilterRuleError("Rule ids must be unique");
	}

	return rules;
}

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
		from: normalizeSearchText(values("from").map(addresses).join(", ")),
		to: normalizeSearchText([...values("to", "cc").map(addresses), recipient].join(", ")),
		subject: normalizeSearchText(values("subject").map(decoded).join(" ")),
		list: normalizeSearchText(values("list-id").map(decoded).join(" ")),
	};
}

function conditionMatches(message: FilteredMessage, item: FilterCondition): boolean {
	const haystack = message[item.field];
	const needle = normalizeSearchText(item.value);

	if (item.operator === "is") {
		const parts = item.field === "subject" || item.field === "list" ? [haystack.trim()] : (haystack.match(/[^\s<>,;"]+@[^\s<>,;"]+/gu) ?? []);
		return parts.some((part) => part === needle);
	}

	return item.operator === "contains" ? haystack.includes(needle) : !haystack.includes(needle);
}

export function applyFilterRules(rules: FilterRule[], message: FilteredMessage): FilterOutcome {
	const outcome: FilterOutcome = { folder: null, flags: [], rules: [] };
	const flags = new Set<string>();

	for (const item of rules) {
		if (!item.enabled) {
			continue;
		}

		const matched =
			item.match === "all"
				? item.conditions.every((entry) => conditionMatches(message, entry))
				: item.conditions.some((entry) => conditionMatches(message, entry));

		if (!matched) {
			continue;
		}

		outcome.rules.push(item.id);

		if (item.actions.trash) {
			outcome.folder = "Trash";
		} else if (item.actions.folder) {
			outcome.folder = item.actions.folder;
		}

		if (item.actions.markRead) {
			flags.add("\\Seen");
		}

		if (item.actions.star) {
			flags.add("\\Flagged");
		}

		for (const label of item.actions.labels) {
			flags.add(label);
		}

		if (item.stop) {
			break;
		}
	}

	outcome.flags = [...flags];
	return outcome;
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
