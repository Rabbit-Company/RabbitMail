const STORAGE_KEY = "rabbitmail.conversations";

export interface ThreadedMessage {
	id: string;
	accountId: string;
	folder: string;
	messageId?: string;
	inReplyTo?: string;
	references?: string[];
	sortTime?: number;
}

export function conversationViewEnabled(): boolean {
	try {
		return localStorage.getItem(STORAGE_KEY) !== "off";
	} catch {
		return true;
	}
}

export function setConversationView(enabled: boolean): void {
	try {
		localStorage.setItem(STORAGE_KEY, enabled ? "on" : "off");
	} catch {
		return;
	}
}

function normalized(value: string): string {
	return value.trim().toLowerCase();
}

export function conversationKeys(messages: readonly ThreadedMessage[]): Map<string, string> {
	const parent = new Map<string, string>();

	const find = (node: string): string => {
		let current = node;

		while (parent.get(current) !== current) {
			const next = parent.get(current) ?? current;
			parent.set(current, parent.get(next) ?? next);
			current = next;
		}

		return current;
	};

	const add = (node: string): void => {
		if (!parent.has(node)) {
			parent.set(node, node);
		}
	};

	const join = (left: string, right: string): void => {
		add(left);
		add(right);
		const a = find(left);
		const b = find(right);

		if (a !== b) {
			parent.set(b, a);
		}
	};

	for (const message of messages) {
		const self = `message:${message.id}`;
		add(self);
		const linked = [message.messageId, message.inReplyTo, ...(message.references ?? [])].filter((value): value is string => Boolean(value?.trim()));

		for (const value of linked) {
			join(self, `${message.accountId}\n${normalized(value)}`);
		}
	}

	const keys = new Map<string, string>();

	for (const message of messages) {
		keys.set(message.id, find(`message:${message.id}`));
	}

	return keys;
}

export interface Conversation<T extends ThreadedMessage> {
	id: string;
	members: T[];
	inFolder: T[];
	latest: T;
}

function pulledInto(folder: string, member: string): boolean {
	if (folder === "trash" || folder === "junk") {
		return member === folder;
	}

	return member !== "trash" && member !== "junk" && member !== "drafts";
}

export function groupConversations<T extends ThreadedMessage>(listed: readonly T[], all: readonly T[], folder: string): Array<Conversation<T>> {
	const keys = conversationKeys(all);
	const groups = new Map<string, T[]>();

	for (const message of all) {
		if (!pulledInto(folder, message.folder)) {
			continue;
		}

		const key = keys.get(message.id) ?? message.id;
		const group = groups.get(key);

		if (group) {
			group.push(message);
		} else {
			groups.set(key, [message]);
		}
	}

	const seen = new Set<string>();
	const conversations: Array<Conversation<T>> = [];

	for (const message of listed) {
		const key = keys.get(message.id) ?? message.id;

		if (seen.has(key)) {
			continue;
		}

		seen.add(key);
		const listedIds = new Set(listed.filter((item) => (keys.get(item.id) ?? item.id) === key).map((item) => item.id));
		const members = unique([...(groups.get(key) ?? [message])], listedIds).sort((left, right) => (left.sortTime ?? 0) - (right.sortTime ?? 0));
		const inFolder = members.filter((item) => listedIds.has(item.id));
		const latest = members.at(-1) ?? message;
		conversations.push({ id: (inFolder.at(-1) ?? message).id, members, inFolder: inFolder.length > 0 ? inFolder : [message], latest });
	}

	return conversations.sort((left, right) => (right.latest.sortTime ?? 0) - (left.latest.sortTime ?? 0));
}

function unique<T extends ThreadedMessage>(members: T[], preferred: Set<string>): T[] {
	const chosen = new Map<string, T>();
	const rest: T[] = [];

	for (const member of members) {
		const messageId = member.messageId ? normalized(member.messageId) : "";

		if (!messageId) {
			rest.push(member);
			continue;
		}

		const existing = chosen.get(messageId);

		if (!existing || (!preferred.has(existing.id) && preferred.has(member.id))) {
			chosen.set(messageId, member);
		}
	}

	return [...chosen.values(), ...rest];
}
