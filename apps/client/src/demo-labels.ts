import {
	cleanLabelName,
	DEFAULT_LABEL_COLOR,
	fallbackLabel,
	isLabelKeyword,
	keywordForLabel,
	labelKeywords,
	MAX_LABELS,
	validLabelColor,
	type MailLabel,
} from "@rabbitmail/protocol";
import type { LabelSummary } from "./api.ts";
import { body, failure, json, on, type Context, type DemoAccount, type StoredMessage } from "./demo-http.ts";

export function seedLabels(account: DemoAccount): MailLabel[] {
	if (account.slot === "demomila01") {
		return [
			{ keyword: "trips", name: "Trips", color: "#2f6fec" },
			{ keyword: "family", name: "Family", color: "#c2459a" },
			{ keyword: "receipts", name: "Receipts", color: "#3c9a5f" },
		];
	}

	if (account.slot === "demomila02") {
		return [
			{ keyword: "clients", name: "Clients", color: "#e8833a" },
			{ keyword: "finance", name: "Finance", color: "#3c9a5f" },
		];
	}

	return [
		{ keyword: "bug", name: "Bug", color: "#d93f3f" },
		{ keyword: "feature_request", name: "Feature request", color: "#7d55d6" },
	];
}

export function labelSummaries(account: DemoAccount, include: (message: StoredMessage) => boolean = () => true): LabelSummary[] {
	const counts = new Map<string, { total: number; unread: number }>();

	for (const message of account.messages) {
		if (message.folder === "Trash" || message.folder === "Junk" || !include(message)) continue;

		for (const keyword of labelKeywords(message.flags)) {
			const current = counts.get(keyword) ?? { total: 0, unread: 0 };
			counts.set(keyword, { total: current.total + 1, unread: current.unread + (message.flags.includes("\\Seen") ? 0 : 1) });
		}
	}

	const known = new Set(account.labels.map((label) => label.keyword));
	const found = [...counts.keys()].filter((keyword) => !known.has(keyword)).sort((left, right) => left.localeCompare(right));
	return [...account.labels.map((label) => ({ ...label, saved: true })), ...found.map((keyword) => ({ ...fallbackLabel(keyword), saved: false }))].map(
		(label) => ({
			...label,
			total: counts.get(label.keyword)?.total ?? 0,
			unread: counts.get(label.keyword)?.unread ?? 0,
		}),
	);
}

async function input(context: Context): Promise<{ name: string; color: string } | null> {
	const value = await body(context);
	const name = cleanLabelName(value?.name);
	const color = value?.color === undefined ? DEFAULT_LABEL_COLOR : value.color;
	return name && validLabelColor(color) ? { name, color } : null;
}

function nameTaken(account: DemoAccount, keyword: string, name: string): boolean {
	return account.labels.some((label) => label.keyword !== keyword && label.name.toLowerCase() === name.toLowerCase());
}

on("GET", "/api/v1/labels", ({ account }) => json({ labels: labelSummaries(account) }));

on("POST", "/api/v1/labels", async (context) => {
	const fields = await input(context);
	if (!fields) return failure(400, "Give the label a name of up to 40 characters and a color");
	const keyword = keywordForLabel(fields.name);
	if (!keyword) return failure(400, "Choose a shorter name, or one that does not start with $");
	if (context.account.labels.some((label) => label.keyword === keyword) || nameTaken(context.account, keyword, fields.name))
		return failure(409, "There is already a label with this name");
	if (context.account.labels.length >= MAX_LABELS) return failure(409, `A mailbox can have up to ${MAX_LABELS} labels`);
	const label = { keyword, ...fields };
	context.account.labels.push(label);
	return json({ label }, 201);
});

on("PUT", "/api/v1/labels/:keyword", async (context) => {
	const keyword = context.params.keyword ?? "";
	const fields = await input(context);
	if (!isLabelKeyword(keyword)) return failure(404, "Label not found");
	if (!fields) return failure(400, "Give the label a name of up to 40 characters and a color");
	if (nameTaken(context.account, keyword, fields.name)) return failure(409, "There is already a label with this name");
	const label = { keyword, ...fields };
	context.account.labels = context.account.labels.some((item) => item.keyword === keyword)
		? context.account.labels.map((item) => (item.keyword === keyword ? label : item))
		: [...context.account.labels, label];
	return json({ label });
});

on("DELETE", "/api/v1/labels/:keyword", (context) => {
	const keyword = context.params.keyword ?? "";
	const before = context.account.labels.length;
	context.account.labels = context.account.labels.filter((label) => label.keyword !== keyword);
	let messages = 0;

	for (const message of context.account.messages) {
		if (message.flags.includes(keyword)) {
			message.flags = message.flags.filter((flag) => flag !== keyword);
			messages += 1;
		}
	}

	return before === context.account.labels.length && messages === 0 ? failure(404, "Label not found") : json({ success: true, messages });
});
