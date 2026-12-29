export interface BouncedRecipient {
	emails: string[];
	status: string | null;
	detail: string;
}

export interface BounceReport {
	kind: "bounce";
	messageId: string;
	recipients: BouncedRecipient[];
}

export interface ComplaintReport {
	kind: "complaint";
	messageId: string;
	feedbackType: string;
	recipients: string[];
}

export type MailReport = BounceReport | ComplaintReport;

const MAX_REPORT_BYTES = 512 * 1024;
const MAX_PARTS = 16;
const MAX_REPORTED_RECIPIENTS = 100;
const COMPLAINT_TYPES = new Set(["abuse", "fraud", "opt-out"]);

interface Part {
	headers: Map<string, string[]>;
	body: string;
}

function split(text: string): Part {
	const end = text.startsWith("\n") ? 0 : text.indexOf("\n\n");
	const head = end < 0 ? text : text.slice(0, end);
	const headers = new Map<string, string[]>();
	let current: { name: string; value: string } | null = null;

	const push = () => {
		if (current) {
			headers.set(current.name, [...(headers.get(current.name) ?? []), current.value.trim()]);
		}
	};

	for (const line of head.split("\n")) {
		if (/^[ \t]/u.test(line)) {
			if (current) {
				current.value += ` ${line.trim()}`;
			}

			continue;
		}

		push();
		const colon = line.indexOf(":");
		current = colon > 0 ? { name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1) } : null;
	}

	push();
	return { headers, body: end < 0 ? "" : text.slice(end + (end === 0 ? 1 : 2)) };
}

function first(part: Part, name: string): string {
	return part.headers.get(name)?.[0] ?? "";
}

function parameter(header: string, name: string): string {
	const index = header.toLowerCase().indexOf(`${name}=`);

	if (index < 0) {
		return "";
	}

	const rest = header.slice(index + name.length + 1).trimStart();

	if (rest.startsWith('"')) {
		const close = rest.indexOf('"', 1);
		return close < 0 ? "" : rest.slice(1, close);
	}

	const stop = rest.search(/[;\s]/u);
	return stop < 0 ? rest : rest.slice(0, stop);
}

function mediaType(part: Part): string {
	return (first(part, "content-type").split(";")[0] ?? "").trim().toLowerCase();
}

function decoded(part: Part): string {
	const encoding = first(part, "content-transfer-encoding").toLowerCase();

	if (encoding === "base64") {
		return Buffer.from(part.body.replace(/[^A-Za-z0-9+/=]/gu, ""), "base64")
			.toString("latin1")
			.replace(/\r\n?/gu, "\n");
	}

	if (encoding === "quoted-printable") {
		return part.body.replace(/=\n/gu, "").replace(/=([0-9A-Fa-f]{2})/gu, (_whole, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
	}

	return part.body;
}

function parts(body: string, boundary: string): Part[] {
	const marker = `--${boundary}`;
	const found: Part[] = [];
	let start = body.startsWith(marker) ? 0 : body.indexOf(`\n${marker}`);

	if (start < 0) {
		return found;
	}

	start += body.startsWith(marker) ? 0 : 1;

	while (found.length < MAX_PARTS) {
		const lineEnd = body.indexOf("\n", start);

		if (lineEnd < 0 || body.slice(start + marker.length, lineEnd).trimEnd() === "--") {
			break;
		}

		const next = body.indexOf(`\n${marker}`, lineEnd);
		found.push(split(body.slice(lineEnd + 1, next < 0 ? body.length : next)));

		if (next < 0) {
			break;
		}

		start = next + 1;
	}

	return found;
}

function address(value: string): string {
	const stripped = value.includes(";") ? value.slice(value.indexOf(";") + 1) : value;
	const result = stripped
		.trim()
		.replace(/^<(.*)>$/u, "$1")
		.trim()
		.toLowerCase();
	return /^[^\s@<>]+@[^\s@<>]+$/u.test(result) && result.length <= 320 ? result : "";
}

function printable(value: string): string {
	return value
		.replace(/[^\x20-\x7e]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

function originalMessageId(found: Part[]): string {
	for (const part of found) {
		const type = mediaType(part);

		if (type !== "message/rfc822" && type !== "text/rfc822-headers" && type !== "message/rfc822-headers" && type !== "message/global") {
			continue;
		}

		const id = /^<[^<>\s]{1,990}>/u.exec(first(split(decoded(part).trimStart()), "message-id"))?.[0];

		if (id) {
			return id;
		}
	}

	return "";
}

function groups(text: string): Part[] {
	return text
		.split(/\n[ \t]*\n/u)
		.map((block) => split(`${block.trim()}\n\n`))
		.filter((block) => block.headers.size > 0);
}

function bounced(report: Part): BouncedRecipient[] {
	const recipients: BouncedRecipient[] = [];

	for (const group of groups(decoded(report))) {
		const emails = [address(first(group, "original-recipient")), address(first(group, "final-recipient"))].filter(Boolean);
		const status = /^\d\.\d{1,3}\.\d{1,3}/u.exec(first(group, "status"))?.[0] ?? null;

		if (emails.length === 0 || first(group, "action").toLowerCase() !== "failed" || !status?.startsWith("5.")) {
			continue;
		}

		const diagnostic = first(group, "diagnostic-code");
		const detail = printable(diagnostic.includes(";") ? diagnostic.slice(diagnostic.indexOf(";") + 1) : diagnostic).slice(0, 300);
		recipients.push({ emails: [...new Set(emails)], status, detail: detail || `The receiving server reported status ${status}` });

		if (recipients.length >= MAX_REPORTED_RECIPIENTS) {
			break;
		}
	}

	return recipients;
}

export function looksLikeReport(raw: Uint8Array): boolean {
	const head = Buffer.from(raw.subarray(0, 32 * 1024)).toString("latin1");
	const end = head.search(/\r?\n\r?\n/u);
	return /^content-type:[ \t]*(?:\r?\n[ \t]+)?multipart\/report\b/imu.test(end < 0 ? head : head.slice(0, end));
}

export function readMailReport(raw: Uint8Array): MailReport | null {
	if (!looksLikeReport(raw)) {
		return null;
	}

	const message = split(Buffer.from(raw.subarray(0, MAX_REPORT_BYTES)).toString("latin1").replace(/\r\n?/gu, "\n"));
	const contentType = first(message, "content-type");
	const reportType = parameter(contentType, "report-type").toLowerCase();
	const boundary = parameter(contentType, "boundary");

	if (mediaType(message) !== "multipart/report" || !boundary || boundary.length > 200) {
		return null;
	}

	const found = parts(message.body, boundary);
	const messageId = originalMessageId(found);

	if (!messageId) {
		return null;
	}

	if (reportType === "delivery-status") {
		const report = found.find((part) => mediaType(part) === "message/delivery-status" || mediaType(part) === "message/global-delivery-status");
		const recipients = report ? bounced(report) : [];
		return recipients.length > 0 ? { kind: "bounce", messageId, recipients } : null;
	}

	if (reportType === "feedback-report") {
		const report = found.find((part) => mediaType(part) === "message/feedback-report");

		if (!report) {
			return null;
		}

		const fields = split(`${decoded(report).trim()}\n\n`);
		const feedbackType = first(fields, "feedback-type").toLowerCase();

		if (!COMPLAINT_TYPES.has(feedbackType)) {
			return null;
		}

		const recipients = [...new Set((fields.headers.get("original-rcpt-to") ?? []).map(address).filter(Boolean))].slice(0, MAX_REPORTED_RECIPIENTS);
		return { kind: "complaint", messageId, feedbackType, recipients };
	}

	return null;
}
