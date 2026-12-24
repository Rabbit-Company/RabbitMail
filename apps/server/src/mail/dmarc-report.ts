import { isIP } from "node:net";
import { gunzipSync, inflateRawSync } from "node:zlib";
import PostalMime from "postal-mime";

export const MAX_EXPANDED_REPORT_BYTES = 32 * 1024 * 1024;
export const MAX_REPORT_RECORDS = 5000;
const MAX_ZIP_ENTRIES = 32;
const MAX_XML_DEPTH = 24;
const MAX_XML_NODES = 400_000;

export type AlignedResult = "pass" | "fail";

export interface DmarcRecord {
	sourceIp: string;
	count: number;
	disposition: string;
	dkim: AlignedResult;
	spf: AlignedResult;
	headerFrom: string;
	dkimDomains: string[];
	spfDomain: string;
}

export interface DmarcReport {
	orgName: string;
	reportId: string;
	beginAt: string;
	endAt: string;
	domain: string;
	policy: string;
	records: DmarcRecord[];
}

export class DmarcReportError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DmarcReportError";
	}
}

interface XmlNode {
	name: string;
	children: XmlNode[];
	text: string;
}

function decodeEntities(value: string): string {
	return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|lt|gt|amp|quot|apos);/giu, (whole, entity: string) => {
		const lower = entity.toLowerCase();

		if (lower.startsWith("#x") || lower.startsWith("#")) {
			const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
			return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
		}

		return { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[lower] ?? whole;
	});
}

export function parseXml(source: string): XmlNode {
	if (/<!DOCTYPE/iu.test(source)) {
		throw new DmarcReportError("Reports with a document type declaration are refused");
	}

	const root: XmlNode = { name: "", children: [], text: "" };
	const stack: XmlNode[] = [root];
	const tag = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/\s*([A-Za-z_][\w.:-]*)\s*>|<([A-Za-z_][\w.:-]*)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/gu;
	let nodes = 0;
	let consumed = 0;

	for (const match of source.matchAll(tag)) {
		if (match.index !== consumed) {
			throw new DmarcReportError("The report is not valid XML");
		}

		consumed += match[0].length;
		const current = stack.at(-1)!;

		if (match[1] !== undefined) {
			current.text += match[1];
		} else if (match[2] !== undefined) {
			const name = match[2].replace(/^.*:/u, "");

			if (stack.length < 2 || current.name !== name) {
				throw new DmarcReportError("The report is not valid XML");
			}

			stack.pop();
		} else if (match[3] !== undefined) {
			nodes += 1;

			if (nodes > MAX_XML_NODES || stack.length > MAX_XML_DEPTH) {
				throw new DmarcReportError("The report is too large");
			}

			const node: XmlNode = { name: match[3].replace(/^.*:/u, ""), children: [], text: "" };
			current.children.push(node);

			if (match[5] !== "/") {
				stack.push(node);
			}
		} else if (match[6] !== undefined) {
			current.text += decodeEntities(match[6]);
		}
	}

	if (consumed !== source.length || stack.length !== 1) {
		throw new DmarcReportError("The report is not valid XML");
	}

	return root;
}

function child(node: XmlNode | undefined, name: string): XmlNode | undefined {
	return node?.children.find((candidate) => candidate.name === name);
}

function children(node: XmlNode | undefined, name: string): XmlNode[] {
	return node?.children.filter((candidate) => candidate.name === name) ?? [];
}

function text(node: XmlNode | undefined, limit = 255): string {
	return (node?.text ?? "")
		.replace(/[\u0000-\u001f\u007f]+/gu, " ")
		.trim()
		.slice(0, limit);
}

function domainText(node: XmlNode | undefined): string {
	const value = text(node).toLowerCase().replace(/\.$/u, "");
	return /^[a-z0-9.-]{1,253}$/u.test(value) ? value : "";
}

function aligned(node: XmlNode | undefined): AlignedResult {
	return text(node).toLowerCase() === "pass" ? "pass" : "fail";
}

function epoch(node: XmlNode | undefined, field: string): string {
	const value = Number(text(node));

	if (!Number.isInteger(value) || value < 0 || value > 4_102_444_800) {
		throw new DmarcReportError(`The report has an invalid ${field}`);
	}

	return new Date(value * 1000).toISOString();
}

export function parseDmarcReport(source: string): DmarcReport {
	const feedback = child(parseXml(source), "feedback");

	if (!feedback) {
		throw new DmarcReportError("The file is not a DMARC aggregate report");
	}

	const metadata = child(feedback, "report_metadata");
	const range = child(metadata, "date_range");
	const policy = child(feedback, "policy_published");
	const orgName = text(child(metadata, "org_name"), 200);
	const reportId = text(child(metadata, "report_id"), 200);
	const domain = domainText(child(policy, "domain"));

	if (!orgName || !reportId || !domain) {
		throw new DmarcReportError("The report is missing its reporter, id or domain");
	}

	const recordNodes = children(feedback, "record");

	if (recordNodes.length > MAX_REPORT_RECORDS) {
		throw new DmarcReportError(`The report has more than ${MAX_REPORT_RECORDS} records`);
	}

	const records = recordNodes.flatMap((record): DmarcRecord[] => {
		const row = child(record, "row");
		const evaluated = child(row, "policy_evaluated");
		const identifiers = child(record, "identifiers");
		const auth = child(record, "auth_results");
		const sourceIp = text(child(row, "source_ip"), 45);
		const count = Number(text(child(row, "count")));

		if (isIP(sourceIp) === 0 || !Number.isInteger(count) || count < 0 || count > 1_000_000_000) {
			return [];
		}

		return [
			{
				sourceIp,
				count,
				disposition: text(child(evaluated, "disposition"), 16).toLowerCase() || "none",
				dkim: aligned(child(evaluated, "dkim")),
				spf: aligned(child(evaluated, "spf")),
				headerFrom: domainText(child(identifiers, "header_from")),
				dkimDomains: [
					...new Set(
						children(auth, "dkim")
							.filter((entry) => text(child(entry, "result")).toLowerCase() === "pass")
							.map((entry) => domainText(child(entry, "domain")))
							.filter(Boolean),
					),
				].slice(0, 5),
				spfDomain: domainText(child(children(auth, "spf")[0], "domain")),
			},
		];
	});

	return {
		orgName,
		reportId,
		beginAt: epoch(child(range, "begin"), "start time"),
		endAt: epoch(child(range, "end"), "end time"),
		domain,
		policy: text(child(policy, "p"), 16).toLowerCase(),
		records,
	};
}

export function unzipFirstXml(data: Uint8Array): Uint8Array {
	const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	let end = -1;

	for (let offset = view.length - 22; offset >= Math.max(0, view.length - 65_557); offset -= 1) {
		if (view.readUInt32LE(offset) === 0x06054b50) {
			end = offset;
			break;
		}
	}

	if (end < 0) {
		throw new DmarcReportError("The zip file is damaged");
	}

	const entries = view.readUInt16LE(end + 10);
	let offset = view.readUInt32LE(end + 16);

	for (let index = 0; index < Math.min(entries, MAX_ZIP_ENTRIES); index += 1) {
		if (offset + 46 > view.length || view.readUInt32LE(offset) !== 0x02014b50) {
			throw new DmarcReportError("The zip file is damaged");
		}

		const method = view.readUInt16LE(offset + 10);
		const compressedSize = view.readUInt32LE(offset + 20);
		const nameLength = view.readUInt16LE(offset + 28);
		const extraLength = view.readUInt16LE(offset + 30);
		const commentLength = view.readUInt16LE(offset + 32);
		const localOffset = view.readUInt32LE(offset + 42);
		const name = view.toString("latin1", offset + 46, offset + 46 + nameLength);
		offset += 46 + nameLength + extraLength + commentLength;

		if (!/\.xml$/iu.test(name)) {
			continue;
		}

		if (localOffset + 30 > view.length || view.readUInt32LE(localOffset) !== 0x04034b50) {
			throw new DmarcReportError("The zip file is damaged");
		}

		const start = localOffset + 30 + view.readUInt16LE(localOffset + 26) + view.readUInt16LE(localOffset + 28);
		const content = view.subarray(start, start + compressedSize);

		if (content.length !== compressedSize) {
			throw new DmarcReportError("The zip file is damaged");
		}

		if (method === 0) {
			if (content.length > MAX_EXPANDED_REPORT_BYTES) {
				throw new DmarcReportError("The report is too large");
			}

			return new Uint8Array(content);
		}

		if (method === 8) {
			return new Uint8Array(inflateRawSync(content, { maxOutputLength: MAX_EXPANDED_REPORT_BYTES }));
		}

		throw new DmarcReportError("The zip file uses an unsupported compression method");
	}

	throw new DmarcReportError("The zip file does not contain an XML report");
}

export function expandReportFile(filename: string, mimeType: string, content: Uint8Array): Uint8Array | null {
	const name = filename.toLowerCase();
	const type = mimeType.toLowerCase();

	try {
		if (content[0] === 0x1f && content[1] === 0x8b) {
			return new Uint8Array(gunzipSync(content, { maxOutputLength: MAX_EXPANDED_REPORT_BYTES }));
		}

		if (content[0] === 0x50 && content[1] === 0x4b) {
			return unzipFirstXml(content);
		}
	} catch (error) {
		throw error instanceof DmarcReportError ? error : new DmarcReportError("The report could not be decompressed");
	}

	if (name.endsWith(".xml") || type === "text/xml" || type === "application/xml") {
		if (content.length > MAX_EXPANDED_REPORT_BYTES) {
			throw new DmarcReportError("The report is too large");
		}

		return content;
	}

	return null;
}

export async function reportsInMessage(raw: Uint8Array): Promise<DmarcReport[]> {
	const email = await PostalMime.parse(raw, { attachmentEncoding: "arraybuffer" });
	const reports: DmarcReport[] = [];

	for (const attachment of email.attachments.slice(0, 8)) {
		const content = attachment.content instanceof ArrayBuffer ? new Uint8Array(attachment.content) : new TextEncoder().encode(String(attachment.content));
		const expanded = expandReportFile(attachment.filename ?? "", attachment.mimeType ?? "", content);

		if (expanded) {
			reports.push(parseDmarcReport(new TextDecoder("utf-8", { fatal: false }).decode(expanded)));
		}
	}

	return reports;
}
