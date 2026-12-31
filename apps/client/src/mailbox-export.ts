import { t } from "./i18n.ts";
export interface ExportItem {
	id: string;
	path: string;
	date: string | null;
}

export interface ExportSink {
	write(bytes: Uint8Array): Promise<void>;
	close(): Promise<void>;
	abort(): Promise<void>;
}

export interface ExportProgress {
	done: number;
	total: number;
	failed: number;
}

export type ExportFormat = "zip" | "mbox";

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);

	for (let index = 0; index < 256; index += 1) {
		let value = index;

		for (let bit = 0; bit < 8; bit += 1) {
			value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
		}

		table[index] = value >>> 0;
	}

	return table;
})();

export function crc32(bytes: Uint8Array, previous = 0): number {
	let crc = ~previous >>> 0;

	for (const byte of bytes) {
		crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
	}

	return ~crc >>> 0;
}

const LIMIT32 = 0xffffffff;
const READ_AHEAD = 6;
const encoder = new TextEncoder();
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dosTime(date: Date): { time: number; day: number } {
	const year = Math.max(1980, date.getFullYear());
	return {
		time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
		day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
	};
}

class Bytes {
	readonly #view: DataView;
	readonly bytes: Uint8Array;
	#at = 0;

	constructor(size: number) {
		this.bytes = new Uint8Array(size);
		this.#view = new DataView(this.bytes.buffer);
	}

	u16(value: number): this {
		this.#view.setUint16(this.#at, value, true);
		this.#at += 2;
		return this;
	}

	u32(value: number): this {
		this.#view.setUint32(this.#at, value >>> 0, true);
		this.#at += 4;
		return this;
	}

	u64(value: number): this {
		this.#view.setBigUint64(this.#at, BigInt(value), true);
		this.#at += 8;
		return this;
	}

	raw(value: Uint8Array): this {
		this.bytes.set(value, this.#at);
		this.#at += value.length;
		return this;
	}
}

interface ZipEntry {
	name: Uint8Array;
	offset: number;
	size: number;
	crc: number;
	time: number;
	day: number;
}

export class ZipStream {
	readonly #sink: ExportSink;
	readonly #entries: ZipEntry[] = [];
	#offset = 0;
	#current: ZipEntry | null = null;

	constructor(sink: ExportSink) {
		this.#sink = sink;
	}

	async #emit(bytes: Uint8Array): Promise<void> {
		await this.#sink.write(bytes);
		this.#offset += bytes.length;
	}

	async begin(name: string, date = new Date()): Promise<void> {
		if (this.#current) {
			await this.end();
		}

		const encoded = encoder.encode(name);
		const { time, day } = dosTime(date);
		this.#current = { name: encoded, offset: this.#offset, size: 0, crc: 0, time, day };
		await this.#emit(
			new Bytes(30 + encoded.length).u32(0x04034b50).u16(45).u16(0x0808).u16(0).u16(time).u16(day).u32(0).u32(0).u32(0).u16(encoded.length).u16(0).raw(encoded)
				.bytes,
		);
	}

	async write(bytes: Uint8Array): Promise<void> {
		const entry = this.#current;

		if (!entry) {
			throw new Error(t("No file is open in the archive"));
		}

		entry.crc = crc32(bytes, entry.crc);
		entry.size += bytes.length;
		await this.#emit(bytes);
	}

	async end(): Promise<void> {
		const entry = this.#current;

		if (!entry) {
			return;
		}

		this.#current = null;
		this.#entries.push(entry);
		const large = entry.size >= LIMIT32;
		const descriptor = new Bytes(large ? 24 : 16).u32(0x08074b50).u32(entry.crc);
		await this.#emit((large ? descriptor.u64(entry.size).u64(entry.size) : descriptor.u32(entry.size).u32(entry.size)).bytes);
	}

	async finish(): Promise<void> {
		await this.end();
		const start = this.#offset;

		for (const entry of this.#entries) {
			const wide = entry.size >= LIMIT32 || entry.offset >= LIMIT32;
			const extra = wide ? new Bytes(28).u16(0x0001).u16(24).u64(entry.size).u64(entry.size).u64(entry.offset).bytes : new Uint8Array(0);
			await this.#emit(
				new Bytes(46 + entry.name.length + extra.length)
					.u32(0x02014b50)
					.u16(0x033f)
					.u16(45)
					.u16(0x0808)
					.u16(0)
					.u16(entry.time)
					.u16(entry.day)
					.u32(entry.crc)
					.u32(wide ? LIMIT32 : entry.size)
					.u32(wide ? LIMIT32 : entry.size)
					.u16(entry.name.length)
					.u16(extra.length)
					.u16(0)
					.u16(0)
					.u16(0)
					.u32(0o100644 << 16)
					.u32(wide ? LIMIT32 : entry.offset)
					.raw(entry.name)
					.raw(extra).bytes,
			);
		}

		const size = this.#offset - start;
		const count = this.#entries.length;

		if (start >= LIMIT32 || size >= LIMIT32 || count >= 0xffff) {
			const record = this.#offset;
			await this.#emit(new Bytes(56).u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0).u64(count).u64(count).u64(size).u64(start).bytes);
			await this.#emit(new Bytes(20).u32(0x07064b50).u32(0).u64(record).u32(1).bytes);
		}

		await this.#emit(
			new Bytes(22)
				.u32(0x06054b50)
				.u16(0)
				.u16(0)
				.u16(Math.min(count, 0xffff))
				.u16(Math.min(count, 0xffff))
				.u32(Math.min(size, LIMIT32))
				.u32(Math.min(start, LIMIT32))
				.u16(0).bytes,
		);
	}
}

function asctime(value: string | null): string {
	const parsed = value ? new Date(value) : new Date();
	const date = Number.isFinite(parsed.getTime()) ? parsed : new Date();
	const pad = (number: number) => String(number).padStart(2, "0");
	return `${DAYS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2, " ")} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} ${date.getUTCFullYear()}`;
}

const FROM = encoder.encode("From ");

function fromLine(raw: Uint8Array, at: number): boolean {
	let index = at;

	while (raw[index] === 0x3e) {
		index += 1;
	}

	return FROM.every((byte, offset) => raw[index + offset] === byte);
}

export function mboxMessage(raw: Uint8Array, date: string | null): Uint8Array {
	const head = encoder.encode(`From MAILER-DAEMON ${asctime(date)}\n`);
	const out = new Uint8Array(head.length + raw.length + Math.ceil(raw.length / 6) + 2);
	out.set(head);
	let length = head.length;
	let lineStart = true;

	for (let index = 0; index < raw.length; index += 1) {
		const byte = raw[index]!;

		if (byte === 0x0d && raw[index + 1] === 0x0a) {
			continue;
		}

		if (lineStart && (byte === 0x3e || byte === 0x46) && fromLine(raw, index)) {
			out[length++] = 0x3e;
		}

		out[length++] = byte;
		lineStart = byte === 0x0a;
	}

	if (!lineStart) {
		out[length++] = 0x0a;
	}

	out[length++] = 0x0a;
	return out.slice(0, length);
}

export function safeName(value: string): string {
	const cleaned = value
		.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim()
		.replace(/^\.+/u, "")
		.slice(0, 80)
		.trim();
	return cleaned || t("Folder");
}

export async function exportMailbox(
	items: ExportItem[],
	format: ExportFormat,
	sink: ExportSink,
	read: (id: string) => Promise<Uint8Array>,
	progress: (state: ExportProgress) => void,
	signal: AbortSignal,
): Promise<ExportProgress> {
	const state: ExportProgress = { done: 0, total: items.length, failed: 0 };
	const groups = new Map<string, ExportItem[]>();

	for (const item of items) {
		groups.set(item.path, [...(groups.get(item.path) ?? []), item]);
	}

	const zip = format === "zip" ? new ZipStream(sink) : null;
	const paths = [...groups.keys()].sort((left, right) => left.localeCompare(right));

	for (const path of paths) {
		const members = groups.get(path)!.sort((left, right) => (Date.parse(left.date ?? "") || 0) - (Date.parse(right.date ?? "") || 0));
		await zip?.begin(`${path}.mbox`);
		const pending: Array<Promise<Uint8Array | null>> = [];
		const fetch = (index: number) => {
			while (pending.length < Math.min(members.length, index + READ_AHEAD)) {
				pending.push(read(members[pending.length]!.id).catch(() => null));
			}
		};

		for (const [index, item] of members.entries()) {
			if (signal.aborted) {
				for (const waiting of pending.slice(index)) {
					void waiting.then((bytes) => bytes?.fill(0));
				}

				throw new DOMException(t("The export was stopped"), "AbortError");
			}

			fetch(index);
			const raw = await pending[index]!;

			if (!raw) {
				state.failed += 1;
			} else {
				const entry = mboxMessage(raw, item.date);
				raw.fill(0);
				await (zip ? zip.write(entry) : sink.write(entry));
				entry.fill(0);
			}

			state.done += 1;
			progress({ ...state });
		}
	}

	await zip?.finish();
	await sink.close();
	return state;
}
