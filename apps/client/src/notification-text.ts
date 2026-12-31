export interface PushPayload {
	type: "mail" | "test";
	mailbox: string;
	count?: number;
	source?: string;
	from?: string;
	subject?: string;
	reason?: "snooze" | "follow-up";
}

export function parsePushPayload(value: unknown): PushPayload | null {
	if (typeof value !== "object" || value === null) {
		return null;
	}

	const item = value as Record<string, unknown>;
	const text = (key: string) => (typeof item[key] === "string" ? (item[key] as string).slice(0, 320) : undefined);
	const mailbox = text("mailbox");

	if ((item.type !== "mail" && item.type !== "test") || !mailbox) {
		return null;
	}

	const count = typeof item.count === "number" && Number.isInteger(item.count) && item.count > 0 ? item.count : 1;
	const source = text("source");
	const from = text("from");
	const subject = text("subject");
	const reason = item.reason === "snooze" || item.reason === "follow-up" ? item.reason : undefined;
	return {
		type: item.type,
		mailbox,
		count,
		...(source && { source }),
		...(from !== undefined && { from }),
		...(subject !== undefined && { subject }),
		...(reason && { reason }),
	};
}

type Values = Record<string, string | number>;

export interface NotificationWords {
	t(source: string, values?: Values): string;
	plural(count: number, one: string, other: string, values?: Values): string;
}

function fill(text: string, values: Values): string {
	return text.replace(/\{(\w+)\}/g, (match, name: string) => (Object.hasOwn(values, name) ? String(values[name]) : match));
}

const english: NotificationWords = {
	t: (source, values = {}) => fill(source, values),
	plural: (count, one, other, values = {}) => fill(count === 1 ? one : other, { count, ...values }),
};

export function notificationText(payload: PushPayload, { t, plural }: NotificationWords = english): { title: string; body: string } {
	const count = payload.count ?? 1;

	if (payload.type === "test") {
		return { title: "RabbitMail", body: t("Notifications work for {mailbox}", { mailbox: payload.mailbox }) };
	}

	if (payload.reason === "snooze") {
		return {
			title: count === 1 ? t("A snoozed message is back") : plural(count, "{count} snoozed message is back", "{count} snoozed messages are back"),
			body: payload.mailbox,
		};
	}

	if (payload.reason === "follow-up") {
		return {
			title: count === 1 ? t("No reply yet") : plural(count, "{count} message has no reply yet", "{count} messages have no reply yet"),
			body: payload.mailbox,
		};
	}

	if (payload.from) {
		return { title: payload.from, body: payload.subject || t("No subject") };
	}

	if (payload.source) {
		return {
			title:
				count === 1
					? t("New mail in {source}", { source: payload.source })
					: plural(count, "{count} new message in {source}", "{count} new messages in {source}", { source: payload.source }),
			body: payload.mailbox,
		};
	}

	return { title: count === 1 ? t("New mail") : plural(count, "{count} new message", "{count} new messages"), body: payload.mailbox };
}
