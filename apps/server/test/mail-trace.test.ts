import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { mailLog } from "@rabbitmail/smtp";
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
import { MailTraceRepository } from "../src/database/mail-trace-repository.ts";
import { MailboxRepository } from "../src/database/mailbox-repository.ts";
import { ServerSettingsRepository, type RuntimeServerSettings } from "../src/database/server-settings-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { AdministratorTwoFactorRepository } from "../src/database/two-factor-repository.ts";
import { LocalInbound } from "../src/mail/local-inbound.ts";
import type { InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";
import { MailTrace, traceEntry } from "../src/services/mail-trace.ts";

const allowedOrigin = "https://mail.example.com";
const DAY = 24 * 60 * 60 * 1000;

describe("mail trace", () => {
	let database: SQL;
	let settings: Partial<RuntimeServerSettings>;
	let now: Date;
	let trace: MailTrace;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		settings = {};
		now = new Date("2026-12-25T10:00:00Z");
		trace = new MailTrace({
			repository: new MailTraceRepository(database),
			settings: async () => settings as RuntimeServerSettings,
			now: () => now,
			flushIntervalMs: 60_000,
		});
	});

	afterEach(async () => {
		await trace.stop();
		await database.close({ timeout: 0 });
	});

	test("keeps delivery results and leaves out sign-ins and queued submissions", async () => {
		trace.start();
		mailLog("smtp.inbound", {
			remote: "209.85.161.52",
			helo: "mail-oo1-f52.google.com",
			tls: true,
			via: "edge:mx1.example.com",
			result: "stored",
			from: "Someone@Gmail.com",
			to: ["Info@Example.org", "sales@example.org"],
			id: "628be4a1-647a-40cf-a2f8-e46b5491e408",
			bytes: 4439,
			rating: "trusted",
		});
		mailLog("smtp.auth", { remote: "203.0.113.9", result: "failed", user: "pay@example.org" });
		mailLog("smtp.submission", { remote: "203.0.113.10", result: "queued", from: "info@example.org", to: ["friend@example.net"], detail: "id" });
		mailLog("imap.login", { remote: "203.0.113.11", result: "accepted" });
		mailLog("outbound.deferred", {
			id: "message-id",
			from: "info@example.org",
			to: ["friend@example.net"],
			attempt: 2,
			detail: "451 try again later (through mx1.example.com)",
		});
		mailLog("mail.forward", { mailbox: "info@example.org", to: "me@example.net", from: "someone@gmail.com", result: "queued" });
		mailLog("mail.forward", { mailbox: "info@example.org", to: "me@example.net", from: "someone@gmail.com", result: "over-limit" });

		const entries = await trace.list();
		expect(entries.map((entry) => entry.result)).toEqual(["over-limit", "deferred", "stored"]);
		const [forward, deferred, stored] = entries;
		expect(stored).toMatchObject({
			direction: "in",
			sender: "someone@gmail.com",
			recipients: ["info@example.org", "sales@example.org"],
			remote: "209.85.161.52",
			helo: "mail-oo1-f52.google.com",
			tls: true,
			via: "mx1.example.com",
			messageId: "628be4a1-647a-40cf-a2f8-e46b5491e408",
			bytes: 4439,
			rating: "trusted",
			attempt: null,
		});
		expect(deferred).toMatchObject({ direction: "out", recipients: ["friend@example.net"], attempt: 2, tls: null, bytes: null });
		expect(forward).toMatchObject({ direction: "out", sender: "info@example.org", recipients: ["me@example.net"] });
		expect(forward!.detail).toContain("send limit");
	});

	test("shows an address refused at an edge", async () => {
		trace.start();
		const delivery = { acceptsRecipient: async (email: string) => email === "info@example.org" } as unknown as InboundMailDelivery;
		const edge = new LocalInbound(delivery).withSource("edge:mx1.example.com");
		expect(await edge.acceptsRecipient("info@example.org")).toBe("accept");
		expect(await edge.acceptsRecipient("nobody@example.org")).toBe("reject");
		expect(await new LocalInbound(delivery).acceptsRecipient("direct@example.org")).toBe("reject");

		const entries = await trace.list();
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ direction: "in", result: "refused", recipients: ["nobody@example.org"], via: "mx1.example.com" });
		expect(entries[0]!.detail).toContain("No mailbox");
	});

	test("replaces control characters from remote replies before saving", async () => {
		await new MailTraceRepository(database).add([
			{
				createdAt: now.toISOString(),
				direction: "out",
				result: "deferred",
				sender: "info@example.com",
				recipients: ["friend@remote.example"],
				remote: "",
				helo: "",
				tls: null,
				via: "",
				messageId: "",
				bytes: null,
				rating: "",
				attempt: 1,
				detail: "451 busy\u0000\r\nnow",
			},
		]);

		expect((await trace.list())[0]!.detail).toBe("451 busy now");
	});

	test("searches without regard to case and filters problems, direction and older pages", async () => {
		const at = (minutes: number) => new Date(now.valueOf() - minutes * 60_000);
		trace.record("smtp.inbound", { result: "stored", from: "a@gmail.com", to: ["info@passky.org"], via: "edge:mx1.example.com" }, at(5));
		trace.record("smtp.inbound", { result: "rejected", from: "spam@spam.test", to: ["info@passky.org"], detail: "Message rejected as spam" }, at(4));
		trace.record("outbound.bounced", { id: "m1", from: "info@passky.org", to: ["gone@example.net"], detail: "550 no such user" }, at(3));
		trace.record("outbound.delivered", { id: "m2", from: "info@bloggy.io", to: ["friend@example.net"] }, at(2));
		trace.record("smtp.inbound", { result: "stored", from: "b@gmail.com", to: ["100%_real@bloggy.io"] }, at(1));

		expect((await trace.list({ search: "PASSKY.org" })).map((entry) => entry.result)).toEqual(["bounced", "rejected", "stored"]);
		expect((await trace.list({ search: "%" })).map((entry) => entry.recipients[0])).toEqual(["100%_real@bloggy.io"]);
		expect(await trace.list({ search: "1_0" })).toHaveLength(0);
		expect((await trace.list({ search: "MX1.example" })).map((entry) => entry.sender)).toEqual(["a@gmail.com"]);
		expect((await trace.list({ problems: true })).map((entry) => entry.result)).toEqual(["bounced", "rejected"]);
		expect((await trace.list({ direction: "out" })).map((entry) => entry.messageId)).toEqual(["m2", "m1"]);

		const first = await trace.list({ limit: 2 });
		const second = await trace.list({ limit: 2, before: first.at(-1)!.createdAt });
		expect([...first, ...second].map((entry) => entry.createdAt)).toEqual([1, 2, 3, 4].map((minutes) => at(minutes).toISOString()));
	});

	test("keeps nothing when turned off and deletes entries past the retention", async () => {
		settings = { mailTraceDays: 0 } as Partial<RuntimeServerSettings>;
		trace.record("smtp.inbound", { result: "stored", to: ["info@example.org"] });
		expect(await trace.list()).toHaveLength(0);

		settings = { mailTraceDays: 2, mailTraceRows: 1000 } as Partial<RuntimeServerSettings>;
		trace.record("smtp.inbound", { result: "stored", to: ["old@example.org"] }, new Date(now.valueOf() - 3 * DAY));
		trace.record("smtp.inbound", { result: "stored", to: ["new@example.org"] }, new Date(now.valueOf() - DAY));
		await trace.flush();
		await trace.prune();
		expect((await trace.list()).map((entry) => entry.recipients[0])).toEqual(["new@example.org"]);

		for (let index = 0; index < 1005; index += 1) {
			trace.record("smtp.inbound", { result: "stored", to: [`r${index}@example.org`] }, new Date(now.valueOf() - 1000 + index));
		}

		await trace.flush();
		await trace.prune();
		const rows = await database<Array<{ total: number | string }>>`SELECT COUNT(*) AS total FROM rabbitmail_mail_trace`;
		expect(Number(rows[0]!.total)).toBe(1000);
		expect((await trace.list({ limit: 1 }))[0]!.recipients).toEqual(["r1004@example.org"]);
	});

	test("maps rate limits and failed submissions to readable rows", () => {
		const time = new Date();
		expect(traceEntry("smtp.rate_limit", { reason: "ip", limitPerMinute: 60, to: ["info@example.org"] }, time)).toMatchObject({
			direction: "in",
			result: "deferred",
			detail: "Receiving limit of 60 a minute for this sending address reached, so the sender will retry",
		});
		expect(
			traceEntry("smtp.submission", { result: "refused", account: "info@example.org", to: ["x@example.net"], detail: "Over the limit" }, time),
		).toMatchObject({
			direction: "out",
			result: "refused",
			sender: "info@example.org",
		});
		expect(traceEntry("smtp.auth", { result: "failed" }, time)).toBeNull();
		expect(
			traceEntry(
				"outbound.removed",
				{ id: "m1", from: "info@example.org", to: ["friend@example.net"], attempt: 4, detail: "Removed from the queue by an administrator" },
				time,
			),
		).toMatchObject({ direction: "out", result: "removed", attempt: 4, detail: "Removed from the queue by an administrator" });
	});

	test("only administrators can read it, and retention settings are checked", async () => {
		const administrators = new AdministratorRepository(database);
		const administratorSessions = new AdministratorSessionRepository(database);
		const bootstrap = await administrators.bootstrap();
		const cookie = `rabbitmail_admin_session=${(await administratorSessions.create(bootstrap!.administrator.id)).token}`;
		const serverSettings = new ServerSettingsRepository(database);
		const app = createServerApp(
			{ allowedOrigins: [allowedOrigin] },
			{
				accounts: new AccountRepository(database),
				sessions: new SessionRepository(database),
				mailTrace: trace,
				admin: new AdminRepository(database),
				mailboxes: new MailboxRepository(database),
				domains: new DomainRepository(database),
				domainDns: { verifyOwnership: async () => true },
				invitations: new InvitationRepository(database),
				administrators,
				administratorSessions,
				administratorTwoFactor: new AdministratorTwoFactorRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32)))),
				serverSettings,
				domainAccess: new DomainAccessRepository(database),
				licenses: new LicenseRepository(database),
				domainSetups: new DomainSetupRepository(database),
			},
		);
		trace.record("smtp.inbound", { result: "rejected", from: "spam@spam.test", to: ["info@example.org"] });
		trace.record("outbound.delivered", { id: "m1", from: "info@example.org", to: ["friend@example.net"] });
		const get = (path: string, headers: Record<string, string> = {}) =>
			app.handle(new Request(`http://localhost${path}`, { headers: { Origin: allowedOrigin, ...headers } }));

		expect((await get("/api/v1/admin/mail-trace")).status).toBe(401);
		const response = await get("/api/v1/admin/mail-trace?direction=in&problems=1&search=example.org", { Cookie: cookie });
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		const body = (await response.json()) as { entries: Array<{ result: string }>; settings: { mailTraceDays: number; mailTraceRows: number } };
		expect(body.entries.map((entry) => entry.result)).toEqual(["rejected"]);
		expect(body.settings).toEqual({ mailTraceDays: 7, mailTraceRows: 100_000 });

		const base = { defaultStorageLimitBytes: 1024 * 1024 * 1024, freeMonthlySendLimit: 100, registrationRequiresInvite: true };
		await expect(serverSettings.update({ ...base, mailTraceDays: 91 })).rejects.toThrow();
		await expect(serverSettings.update({ ...base, mailTraceRows: 999 })).rejects.toThrow();
		await serverSettings.update({ ...base, mailTraceDays: 0, mailTraceRows: 5000 });
		expect(await serverSettings.get(base)).toMatchObject({ mailTraceDays: 0, mailTraceRows: 5000 });
	});
});
