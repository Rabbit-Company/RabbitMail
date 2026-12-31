import type { MailAnalysis } from "@rabbitmail/protocol";
import { encodedWords, rfc5322Date } from "./mime-compose.ts";

export interface DemoAttachment {
	name: string;
	type: string;
	content: string;
}

export interface DemoSeed {
	key: string;
	folder: string;
	flags: string[];
	minutesAgo: number;
	from: { name: string; address: string };
	to: string[];
	cc?: string[];
	subject: string;
	text: string[];
	html?: string;
	attachments?: DemoAttachment[];
	calendar?: string;
	inReplyTo?: string;
	references?: string[];
	list?: { id: string; unsubscribe: string };
	analysis?: MailAnalysis;
	snoozeUntil?: number;
	followUpDueMinutesAgo?: number;
}

export interface DemoPerson {
	slot: string;
	id: string;
	email: string;
	displayName: string;
	shared?: { role: "read" | "reply" | "manage"; memberSlot: string };
	seeds: DemoSeed[];
}

const encoder = new TextEncoder();
const HOUR = 60;
const DAY = 24 * HOUR;

function base64(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary);
}

function lines(value: string): string {
	return (value.match(/.{1,76}/gu) ?? []).join("\r\n");
}

function text(value: string): string {
	return base64(encoder.encode(value));
}

function trusted(score: number): MailAnalysis {
	return { version: 1, rating: "trusted", score, auth: { spf: "pass", dkim: "pass", dmarc: "pass" }, reasons: ["authenticated"], attachments: [], ai: null };
}

function neutral(score: number): MailAnalysis {
	return { version: 1, rating: "neutral", score, auth: { spf: "pass", dkim: "none", dmarc: "none" }, reasons: [], attachments: [], ai: null };
}

function icsTime(date: Date): string {
	return date
		.toISOString()
		.replace(/[-:]/gu, "")
		.replace(/\.\d{3}/u, "");
}

function nextWeekday(day: number, hour: number, minute = 0): Date {
	const date = new Date();
	date.setHours(hour, minute, 0, 0);
	date.setDate(date.getDate() + ((day - date.getDay() + 7) % 7 || 7));
	return date;
}

function invite(uid: string, summary: string, location: string, start: Date, minutes: number, organizer: [string, string], attendees: string[]): string {
	const end = new Date(start.valueOf() + minutes * 60_000);
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//RabbitMail//Demo//EN",
		"METHOD:REQUEST",
		"BEGIN:VEVENT",
		`UID:${uid}`,
		`DTSTAMP:${icsTime(new Date())}`,
		`DTSTART:${icsTime(start)}`,
		`DTEND:${icsTime(end)}`,
		`SUMMARY:${summary}`,
		`LOCATION:${location}`,
		`ORGANIZER;CN=${organizer[0]}:mailto:${organizer[1]}`,
		...attendees.map((address) => `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${address}`),
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

function pdf(title: string, rows: string[]): string {
	const escaped = (value: string) => value.replace(/[\\()]/gu, (match) => `\\${match}`);
	const stream = ["BT /F1 20 Tf 56 760 Td", `(${escaped(title)}) Tj`, "/F1 12 Tf", ...rows.map((row) => `0 -24 Td (${escaped(row)}) Tj`), "ET"].join("\n");
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
	];
	let body = "%PDF-1.4\n";
	const offsets: number[] = [];

	objects.forEach((object, index) => {
		offsets.push(body.length);
		body += `${index + 1} 0 obj\n${object}\nendobj\n`;
	});

	const xref = body.length;
	body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
	body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return text(body);
}

const EMPTY_ZIP = base64(new Uint8Array([0x50, 0x4b, 0x05, 0x06, ...new Array<number>(18).fill(0)]));

function htmlLetter(paragraphs: string[], accent: string, heading: string, button?: { label: string; href: string }): string {
	const escaped = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
	return `<!DOCTYPE html><html><body style="margin:0;background:#f4f5f7;font-family:Helvetica,Arial,sans-serif;color:#1d2230"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:28px 12px"><table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden"><tr><td style="background:${accent};padding:26px 30px;color:#ffffff;font-size:22px;font-weight:bold">${escaped(heading)}</td></tr><tr><td style="padding:26px 30px;font-size:15px;line-height:1.6">${paragraphs.map((paragraph) => `<p style="margin:0 0 14px">${escaped(paragraph)}</p>`).join("")}${button ? `<p style="margin:22px 0 6px"><a href="${escaped(button.href)}" style="background:${accent};color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:8px;display:inline-block;font-weight:bold">${escaped(button.label)}</a></p>` : ""}</td></tr></table></td></tr></table></body></html>`;
}

function personal(): DemoPerson {
	const me = "mila@meadow.example";
	const dinner = nextWeekday(5, 19, 30);
	return {
		slot: "demomila01",
		id: "6f1c1a52-8d3e-4b71-9a52-0c41d6a1b001",
		email: me,
		displayName: "Mila Kranjc",
		seeds: [
			{
				key: "bohinj-ask",
				folder: "Sent",
				flags: ["\\Seen", "trips"],
				minutesAgo: 2 * DAY + 3 * HOUR,
				from: { name: "Mila Kranjc", address: me },
				to: ["luka@vidmar.example"],
				subject: "Saturday in Bohinj?",
				text: ["Hi Luka,", "Are you still up for the hike on Saturday? I can take the early train and meet you in Bohinjska Bistrica.", "Mila"],
			},
			{
				key: "bohinj-reply",
				folder: "INBOX",
				flags: ["trips"],
				minutesAgo: 25,
				from: { name: "Luka Vidmar", address: "luka@vidmar.example" },
				to: [me],
				subject: "Re: Saturday in Bohinj?",
				inReplyTo: "bohinj-ask",
				text: [
					"Hey Mila,",
					"Weather looks clear after ten. I can pick you up near the station at 9:40 if that still works for you.",
					"I attached the route. It is about five hours with a long lunch at the hut. Bring the smaller pack, the trail should be dry by then.",
					"Luka",
				],
				attachments: [
					{
						name: "vogel-loop.gpx",
						type: "application/gpx+xml",
						content: text(
							'<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="RabbitMail demo" xmlns="http://www.topografix.com/GPX/1/1">\n  <trk><name>Vogel loop</name><trkseg>\n    <trkpt lat="46.2743" lon="13.9389"><ele>540</ele></trkpt>\n    <trkpt lat="46.2601" lon="13.8462"><ele>1535</ele></trkpt>\n    <trkpt lat="46.2488" lon="13.8179"><ele>1922</ele></trkpt>\n  </trkseg></trk>\n</gpx>\n',
						),
					},
				],
				analysis: trusted(-2.1),
			},
			{
				key: "release-news",
				folder: "INBOX",
				flags: [],
				minutesAgo: 2 * HOUR + 10,
				from: { name: "RabbitMail Community", address: "updates@rabbit.si" },
				to: [me],
				subject: "What is new in RabbitMail this month",
				list: { id: "RabbitMail updates <updates.rabbit.si>", unsubscribe: "https://rabbit.si/unsubscribe/demo" },
				text: [
					"Hello Mila,",
					"This month brought direct IMAP and SMTP accounts to the desktop and Android apps, an unread count on the app icon and a web app you can add to your iPhone Home Screen.",
					"You can now also drag the mailboxes on the left into the order you like.",
					"Thank you to the translators and everyone who reported bugs.",
				],
				html: htmlLetter(
					[
						"Hello Mila,",
						"This month brought direct IMAP and SMTP accounts to the desktop and Android apps, an unread count on the app icon and a web app you can add to your iPhone Home Screen.",
						"You can now also drag the mailboxes on the left into the order you like.",
						"Thank you to the translators and everyone who reported bugs.",
					],
					"#2f6fec",
					"What is new in RabbitMail",
					{ label: "Read the release notes", href: "https://rabbit.si/" },
				),
				analysis: trusted(-1.8),
			},
			{
				key: "dinner-invite",
				folder: "INBOX",
				flags: ["family"],
				minutesAgo: 5 * HOUR,
				from: { name: "Ana Novak", address: "ana@novak.example" },
				to: [me, "luka@vidmar.example"],
				subject: `Dinner on ${dinner.toLocaleDateString("en", { weekday: "long" })}`,
				text: [
					"Hi both,",
					"I booked a table at the little place by the river. I sent a calendar invite so it does not get lost in your inboxes.",
					"See you there,",
					"Ana",
				],
				calendar: invite(
					"dinner-demo@novak.example",
					"Dinner by the river",
					"Gostilna Ob reki",
					dinner,
					150,
					["Ana Novak", "ana@novak.example"],
					[me, "luka@vidmar.example"],
				),
				analysis: trusted(-1.5),
			},
			{
				key: "photos",
				folder: "INBOX",
				flags: ["\\Seen", "\\Flagged", "family"],
				minutesAgo: 9 * HOUR,
				from: { name: "Ana Novak", address: "ana@novak.example" },
				to: [me],
				subject: "Photos from Ljubljana",
				text: [
					"Hi Mila,",
					"I exported the selects at full resolution. The evening shots by the Triple Bridge came out beautifully.",
					"The download link is valid for another two weeks, so grab them when you have a minute.",
					"Ana",
				],
				analysis: trusted(-1.9),
			},
			{
				key: "phishing",
				folder: "INBOX",
				flags: [],
				minutesAgo: DAY + 2 * HOUR,
				from: { name: "Northbank Security", address: "alerts@northbank-verify.example" },
				to: [me],
				subject: "Action required: your account is on hold",
				text: [
					"Dear customer,",
					"We noticed an unusual sign in to your account. Confirm your password and card details within 24 hours or your account will be closed.",
					"Open the attached form to restore access.",
					"Northbank Security Team",
				],
				attachments: [{ name: "restore-access.zip", type: "application/zip", content: EMPTY_ZIP }],
				analysis: {
					version: 1,
					rating: "dangerous",
					score: 14.2,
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
				key: "heating",
				folder: "Sent",
				flags: ["\\Seen"],
				minutesAgo: 4 * DAY,
				from: { name: "Mila Kranjc", address: me },
				to: ["office@lipa-apartments.example"],
				subject: "Heating in flat 12",
				text: [
					"Hello,",
					"The radiators in the bedroom of flat 12 have been cold since Monday. Could someone take a look this week?",
					"I am home every afternoon after four.",
					"Thank you,",
					"Mila Kranjc",
				],
				followUpDueMinutesAgo: 3 * HOUR,
			},
			{
				key: "passport",
				folder: "Snoozed",
				flags: ["\\Seen"],
				minutesAgo: 3 * DAY,
				from: { name: "City Services", address: "noreply@city-services.example" },
				to: [me],
				subject: "Your passport expires in two months",
				text: [
					"Dear Mila Kranjc,",
					"Your passport expires in two months. Book an appointment online to renew it in time for your summer travel.",
					"City Services",
				],
				snoozeUntil: 18 * HOUR,
				analysis: trusted(-0.9),
			},
			{
				key: "lisbon",
				folder: "Travel",
				flags: ["\\Seen", "trips", "receipts"],
				minutesAgo: 6 * DAY,
				from: { name: "Skyway Travel", address: "bookings@skyway.example" },
				to: [me],
				subject: "Your trip to Lisbon is confirmed",
				text: ["Hello Mila,", "Your flights and hotel in Lisbon are confirmed. Booking reference SKY4821.", "Have a great trip!"],
				html: htmlLetter(
					["Hello Mila,", "Your flights and hotel in Lisbon are confirmed.", "Booking reference: SKY4821", "Have a great trip!"],
					"#0f8a7e",
					"Booking confirmed",
				),
				attachments: [
					{
						name: "itinerary-SKY4821.pdf",
						type: "application/pdf",
						content: pdf("Itinerary SKY4821", ["Ljubljana to Lisbon", "Hotel Alfama, 4 nights", "Passenger: Mila Kranjc"]),
					},
				],
				analysis: trusted(-1.1),
			},
			{
				key: "book-club",
				folder: "Archive",
				flags: ["\\Seen"],
				minutesAgo: 11 * DAY,
				from: { name: "Ana Novak", address: "ana@novak.example" },
				to: [me],
				subject: "Book club: next pick",
				text: ["Hi,", "We voted and the next book is a short one, so nobody has an excuse this time.", "Same place, first Thursday of the month.", "Ana"],
				analysis: trusted(-1.4),
			},
			{
				key: "cruise",
				folder: "Junk",
				flags: [],
				minutesAgo: 2 * DAY + 5 * HOUR,
				from: { name: "Prize Center", address: "winner@prize-center.example" },
				to: [me],
				subject: "Congratulations, you won a free cruise",
				text: ["You have been selected for a free Mediterranean cruise.", "Reply with your address and a small processing fee to claim your prize."],
				analysis: {
					version: 1,
					rating: "suspicious",
					score: 9.4,
					auth: { spf: "pass", dkim: "none", dmarc: "fail" },
					reasons: ["high-spam-score", "ai-spam"],
					attachments: [],
					ai: { model: "claude-opus-5-5", spam: 96, phishing: 41, malware: 0, trust: 8, summary: "Prize scam that asks for a processing fee." },
				},
			},
			{
				key: "gift-draft",
				folder: "Drafts",
				flags: ["\\Seen", "\\Draft"],
				minutesAgo: 7 * HOUR,
				from: { name: "Mila Kranjc", address: me },
				to: ["luka@vidmar.example"],
				subject: "Gift for Ana",
				text: ["Hi Luka,", "What do you think about getting Ana a print of one of her own photos, framed?"],
			},
		],
	};
}

function work(): DemoPerson {
	const me = "mila@copperlane.example";
	const planning = nextWeekday(2, 10);
	return {
		slot: "demomila02",
		id: "6f1c1a52-8d3e-4b71-9a52-0c41d6a1b002",
		email: me,
		displayName: "Mila Kranjc",
		seeds: [
			{
				key: "onboarding",
				folder: "INBOX",
				flags: ["\\Flagged", "$label1"],
				minutesAgo: 40,
				from: { name: "Maja Kovač", address: "maja@northstar.example" },
				to: [me],
				subject: "The new onboarding flow feels great",
				text: [
					"Hi Mila,",
					"I went through the latest build this morning. The account switcher finally makes the whole setup feel effortless.",
					"I left two small notes in the tracker, but nothing that should hold up the release.",
					"Nice work on this one.",
					"Maja",
				],
				analysis: trusted(-2.4),
			},
			{
				key: "deploy",
				folder: "INBOX",
				flags: [],
				minutesAgo: 3 * HOUR,
				from: { name: "Jon Bell", address: "jon@copperlane.example" },
				to: [me],
				subject: "Server deployment notes",
				text: [
					"Hi Mila,",
					"Here are the PostgreSQL and object storage settings from our staging environment. Everything has been stable since Friday.",
					"Notes are attached.",
					"Jon",
				],
				attachments: [
					{
						name: "deployment-notes.md",
						type: "text/markdown",
						content: text(
							"# Staging deployment\n\n- PostgreSQL 18 with daily backups\n- Object storage in the same region\n- TLS certificates renew on their own\n- Health checks every 30 seconds\n",
						),
					},
				],
				analysis: trusted(-2),
			},
			{
				key: "autumn-1",
				folder: "INBOX",
				flags: ["\\Seen", "clients"],
				minutesAgo: DAY + 4 * HOUR,
				from: { name: "Elena Rossi", address: "elena@formandfield.example" },
				to: [me],
				subject: "Visual direction for the autumn issue",
				text: [
					"Ciao Mila,",
					"I put together two directions for the autumn issue. One is cool and quiet, the other uses the warmer palette we talked about.",
					"Which one feels closer to what you had in mind?",
					"Elena",
				],
				analysis: trusted(-1.7),
			},
			{
				key: "autumn-2",
				folder: "Sent",
				flags: ["\\Seen", "clients"],
				minutesAgo: 22 * HOUR,
				from: { name: "Mila Kranjc", address: me },
				to: ["elena@formandfield.example"],
				subject: "Re: Visual direction for the autumn issue",
				inReplyTo: "autumn-1",
				text: ["Hi Elena,", "The warmer palette, without a doubt. Could you send a revised cover with it?", "Mila"],
			},
			{
				key: "autumn-3",
				folder: "INBOX",
				flags: ["clients"],
				minutesAgo: 6 * HOUR,
				from: { name: "Elena Rossi", address: "elena@formandfield.example" },
				to: [me],
				subject: "Re: Visual direction for the autumn issue",
				inReplyTo: "autumn-2",
				references: ["autumn-1", "autumn-2"],
				text: ["Here it is. I also tightened the type on the cover.", "Could we review it together on Thursday afternoon?", "Elena"],
				attachments: [{ name: "autumn-cover.pdf", type: "application/pdf", content: pdf("Autumn issue cover", ["Warm palette", "Revised type", "Version 3"]) }],
				analysis: trusted(-1.7),
			},
			{
				key: "invoice",
				folder: "INBOX",
				flags: ["\\Seen", "finance"],
				minutesAgo: DAY + 7 * HOUR,
				from: { name: "Ledgerly", address: "billing@ledgerly.example" },
				to: [me],
				subject: "Invoice INV-2026-1204 is ready",
				text: ["Hello,", "Your invoice for the billing period ending November 30 is attached.", "Ledgerly"],
				attachments: [
					{
						name: "INV-2026-1204.pdf",
						type: "application/pdf",
						content: pdf("Invoice INV-2026-1204", ["Team plan, 12 seats", "Total: 240.00 EUR", "Paid by card"]),
					},
				],
				analysis: trusted(-1.2),
			},
			{
				key: "planning",
				folder: "INBOX",
				flags: ["\\Seen"],
				minutesAgo: 2 * DAY,
				from: { name: "Maja Kovač", address: "maja@northstar.example" },
				to: [me, "jon@copperlane.example"],
				subject: "Quarterly planning",
				text: ["Hi both,", "Let us plan the next quarter together. I will bring the roadmap draft.", "Maja"],
				calendar: invite(
					"planning-demo@northstar.example",
					"Quarterly planning",
					"Video call",
					planning,
					60,
					["Maja Kovač", "maja@northstar.example"],
					[me, "jon@copperlane.example"],
				),
				analysis: trusted(-2.2),
			},
			{
				key: "ci",
				folder: "INBOX",
				flags: ["\\Seen"],
				minutesAgo: 2 * DAY + 3 * HOUR,
				from: { name: "Pipeline CI", address: "ci@pipeline.example" },
				to: [me],
				subject: "Build passed on main",
				list: { id: "Pipeline notifications <builds.pipeline.example>", unsubscribe: "https://pipeline.example/unsubscribe/demo" },
				text: ["All 752 tests passed on main in 4 minutes 12 seconds."],
				html: htmlLetter(["All 752 tests passed on main in 4 minutes 12 seconds.", "Commit: Add mailbox reordering"], "#2b9348", "Build passed"),
				analysis: neutral(0.3),
			},
			{
				key: "weekly",
				folder: "Sent",
				flags: ["\\Seen"],
				minutesAgo: 3 * DAY + 2 * HOUR,
				from: { name: "Mila Kranjc", address: me },
				to: ["team@copperlane.example"],
				subject: "Weekly engineering update",
				text: [
					"Hello everyone,",
					"The encrypted storage layer and the account repository now pass the full test suite.",
					"Next up is the first connected client flow.",
					"Mila",
				],
			},
			{
				key: "contract",
				folder: "Archive",
				flags: ["\\Seen", "finance", "clients"],
				minutesAgo: 9 * DAY,
				from: { name: "Jon Bell", address: "jon@copperlane.example" },
				to: [me],
				subject: "Signed contract",
				text: ["Hi Mila,", "The signed contract is in the shared drive. Nothing else needed from you.", "Jon"],
				analysis: trusted(-2),
			},
		],
	};
}

function support(): DemoPerson {
	const me = "support@copperlane.example";
	return {
		slot: "demosupport",
		id: "6f1c1a52-8d3e-4b71-9a52-0c41d6a1b003",
		email: me,
		displayName: "Copperlane Support",
		shared: { role: "reply", memberSlot: "demomila02" },
		seeds: [
			{
				key: "import-1",
				folder: "INBOX",
				flags: ["\\Seen", "bug"],
				minutesAgo: 3 * DAY,
				from: { name: "Nina Hart", address: "nina@hart.example" },
				to: [me],
				subject: "Import from Thunderbird",
				text: ["Hello,", "I started the import from Thunderbird but only two of my four accounts showed up. Is there something I missed?", "Nina"],
				analysis: trusted(-1.3),
			},
			{
				key: "import-2",
				folder: "Sent",
				flags: ["\\Seen", "bug"],
				minutesAgo: 2 * DAY + 20 * HOUR,
				from: { name: "Copperlane Support", address: me },
				to: ["nina@hart.example"],
				subject: "Re: Import from Thunderbird",
				inReplyTo: "import-1",
				text: [
					"Hi Nina,",
					"Restart the import and tick the local folders option as well. The other two accounts should follow.",
					"Mila from Copperlane Support",
				],
			},
			{
				key: "import-3",
				folder: "INBOX",
				flags: ["bug"],
				minutesAgo: 15,
				from: { name: "Nina Hart", address: "nina@hart.example" },
				to: [me],
				subject: "Re: Import from Thunderbird",
				inReplyTo: "import-2",
				references: ["import-1", "import-2"],
				text: [
					"That fixed it. All four accounts and my local folders appeared after restarting the import.",
					"Thanks for the quick response. You can close the ticket.",
					"Nina",
				],
				analysis: trusted(-1.3),
			},
			{
				key: "domain",
				folder: "INBOX",
				flags: [],
				minutesAgo: HOUR + 20,
				from: { name: "Tomás Ortega", address: "tomas@ortega.example" },
				to: [me],
				subject: "Can I use my own domain?",
				text: ["Hi,", "We would like to move our small office to your service. Can we keep using our own domain for mail?", "Tomás"],
				analysis: trusted(-1),
			},
			{
				key: "feature",
				folder: "INBOX",
				flags: ["\\Seen", "feature_request"],
				minutesAgo: DAY + HOUR,
				from: { name: "Priya Raman", address: "priya@raman.example" },
				to: [me],
				subject: "Feature request: snooze until next week",
				text: ["Hello,", "Snooze is my favorite feature. Could you add a preset for next Monday morning?", "Priya"],
				analysis: trusted(-1.1),
			},
		],
	};
}

export function demoPeople(): DemoPerson[] {
	return [personal(), work(), support()];
}

export const DEMO_ORIGIN = "https://demo.rabbitmail.invalid";

export function demoPeopleSlots(): Array<{ slot: string; email: string; accountId: string; shared: boolean }> {
	return demoPeople().map((person) => ({ slot: person.slot, email: person.email, accountId: person.id, shared: Boolean(person.shared) }));
}

export function demoMessageId(key: string, domain: string): string {
	return `<${key}.demo@${domain}>`;
}

export function demoRaw(seed: DemoSeed, recipient: string, date: Date, idOf: (key: string) => string): string {
	const domain = seed.from.address.split("@")[1] ?? "example.com";
	const local = recipient.split("@")[1] ?? "example.com";
	const outgoing = seed.analysis === undefined;
	const auth = seed.analysis?.auth;
	const dangerous = seed.analysis?.rating === "dangerous";
	const id = seed.key.replace(/[^a-z0-9]/giu, "").toUpperCase();
	const boundary = `demo-mixed-${seed.key}`;
	const alternative = `demo-alt-${seed.key}`;
	const stamp = (seconds: number) => rfc5322Date(new Date(date.valueOf() - seconds * 1000));
	const origin = dangerous ? { host: "vps-2231.cheap-hosting.example", address: "203.0.113.77" } : { host: `mail.${domain}`, address: "198.51.100.24" };
	const references = seed.references ?? (seed.inReplyTo ? [seed.inReplyTo] : []);
	const headers = [
		...(outgoing
			? []
			: [
					`Return-Path: <${dangerous ? "bounce@cheap-hosting.example" : `bounces@${domain}`}>`,
					`Received: from ${origin.host} (${origin.host} [${origin.address}])`,
					`\tby mx.${local} (RabbitMail) with ${dangerous ? "ESMTP" : "ESMTPS"} id ${id}7Q2`,
					`\t${dangerous ? "" : "(version=TLS1.3 cipher=TLS_AES_256_GCM_SHA384) "}for <${recipient}>; ${stamp(4)}`,
					`Authentication-Results: mx.${local};`,
					`\tspf=${auth?.spf ?? "none"} smtp.mailfrom=${dangerous ? "cheap-hosting.example" : domain};`,
					`\tdkim=${auth?.dkim ?? "none"}${auth?.dkim === "pass" ? ` header.d=${domain} header.s=rm2026` : ""};`,
					`\tdmarc=${auth?.dmarc ?? "none"} header.from=${domain}`,
					...(auth?.dkim === "pass"
						? [
								`DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=${domain}; s=rm2026;`,
								`\th=from:to:subject:date:message-id:mime-version:content-type;`,
								`\tbh=47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=;`,
								`\tb=dGhpcyBpcyBhIGRlbW8gc2lnbmF0dXJlIGFuZCBjYW5ub3QgYmUgdmVyaWZpZWQ=`,
							]
						: []),
				]),
		`Message-ID: ${idOf(seed.key)}`,
		`Date: ${stamp(0)}`,
		`From: ${encodedWords(seed.from.name)} <${seed.from.address}>`,
		`To: ${seed.to.map((address) => `<${address}>`).join(", ")}`,
		...(seed.cc && seed.cc.length > 0 ? [`Cc: ${seed.cc.map((address) => `<${address}>`).join(", ")}`] : []),
		...(dangerous ? ["Reply-To: <support-desk@freemail.example>"] : []),
		`Subject: ${encodedWords(seed.subject)}`,
		...(seed.inReplyTo ? [`In-Reply-To: ${idOf(seed.inReplyTo)}`] : []),
		...(references.length > 0 ? [`References: ${references.map(idOf).join(" ")}`] : []),
		...(seed.list ? [`List-Id: ${seed.list.id}`, `List-Unsubscribe: <${seed.list.unsubscribe}>`, "List-Unsubscribe-Post: List-Unsubscribe=One-Click"] : []),
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary="${boundary}"`,
	];
	const plain = seed.text.join("\r\n\r\n");
	const html = seed.html ?? `<p>${seed.text.map((line) => line.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")).join("</p><p>")}</p>`;
	const parts = [
		`--${boundary}`,
		`Content-Type: multipart/alternative; boundary="${alternative}"`,
		"",
		`--${alternative}`,
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: base64",
		"",
		lines(text(plain)),
		`--${alternative}`,
		"Content-Type: text/html; charset=utf-8",
		"Content-Transfer-Encoding: base64",
		"",
		lines(text(html)),
		...(seed.calendar
			? [
					`--${alternative}`,
					'Content-Type: text/calendar; charset=utf-8; method=REQUEST; name="invite.ics"',
					"Content-Transfer-Encoding: base64",
					"",
					lines(text(seed.calendar)),
				]
			: []),
		`--${alternative}--`,
		...(seed.attachments ?? []).flatMap((attachment) => [
			`--${boundary}`,
			`Content-Type: ${attachment.type}; name="${attachment.name}"`,
			`Content-Disposition: attachment; filename="${attachment.name}"`,
			"Content-Transfer-Encoding: base64",
			"",
			lines(attachment.content),
		]),
		`--${boundary}--`,
		"",
	];
	return [...headers, "", ...parts].join("\r\n");
}
