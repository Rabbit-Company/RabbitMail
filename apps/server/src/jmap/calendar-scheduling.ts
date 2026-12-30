import { type SchedulingMessage } from "@rabbitmail/protocol";
import { composeMessage } from "./compose.ts";
import type { JmapCall } from "./types.ts";

export { isOrigin, mailboxOf, schedulingMessages, type SchedulingMessage } from "@rabbitmail/protocol";

export async function sendSchedulingMessages(call: JmapCall, messages: SchedulingMessage[]): Promise<string | null> {
	const submission = call.services.mailSubmission;

	if (messages.length === 0) {
		return null;
	}

	if (!submission) {
		return "This server does not send mail";
	}

	for (const message of messages) {
		const now = new Date();
		const raw = await composeMessage(
			{
				from: [{ email: message.from }],
				to: message.to.map((email) => ({ email })),
				subject: message.subject,
				bodyStructure: {
					type: "multipart/alternative",
					subParts: [
						{ type: "text/plain", partId: "text" },
						{ type: "text/calendar", partId: "calendar", "header:Content-Type:asRaw": ` text/calendar; charset=utf-8; method=${message.method}` },
					],
				},
				bodyValues: { text: { value: message.text }, calendar: { value: message.ical } },
			},
			{ blob: async () => null, now, domain: message.from.slice(message.from.lastIndexOf("@") + 1) },
		).catch(() => null);

		if (!raw) {
			return "The message for the guests could not be written";
		}

		const result = await submission.submit(call.identity, message.to, raw, now);

		if (!result.accepted) {
			return result.message;
		}
	}

	return null;
}
