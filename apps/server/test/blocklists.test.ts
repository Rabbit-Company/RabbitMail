import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createServerApp } from "../src/app.ts";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdminRepository } from "../src/database/admin-repository.ts";
import { AdministratorRepository, AdministratorSessionRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainAccessRepository } from "../src/database/domain-access-repository.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { DomainSetupRepository } from "../src/database/domain-setup-repository.ts";
import { InvitationRepository } from "../src/database/invitation-repository.ts";
import { LicenseRepository } from "../src/database/license-repository.ts";
import { MailboxRepository } from "../src/database/mailbox-repository.ts";
import type { QueueEntry, QueueSelection, QueueSummary } from "../src/database/outbound-queue-repository.ts";
import { SecurityLogRepository } from "../src/database/security-log-repository.ts";
import { ServerSettingsRepository } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { queueSelection } from "../src/routes/admin.ts";
import { BlocklistMonitor, publicAddress, reversedAddress, type BlocklistResolver, type BlocklistSources } from "../src/services/blocklists.ts";
import { SecurityLog } from "../src/services/security-log.ts";

const allowedOrigin = "https://mail.example.com";

function notFound(): Error {
	return Object.assign(new Error("not found"), { code: "ENOTFOUND" });
}

class FakeResolver implements BlocklistResolver {
	readonly answers = new Map<string, string[]>();
	readonly queries: string[] = [];

	constructor(zones: string[]) {
		for (const zone of zones) {
			this.answers.set(`2.0.0.127.${zone}`, ["127.0.0.2"]);
		}
	}

	async resolve4(host: string): Promise<string[]> {
		this.queries.push(host);
		const answer = this.answers.get(host);

		if (!answer) {
			throw notFound();
		}

		return answer;
	}

	async resolve6(host: string): Promise<string[]> {
		const answer = this.answers.get(`v6 ${host}`);

		if (!answer) {
			throw notFound();
		}

		return answer;
	}
}

const ADDRESS_ZONES = ["zen.spamhaus.org", "bl.spamcop.net", "b.barracudacentral.org", "bl.mailspike.net", "psbl.surriel.com"];

function resolverWithTestPoints(): FakeResolver {
	const resolver = new FakeResolver(ADDRESS_ZONES);
	resolver.answers.set("dbltest.com.dbl.spamhaus.org", ["127.0.1.2"]);
	return resolver;
}

describe("blocklist checks", () => {
	test("reverses addresses and skips private ones", () => {
		expect(reversedAddress("203.0.113.5")).toBe("5.113.0.203");
		expect(reversedAddress("2a01:4f8::1")).toBe(`1.${"0.".repeat(23)}8.f.4.0.1.0.a.2`);
		expect(reversedAddress("::ffff:1.2.3.4")).toBeNull();
		expect(reversedAddress("mail.example.com")).toBeNull();
		expect(publicAddress("198.51.100.7")).toBe(true);
		expect(publicAddress("2a01:4f8::7")).toBe(true);

		for (const address of ["10.0.0.1", "100.64.1.1", "127.0.0.1", "172.16.4.4", "192.168.1.5", "169.254.0.1", "fd00::1", "::1", "2001:db8::1", "fe80::1"]) {
			expect(publicAddress(address)).toBe(false);
		}
	});

	test("checks sending addresses and domains, and ignores lists that do not answer correctly", async () => {
		const resolver = resolverWithTestPoints();
		resolver.answers.set("mx.example.net", ["198.51.100.7"]);
		resolver.answers.set("v6 mx.example.net", ["2a01:4f8::7"]);
		resolver.answers.set("7.100.51.198.zen.spamhaus.org", ["127.0.0.10"]);
		resolver.answers.set("7.100.51.198.bl.spamcop.net", ["127.0.0.2"]);
		resolver.answers.set("spam.test.dbl.spamhaus.org", ["127.0.1.2"]);
		resolver.answers.delete("2.0.0.127.b.barracudacentral.org");
		resolver.answers.set("1.0.0.127.bl.mailspike.net", ["127.0.0.2"]);
		const logs: string[] = [];
		let sources: BlocklistSources = {
			route: "direct",
			relayForMailboxes: false,
			hosts: [
				{ host: "mx.example.net", source: "This server" },
				{ host: "198.51.100.7", source: "This server" },
				{ host: "192.168.1.5", source: "This server" },
			],
			domains: ["example.org", "Spam.test"],
		};
		const monitor = new BlocklistMonitor({ enabled: true, resolver, sources: async () => sources, log: (message) => logs.push(message), minimumGapMs: 0 });

		const report = await monitor.check();
		expect(report.lists.map((list) => [list.id, list.working])).toEqual([
			["spamhaus-zen", true],
			["spamcop", true],
			["barracuda", false],
			["mailspike", false],
			["psbl", true],
			["spamhaus-dbl", true],
		]);
		expect(report.lists.find((list) => list.id === "mailspike")?.detail).toContain("every lookup");
		expect(report.listed).toBe(2);
		expect(report.targets.map((target) => target.value)).toEqual(["198.51.100.7", "spam.test", "2a01:4f8::7", "example.org"]);
		const address = report.targets[0]!;
		expect(address.sources).toEqual(["This server"]);
		expect(address.results.map((result) => [result.list, result.state])).toEqual([
			["spamhaus-zen", "listed"],
			["spamcop", "listed"],
			["barracuda", "unavailable"],
			["mailspike", "unavailable"],
			["psbl", "clear"],
		]);
		expect(address.results[0]?.detail).toContain("Spamhaus PBL");
		expect(report.targets[2]?.results.map((result) => result.list)).toEqual(["spamhaus-zen"]);
		expect(report.targets[1]?.results.map((result) => [result.list, result.state])).toEqual([["spamhaus-dbl", "listed"]]);
		expect(report.notes).toEqual(["192.168.1.5 (This server) is a private address, so blocklists do not apply to it"]);
		expect(logs).toHaveLength(3);
		expect(resolver.queries).not.toContain("5.1.168.192.zen.spamhaus.org");

		resolver.answers.delete("7.100.51.198.bl.spamcop.net");
		await monitor.check();
		expect(logs.slice(3)).toEqual(["Blocklist: 198.51.100.7 is no longer listed on SpamCop"]);

		sources = { ...sources, route: "relay" };
		const relayed = await monitor.check();
		expect(relayed.targets.map((target) => target.kind)).toEqual(["domain", "domain"]);
		expect(relayed.route).toBe("relay");
	});

	test("explains when Spamhaus refuses a public resolver and uses a DQS key", async () => {
		const resolver = resolverWithTestPoints();
		resolver.answers.set("2.0.0.127.zen.spamhaus.org", ["127.255.255.254"]);
		resolver.answers.set("1.0.0.127.zen.spamhaus.org", ["127.255.255.254"]);
		const sources = async (): Promise<BlocklistSources> => ({
			route: "direct",
			relayForMailboxes: false,
			hosts: [{ host: "198.51.100.7", source: "This server" }],
			domains: [],
		});
		const report = await new BlocklistMonitor({ enabled: true, resolver, sources }).check();
		const zen = report.lists.find((list) => list.id === "spamhaus-zen")!;
		expect(zen.working).toBe(false);
		expect(zen.detail).toContain("RABBITMAIL_SPAMHAUS_DQS_KEY");
		expect(report.targets[0]?.results[0]).toMatchObject({ list: "spamhaus-zen", state: "unavailable" });
		expect(report.listed).toBe(0);

		const key = "abcdefghijklmnopqrstuvwxyz";
		const keyed = new FakeResolver([`${key}.zen.dq.spamhaus.net`, ...ADDRESS_ZONES.slice(1)]);
		keyed.answers.set(`dbltest.com.${key}.dbl.dq.spamhaus.net`, ["127.0.1.2"]);
		keyed.answers.set(`7.100.51.198.${key}.zen.dq.spamhaus.net`, ["127.0.0.4"]);
		const withKey = await new BlocklistMonitor({ enabled: true, resolver: keyed, sources, spamhausKey: key, log: () => undefined }).check();
		expect(withKey.spamhausKey).toBe(true);
		expect(withKey.lists.every((list) => list.working)).toBe(true);
		expect(withKey.targets[0]?.results[0]).toMatchObject({ state: "listed", detail: expect.stringContaining("Spamhaus XBL") });
	});

	test("does nothing when turned off and does not repeat checks too often", async () => {
		const resolver = resolverWithTestPoints();
		let calls = 0;
		const sources = async (): Promise<BlocklistSources> => {
			calls += 1;
			return { route: "off", relayForMailboxes: false, hosts: [], domains: [] };
		};
		const off = new BlocklistMonitor({ enabled: false, resolver, sources });
		expect((await off.checkNow()).checkedAt).toBeNull();
		expect(calls).toBe(0);

		const on = new BlocklistMonitor({ enabled: true, resolver, sources });
		const first = await on.checkNow();
		const second = await on.checkNow();
		expect(first.checkedAt).not.toBeNull();
		expect(second.checkedAt).toBe(first.checkedAt);
		expect(calls).toBe(1);
	});
});

describe("queue and blocklist admin routes", () => {
	let database: SQL;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	let securityLog: SecurityLog;
	let selections: Array<[string, QueueSelection]>;

	const entry: QueueEntry = {
		id: "0b6c4b3e-8a51-4f53-9d47-1a2b3c4d5e6f",
		messageId: "6c0f8a35-1c11-4bd6-a2a4-4f6b7c8d9e0a",
		recipient: "friend@gmail.com",
		sender: "info@example.com",
		headerMessageId: "<abc@example.com>",
		sizeBytes: 1200,
		attempts: 3,
		createdAt: "2026-12-25T09:00:00.000Z",
		nextAttemptAt: "2026-12-25T10:00:00.000Z",
		expiresAt: "2026-12-28T09:00:00.000Z",
		lastError: "421 4.7.0 Try again later",
		sending: false,
	};
	const summary: QueueSummary = {
		recipients: 1,
		messages: 1,
		oldestAt: entry.createdAt,
		destinations: [{ domain: "gmail.com", recipients: 1, oldestAt: entry.createdAt, lastError: entry.lastError }],
		counted: 1,
	};

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const administrators = new AdministratorRepository(database);
		const administratorSessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		cookie = `rabbitmail_admin_session=${(await administratorSessions.create(bootstrap!.administrator.id)).token}`;
		const accounts = new AccountRepository(database);
		securityLog = new SecurityLog({
			repository: new SecurityLogRepository(database),
			settings: async () => ({}),
			accounts,
			serverName: "mail.example.com",
			deliver: async () => undefined,
		});
		selections = [];
		const resolver = resolverWithTestPoints();
		app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts,
				sessions: new SessionRepository(database),
				securityLog,
				outboundQueue: {
					queue: async (search: string) => ({ entries: search === "nothing" ? [] : [entry], summary }),
					retry: async (selection: QueueSelection) => {
						selections.push(["retry", selection]);
						return 1;
					},
					remove: async (selection: { ids: string[] } | { domain: string }) => {
						selections.push(["remove", selection]);
						return 2;
					},
				},
				blocklists: new BlocklistMonitor({
					enabled: true,
					resolver,
					sources: async () => ({ route: "direct", relayForMailboxes: false, hosts: [{ host: "198.51.100.7", source: "This server" }], domains: [] }),
				}),
				admin: new AdminRepository(database),
				mailboxes: new MailboxRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => true },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions,
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32)))),
				serverSettings: new ServerSettingsRepository(database),
				domainAccess: new DomainAccessRepository(database),
				licenses: new LicenseRepository(database),
				domainSetups: new DomainSetupRepository(database),
			},
		);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	const request = (method: string, path: string, options: { body?: unknown; headers?: Record<string, string> } = {}) =>
		app.handle(
			new Request(`http://localhost${path}`, {
				method,
				headers: {
					Origin: allowedOrigin,
					...(options.body !== undefined && { "Content-Type": "application/json" }),
					...options.headers,
				},
				...(options.body !== undefined && { body: JSON.stringify(options.body) }),
			}),
		);

	test("validates what to retry or remove", () => {
		expect(queueSelection({ ids: [entry.id] }, false)).toEqual({ ids: [entry.id] });
		expect(queueSelection({ domain: " Gmail.COM " }, false)).toEqual({ domain: "gmail.com" });
		expect(queueSelection({ all: true }, true)).toEqual({ all: true });
		expect(queueSelection({ all: true }, false)).toBeNull();
		expect(queueSelection({ ids: [] }, true)).toBeNull();
		expect(queueSelection({ ids: ["x'; DROP TABLE"] }, true)).toBeNull();
		expect(queueSelection({ ids: Array.from({ length: 501 }, () => entry.id) }, true)).toBeNull();
		expect(queueSelection({ domain: "%" }, true)).toBeNull();
		expect(queueSelection({ domain: "localhost" }, true)).toBeNull();
		expect(queueSelection({ domain: "gmail.com", ids: [entry.id] }, true)).toBeNull();
		expect(queueSelection("gmail.com", true)).toBeNull();
	});

	test("only administrators can see and change the queue, and every change is in the audit log", async () => {
		expect((await request("GET", "/api/v1/admin/queue")).status).toBe(401);
		expect((await request("POST", "/api/v1/admin/queue/retry", { body: { all: true } })).status).toBe(401);
		expect((await request("GET", "/api/v1/admin/blocklists")).status).toBe(401);

		const listed = await request("GET", "/api/v1/admin/queue?search=gmail", { headers: { Cookie: cookie } });
		expect(listed.status).toBe(200);
		expect(listed.headers.get("Cache-Control")).toBe("no-store");
		expect(await listed.json()).toEqual({ available: true, entries: [entry], summary });

		expect((await request("POST", "/api/v1/admin/queue/remove", { body: { all: true }, headers: { Cookie: cookie } })).status).toBe(400);
		expect((await request("POST", "/api/v1/admin/queue/retry", { body: { domain: "%" }, headers: { Cookie: cookie } })).status).toBe(400);
		expect(
			(await request("POST", "/api/v1/admin/queue/retry", { body: { all: true }, headers: { Cookie: cookie, Origin: "https://evil.example" } })).status,
		).toBe(403);

		const retried = await request("POST", "/api/v1/admin/queue/retry", { body: { domain: "gmail.com" }, headers: { Cookie: cookie } });
		expect(await retried.json()).toEqual({ changed: 1 });
		const removed = await request("POST", "/api/v1/admin/queue/remove", { body: { ids: [entry.id] }, headers: { Cookie: cookie } });
		expect(await removed.json()).toEqual({ changed: 2 });
		expect(selections).toEqual([
			["retry", { domain: "gmail.com" }],
			["remove", { ids: [entry.id] }],
		]);

		await securityLog.flush(true);
		const audit = (await (await request("GET", "/api/v1/admin/audit-log", { headers: { Cookie: cookie } })).json()) as {
			entries: Array<{ action: string; target: string }>;
		};
		expect(audit.entries.map((item) => [item.action, item.target]).sort()).toEqual([
			["Removed mail from the queue", "1 delivery"],
			["Retried queued mail", "All to gmail.com"],
		]);
	});

	test("runs a blocklist check on request", async () => {
		const before = (await (await request("GET", "/api/v1/admin/blocklists", { headers: { Cookie: cookie } })).json()) as {
			blocklists: { checkedAt: string | null };
		};
		expect(before.blocklists.checkedAt).toBeNull();
		expect((await request("POST", "/api/v1/admin/blocklists/check", { headers: { Cookie: cookie, Origin: "https://evil.example" } })).status).toBe(403);
		const checked = await request("POST", "/api/v1/admin/blocklists/check", { headers: { Cookie: cookie } });
		const body = (await checked.json()) as { blocklists: { checkedAt: string; listed: number; targets: Array<{ value: string }> } };
		expect(checked.status).toBe(200);
		expect(body.blocklists.checkedAt).not.toBeNull();
		expect(body.blocklists.listed).toBe(0);
		expect(body.blocklists.targets.map((target) => target.value)).toEqual(["198.51.100.7"]);
	});
});
