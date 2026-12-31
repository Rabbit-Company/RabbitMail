import { t } from "./i18n.ts";
export const PROTECTED_MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;
export const PROTECTED_MAX_RECIPIENTS = 10;
export const PROTECTED_DEFAULT_DAYS = 28;
export const PROTECTED_MIN_PASSWORD = 8;
export const PROTECTED_EXPIRY_CHOICES = [1, 7, 14, 28, 90] as const;

export interface ProtectedAttachment {
	name: string;
	type: string;
	content: Uint8Array;
}

export interface ProtectedPayload {
	subject: string;
	text: string;
	html?: string;
	sentAt: string;
	attachments: ProtectedAttachment[];
}

interface PayloadHeader {
	version: 1;
	subject: string;
	text: string;
	html?: string;
	sentAt: string;
	attachments: Array<{ name: string; type: string; size: number }>;
}

export function protectedPayloadBytes(payload: Omit<ProtectedPayload, "sentAt">): number {
	return (
		new TextEncoder().encode(JSON.stringify({ subject: payload.subject, text: payload.text, html: payload.html })).byteLength +
		payload.attachments.reduce((total, attachment) => total + attachment.content.byteLength + attachment.name.length + attachment.type.length + 40, 0) +
		64
	);
}

export function encodeProtectedPayload(payload: ProtectedPayload): Uint8Array {
	const header: PayloadHeader = {
		version: 1,
		subject: payload.subject,
		text: payload.text,
		...(payload.html && { html: payload.html }),
		sentAt: payload.sentAt,
		attachments: payload.attachments.map((attachment) => ({ name: attachment.name, type: attachment.type, size: attachment.content.byteLength })),
	};
	const encoded = new TextEncoder().encode(JSON.stringify(header));
	const total = 4 + encoded.byteLength + payload.attachments.reduce((sum, attachment) => sum + attachment.content.byteLength, 0);
	const output = new Uint8Array(total);
	new DataView(output.buffer).setUint32(0, encoded.byteLength);
	output.set(encoded, 4);
	let offset = 4 + encoded.byteLength;

	for (const attachment of payload.attachments) {
		output.set(attachment.content, offset);
		offset += attachment.content.byteLength;
	}

	return output;
}

function text(value: unknown, limit: number): string {
	return typeof value === "string" ? value.slice(0, limit) : "";
}

export function decodeProtectedPayload(bytes: Uint8Array): ProtectedPayload {
	if (bytes.byteLength < 4) {
		throw new TypeError(t("The message is damaged"));
	}

	const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);

	if (length > bytes.byteLength - 4) {
		throw new TypeError(t("The message is damaged"));
	}

	const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length))) as Partial<PayloadHeader>;

	if (header.version !== 1 || !Array.isArray(header.attachments)) {
		throw new TypeError(t("This message was made by a newer version of RabbitMail"));
	}

	let offset = 4 + length;
	const attachments: ProtectedAttachment[] = [];

	for (const entry of header.attachments) {
		const size = typeof entry?.size === "number" && Number.isInteger(entry.size) && entry.size >= 0 ? entry.size : -1;

		if (size < 0 || offset + size > bytes.byteLength) {
			throw new TypeError(t("The message is damaged"));
		}

		attachments.push({
			name: text(entry.name, 255) || "attachment",
			type: /^[\w.+-]+\/[\w.+-]+$/u.test(entry.type ?? "") ? entry.type! : "application/octet-stream",
			content: bytes.slice(offset, offset + size),
		});
		offset += size;
	}

	return {
		subject: text(header.subject, 1000),
		text: text(header.text, 5_000_000),
		...(typeof header.html === "string" && header.html && { html: header.html }),
		sentAt: text(header.sentAt, 40),
		attachments,
	};
}
