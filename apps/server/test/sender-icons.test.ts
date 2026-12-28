import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import type { SQL } from "bun";
import { createVault } from "@rabbitmail/vault";
import type { HttpsResponse } from "@rabbitmail/smtp";
import { createServerApp } from "../src/app.ts";
import { AccountRepository } from "../src/database/account-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { SessionRepository } from "../src/database/session-repository.ts";
import { certificateLogo, dmarcEnforced, parseBimiRecord, safeSvg, SenderIconService, type SenderIconOptions } from "../src/mail/sender-icons.ts";
import type { SenderIconLookup } from "../src/routes/sender-icons.ts";

const chain = await Bun.file(new URL("./fixtures/bimi-cnn-chain.pem", import.meta.url)).text();
const logo = await Bun.file(new URL("./fixtures/bimi-cnn-logo.svg", import.meta.url)).text();
const otherRoot = await Bun.file(new URL("./fixtures/smtp-test-cert.pem", import.meta.url)).text();
const insideValidity = Date.parse("2027-03-01T00:00:00Z");
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function response(status: number, body: string | Uint8Array, type = "text/plain"): HttpsResponse {
	return { status, headers: new Map([["content-type", type]]), body: typeof body === "string" ? new TextEncoder().encode(body) : body };
}

class FakeInternet {
	txt = new Map<string, string[][]>();
	files = new Map<string, HttpsResponse>();
	fetched: string[] = [];
	lookups: string[] = [];

	options(extra: Partial<SenderIconOptions> = {}): SenderIconOptions {
		return {
			now: () => insideValidity,
			lookupTxt: async (name) => {
				this.lookups.push(name);
				const records = this.txt.get(name);

				if (!records) {
					throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
				}

				return records;
			},
			get: async (url) => {
				this.fetched.push(url);
				return this.files.get(url) ?? response(404, "");
			},
			...extra,
		};
	}

	publish(domain: string, record: string, dmarc = "v=DMARC1; p=reject"): void {
		this.txt.set(`default._bimi.${domain}`, [[record]]);
		this.txt.set(`_dmarc.${domain}`, [[dmarc]]);
	}
}

describe("BIMI records", () => {
	test("reads the logo and certificate locations", () => {
		expect(parseBimiRecord([["v=spf1 -all"], ["v=BIMI1; l=https://example.com/logo.svg; a=https://example.com/vmc.pem"]])).toEqual({
			logo: "https://example.com/logo.svg",
			authority: "https://example.com/vmc.pem",
		});
		expect(parseBimiRecord([["v=BIMI1; l=https://exam", "ple.com/logo.svg; a="]])).toEqual({ logo: "https://example.com/logo.svg", authority: "" });
		expect(parseBimiRecord([["v=BIMI1; l=http://example.com/logo.svg"]])).toBeNull();
		expect(parseBimiRecord([["v=BIMI1; l="]])).toBeNull();
		expect(parseBimiRecord([])).toBeNull();
	});

	test("asks for an enforcing DMARC policy", () => {
		expect(dmarcEnforced([["v=DMARC1; p=reject"]])).toBe(true);
		expect(dmarcEnforced([["v=DMARC1; p=quarantine; pct=100"]])).toBe(true);
		expect(dmarcEnforced([["v=DMARC1; p=quarantine; pct=50"]])).toBe(false);
		expect(dmarcEnforced([["v=DMARC1; p=none"]])).toBe(false);
		expect(dmarcEnforced([])).toBe(false);
	});

	test("refuses logos that could run code or load other files", () => {
		expect(safeSvg(logo)).toBe(true);
		expect(safeSvg('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')).toBe(false);
		expect(safeSvg('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>')).toBe(false);
		expect(safeSvg('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://tracker.example/x.png"/></svg>')).toBe(false);
		expect(safeSvg('<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg"></svg>')).toBe(false);
		expect(safeSvg("<html><body>not a logo</body></html>")).toBe(false);
	});

	test("takes the logo out of a mark certificate", () => {
		const leaf = new X509Certificate(chain.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)![0]);
		expect(certificateLogo(leaf)?.trim()).toBe(logo.trim());
		expect(certificateLogo(new X509Certificate(otherRoot))).toBeNull();
	});
});

describe("sender icon service", () => {
	let internet: FakeInternet;

	beforeEach(() => {
		internet = new FakeInternet();
	});

	const publishCnn = (domain = "cnn.com", dmarc?: string) => {
		internet.publish(domain, `v=BIMI1; l=https://logos.example/cnn.svg; a=https://logos.example/cnn.pem`, dmarc);
		internet.files.set("https://logos.example/cnn.svg", response(200, logo, "image/svg+xml"));
		internet.files.set("https://logos.example/cnn.pem", response(200, chain));
	};

	test("marks a logo with a valid mark certificate as verified", async () => {
		publishCnn();
		const [icon] = await new SenderIconService(internet.options()).icons(["News@CNN.com"], { bimi: true, gravatar: true });

		expect(icon?.address).toBe("News@CNN.com");
		expect(icon?.bimi).toMatchObject({ domain: "cnn.com", certificate: "valid", enforced: true });
		expect(Buffer.from(icon!.bimi!.image.split(",")[1]!, "base64").toString().trim()).toBe(logo.trim());
		expect(icon?.gravatar).toBeNull();
		expect(internet.fetched.some((url) => url.includes("gravatar"))).toBe(false);
	});

	test("uses the organizational domain for subdomain senders", async () => {
		publishCnn();
		const [icon] = await new SenderIconService(internet.options()).icons(["alerts@mail.cnn.com"], { bimi: true, gravatar: false });

		expect(internet.lookups).toContain("default._bimi.mail.cnn.com");
		expect(icon?.bimi?.certificate).toBe("valid");
	});

	test("reports that DMARC is not enforced", async () => {
		publishCnn("cnn.com", "v=DMARC1; p=none");
		const [icon] = await new SenderIconService(internet.options()).icons(["news@cnn.com"], { bimi: true, gravatar: false });

		expect(icon?.bimi).toMatchObject({ certificate: "valid", enforced: false });
	});

	test("accepts a subdomain record whose certificate names the organizational domain", async () => {
		publishCnn("email.cnn.com");
		const [icon] = await new SenderIconService(internet.options()).icons(["news@email.cnn.com"], { bimi: true, gravatar: false });

		expect(icon?.bimi).toMatchObject({ domain: "email.cnn.com", certificate: "valid", enforced: true });
	});

	test("flags a look-alike domain that only contains the certified domain", async () => {
		publishCnn("cnn.com.fake-news.example");
		const [icon] = await new SenderIconService(internet.options()).icons(["news@cnn.com.fake-news.example"], { bimi: true, gravatar: false });

		expect(icon?.bimi).toMatchObject({ certificate: "invalid", problem: "The mark certificate was issued for another domain" });
	});

	test("keeps the logo but flags a certificate issued for another domain", async () => {
		publishCnn("fake-news.example");
		const [icon] = await new SenderIconService(internet.options()).icons(["news@fake-news.example"], { bimi: true, gravatar: false });

		expect(icon?.bimi).toMatchObject({ certificate: "invalid", problem: "The mark certificate was issued for another domain" });
	});

	test("flags a published logo that differs from the certified one", async () => {
		publishCnn();
		internet.files.set("https://logos.example/cnn.svg", response(200, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>'));
		const [icon] = await new SenderIconService(internet.options()).icons(["news@cnn.com"], { bimi: true, gravatar: false });

		expect(icon?.bimi).toMatchObject({ certificate: "invalid", problem: "The published logo does not match the certificate" });
	});

	test("flags certificates from authorities that are not trusted", async () => {
		publishCnn();
		const leafOnly = chain.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)![0];
		internet.files.set("https://logos.example/cnn.pem", response(200, leafOnly));
		const [withoutChain] = await new SenderIconService(internet.options()).icons(["news@cnn.com"], { bimi: true, gravatar: false });
		const [otherRoots] = await new SenderIconService(internet.options({ roots: [otherRoot] })).icons(["news@cnn.com"], { bimi: true, gravatar: false });

		expect(withoutChain?.bimi?.problem).toBe("The mark certificate is not issued by a trusted authority");
		expect(otherRoots?.bimi?.problem).toBe("The mark certificate is not issued by a trusted authority");
	});

	test("flags expired certificates", async () => {
		publishCnn();
		const later = internet.options({ now: () => Date.parse("2031-01-01T00:00:00Z") });
		const [icon] = await new SenderIconService(later).icons(["news@cnn.com"], { bimi: true, gravatar: false });

		expect(icon?.bimi).toMatchObject({ certificate: "invalid", problem: "The mark certificate is expired or not valid yet" });
	});

	test("shows logos without a certificate as missing one", async () => {
		internet.publish("shop.example", "v=BIMI1; l=https://shop.example/logo.svg");
		internet.files.set("https://shop.example/logo.svg", response(200, '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'));
		const [icon] = await new SenderIconService(internet.options()).icons(["hello@shop.example"], { bimi: true, gravatar: false });

		expect(icon?.bimi).toMatchObject({ domain: "shop.example", certificate: "missing", enforced: true });
	});

	test("drops unsafe logos and falls back to Gravatar", async () => {
		internet.publish("shop.example", "v=BIMI1; l=https://shop.example/logo.svg");
		internet.files.set("https://shop.example/logo.svg", response(200, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
		const hash = new Bun.CryptoHasher("sha256").update("hello@shop.example").digest("hex");
		internet.files.set(`https://gravatar.com/avatar/${hash}?s=96&d=404&r=g`, response(200, png, "image/png"));
		const [icon] = await new SenderIconService(internet.options()).icons([" Hello@Shop.example "], { bimi: true, gravatar: true });

		expect(icon?.bimi).toBeNull();
		expect(icon?.gravatar?.image).toBe(`data:image/png;base64,${Buffer.from(png).toString("base64")}`);
	});

	test("ignores Gravatar answers that are not pictures", async () => {
		const hash = new Bun.CryptoHasher("sha256").update("someone@example.com").digest("hex");
		internet.files.set(`https://gravatar.com/avatar/${hash}?s=96&d=404&r=g`, response(200, "<html></html>", "text/html"));
		const [icon] = await new SenderIconService(internet.options()).icons(["someone@example.com"], { bimi: false, gravatar: true });

		expect(icon).toEqual({ address: "someone@example.com", bimi: null, gravatar: null });
		expect(internet.lookups).toEqual([]);
	});

	test("caches answers, including missing ones", async () => {
		const service = new SenderIconService(internet.options());
		await service.icons(["a@nobody.example", "b@nobody.example"], { bimi: true, gravatar: true });
		const lookups = internet.lookups.length;
		const fetched = internet.fetched.length;
		await service.icons(["a@nobody.example", "b@nobody.example"], { bimi: true, gravatar: true });

		expect(lookups).toBe(1);
		expect(fetched).toBe(2);
		expect(internet.lookups.length).toBe(lookups);
		expect(internet.fetched.length).toBe(fetched);
	});

	test("skips addresses that are not valid", async () => {
		const icons = await new SenderIconService(internet.options()).icons(["not an address", "a@localhost"], { bimi: true, gravatar: true });

		expect(icons.every((icon) => icon.bimi === null && icon.gravatar === null)).toBe(true);
		expect(internet.lookups).toEqual([]);
		expect(internet.fetched).toEqual([]);
	});
});

describe("sender icons API", () => {
	const allowedOrigin = "https://mail.example.com";
	let database: SQL;
	let app: ReturnType<typeof createServerApp>;
	let cookie: string;
	let asked: { addresses: string[]; include: { bimi: boolean; gravatar: boolean } }[];

	const lookup: SenderIconLookup = {
		async icons(addresses, include) {
			asked.push({ addresses, include });
			return addresses.map((address) => ({ address, bimi: null, gravatar: include.gravatar ? { image: "data:image/png;base64,AA==" } : null }));
		},
	};

	const call = (body: unknown, headers: Record<string, string> = {}) =>
		app.handle(
			new Request("http://localhost/api/v1/sender-icons", {
				method: "POST",
				headers: { Origin: allowedOrigin, Cookie: cookie, "Content-Type": "application/json", ...headers },
				body: JSON.stringify(body),
			}),
		);

	beforeEach(async () => {
		asked = [];
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		const accounts = new AccountRepository(database);
		const sessions = new SessionRepository(database);
		app = createServerApp({ allowedOrigins: [allowedOrigin] }, { accounts, sessions, senderIcons: lookup });
		const vault = await createVault("client-only master password");
		const account = await accounts.create({
			email: "info@example.com",
			authenticationPassword: "server authentication password",
			vaultRegistration: vault.registration,
		});
		cookie = `rabbitmail_session=${(await sessions.create(account.id)).token}`;
	});

	afterEach(async () => {
		await database.close({ timeout: 0 });
	});

	test("looks up icons for signed in users", async () => {
		const result = await call({ senders: ["a@example.com", "a@example.com", "b@example.com"], bimi: true, gravatar: true });

		expect(result.status).toBe(200);
		expect(result.headers.get("cache-control")).toBe("private, no-store");
		expect(((await result.json()) as { icons: unknown[] }).icons).toHaveLength(2);
		expect(asked).toEqual([{ addresses: ["a@example.com", "b@example.com"], include: { bimi: true, gravatar: true } }]);
	});

	test("does nothing when every source is turned off", async () => {
		const result = await call({ senders: ["a@example.com"], bimi: false, gravatar: false });

		expect(await result.json()).toEqual({ icons: [] });
		expect(asked).toEqual([]);
	});

	test("rejects anonymous, foreign and malformed requests", async () => {
		cookie = "";
		expect((await call({ senders: [], bimi: true, gravatar: true })).status).toBe(401);
		expect((await call({ senders: [], bimi: true, gravatar: true }, { Origin: "https://evil.example" })).status).toBe(403);
	});

	test("limits the request size", async () => {
		const senders = Array.from({ length: 51 }, (_, index) => `user${index}@example.com`);

		expect((await call({ senders, bimi: true, gravatar: true })).status).toBe(400);
		expect((await call({ senders: ["a@example.com"], bimi: "yes", gravatar: true })).status).toBe(400);
		expect((await call({ senders: ["a@example.com"], bimi: true, gravatar: true, extra: 1 })).status).toBe(400);
		expect(asked).toEqual([]);
	});
});
