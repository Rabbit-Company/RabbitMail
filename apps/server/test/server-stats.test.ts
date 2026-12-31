import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { MailLogListener } from "@rabbitmail/smtp";
import { MemoryBlobStore } from "@rabbitmail/storage";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { ServerStatsRepository } from "../src/database/server-stats-repository.ts";
import { STATS_RETENTION_DAYS, STATS_SERIES, ServerStats, isStatsRange, type StatsSources } from "../src/services/server-stats.ts";

describe("server statistics", () => {
	let database: SQL;
	let repository: ServerStatsRepository;
	let listeners: Set<MailLogListener>;
	let now: Date;
	let clock: number;
	let created: ServerStats[];

	const emit = (event: string, fields: Record<string, string | number | boolean | string[]> = {}) => {
		for (const listener of listeners) listener(event, fields, now);
	};

	const stats = async (sources: StatsSources = {}) => {
		const service = new ServerStats(repository, sources, {
			subscribe: (listener) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			now: () => now,
			clock: () => clock,
			sampleMs: 60 * 60 * 1000,
			storageMs: 0,
			startedAt: new Date("2026-12-31T08:00:00Z"),
		});
		created.push(service);
		await service.start();
		await service.flush();
		return service;
	};

	const last = (values: Array<number | null> | undefined) => values?.[values.length - 1];

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		await database.unsafe("PRAGMA foreign_keys = OFF");
		repository = new ServerStatsRepository(database);
		listeners = new Set();
		now = new Date("2026-12-31T10:04:00Z");
		clock = 1000;
		created = [];
	});

	afterEach(async () => {
		for (const service of created) await service.stop();
		await database.close({ timeout: 0 });
	});

	test("counts what the mail log reports", async () => {
		const service = await stats();
		emit("smtp.inbound", { result: "stored", tls: true, bytes: 2000, rating: "trusted" });
		emit("smtp.inbound", { result: "junk", tls: true, bytes: 500, rating: "suspicious" });
		emit("smtp.inbound", { result: "rejected", tls: false, bytes: 900, rating: "dangerous" });
		emit("smtp.inbound", { result: "deferred", tls: false });
		emit("smtp.recipient", { result: "refused" });
		emit("smtp.recipient", { result: "deferred" });
		emit("smtp.data", { result: "deferred" });
		emit("outbound.queued", { bytes: 700, to: ["a@example.org"] });
		emit("outbound.delivered");
		emit("outbound.delivered");
		emit("outbound.deferred");
		emit("outbound.bounced");
		service.signInFailure("web");
		service.signInFailure("caldav");
		service.signInFailure("carddav");
		service.signInFailure("admin");
		service.signInFailure("unknown");

		const view = await service.view("24h");
		expect(view.step).toBe(1800);
		expect(view.start).toBe(Date.parse("2026-12-30T10:10:00Z") / 1000);
		expect(Object.keys(view.series).sort()).toEqual([...STATS_SERIES].sort());
		expect(view.series.rejected).toHaveLength(48);
		expect(view.totals).toMatchObject({
			tls: 2,
			plain: 2,
			rejected: 1,
			deferred: 1,
			receivedBytes: 2500,
			sentBytes: 700,
			trusted: 1,
			suspicious: 1,
			dangerous: 1,
			neutral: 0,
			refusedRecipients: 1,
			deferredRecipients: 1,
			limitedMemory: 1,
			delivered: 2,
			deliveryDeferred: 1,
			bounced: 1,
			signInWeb: 1,
			signInDav: 2,
			signInAdmin: 1,
			signInImap: 0,
		});
		expect(last(view.series.delivered)).toBe(2);
		expect(view.series.delivered?.[0]).toBe(0);
		expect(view.now.uptimeSeconds).toBe(2 * 60 * 60 + 4 * 60);
	});

	test("keeps counting in the same ten minutes after a restart", async () => {
		const first = await stats();
		emit("outbound.delivered");
		emit("outbound.delivered");
		await first.stop();

		now = new Date("2026-12-31T10:08:00Z");
		const second = await stats();
		emit("outbound.delivered");
		expect((await second.view("24h")).totals.delivered).toBe(3);
		expect(await repository.bucket(Date.parse("2026-12-31T10:00:00Z") / 1000)).toMatchObject(new Map([["delivered", 3]]));
	});

	test("starts a new step when the time moves on and compares with the period before", async () => {
		const service = await stats();
		emit("outbound.bounced");
		now = new Date("2026-12-31T10:14:00Z");
		emit("outbound.bounced");
		emit("outbound.bounced");
		await service.flush();
		expect((await repository.bucket(Date.parse("2026-12-31T10:00:00Z") / 1000)).get("bounced")).toBe(1);
		expect((await repository.bucket(Date.parse("2026-12-31T10:10:00Z") / 1000)).get("bounced")).toBe(2);

		now = new Date("2027-01-01T10:44:00Z");
		emit("outbound.bounced");
		const view = await service.view("24h");
		expect(view.totals.bounced).toBe(1);
		expect(view.previous.bounced).toBe(3);

		const week = await service.view("7d");
		expect(week.step).toBe(7200);
		expect(week.series.bounced).toHaveLength(84);
		expect(week.totals.bounced).toBe(4);
		expect(week.previous.bounced).toBe(0);
	});

	test("samples memory, the queue, storage, processor time and the rate limits", async () => {
		let queue = { recipients: 5, retrying: 2 };
		const rejections = { ip: 4, recipient: 1 };
		const service = await stats({
			queue: async () => queue,
			storage: async () => ({ storageUsedBytes: 4096, mailboxes: 3 }),
			inboundRejections: () => rejections,
		});
		queue = { recipients: 9, retrying: 0 };
		rejections.ip = 10;
		rejections.recipient = 2;
		clock += 60_000;
		await service.sample();
		queue = { recipients: 1, retrying: 0 };
		await service.sample();

		const view = await service.view("24h");
		expect(view.totals).toMatchObject({ queue: 9, queueRetrying: 2, storage: 4096, mailboxes: 3, limitedAddress: 6, limitedRecipient: 1 });
		expect(view.totals.memory).toBeGreaterThan(1_000_000);
		expect(view.totals.cpuPercent).toBeGreaterThanOrEqual(0);
		expect(view.totals.databaseMs).not.toBeNull();
		expect(view.previous.queue).toBeNull();
		expect(view.series.queue?.slice(0, 47).every((value) => value === null)).toBe(true);
	});

	test("times reads and writes of stored mail", async () => {
		const service = await stats();
		const inner = new MemoryBlobStore();
		const slow = {
			put: async (key: string, value: Uint8Array) => {
				clock += 12;
				await inner.put(key, value);
			},
			writer: (key: string) => inner.writer(key),
			get: async (key: string) => {
				clock += 4;
				return inner.get(key);
			},
			exists: (key: string) => inner.exists(key),
			delete: (key: string) => inner.delete(key),
		};
		const blobs = service.timedBlobs(slow);
		await blobs.put("a/b", new Uint8Array([1, 2, 3]));
		await blobs.put("a/c", new Uint8Array([4]));
		expect(await blobs.get("a/b")).toEqual(new Uint8Array([1, 2, 3]));
		await expect(blobs.get("a/missing")).rejects.toThrow();
		expect(await blobs.exists("a/c")).toBe(true);

		const view = await service.view("24h");
		expect(view.totals.blobWriteMs).toBe(12);
		expect(view.totals.blobReadMs).toBe(4);
		expect(last(view.series.blobWriteMs)).toBe(12);
		expect(view.series.blobWriteMs?.[0]).toBeNull();
	});

	test("reads received, junk and sent mail from the mail history", async () => {
		const insert = async (at: string, junk: boolean) => {
			await database`
        INSERT INTO rabbitmail_mail_receive_events (id, account_id, junk, created_at)
        VALUES (${crypto.randomUUID()}, 'account', ${junk ? 1 : 0}, ${at})
      `;
		};
		await insert("2026-12-31T09:58:12.000Z", false);
		await insert("2026-12-31T09:31:00.000Z", false);
		await insert("2026-12-31T09:44:00.000Z", true);
		await insert("2026-12-30T12:00:00.000Z", false);
		await insert("2026-12-30T08:00:00.000Z", true);
		await database`
      INSERT INTO rabbitmail_mail_send_events (id, account_id, accepted_recipients, created_at)
      VALUES (${crypto.randomUUID()}, 'account', 3, '2026-12-31T10:01:00.000Z')
    `;

		const view = await (await stats()).view("24h");
		expect(view.totals).toMatchObject({ received: 3, junk: 1, sent: 3 });
		expect(view.previous).toMatchObject({ received: 0, junk: 1, sent: 0 });
		expect(view.series.received?.slice(-2)).toEqual([1, 1]);
		expect(view.series.junk?.slice(-2)).toEqual([0, 1]);
		expect(view.series.sent?.slice(-2)).toEqual([0, 3]);
	});

	test("removes old history and knows its ranges", async () => {
		const service = await stats();
		const old = Date.parse("2026-12-31T10:00:00Z") / 1000 - (STATS_RETENTION_DAYS + 1) * 24 * 60 * 60;
		await repository.write(old, [{ name: "delivered", value: 5, stored: false }]);
		await service.prune();
		expect((await repository.bucket(old)).size).toBe(0);
		expect(isStatsRange("30d")).toBe(true);
		expect(isStatsRange("1y")).toBe(false);
		expect(isStatsRange("toString")).toBe(false);
	});
});
