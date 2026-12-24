import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { SQL } from "bun";
import { parseMtaStsPolicy, probeMxCertificate, startSmtpListener, type MxCertificateResult } from "@rabbitmail/smtp";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository, type HostedDomain } from "../src/database/domain-repository.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { MtaStsSettingsRepository, TlsReportRepository, type MxCertificateCheck } from "../src/database/transport-security-repository.ts";
import { LocalInbound } from "../src/mail/local-inbound.ts";
import { buildDomainDnsGuide } from "../src/services/domain-dns.ts";
import type { InboundDeliveryResult, InboundEnvelope, InboundMailDelivery } from "../src/services/inbound-mail-delivery.ts";
import { MxCertificateStatus } from "../src/services/mx-certificates.ts";

const fixture = (name: string) => Bun.file(join(import.meta.dir, "fixtures", name)).text();
const DAY = 24 * 60 * 60 * 1000;

class Mailbox implements InboundMailDelivery {
	async acceptsRecipient(): Promise<boolean> {
		return true;
	}

	async deliver(envelope: InboundEnvelope): Promise<InboundDeliveryResult> {
		return { id: "stored", recipients: envelope.recipients.map((email) => ({ email, delivered: true })) };
	}
}

describe("MX certificate probe", () => {
	const stops: Array<() => void> = [];

	afterEach(() => {
		stops.splice(0).forEach((stop) => stop());
	});

	async function listen(withTls = true) {
		const tls = { cert: await fixture("smtp-test-cert.pem"), key: await fixture("smtp-test-key.pem") };
		const listener = startSmtpListener(new LocalInbound(new Mailbox()), {
			hostname: "127.0.0.1",
			port: 0,
			serverName: "mail.example.test",
			maxMessageBytes: 1024 * 1024,
			maxRecipients: 10,
			...(withTls && { tls: () => tls }),
		});
		stops.push(() => listener.stop(true));
		return { port: listener.port, cert: tls.cert };
	}

	const probe = (host: string, port: number, options: { ca?: string; minimumValidityMs?: number } = {}) =>
		probeMxCertificate(host, {
			heloName: "mail.example.test",
			port,
			timeoutMs: 3000,
			resolveHost: async () => ({ address: "127.0.0.1", servername: host }),
			...(options.ca && { trustedCertificates: [options.ca] }),
			...(options.minimumValidityMs !== undefined && { minimumValidityMs: options.minimumValidityMs }),
		});

	test("accepts a trusted certificate that names the MX host", async () => {
		const { port, cert } = await listen();
		const result = await probe("mail.example.test", port, { ca: cert });

		expect(result.valid).toBe(true);
		expect(result.valid && result.expiresAt.getUTCFullYear()).toBe(2126);
	});

	test("refuses an untrusted certificate, another host name, a missing STARTTLS and a certificate about to expire", async () => {
		const { port, cert } = await listen();
		const { port: plain } = await listen(false);

		expect((await probe("mail.example.test", port)).valid).toBe(false);
		expect(await probe("other.example.test", port, { ca: cert })).toMatchObject({ valid: false, reason: expect.stringContaining("other.example.test") });
		expect((await probe("mail.example.test", plain, { ca: cert })).valid).toBe(false);
		expect(await probe("mail.example.test", port, { ca: cert, minimumValidityMs: 200 * 365 * DAY })).toMatchObject({
			valid: false,
			reason: "The certificate of mail.example.test expires on 2126-09-12",
		});
	});
});

describe("MX certificate status", () => {
	const valid = (days: number, now: number): MxCertificateResult => ({ valid: true, expiresAt: new Date(now + days * DAY) });
	const invalid: MxCertificateResult = { valid: false, reason: "mx.example.com: connection refused" };

	test("needs every host to pass and remembers the result", async () => {
		let now = 0;
		const calls: string[] = [];
		const results: Record<string, MxCertificateResult> = { "a.example.com": valid(60, 0), "b.example.com": invalid };
		const status = new MxCertificateStatus(
			async (host) => {
				calls.push(host);
				return results[host]!;
			},
			{ now: () => now, lookupMx: async () => ["a.example.com"] },
		);

		expect(await status.check("example.com", ["a.example.com"])).toEqual({
			valid: true,
			detail: "Every MX host offers a trusted certificate, valid until 1970-03-02",
		});
		expect(await status.check("example.com", ["A.example.com", "b.example.com"])).toEqual({ valid: false, detail: "mx.example.com: connection refused" });
		expect(calls).toEqual(["a.example.com", "b.example.com"]);

		now = 60 * 60 * 1000;
		await status.check("example.com", ["a.example.com"]);
		expect(calls).toHaveLength(2);
	});

	test("keeps a good result through one failed check and drops it when the failure repeats", async () => {
		let now = 0;
		let result = valid(60, 0);
		const status = new MxCertificateStatus(async () => result, { now: () => now, lookupMx: async () => ["mx.example.com"] });
		const settle = () => Bun.sleep(5);

		expect((await status.check("example.com", ["mx.example.com"])).valid).toBe(true);

		result = invalid;
		now = 7 * 60 * 60 * 1000;
		await status.check("example.com", ["mx.example.com"]);
		await settle();
		expect((await status.check("example.com", ["mx.example.com"])).valid).toBe(true);

		now += 16 * 60 * 1000;
		await status.check("example.com", ["mx.example.com"]);
		await settle();
		expect(await status.check("example.com", ["mx.example.com"])).toEqual({ valid: false, detail: "mx.example.com: connection refused" });

		result = valid(60, now);
		now += 16 * 60 * 1000;
		await status.check("example.com", ["mx.example.com"]);
		await settle();
		expect((await status.check("example.com", ["mx.example.com"])).valid).toBe(true);
	});

	test("drops a good result at once when the known certificate is close to expiry", async () => {
		let now = 0;
		let result = valid(20, 0);
		const status = new MxCertificateStatus(async () => result, { now: () => now, lookupMx: async () => ["mx.example.com"] });

		expect((await status.check("example.com", ["mx.example.com"])).valid).toBe(true);

		result = { valid: false, reason: "The certificate of mx.example.com expires on 1970-01-21" };
		now = 7 * DAY;
		await status.check("example.com", ["mx.example.com"]);
		await Bun.sleep(5);
		expect((await status.check("example.com", ["mx.example.com"])).valid).toBe(false);
	});

	test("enforces only when every published MX host is one of the server's MX hosts", async () => {
		let now = 0;
		let mx: string[] | Error = ["mx1.rabbit.example"];
		const probed: string[] = [];
		const status = new MxCertificateStatus(
			async (host) => {
				probed.push(host);
				return valid(60, 0);
			},
			{
				now: () => now,
				lookupMx: async () => {
					if (mx instanceof Error) throw mx;
					return mx;
				},
			},
		);

		expect(await status.check("example.com", ["mail.rabbit.example"])).toEqual({
			valid: false,
			detail: "The MX record mx1.rabbit.example is not one of this server's MX hosts (mail.rabbit.example)",
		});
		expect(probed).toEqual([]);

		mx = [];
		now += 16 * 60 * 1000;
		await status.check("example.com", ["mail.rabbit.example"]);
		await Bun.sleep(5);
		expect(await status.check("example.com", ["mail.rabbit.example"])).toEqual({ valid: false, detail: "example.com publishes no MX record" });

		mx = ["edge1.rabbit.example", "edge2.rabbit.example"];
		now += 16 * 60 * 1000;
		await status.check("example.com", ["edge1.rabbit.example", "edge2.rabbit.example", "edge3.rabbit.example"]);
		await Bun.sleep(5);
		expect((await status.check("example.com", ["edge1.rabbit.example", "edge2.rabbit.example", "edge3.rabbit.example"])).valid).toBe(true);

		mx = new Error("SERVFAIL");
		now += 16 * 60 * 1000;
		await status.check("example.com", ["edge1.rabbit.example", "edge2.rabbit.example"]);
		await Bun.sleep(5);
		expect((await status.check("example.com", ["edge1.rabbit.example", "edge2.rabbit.example"])).valid).toBe(true);
		expect(await status.check("other.example", ["edge1.rabbit.example"])).toEqual({
			valid: false,
			detail: "The MX records of other.example could not be looked up",
		});
	});

	test("waits until the server has started before checking", async () => {
		let started = false;
		const { promise, resolve } = Promise.withResolvers<void>();
		const status = new MxCertificateStatus(async () => (started ? valid(60, Date.now()) : invalid), {
			ready: promise,
			lookupMx: async () => ["mx.example.com"],
		});
		const check = status.check("example.com", ["mx.example.com"]);

		started = true;
		resolve();
		expect((await check).valid).toBe(true);
	});
});

describe("automatic MTA-STS mode", () => {
	let database: SQL;
	let domain: HostedDomain;
	let certificates: { valid: boolean; detail: string | null; hosts: string[][] };
	let settings: MtaStsSettingsRepository;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const domains = new DomainRepository(database);
		const administrator = (await new AdministratorRepository(database).bootstrap())!.administrator;
		domain = (await domains.markVerified((await domains.create(administrator.id, "example.com")).id))!;
		certificates = { valid: true, detail: "Every MX host offers a trusted certificate, valid until 2027-03-01", hosts: [] };
		const check: MxCertificateCheck = {
			check: async (name, hosts) => {
				certificates.hosts.push([name, ...hosts]);
				return { valid: certificates.valid, detail: certificates.detail };
			},
		};
		settings = new MtaStsSettingsRepository(database, check);
	});

	test("enforces while the MX certificates are valid and tests otherwise", async () => {
		const app = createServerApp(
			{ allowedOrigins: ["https://mail.rabbit.example"], smtpHostname: "mail.rabbit.example" },
			{
				accounts: new AccountRepository(database),
				sessions: new SessionRepository(database),
				domains: new DomainRepository(database),
				mtaStsSettings: settings,
				tlsReports: new TlsReportRepository(database),
			},
		);
		const policy = async () =>
			parseMtaStsPolicy(await (await app.handle(new Request("http://localhost/.well-known/mta-sts.txt", { headers: { Host: "mta-sts.example.com" } }))).text());

		expect(await settings.setting(domain.id)).toBe("automatic");
		expect(await policy()).toEqual({ mode: "enforce", mx: ["mail.rabbit.example"], maxAge: 604800 });
		expect(certificates.hosts.at(-1)).toEqual(["example.com", "mail.rabbit.example"]);

		certificates = { ...certificates, valid: false, detail: "mail.rabbit.example: connection refused" };
		expect((await policy()).mode).toBe("testing");

		await settings.setMode(domain.id, "testing");
		certificates = { ...certificates, valid: true };
		expect((await policy()).mode).toBe("testing");
		expect(await settings.setting(domain.id)).toBe("testing");

		await settings.setMode(domain.id, "automatic");
		expect(await settings.setting(domain.id)).toBe("automatic");
		expect((await policy()).mode).toBe("enforce");
	});

	test("tells the console why the automatic mode was chosen", async () => {
		const options = { mailHostname: "mail.rabbit.example", nativeMailAvailable: true };
		const enforced = await buildDomainDnsGuide(domain, options, undefined, settings);

		expect(enforced).toMatchObject({ mtaStsMode: "enforce", mtaStsAutomatic: true, mtaStsDetail: certificates.detail });

		certificates = { ...certificates, valid: false, detail: "mail.rabbit.example: connection refused" };
		const testing = await buildDomainDnsGuide(domain, options, undefined, settings);
		expect(testing).toMatchObject({ mtaStsMode: "testing", mtaStsAutomatic: true, mtaStsDetail: "mail.rabbit.example: connection refused" });
		expect(testing.records.find((record) => record.host === "_mta-sts.example.com")?.value).not.toBe(
			enforced.records.find((record) => record.host === "_mta-sts.example.com")?.value,
		);

		await settings.setMode(domain.id, "enforce");
		expect(await buildDomainDnsGuide(domain, options, undefined, settings)).toMatchObject({
			mtaStsMode: "enforce",
			mtaStsAutomatic: false,
			mtaStsDetail: null,
		});
	});

	test("stays in testing without a certificate check", async () => {
		expect(await new MtaStsSettingsRepository(database).decide(domain, ["mail.rabbit.example"])).toEqual({
			mode: "testing",
			automatic: true,
			detail: "The certificates of the MX hosts are not checked on this server",
		});
	});
});
