import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { HttpsResponse } from "@rabbitmail/smtp";
import { AdministratorRepository } from "../src/database/administrator-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DomainRepository } from "../src/database/domain-repository.ts";
import { PublicEndpointRepository } from "../src/database/public-endpoint-repository.ts";
import {
	checkPublicEndpoints,
	endpointProblems,
	PublicEndpointMonitor,
	type EndpointExpectations,
	type PublicEndpointProbe,
} from "../src/services/public-endpoints.ts";

const POLICY = "version: STSv1\r\nmode: enforce\r\nmx: mx1.rabbit.example\r\nmax_age: 604800\r\n";

function response(status: number, body = "", headers: Record<string, string> = {}): HttpsResponse {
	return { status, headers: new Map(Object.entries(headers)), body: new TextEncoder().encode(body) };
}

interface FakeDns {
	pages: Record<string, HttpsResponse | Error>;
	addresses: Record<string, string[]>;
	txt: Record<string, string[]>;
	srv: Record<string, string[]>;
}

function healthy(domain = "example.com"): FakeDns {
	return {
		pages: {
			[`https://mta-sts.${domain}/.well-known/mta-sts.txt`]: response(200, POLICY, { "content-type": "text/plain; charset=utf-8" }),
			[`https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=postmaster%40${domain}`]: response(
				200,
				`<?xml version="1.0"?><clientConfig version="1.1"></clientConfig>`,
				{ "content-type": "application/xml" },
			),
			[`https://openpgpkey.${domain}/.well-known/openpgpkey/${domain}/policy`]: response(200, ""),
		},
		addresses: { [`mta-sts.${domain}`]: ["104.21.33.211"], [`autoconfig.${domain}`]: ["104.21.33.211"], [`openpgpkey.${domain}`]: ["104.21.33.211"] },
		txt: { [`_mta-sts.${domain}`]: ["v=STSv1; id=5d7976e543e58d44e72a"] },
		srv: { [`_autodiscover._tcp.${domain}`]: ["0 0 443 mail2.rabbit.example"] },
	};
}

function probe(dns: FakeDns): PublicEndpointProbe {
	return {
		fetch: async (url) => {
			const page = dns.pages[url];

			if (page instanceof Error) throw page;
			return page ?? response(404, "Not found");
		},
		addresses: async (host) => dns.addresses[host] ?? [],
		txt: async (host) => dns.txt[host] ?? [],
		srv: async (host) => dns.srv[host] ?? [],
	};
}

const expected: EndpointExpectations = {
	domain: "example.com",
	mailHost: "mail2.rabbit.example",
	mtaSts: { mode: "enforce", mx: ["mx1.rabbit.example"] },
	autoconfig: true,
	openpgpkey: true,
};

const statusOf = async (dns: FakeDns, name: string, expectations = expected) =>
	(await checkPublicEndpoints(expectations, probe(dns))).find((result) => result.name === name)!;

describe("public endpoint check", () => {
	test("reports every address as reachable when the proxy forwards them", async () => {
		const results = await checkPublicEndpoints(expected, probe(healthy()));

		expect(results.map((result) => [result.name, result.status])).toEqual([
			["mta-sts", "ok"],
			["autoconfig", "ok"],
			["autodiscover", "ok"],
			["openpgpkey", "ok"],
		]);
		expect(endpointProblems({ checkedAt: "", results })).toBe(0);
	});

	test("explains a reverse proxy without a site for the name", async () => {
		const dns = healthy();
		dns.pages["https://mta-sts.example.com/.well-known/mta-sts.txt"] = response(421, '{"error":"No BurrowGate site is configured for mta-sts.example.com"}');

		expect(await statusOf(dns, "mta-sts")).toEqual({
			name: "mta-sts",
			host: "mta-sts.example.com",
			status: "failed",
			detail:
				"mta-sts.example.com answered with status 421. Your reverse proxy probably has no site for mta-sts.example.com. Add one that forwards to RabbitMail like mail2.rabbit.example. Until it is fixed, other servers ignore the MTA-STS policy",
		});
	});

	test("names certificate problems, private addresses, refused connections and redirects", async () => {
		const dns = healthy();
		const url = "https://autoconfig.example.com/mail/config-v1.1.xml?emailaddress=postmaster%40example.com";
		const failure = (code: string, message = "failed") => Object.assign(new Error(message), { code });

		dns.pages[url] = failure("ERR_TLS_CERT_ALTNAME_INVALID");
		expect((await statusOf(dns, "autoconfig")).detail).toContain("does not offer a trusted certificate for its name (ERR_TLS_CERT_ALTNAME_INVALID)");

		dns.pages[url] = new Error("Mail server resolved to a private address");
		expect((await statusOf(dns, "autoconfig")).detail).toContain("resolves only to private addresses");

		dns.pages[url] = failure("ECONNREFUSED");
		expect((await statusOf(dns, "autoconfig")).detail).toContain("could not be reached on port 443 (ECONNREFUSED)");

		dns.pages[url] = response(301, "", { location: "https://example.com/" });
		expect((await statusOf(dns, "autoconfig")).detail).toContain("answers with a redirect to https://example.com/");

		dns.pages[url] = response(200, "<html>Welcome</html>");
		expect((await statusOf(dns, "autoconfig")).detail).toBe("autoconfig.example.com does not return mail settings. Make sure it forwards to RabbitMail");
	});

	test("compares the served MTA-STS policy with the one RabbitMail serves", async () => {
		const dns = healthy();
		const url = "https://mta-sts.example.com/.well-known/mta-sts.txt";

		dns.pages[url] = response(200, POLICY.replace("enforce", "testing"), { "content-type": "text/plain" });
		expect(await statusOf(dns, "mta-sts")).toMatchObject({
			status: "warning",
			detail: expect.stringContaining("serves mode testing for mx1.rabbit.example, but RabbitMail serves mode enforce"),
		});

		dns.pages[url] = response(200, POLICY, { "content-type": "text/html" });
		expect((await statusOf(dns, "mta-sts")).detail).toContain("must serve the policy as text/plain");

		dns.pages[url] = response(200, POLICY, { "content-type": "text/plain" });
		dns.txt = {};
		expect(await statusOf(dns, "mta-sts")).toMatchObject({ status: "warning", detail: expect.stringContaining("_mta-sts TXT record is missing") });
	});

	test("tells unpublished names apart from a policy that cannot be found", async () => {
		const dns = healthy();
		dns.addresses = {};

		expect(await statusOf(dns, "mta-sts")).toMatchObject({
			status: "failed",
			detail: expect.stringContaining("_mta-sts is published but mta-sts.example.com has no address"),
		});
		expect(await statusOf(dns, "openpgpkey")).toMatchObject({ status: "unpublished" });

		dns.txt = {};
		dns.srv = {};
		expect(await statusOf(dns, "mta-sts")).toMatchObject({ status: "unpublished" });
		expect(await statusOf(dns, "autodiscover")).toMatchObject({ status: "unpublished" });
	});

	test("warns when Cloudflare rewrote the Outlook record", async () => {
		const dns = healthy();
		dns.srv["_autodiscover._tcp.example.com"] = ["0 0 443 _dc-srv.c109a6c45c58._autodiscover._tcp.example.com"];

		expect(await statusOf(dns, "autodiscover")).toMatchObject({ status: "warning", detail: expect.stringContaining("resolves to your server's own address") });
	});

	test("skips addresses the server does not offer", async () => {
		const results = await checkPublicEndpoints({ ...expected, mtaSts: null, autoconfig: false }, probe(healthy()));
		expect(results.map((result) => result.name)).toEqual(["openpgpkey"]);
	});
});

describe("public endpoint monitor", () => {
	let database: SQL;

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("checks verified domains, keeps the latest result and logs problems", async () => {
		const domains = new DomainRepository(database);
		const store = new PublicEndpointRepository(database);
		const administrator = (await new AdministratorRepository(database).bootstrap())!.administrator;
		const verified = (await domains.markVerified((await domains.create(administrator.id, "example.com")).id))!;
		const pending = await domains.create(administrator.id, "pending.example");
		const dns = healthy();
		dns.pages["https://openpgpkey.example.com/.well-known/openpgpkey/example.com/policy"] = response(421);
		const logs: string[] = [];
		const monitor = new PublicEndpointMonitor(domains, store, async (domain) => ({ ...expected, domain: domain.name }), probe(dns), {
			now: () => new Date("2026-12-24T12:00:00Z"),
			log: (message) => logs.push(message),
		});

		await monitor.runOnce();

		const saved = await store.get(verified.id);
		expect(saved?.checkedAt).toBe("2026-12-24T12:00:00.000Z");
		expect(saved?.results.find((result) => result.name === "openpgpkey")?.status).toBe("failed");
		expect(await store.get(pending.id)).toBeNull();
		expect(logs).toEqual(["RabbitMail found 1 public addresses of example.com that need attention"]);

		dns.pages["https://openpgpkey.example.com/.well-known/openpgpkey/example.com/policy"] = response(200);
		await monitor.check(verified);
		expect(endpointProblems(await store.get(verified.id))).toBe(0);

		await domains.remove(verified.id);
		expect(await store.get(verified.id)).toBeNull();
	});
});
