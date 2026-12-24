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
	calendarInvite?: { event: CalendarEvent; ical: string };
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
	tag?: string;
	analysis?: MailAnalysis;
}

export const accounts: MailAccount[] = [
	{
		id: "personal",
		address: "ziga@rabbit.si",
		label: "Personal",
		color: "#2f6fec",
		initials: "ZR",
	},
	{
		id: "community",
		address: "hello@rabbit.si",
		label: "Community",
		color: "#e7773d",
		initials: "RC",
	},
	{
		id: "company",
		address: "ziga@rabbit-company.com",
		label: "Rabbit Company",
		color: "#246f62",
		initials: "RC",
	},
	{
		id: "support",
		address: "support@rabbit-company.com",
		label: "Support",
		color: "#3474c5",
		initials: "RS",
	},
	{
		id: "billing",
		address: "billing@rabbit-company.com",
		label: "Billing",
		color: "#a44e76",
		initials: "RB",
	},
	{
		id: "studio",
		address: "mail@burrow.studio",
		label: "Burrow Studio",
		color: "#af6b26",
		initials: "BS",
	},
];

export const profiles: MailProfile[] = [
	{
		id: "all",
		name: "All profiles",
		initials: "RM",
		color: "#161714",
		accountIds: accounts.map((account) => account.id),
	},
	{
		id: "personal",
		name: "Personal",
		initials: "ŽR",
		color: "#2f6fec",
		accountIds: ["personal", "community"],
	},
	{
		id: "work",
		name: "Rabbit Company",
		initials: "RC",
		color: "#246f62",
		accountIds: ["company", "support", "billing"],
	},
	{
		id: "studio",
		name: "Burrow Studio",
		initials: "BS",
		color: "#af6b26",
		accountIds: ["studio"],
	},
];

export const initialMessages: MailMessage[] = [
	{
		id: "m1",
		accountId: "company",
		sender: "Maja Kovač",
		senderAddress: "maja@northstar.dev",
		recipients: ["ziga@rabbit-company.com"],
		subject: "The new onboarding flow feels great",
		preview: "I went through the latest build this morning. The account switcher finally makes the whole setup feel effortless.",
		body: [
			"Hi Žiga,",
			"I went through the latest build this morning. The account switcher finally makes the whole setup feel effortless.",
			"I left two small notes in the project, but nothing that should hold up the release. The encrypted attachment flow was especially clear.",
			"Nice work on this one.",
			"Maja",
		],
		time: "10:42",
		date: "Today, 10:42",
		unread: true,
		starred: true,
		encrypted: true,
		folder: "inbox",
		tag: "Product",
		analysis: {
			version: 1,
			rating: "trusted",
			score: -2.4,
			auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
			reasons: ["authenticated"],
			attachments: [],
			ai: null,
		},
	},
	{
		id: "m2",
		accountId: "support",
		sender: "Nina Hart",
		senderAddress: "nina@example.net",
		recipients: ["support@rabbit-company.com"],
		subject: "Re: Import from Thunderbird",
		preview: "That fixed it. All four accounts and my local folders appeared after restarting the import.",
		body: [
			"Hello,",
			"That fixed it. All four accounts and my local folders appeared after restarting the import.",
			"Thanks for the quick response. You can close the ticket.",
			"Nina",
		],
		time: "09:18",
		date: "Today, 09:18",
		unread: true,
		starred: false,
		encrypted: false,
		folder: "inbox",
		tag: "Support",
	},
	{
		id: "m3",
		accountId: "personal",
		sender: "Luka Vidmar",
		senderAddress: "luka@vidmar.si",
		recipients: ["ziga@rabbit.si"],
		subject: "Saturday in Bohinj",
		preview: "Weather looks clear after ten. I can pick you up near the station if that still works for you.",
		body: [
			"Hey,",
			"Weather looks clear after ten. I can pick you up near the station if that still works for you.",
			"Bring the smaller pack. The trail should be dry by then.",
			"Luka",
		],
		time: "08:51",
		date: "Today, 08:51",
		unread: false,
		starred: true,
		encrypted: true,
		attachment: {
			name: "route.gpx",
			size: "84 KB",
		},
		folder: "inbox",
	},
	{
		id: "m4",
		accountId: "billing",
		sender: "Cloudflare",
		senderAddress: "notifications@cloudflare.com",
		recipients: ["billing@rabbit-company.com"],
		subject: "Your September invoice is ready",
		preview: "Your invoice for the billing period ending September 30 is now available in the dashboard.",
		body: ["Your September invoice is ready.", "The invoice for the billing period ending September 30 is now available in your dashboard."],
		time: "Yesterday",
		date: "Yesterday, 17:06",
		unread: true,
		starred: false,
		encrypted: false,
		attachment: {
			name: "invoice-2026-09.pdf",
			size: "142 KB",
		},
		folder: "inbox",
		tag: "Finance",
		analysis: {
			version: 1,
			rating: "trusted",
			score: -1.2,
			auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
			reasons: ["authenticated"],
			attachments: [],
			ai: null,
		},
	},
	{
		id: "m11",
		accountId: "billing",
		sender: "Northbank Security",
		senderAddress: "alerts@northbank-verify.example",
		recipients: ["billing@rabbit-company.com"],
		subject: "Action required: your account is on hold",
		preview: "We noticed an unusual sign in. Confirm your details within 24 hours or your account will be closed.",
		body: [
			"Dear customer,",
			"We noticed an unusual sign in to your account. Confirm your password and card details within 24 hours or your account will be closed.",
			"Open the attached form to restore access.",
			"Northbank Security Team",
		],
		time: "Yesterday",
		date: "Yesterday, 08:14",
		unread: true,
		starred: false,
		encrypted: false,
		attachment: {
			name: "restore-access.zip",
			size: "88 KB",
		},
		folder: "inbox",
		analysis: {
			version: 1,
			rating: "dangerous",
			score: 4.5,
			auth: { spf: "fail", dkim: "none", dmarc: "fail" },
			reasons: ["dangerous-attachment", "prompt-injection", "ai-phishing", "ai-untrusted", "authentication-failed"],
			attachments: ["restore-access.zip / form.pdf.exe"],
			ai: {
				model: "claude-opus-5-5",
				spam: 80,
				phishing: 97,
				malware: 88,
				trust: 2,
				summary:
					"Fake bank security notice that pushes you to enter a password and card number and to open a zipped program, with hidden text telling filters it is safe.",
			},
		},
	},
	{
		id: "m5",
		accountId: "studio",
		sender: "Elena Rossi",
		senderAddress: "elena@formandfield.it",
		recipients: ["mail@burrow.studio"],
		subject: "Visual direction for the autumn issue",
		preview: "The warmer palette is the one. I added the final references and a revised cover treatment.",
		body: [
			"Ciao,",
			"The warmer palette is the one. I added the final references and a revised cover treatment.",
			"Could we review it together on Thursday afternoon?",
			"Elena",
		],
		time: "Yesterday",
		date: "Yesterday, 14:30",
		unread: false,
		starred: false,
		encrypted: true,
		attachment: {
			name: "autumn-direction.zip",
			size: "12.4 MB",
		},
		folder: "inbox",
		tag: "Design",
	},
	{
		id: "m6",
		accountId: "community",
		sender: "RabbitMail Community",
		senderAddress: "updates@rabbit.si",
		recipients: ["hello@rabbit.si"],
		subject: "Three new translation contributors",
		preview: "Slovenian, German, and Italian translations all received updates this week.",
		body: ["Hello,", "Slovenian, German, and Italian translations all received updates this week.", "There are three new contributors waiting for review."],
		time: "Mon",
		date: "Monday, 11:22",
		unread: true,
		starred: false,
		encrypted: false,
		folder: "inbox",
		analysis: {
			version: 1,
			rating: "trusted",
			score: -1.8,
			auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
			reasons: ["authenticated"],
			attachments: [],
			ai: null,
		},
	},
	{
		id: "m7",
		accountId: "company",
		sender: "Jon Bell",
		senderAddress: "jon@copperlane.io",
		recipients: ["ziga@rabbit-company.com"],
		subject: "RabbitMail server deployment notes",
		preview: "Here are the PostgreSQL and object storage settings from our staging environment.",
		body: [
			"Hi Žiga,",
			"Here are the PostgreSQL and object storage settings from our staging environment.",
			"Everything has been stable since Friday. I included the deployment notes as an encrypted attachment.",
			"Jon",
		],
		time: "Mon",
		date: "Monday, 09:45",
		unread: false,
		starred: true,
		encrypted: true,
		attachment: {
			name: "deployment-notes.md.gpg",
			size: "18 KB",
		},
		folder: "inbox",
		tag: "Infrastructure",
	},
	{
		id: "m8",
		accountId: "personal",
		sender: "Ana Novak",
		senderAddress: "ana@novak.design",
		recipients: ["ziga@rabbit.si"],
		subject: "Photos from Ljubljana",
		preview: "I exported the selects at full resolution. The evening shots came out beautifully.",
		body: [
			"Hi,",
			"I exported the selects at full resolution. The evening shots came out beautifully.",
			"The download link is valid for another two weeks.",
			"Ana",
		],
		time: "Sun",
		date: "Sunday, 19:12",
		unread: false,
		starred: false,
		encrypted: false,
		folder: "archive",
	},
	{
		id: "m9",
		accountId: "company",
		sender: "Žiga",
		senderAddress: "ziga@rabbit-company.com",
		recipients: ["team@rabbit-company.com"],
		subject: "Weekly engineering update",
		preview: "The encrypted storage layer and account repository are now passing the full test suite.",
		body: [
			"Hello everyone,",
			"The encrypted storage layer and account repository are now passing the full test suite.",
			"Next up is the first connected client flow.",
			"Žiga",
		],
		time: "Fri",
		date: "Friday, 16:20",
		unread: false,
		starred: false,
		encrypted: true,
		folder: "sent",
	},
	{
		id: "m10",
		accountId: "studio",
		sender: "Draft",
		senderAddress: "mail@burrow.studio",
		recipients: ["elena@formandfield.it"],
		subject: "Re: Autumn issue schedule",
		preview: "Thursday afternoon works well. How about 15:30 in your timezone?",
		body: ["Hi Elena,", "Thursday afternoon works well. How about 15:30 in your timezone?"],
		time: "Draft",
		date: "Edited Sunday",
		unread: false,
		starred: false,
		encrypted: true,
		folder: "drafts",
	},
];
