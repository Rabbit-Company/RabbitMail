import { validMailAnalysis, type MailAnalysis } from "./mail-analysis.ts";

export interface StoredMailMessageMetadata {
	version: 1;
	source: "imap" | "local";
	mailbox: string;
	uidValidity: string;
	uid: number;
	flags: string[];
	internalDate: string | null;
	rawSize: number;
	analysis?: MailAnalysis;
}

export interface StoredMailMessage {
	metadata: StoredMailMessageMetadata;
	raw: Uint8Array;
}

const HEADER_LENGTH_BYTES = 4;
const MAX_METADATA_BYTES = 64 * 1024;

function validMetadata(value: unknown): value is StoredMailMessageMetadata {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}

	const source = value as Record<string, unknown>;
	const keys = Object.keys(source);
	const analyzed = keys.includes("analysis");

	return (
		keys.length === (analyzed ? 9 : 8) &&
		keys.every((key) => ["version", "source", "mailbox", "uidValidity", "uid", "flags", "internalDate", "rawSize", "analysis"].includes(key)) &&
		(!analyzed || (source.source === "local" && validMailAnalysis(source.analysis))) &&
		source.version === 1 &&
		(source.source === "imap" || source.source === "local") &&
		typeof source.mailbox === "string" &&
		source.mailbox.length > 0 &&
		source.mailbox.length <= 1024 &&
		typeof source.uidValidity === "string" &&
		/^[0-9]+$/u.test(source.uidValidity) &&
		Number.isSafeInteger(source.uid) &&
		(source.uid as number) > 0 &&
		Array.isArray(source.flags) &&
		source.flags.length <= 256 &&
		source.flags.every((flag) => typeof flag === "string" && flag.length <= 512) &&
		(source.internalDate === null || (typeof source.internalDate === "string" && Number.isFinite(Date.parse(source.internalDate)))) &&
		Number.isSafeInteger(source.rawSize) &&
		(source.rawSize as number) >= 0
	);
}

type StoredMailMessageInput = Omit<StoredMailMessageMetadata, "version" | "source" | "rawSize" | "analysis">;

function encodeMailMessage(
	source: StoredMailMessageMetadata["source"],
	metadata: StoredMailMessageInput,
	raw: Uint8Array,
	analysis?: MailAnalysis,
): Uint8Array {
	const complete: StoredMailMessageMetadata = {
		version: 1,
		source,
		mailbox: metadata.mailbox,
		uidValidity: metadata.uidValidity,
		uid: metadata.uid,
		flags: metadata.flags,
		internalDate: metadata.internalDate,
		rawSize: raw.length,
		...(analysis && { analysis }),
	};

	if (!validMetadata(complete)) {
		throw new TypeError("Stored mail message metadata is invalid");
	}

	const header = new TextEncoder().encode(JSON.stringify(complete));

	if (header.length > MAX_METADATA_BYTES) {
		throw new RangeError("Stored mail message metadata is too large");
	}

	const output = new Uint8Array(HEADER_LENGTH_BYTES + header.length + raw.length);
	new DataView(output.buffer).setUint32(0, header.length, false);
	output.set(header, HEADER_LENGTH_BYTES);
	output.set(raw, HEADER_LENGTH_BYTES + header.length);
	return output;
}

export function encodeStoredMailMessage(metadata: StoredMailMessageInput, raw: Uint8Array): Uint8Array {
	return encodeMailMessage("imap", metadata, raw);
}

export function encodeLocalStoredMailMessage(metadata: StoredMailMessageInput, raw: Uint8Array, analysis?: MailAnalysis): Uint8Array {
	return encodeMailMessage("local", metadata, raw, analysis);
}

export function decodeStoredMailMessage(value: Uint8Array): StoredMailMessage {
	if (value.length < HEADER_LENGTH_BYTES) {
		throw new TypeError("Stored mail message is invalid");
	}

	const headerLength = new DataView(value.buffer, value.byteOffset, HEADER_LENGTH_BYTES).getUint32(0, false);

	if (headerLength > MAX_METADATA_BYTES || value.length < HEADER_LENGTH_BYTES + headerLength) {
		throw new TypeError("Stored mail message is invalid");
	}

	let metadata: unknown;

	try {
		const header = value.subarray(HEADER_LENGTH_BYTES, HEADER_LENGTH_BYTES + headerLength);
		metadata = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(header));
	} catch {
		throw new TypeError("Stored mail message metadata is invalid");
	}

	if (!validMetadata(metadata)) {
		throw new TypeError("Stored mail message metadata is invalid");
	}

	const raw = value.subarray(HEADER_LENGTH_BYTES + headerLength);

	if (raw.length !== metadata.rawSize) {
		throw new TypeError("Stored mail message size is invalid");
	}

	return { metadata, raw };
}
