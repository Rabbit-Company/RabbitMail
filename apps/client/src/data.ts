import type { CalendarEvent, MailAnalysis } from "@rabbitmail/protocol";
export interface MailAccount {
	id: string;
	address: string;
	label: string;
	color: string;
	initials: string;
}

export interface MailProfile {
	id: string;
	name: string;
	initials: string;
	color: string;
	accountIds: string[];
}

export interface MailMessage {
	id: string;
	accountId: string;
	sender: string;
	senderAddress: string;
	recipients: string[];
	cc?: string[];
	replyTo?: string;
	messageId?: string;
	inReplyTo?: string;
	references?: string[];
	html?: string;
	attachments?: Array<{ name: string; size: string }>;
	calendarInvite?: { event: CalendarEvent; ical: string; method: "request" | "reply" | "cancel" | "" };
	indexed?: boolean;
	connected?: boolean;
	unsubscribe?: { oneClick?: string; web?: string; mailto?: string };
	sortTime?: number;
	dateTime?: number;
	subject: string;
	preview: string;
	body: string[];
	time: string;
	date: string;
	unread: boolean;
	starred: boolean;
	encrypted: boolean;
	attachment?: {
		name: string;
		size: string;
	};
	folder: string;
	labels?: string[];
	analysis?: MailAnalysis;
}
