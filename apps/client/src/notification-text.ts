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

export function notificationText(payload: PushPayload): { title: string; body: string } {
	const count = payload.count ?? 1;

	if (payload.type === "test") {
		return { title: "RabbitMail", body: `Notifications work for ${payload.mailbox}` };
	}

	if (payload.reason === "snooze") {
		return { title: count === 1 ? "A snoozed message is back" : `${count} snoozed messages are back`, body: payload.mailbox };
	}

	if (payload.reason === "follow-up") {
		return { title: count === 1 ? "No reply yet" : `${count} messages have no reply yet`, body: payload.mailbox };
	}

	if (payload.from) {
		return { title: payload.from, body: payload.subject || "No subject" };
	}

	if (payload.source) {
		return { title: count === 1 ? `New mail in ${payload.source}` : `${count} new messages in ${payload.source}`, body: payload.mailbox };
	}

	return { title: count === 1 ? "New mail" : `${count} new messages`, body: payload.mailbox };
}
