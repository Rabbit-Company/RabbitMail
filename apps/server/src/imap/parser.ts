export type ImapToken =
	{ type: "atom"; value: string } | { type: "string"; value: string } | { type: "literal"; value: Buffer } | { type: "list"; items: ImapToken[] };

export class ImapSyntaxError extends Error {
	constructor(message = "Command syntax is invalid") {
		super(message);
		this.name = "ImapSyntaxError";
	}
}

const MAX_NESTING = 16;
const MAX_TOKENS = 4096;

export function tokenize(segments: Array<string | Buffer>): ImapToken[] {
	const root: ImapToken[] = [];
	const stack: ImapToken[][] = [root];
	let count = 0;
	const push = (token: ImapToken) => {
		count += 1;

		if (count > MAX_TOKENS) {
			throw new ImapSyntaxError("Command is too long");
		}

		stack.at(-1)!.push(token);
	};

	for (const segment of segments) {
		if (typeof segment !== "string") {
			push({ type: "literal", value: segment });
			continue;
		}

		let index = 0;

		while (index < segment.length) {
			const character = segment[index]!;

			if (character === " ") {
				index += 1;
			} else if (character === "(") {
				if (stack.length > MAX_NESTING) {
					throw new ImapSyntaxError("Command is nested too deeply");
				}

				const list: ImapToken = { type: "list", items: [] };
				push(list);
				stack.push(list.items);
				index += 1;
			} else if (character === ")") {
				if (stack.length === 1) {
					throw new ImapSyntaxError();
				}

				stack.pop();
				index += 1;
			} else if (character === '"') {
				let value = "";
				index += 1;

				while (index < segment.length && segment[index] !== '"') {
					if (segment[index] === "\\") {
						index += 1;
					}

					if (index >= segment.length) {
						throw new ImapSyntaxError();
					}

					value += segment[index];
					index += 1;
				}

				if (index >= segment.length) {
					throw new ImapSyntaxError();
				}

				index += 1;
				push({ type: "string", value });
			} else {
				const start = index;
				let bracket = 0;

				while (index < segment.length) {
					const current = segment[index]!;

					if (current === "[") bracket += 1;
					else if (current === "]") bracket = Math.max(0, bracket - 1);
					else if (bracket === 0 && (current === " " || current === "(" || current === ")")) break;

					index += 1;
				}

				if (bracket !== 0) {
					throw new ImapSyntaxError();
				}

				push({ type: "atom", value: segment.slice(start, index) });
			}
		}
	}

	if (stack.length !== 1) {
		throw new ImapSyntaxError();
	}

	return root;
}

export function tokenText(token: ImapToken | undefined): string {
	if (!token || token.type === "list") {
		throw new ImapSyntaxError();
	}

	return token.type === "literal" ? token.value.toString("utf8") : token.value;
}

export type SequenceSet = Array<[number, number]>;

export function parseSequenceSet(value: string, largest: number): SequenceSet {
	const ranges: SequenceSet = [];

	for (const part of value.split(",")) {
		const match = /^(\d+|\*)(?::(\d+|\*))?$/u.exec(part);

		if (!match) {
			throw new ImapSyntaxError("Message set is invalid");
		}

		const first = match[1] === "*" ? largest : Number(match[1]);
		const second = match[2] === undefined ? first : match[2] === "*" ? largest : Number(match[2]);

		if (!Number.isSafeInteger(first) || !Number.isSafeInteger(second)) {
			throw new ImapSyntaxError("Message set is invalid");
		}

		ranges.push([Math.min(first, second), Math.max(first, second)]);

		if (ranges.length > 1000) {
			throw new ImapSyntaxError("Message set is too long");
		}
	}

	return ranges;
}

export function inSequenceSet(set: SequenceSet, value: number): boolean {
	return set.some(([low, high]) => value >= low && value <= high);
}

export function formatSequenceSet(values: number[]): string {
	const parts: string[] = [];
	let start: number | undefined;
	let previous: number | undefined;

	for (const value of values) {
		if (start === undefined || previous === undefined) {
			start = value;
		} else if (value !== previous + 1) {
			parts.push(start === previous ? `${start}` : `${start}:${previous}`);
			start = value;
		}

		previous = value;
	}

	if (start !== undefined && previous !== undefined) {
		parts.push(start === previous ? `${start}` : `${start}:${previous}`);
	}

	return parts.join(",");
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

export function parseImapDate(value: string): Date | null {
	const match = /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4})(?: (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}))?$/u.exec(value);
	const month = match ? MONTHS.indexOf(match[2]!.toLowerCase()) : -1;

	if (!match || month < 0) {
		return null;
	}

	const offsetMinutes = match[7] ? (match[7] === "-" ? -1 : 1) * (Number(match[8]) * 60 + Number(match[9])) : 0;
	const time =
		Date.UTC(Number(match[3]), month, Number(match[1]), Number(match[4] ?? 0), Number(match[5] ?? 0), Number(match[6] ?? 0)) - offsetMinutes * 60_000;
	return Number.isFinite(time) ? new Date(time) : null;
}

export function formatImapDate(value: string): string {
	const date = new Date(value);
	const valid = Number.isFinite(date.valueOf()) ? date : new Date(0);
	const pad = (part: number) => String(part).padStart(2, "0");
	const month = MONTHS[valid.getUTCMonth()]!;
	return (
		`${pad(valid.getUTCDate())}-${month[0]!.toUpperCase()}${month.slice(1)}-` +
		`${valid.getUTCFullYear()} ${pad(valid.getUTCHours())}:${pad(valid.getUTCMinutes())}:` +
		`${pad(valid.getUTCSeconds())} +0000`
	);
}
