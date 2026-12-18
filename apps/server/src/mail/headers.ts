const MAX_HEADER_BYTES = 256 * 1024;

export interface ParsedHeader {
	name: string;
	value: string;
	raw: string;
}

export function splitMessage(raw: Uint8Array): { headers: ParsedHeader[]; body: Buffer } | null {
	const buffer = Buffer.from(raw);
	const blank = buffer.indexOf("\r\n\r\n");
	const headerEnd = blank < 0 ? buffer.length : blank + 2;

	if (headerEnd > MAX_HEADER_BYTES) {
		return null;
	}

	const headers: ParsedHeader[] = [];

	for (const line of buffer
		.subarray(0, headerEnd)
		.toString("latin1")
		.split(/\r\n(?![ \t])/u)) {
		if (!line) {
			continue;
		}

		const colon = line.indexOf(":");

		if (colon < 1 || /[^\x21-\x39\x3b-\x7e]/u.test(line.slice(0, colon))) {
			return null;
		}

		headers.push({
			name: line.slice(0, colon).toLowerCase(),
			value: line
				.slice(colon + 1)
				.replace(/\r\n/gu, "")
				.trim(),
			raw: line,
		});
	}

	return { headers, body: blank < 0 ? Buffer.alloc(0) : buffer.subarray(blank + 4) };
}

export function headerAddresses(value: string): string[] {
	const visible = value.replace(/"(?:[^"\\]|\\.)*"/gu, "").replace(/\([^()]*\)/gu, "");
	return (visible.match(/[^\s<>(),;:"]+@[^\s<>(),;:"]+/gu) ?? []).map((address) => address.toLowerCase());
}
