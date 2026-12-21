import { describe, expect, test } from "bun:test";
import { crc32, exportMailbox, mboxMessage, safeName, type ExportSink } from "../src/mailbox-export.ts";

const text = (value: string) => new TextEncoder().encode(value);

function memorySink(): ExportSink & { bytes(): Uint8Array; closed: boolean } {
	const parts: Uint8Array[] = [];
	return {
		closed: false,
		async write(bytes) {
			parts.push(bytes.slice());
		},
		async close() {
			this.closed = true;
		},
		async abort() {
			parts.length = 0;
		},
		bytes() {
			const total = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
			let at = 0;
			for (const part of parts) {
				total.set(part, at);
				at += part.length;
			}
			return total;
		},
	};
}

function centralDirectory(zip: Uint8Array): Array<{ name: string; crc: number; size: number; offset: number }> {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	const end = zip.byteLength - 22;
	expect(view.getUint32(end, true)).toBe(0x06054b50);
	const count = view.getUint16(end + 10, true);
	let at = view.getUint32(end + 16, true);
	const entries = [];
	for (let index = 0; index < count; index += 1) {
		expect(view.getUint32(at, true)).toBe(0x02014b50);
		const nameLength = view.getUint16(at + 28, true);
		const extraLength = view.getUint16(at + 30, true);
		entries.push({
			name: new TextDecoder().decode(zip.slice(at + 46, at + 46 + nameLength)),
			crc: view.getUint32(at + 16, true),
			size: view.getUint32(at + 24, true),
			offset: view.getUint32(at + 42, true),
		});
		at += 46 + nameLength + extraLength;
	}
	return entries;
}

describe("mailbox export", () => {
	test("computes the standard CRC-32", () => {
		expect(crc32(text("123456789"))).toBe(0xcbf43926);
		expect(crc32(text("6789"), crc32(text("12345")))).toBe(0xcbf43926);
	});

	test("writes mboxrd entries with escaped From lines and plain line ends", () => {
		const raw = new Uint8Array([...text("Subject: Hi\r\n\r\nFrom the start\r\n>From quoted\r\nFromage\r\nbyte "), 0x92, ...text("\r\n")]);
		const entry = mboxMessage(raw, "2026-12-21T10:05:09.000Z");

		expect(new TextDecoder("latin1").decode(entry.slice(0, 44))).toBe("From MAILER-DAEMON Mon Dec 21 10:05:09 2026\n");
		expect(new TextDecoder().decode(entry.slice(44, -8))).toContain("\n>From the start\n>>From quoted\nFromage\n");
		expect([...entry.slice(-4)]).toEqual([0x20, 0x92, 0x0a, 0x0a]);
		expect(entry.includes(0x0d)).toBe(false);
	});

	test("groups messages into one mbox file per folder inside a zip", async () => {
		const sink = memorySink();
		const raws = new Map([
			["a", text("Subject: A\r\n\r\nFirst\r\n")],
			["b", text("Subject: B\r\n\r\nSecond\r\n")],
			["c", text("Subject: C\r\n\r\nThird\r\n")],
		]);
		const seen: number[] = [];
		const result = await exportMailbox(
			[
				{ id: "b", path: "RabbitMail/Inbox", date: "2026-12-02T00:00:00.000Z" },
				{ id: "a", path: "RabbitMail/Inbox", date: "2026-12-01T00:00:00.000Z" },
				{ id: "c", path: "Work/Archive", date: null },
				{ id: "gone", path: "Work/Archive", date: null },
			],
			"zip",
			sink,
			async (id) => {
				const raw = raws.get(id);
				if (!raw) throw new Error("missing");
				return raw.slice();
			},
			(state) => seen.push(state.done),
			new AbortController().signal,
		);
		const zip = sink.bytes();
		const entries = centralDirectory(zip);

		expect(result).toEqual({ done: 4, total: 4, failed: 1 });
		expect(seen).toEqual([1, 2, 3, 4]);
		expect(sink.closed).toBe(true);
		expect(entries.map((entry) => entry.name)).toEqual(["RabbitMail/Inbox.mbox", "Work/Archive.mbox"]);

		for (const entry of entries) {
			const nameLength = new DataView(zip.buffer).getUint16(entry.offset + 26, true);
			const start = entry.offset + 30 + nameLength;
			const data = zip.slice(start, start + entry.size);
			expect(crc32(data)).toBe(entry.crc);
		}

		const inbox = new TextDecoder().decode(zip.slice(entries[0]!.offset + 30 + 21, entries[0]!.offset + 30 + 21 + entries[0]!.size));
		expect(inbox.indexOf("Subject: A")).toBeLessThan(inbox.indexOf("Subject: B"));
	});

	test("writes one mbox file and stops when asked", async () => {
		const sink = memorySink();
		await exportMailbox(
			[{ id: "a", path: "x", date: null }],
			"mbox",
			sink,
			async () => text("Subject: A\r\n\r\nBody"),
			() => undefined,
			new AbortController().signal,
		);
		expect(new TextDecoder().decode(sink.bytes())).toMatch(/^From MAILER-DAEMON .+\nSubject: A\n\nBody\n\n$/u);

		const controller = new AbortController();
		controller.abort();
		await expect(
			exportMailbox(
				[{ id: "a", path: "x", date: null }],
				"mbox",
				memorySink(),
				async () => text("x"),
				() => undefined,
				controller.signal,
			),
		).rejects.toThrow("stopped");
	});

	test("makes folder names safe for every file system", () => {
		expect(safeName('Work/Clients: "A" <B>')).toBe("Work Clients A B");
		expect(safeName("..hidden")).toBe("hidden");
		expect(safeName("  ")).toBe("Folder");
	});
});
