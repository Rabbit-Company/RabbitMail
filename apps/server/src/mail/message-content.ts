import PostalMime, { type Address, type Attachment } from "postal-mime";

export interface MessageContent {
	subject: string;
	from: string;
	fromName: string;
	replyTo: string[];
	text: string;
	hiddenText: string;
	attachments: AttachmentSummary[];
	linkHosts: string[];
}

export interface AttachmentSummary {
	name: string;
	mimeType: string;
	size: number;
	executable: boolean;
	bidiOverride: boolean;
	archiveEntries: string[];
}

const MAX_ATTACHMENTS = 100;
const MAX_ARCHIVE_ENTRIES = 2000;
const MAX_LINK_HOSTS = 50;
const MAX_TEXT = 512 * 1024;
const BIDI_CONTROLS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const BIDI_CONTROL = /[\u202a-\u202e\u2066-\u2069]/u;
const EXECUTABLE_TYPES = new Set([
	"application/x-msdownload",
	"application/x-dosexec",
	"application/x-msdos-program",
	"application/x-ms-installer",
	"application/x-executable",
	"application/vnd.microsoft.portable-executable",
]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function mailbox(address: Address | undefined): { address: string; name: string } {
	if (!address) {
		return { address: "", name: "" };
	}

	if (address.group) {
		return { address: address.group[0]?.address ?? "", name: address.name };
	}

	return { address: address.address, name: address.name };
}

function decodeEntities(value: string): string {
	return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/giu, (match, entity: string) => {
		const lower = entity.toLowerCase();

		if (lower.startsWith("#")) {
			const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
		}

		return ENTITIES[lower] ?? match;
	});
}

function collapse(value: string): string {
	return value
		.replace(/[\t\f\v\r ]+/gu, " ")
		.replace(/ *\n[\n ]*/gu, "\n")
		.trim();
}

export function htmlText(html: string): { visible: string; hidden: string } {
	const source = html.slice(0, MAX_TEXT * 2);
	const hiddenParts: string[] = [];
	const hiddenBlock =
		/<([a-z][a-z0-9]*)\b[^>]*(?:display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|opacity\s*:\s*0(?:\.0+)?\s*[;"']|\bhidden\b)[^>]*>([\s\S]*?)<\/\1\s*>/giu;

	for (const match of source.matchAll(hiddenBlock)) {
		hiddenParts.push(match[2] ?? "");

		if (hiddenParts.length >= 200) {
			break;
		}
	}

	const comments = [...source.matchAll(/<!--([\s\S]*?)-->/gu)].slice(0, 200).map((match) => match[1] ?? "");
	const strip = (value: string) =>
		collapse(
			decodeEntities(
				value
					.replace(/<!--[\s\S]*?-->/gu, " ")
					.replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/giu, " ")
					.replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])\s*>/giu, "\n")
					.replace(/<[^>]*>/gu, " "),
			),
		);

	return {
		visible: strip(source.replace(hiddenBlock, " ")),
		hidden: collapse([...hiddenParts.map(strip), ...comments.map((comment) => collapse(comment))].filter(Boolean).join("\n")),
	};
}

function bytes(content: Attachment["content"]): Uint8Array {
	if (typeof content === "string") {
		return new TextEncoder().encode(content);
	}

	return content instanceof Uint8Array ? content : new Uint8Array(content);
}

export function zipEntryNames(data: Uint8Array): string[] {
	if (data.length < 22 || data[0] !== 0x50 || data[1] !== 0x4b || data[2] !== 0x03 || data[3] !== 0x04) {
		return [];
	}

	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const names: string[] = [];
	const decoder = new TextDecoder("utf-8", { fatal: false });
	let end = -1;

	for (let offset = data.length - 22; offset >= Math.max(0, data.length - 22 - 0xffff); offset -= 1) {
		if (view.getUint32(offset, true) === 0x06054b50) {
			end = offset;
			break;
		}
	}

	if (end >= 0) {
		let offset = view.getUint32(end + 16, true);

		while (offset + 46 <= data.length && view.getUint32(offset, true) === 0x02014b50 && names.length < MAX_ARCHIVE_ENTRIES) {
			const nameLength = view.getUint16(offset + 28, true);
			const extraLength = view.getUint16(offset + 30, true);
			const commentLength = view.getUint16(offset + 32, true);
			const start = offset + 46;

			if (start + nameLength > data.length) {
				break;
			}

			names.push(decoder.decode(data.subarray(start, start + nameLength)));
			offset = start + nameLength + extraLength + commentLength;
		}

		return names;
	}

	let offset = 0;

	while (offset + 30 <= data.length && view.getUint32(offset, true) === 0x04034b50 && names.length < MAX_ARCHIVE_ENTRIES) {
		const compressedSize = view.getUint32(offset + 18, true);
		const nameLength = view.getUint16(offset + 26, true);
		const extraLength = view.getUint16(offset + 28, true);
		const start = offset + 30;

		if (start + nameLength > data.length) {
			break;
		}

		names.push(decoder.decode(data.subarray(start, start + nameLength)));
		const next = start + nameLength + extraLength + compressedSize;

		if (compressedSize === 0 || next <= offset) {
			break;
		}

		offset = next;
	}

	return names;
}

function linkHosts(text: string, html: string): string[] {
	const hosts = new Set<string>();
	const pattern = /\bhttps?:\/\/[^\s"'<>()]+/giu;

	for (const source of [html, text]) {
		for (const match of source.slice(0, MAX_TEXT).matchAll(pattern)) {
			try {
				hosts.add(new URL(decodeEntities(match[0])).hostname.toLowerCase());
			} catch {
				continue;
			}

			if (hosts.size >= MAX_LINK_HOSTS) {
				return [...hosts];
			}
		}
	}

	return [...hosts];
}

export async function readMessageContent(raw: Uint8Array): Promise<MessageContent> {
	const email = await PostalMime.parse(raw, {
		attachmentEncoding: "arraybuffer",
		maxNestingDepth: 50,
		maxPartCount: 500,
		maxRfc822NestingDepth: 3,
	});
	const from = mailbox(email.from);
	const html = email.html ?? "";
	const fromHtml = html ? htmlText(html) : { visible: "", hidden: "" };
	const plain = collapse(email.text ?? "");
	const text = (plain || fromHtml.visible).slice(0, MAX_TEXT);
	const hiddenText = [fromHtml.hidden, plain && fromHtml.visible && !plain.includes(fromHtml.visible.slice(0, 200)) ? fromHtml.visible : ""]
		.filter(Boolean)
		.join("\n")
		.slice(0, MAX_TEXT);
	const attachments = email.attachments.slice(0, MAX_ATTACHMENTS).map((attachment): AttachmentSummary => {
		const content = bytes(attachment.content);
		const original = attachment.filename ?? "";
		return {
			name: original
				.replace(BIDI_CONTROLS, "")
				.replace(/[\0-\x1f\x7f]/gu, "")
				.trim()
				.slice(0, 255),
			mimeType: attachment.mimeType.toLowerCase(),
			size: content.byteLength,
			executable: (content[0] === 0x4d && content[1] === 0x5a) || EXECUTABLE_TYPES.has(attachment.mimeType.toLowerCase()),
			bidiOverride: BIDI_CONTROL.test(original),
			archiveEntries: zipEntryNames(content),
		};
	});

	return {
		subject: (email.subject ?? "").replace(/[\0-\x1f\x7f]+/gu, " ").slice(0, 1000),
		from: from.address.toLowerCase(),
		fromName: from.name.slice(0, 200),
		replyTo: (email.replyTo ?? []).map((address) => mailbox(address).address.toLowerCase()).filter(Boolean),
		text,
		hiddenText,
		attachments,
		linkHosts: linkHosts(text, html),
	};
}

export function fileExtension(name: string): string {
	const clean = name
		.replace(BIDI_CONTROLS, "")
		.replace(/[\s.]+$/gu, "")
		.toLowerCase();
	const base = clean.slice(clean.lastIndexOf("/") + 1);
	const dot = base.lastIndexOf(".");
	return dot >= 0 ? base.slice(dot + 1) : "";
}
