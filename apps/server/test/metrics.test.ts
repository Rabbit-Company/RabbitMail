import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { Web } from "@rabbit-company/web";
import type { MailLogListener } from "@rabbitmail/smtp";
import { createVault } from "@rabbitmail/vault";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { MetricsSettingsRepository } from "../src/database/metrics-settings-repository.ts";
import { OutboundQueueRepository } from "../src/database/outbound-queue-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { registerMetricsAdminRoutes } from "../src/routes/metrics.ts";
import { MetricsService, tidyExposition, type MetricsSources } from "../src/services/metrics.ts";
import type { BlocklistReport } from "../src/services/blocklists.ts";

const ALL_GROUPS = ["received", "sent", "signins", "queue", "edges", "health", "process", "storage"] as const;

describe("metrics", () => {
	let database: SQL;
	let repository: MetricsSettingsRepository;
	let listeners: Set<MailLogListener>;
	let now: Date;
	let storageReads: number;
	let services: MetricsService[];

	const emit = (event: string, fields: Record<string, string | number | boolean | string[]>) => {
		for (const listener of listeners) listener(event, fields, now);
	};

	const sources = (): MetricsSources => ({
		version: "9.9.9",
		queue: async () => ({ recipients: 3, messages: 2, retrying: 1, sending: 1, oldestAt: new Date(now.valueOf() - 90_000).toISOString() }),
		edges: {
			list: async () => [{ id: "edge-1", name: "mx1.example.com" }],
			status: () => ({ state: "online", latencyMs: 42, mailAppConnections: 5 }),
			lastConnectionAt: () => "2026-12-25T09:59:00.000Z",
			sendingEdges: () => 1,
		},
		blocklists: () =>
			({
				enabled: true,
				checkedAt: "2026-12-25T09:00:00.000Z",
				lists: [
					{ id: "spamcop", name: "SpamCop", kind: "ip", working: true },
					{ id: "barracuda", name: "Barracuda", kind: "ip", working: false },
				],
				targets: [{ results: [{ list: "spamcop", state: "listed" }] }],
				listed: 1,
			}) as unknown as BlocklistReport,
		certificateExpiresAt: () => "2027-03-01T00:00:00.000Z",
		storage: async () => {
			storageReads += 1;
			return { mailboxes: 4, domains: 2, verifiedDomains: 1, storageUsedBytes: 1024 };
		},
		inboundRejections: () => ({ ip: 7, recipient: 2 }),
	});

	const service = (overrides: Partial<MetricsSources> = {}) => {
		const created = new MetricsService(
			repository,
			{ ...sources(), ...overrides },
			{
				subscribe: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				now: () => now,
				startedAt: new Date("2026-12-25T08:00:00Z"),
			},
		);
		services.push(created);
		return created;
	};

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		repository = new MetricsSettingsRepository(database);
		listeners = new Set();
		now = new Date("2026-12-25T10:00:00Z");
		storageReads = 0;
		services = [];
	});

	afterEach(async () => {
		for (const created of services) created.stop();
		await database.close({ timeout: 0 });
	});

	test("starts turned off with a token required and storage left out", async () => {
		const metrics = service();
		await metrics.start();

		expect(metrics.view()).toEqual({
			enabled: false,
			requireToken: true,
			groups: ["received", "sent", "signins", "queue", "edges", "health", "process"],
			hasToken: false,
			tokenCreatedAt: null,
		});
		expect(await metrics.access("Bearer anything")).toBe("disabled");
		expect(listeners.size).toBe(0);
	});

	test("creates a token when turned on and only accepts that token", async () => {
		const metrics = service();
		await metrics.start();
		const { view, token } = await metrics.update({ enabled: true, requireToken: true, groups: ["process"] });

		expect(token).toMatch(/^rmo_[A-Za-z0-9_-]{43}$/u);
		expect(view.hasToken).toBe(true);
		expect(await metrics.access(`Bearer ${token}`)).toBe("allowed");
		expect(await metrics.access(`bearer   ${token}`)).toBe("allowed");
		expect(await metrics.access(null)).toBe("unauthorized");
		expect(await metrics.access(token)).toBe("unauthorized");
		expect(await metrics.access(`Bearer ${token}x`)).toBe("unauthorized");
		expect(await metrics.access(`Basic ${btoa(`user:${token}`)}`)).toBe("unauthorized");

		const second = await metrics.update({ enabled: true, requireToken: true, groups: ["process"] });
		expect(second.token).toBeNull();

		const replaced = await metrics.createToken();
		expect(await metrics.access(`Bearer ${token}`)).toBe("unauthorized");
		expect(await metrics.access(`Bearer ${replaced.token}`)).toBe("allowed");

		const stored = await database<Array<{ token_hash: string }>>`SELECT token_hash FROM rabbitmail_metrics_settings`;
		expect(stored[0]?.token_hash).toMatch(/^[0-9a-f]{64}$/u);
		expect(stored[0]?.token_hash).not.toContain(replaced.token.slice(4));

		const restarted = service();
		await restarted.start();
		expect(await restarted.access(`Bearer ${replaced.token}`)).toBe("allowed");
	});

	test("serves without a token only when the token is turned off", async () => {
		const metrics = service();
		await metrics.start();
		const { token } = await metrics.update({ enabled: true, requireToken: false, groups: [] });

		expect(token).toBeNull();
		expect(await metrics.access(null)).toBe("allowed");
	});

	test("counts mail from the log only for the chosen groups", async () => {
		const metrics = service();
		await metrics.start();
		await metrics.update({ enabled: true, requireToken: false, groups: ["received", "sent", "signins"] });

		emit("smtp.inbound", { result: "stored", via: "edge:mx1.example.com", tls: true, bytes: 4000, rating: "trusted", ai: "reviewed" });
		emit("smtp.inbound", { result: "junk", tls: false, bytes: 1000, rating: "suspicious" });
		emit("smtp.inbound", { result: "rejected", tls: true, bytes: 900, rating: "dangerous" });
		emit("smtp.inbound", { result: "weird\nvalue", tls: true });
		emit("smtp.recipient", { result: "refused", via: "edge:mx1.example.com" });
		emit("smtp.data", { result: "deferred" });
		emit("outbound.queued", { id: "a", to: ["one@example.net", "two@example.net"], bytes: 2048 });
		emit("outbound.delivered", { id: "a" });
		emit("outbound.bounced", { id: "a" });
		emit("smtp.submission", { result: "queued" });
		emit("mail.forward", { result: "queued" });
		emit("mail.auto-reply", { result: "over-limit" });
		emit("imap.login", { result: "failed" });
		emit("imap.login", { result: "ok" });
		emit("smtp.auth", { result: "failed" });

		const output = await metrics.render();
		expect(output).toContain('rabbitmail_received_messages_total{result="stored",tls="yes",via="edge:mx1.example.com"} 1');
		expect(output).toContain('rabbitmail_received_messages_total{result="junk",tls="no",via="direct"} 1');
		expect(output).toContain('rabbitmail_received_messages_total{result="other",tls="yes",via="direct"} 1');
		expect(output).toContain("rabbitmail_received_stored_bytes_total 5000");
		expect(output).toContain('rabbitmail_received_ratings_total{rating="dangerous"} 1');
		expect(output).toContain("rabbitmail_ai_reviews_total 1");
		expect(output).toContain('rabbitmail_refused_recipients_total{result="refused",via="edge:mx1.example.com"} 1');
		expect(output).toContain('rabbitmail_receive_throttled_total{reason="memory"} 1');
		expect(output).toContain('rabbitmail_receive_throttled_total{reason="ip"} 7');
		expect(output).toContain('rabbitmail_receive_throttled_total{reason="recipient"} 2');
		expect(output).toContain("rabbitmail_sent_messages_total 1");
		expect(output).toContain("rabbitmail_sent_recipients_total 2");
		expect(output).toContain("rabbitmail_sent_bytes_total 2048");
		expect(output).toContain('rabbitmail_deliveries_total{result="delivered"} 1');
		expect(output).toContain('rabbitmail_deliveries_total{result="bounced"} 1');
		expect(output).toContain('rabbitmail_deliveries_total{result="removed"} 0');
		expect(output).toContain('rabbitmail_submissions_total{result="queued"} 1');
		expect(output).toContain('rabbitmail_automatic_messages_total{kind="forward",result="queued"} 1');
		expect(output).toContain('rabbitmail_automatic_messages_total{kind="auto_reply",result="over_limit"} 1');
		expect(output).toContain('rabbitmail_mail_app_sign_in_failures_total{protocol="imap"} 1');
		expect(output).toContain('rabbitmail_mail_app_sign_in_failures_total{protocol="smtp"} 1');
		expect(output).toContain('rabbitmail_build_info{version="9.9.9"} 1');
		expect(output).not.toContain("rabbitmail_queue_");
		expect(output).not.toContain("rabbitmail_process_");
		expect(output.trimEnd().endsWith("# EOF")).toBe(true);
		expect(output).not.toMatch(/^rabbitmail_received_messages_total \d/mu);
		expect(output).not.toMatch(/^rabbitmail_deliveries_created \d/mu);
		expect(output).toContain("rabbitmail_sent_messages_total 1\n");

		for (const line of output.split("\n").filter((sample) => sample && !sample.startsWith("#"))) {
			expect(line).toMatch(/^[a-z_]+(\{[^}]*\})? -?[0-9.e+]+$/u);
		}
	});

	test("stops listening to the mail log when turned off or when no counted group is chosen", async () => {
		const metrics = service();
		await metrics.start();
		await metrics.update({ enabled: true, requireToken: false, groups: ["received"] });
		expect(listeners.size).toBe(1);

		await metrics.update({ enabled: true, requireToken: false, groups: ["process", "queue"] });
		expect(listeners.size).toBe(0);

		await metrics.update({ enabled: true, requireToken: false, groups: ["sent"] });
		expect(listeners.size).toBe(1);
		emit("smtp.inbound", { result: "stored", tls: true, bytes: 10 });
		await metrics.update({ enabled: false, requireToken: false, groups: ["sent", "received"] });
		expect(listeners.size).toBe(0);
		emit("outbound.queued", { id: "b", to: ["x@example.net"], bytes: 1 });

		await metrics.update({ enabled: true, requireToken: false, groups: ["received", "sent"] });
		const output = await metrics.render();
		expect(output).not.toContain('result="stored"');
		expect(output).toContain("rabbitmail_sent_messages_total 0");
	});

	test("reports the queue, edges, blocklists, certificate, process and storage", async () => {
		const metrics = service();
		await metrics.start();
		await metrics.update({ enabled: true, requireToken: false, groups: [...ALL_GROUPS] });

		const output = await metrics.render();
		expect(output).toContain("rabbitmail_queue_recipients 3");
		expect(output).toContain("rabbitmail_queue_messages 2");
		expect(output).toContain("rabbitmail_queue_retrying_recipients 1");
		expect(output).toContain("rabbitmail_queue_sending_recipients 1");
		expect(output).toContain("rabbitmail_queue_oldest_age_seconds 90");
		expect(output).toContain('rabbitmail_edge_up{edge="mx1.example.com"} 1');
		expect(output).toContain('rabbitmail_edge_latency_seconds{edge="mx1.example.com"} 0.042');
		expect(output).toContain('rabbitmail_edge_mail_app_connections{edge="mx1.example.com"} 5');
		expect(output).toContain(`rabbitmail_edge_last_smtp_connection_timestamp_seconds{edge="mx1.example.com"} ${Date.parse("2026-12-25T09:59:00Z") / 1000}`);
		expect(output).toContain("rabbitmail_edges_sending 1");
		expect(output).toContain('rabbitmail_blocklist_listings{list="spamcop"} 1');
		expect(output).toContain('rabbitmail_blocklist_listings{list="barracuda"} 0');
		expect(output).toContain('rabbitmail_blocklist_working{list="barracuda"} 0');
		expect(output).toContain(`rabbitmail_mail_certificate_expiry_timestamp_seconds ${Date.parse("2027-03-01T00:00:00Z") / 1000}`);
		expect(output).toMatch(/rabbitmail_process_resident_memory_bytes \d+/u);
		expect(output).toContain('rabbitmail_process_cpu_seconds_total{mode="user"}');
		expect(output).toContain(`rabbitmail_process_start_time_seconds ${Date.parse("2026-12-25T08:00:00Z") / 1000}`);
		expect(output).toContain("rabbitmail_mailboxes 4");
		expect(output).toContain("rabbitmail_stored_bytes 1024");
		expect(output).toContain('rabbitmail_metrics_group_up{group="storage"} 1');
	});

	test("reuses the result for a few seconds and reads storage at most every five minutes", async () => {
		const metrics = service();
		await metrics.start();
		await metrics.update({ enabled: true, requireToken: false, groups: ["storage"] });

		const first = await metrics.render();
		expect(await metrics.render()).toBe(first);
		expect(storageReads).toBe(1);

		now = new Date(now.valueOf() + 10_000);
		await metrics.render();
		expect(storageReads).toBe(1);

		now = new Date(now.valueOf() + 300_000);
		await metrics.render();
		expect(storageReads).toBe(2);
	});

	test("marks a group that cannot be read and keeps serving the rest", async () => {
		const metrics = service({
			queue: async () => {
				throw new Error("database is gone");
			},
		});
		await metrics.start();
		await metrics.update({ enabled: true, requireToken: false, groups: ["queue", "process"] });
		const originalError = console.error;
		console.error = () => undefined;

		try {
			const output = await metrics.render();
			expect(output).toContain('rabbitmail_metrics_group_up{group="queue"} 0');
			expect(output).toContain('rabbitmail_metrics_group_up{group="process"} 1');
			expect(output).not.toContain("rabbitmail_queue_recipients");
		} finally {
			console.error = originalError;
		}
	});

	test("serves the endpoint with the right type and only to the token holder", async () => {
		const metrics = service();
		await metrics.start();
		const app = createServerApp(
			{ allowedOrigins: ["https://mail.example.com"] },
			{ metrics, accounts: new AccountRepository(database), sessions: new SessionRepository(database) },
		);

		expect((await app.handle(new Request("http://localhost/metrics"))).status).toBe(404);

		const { token } = await metrics.update({ enabled: true, requireToken: true, groups: ["process"] });
		const refused = await app.handle(new Request("http://localhost/metrics"));
		expect(refused.status).toBe(401);
		expect(refused.headers.get("www-authenticate")).toContain("Bearer");

		const response = await app.handle(new Request("http://localhost/metrics", { headers: { Authorization: `Bearer ${token}` } }));
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/openmetrics-text; version=1.0.0; charset=utf-8");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.text()).toContain("rabbitmail_process_resident_memory_bytes");
	});

	test("limits how often the endpoint can be read", async () => {
		const metrics = service();
		await metrics.start();
		await metrics.update({ enabled: true, requireToken: false, groups: [] });
		const app = createServerApp(
			{ allowedOrigins: ["https://mail.example.com"] },
			{ metrics, accounts: new AccountRepository(database), sessions: new SessionRepository(database) },
		);
		const statuses: number[] = [];

		for (let index = 0; index < 61; index++) {
			statuses.push((await app.handle(new Request("http://localhost/metrics"))).status);
		}

		expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true);
		expect(statuses[60]).toBe(429);
	});

	test("admin routes change settings and hand out the token once", async () => {
		const metrics = service();
		await metrics.start();
		const app = new Web();
		const allowed = { administrator: { id: "admin" } } as never;
		registerMetricsAdminRoutes(app, {
			authorize: async () => allowed,
			authorizeMutation: async () => allowed,
			metrics,
		});
		const put = (body: unknown) =>
			app.handle(
				new Request("http://localhost/api/v1/admin/metrics", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
			);

		const initial = (await (await app.handle(new Request("http://localhost/api/v1/admin/metrics"))).json()) as Record<string, unknown>;
		expect(initial.groups).toEqual([...ALL_GROUPS]);
		expect(initial.token).toBeUndefined();

		expect((await put({ enabled: true, requireToken: true })).status).toBe(400);
		expect((await put({ enabled: true, requireToken: true, groups: ["nope"] })).status).toBe(400);
		expect((await put({ enabled: "yes", requireToken: true, groups: [] })).status).toBe(400);
		expect((await put({ enabled: true, requireToken: true, groups: [], tokenHash: "00" })).status).toBe(400);

		const enabled = (await (await put({ enabled: true, requireToken: true, groups: ["storage", "queue"] })).json()) as {
			metrics: { groups: string[]; hasToken: boolean };
			token?: string;
		};
		expect(enabled.metrics.groups).toEqual(["queue", "storage"]);
		expect(enabled.metrics.hasToken).toBe(true);
		expect(enabled.token).toMatch(/^rmo_/u);

		const view = await (await app.handle(new Request("http://localhost/api/v1/admin/metrics"))).text();
		expect(view).not.toContain(enabled.token!);
		expect(view).not.toContain("tokenHash");

		const replaced = (await (await app.handle(new Request("http://localhost/api/v1/admin/metrics/token", { method: "POST" }))).json()) as { token: string };
		expect(replaced.token).not.toBe(enabled.token);
		expect(await metrics.access(`Bearer ${replaced.token}`)).toBe("allowed");
	});

	test("drops sample timestamps and the empty series of labeled counters", () => {
		const output = tidyExposition(
			[
				"# TYPE rabbitmail_edge_up gauge",
				'rabbitmail_edge_up{edge="home } 1 2"} 1 1798217764.869',
				'rabbitmail_edge_up{edge="say \\"hi\\""} 0 1798217764.869',
				"# TYPE rabbitmail_deliveries counter",
				"rabbitmail_deliveries_total 0 1798217764.867",
				'rabbitmail_deliveries_total{result="delivered"} 3 1798217764.868',
				"rabbitmail_deliveries_created 1798217764.867 1798217764.867",
				"# TYPE rabbitmail_sent counter",
				"rabbitmail_sent_total 4 1798217764.868",
				'rabbitmail_build_info{version="1.0.0"} 1',
				"# EOF",
			].join("\n"),
			new Set(["rabbitmail_deliveries"]),
		);

		expect(output.split("\n")).toEqual([
			"# TYPE rabbitmail_edge_up gauge",
			'rabbitmail_edge_up{edge="home } 1 2"} 1',
			'rabbitmail_edge_up{edge="say \\"hi\\""} 0',
			"# TYPE rabbitmail_deliveries counter",
			'rabbitmail_deliveries_total{result="delivered"} 3',
			"# TYPE rabbitmail_sent counter",
			"rabbitmail_sent_total 4",
			'rabbitmail_build_info{version="1.0.0"} 1',
			"# EOF",
		]);
	});

	test("the queue query counts waiting deliveries", async () => {
		const queue = new OutboundQueueRepository(database);
		expect(await queue.stats(now)).toEqual({ recipients: 0, messages: 0, retrying: 0, sending: 0, oldestAt: null });

		const vault = await createVault("master password for the vault");
		const account = await new AccountRepository(database).create({
			email: "info@example.org",
			authenticationPassword: "account password",
			vaultRegistration: vault.registration,
		});
		await queue.enqueue(
			{
				id: crypto.randomUUID(),
				accountId: account.id,
				envelopeFrom: "info@example.org",
				headerMessageId: "<a@example.org>",
				sizeBytes: 24,
				recipients: ["one@example.net", "two@example.net"],
				expiresAt: new Date(now.valueOf() + 86_400_000),
			},
			new Date(now.valueOf() - 60_000),
		);

		const stats = await queue.stats(now);
		expect(stats.recipients).toBe(2);
		expect(stats.messages).toBe(1);
		expect(stats.retrying).toBe(0);
		expect(stats.oldestAt).toBe(new Date(now.valueOf() - 60_000).toISOString());
	});
});
