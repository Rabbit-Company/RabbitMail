import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import type { SQL } from "bun";
import type { CertificateStatus } from "@rabbitmail/acme";
import { Web } from "@rabbit-company/web";
import { getClientIp } from "@rabbit-company/web-middleware/ip-extract";
import { SecretCipher } from "../src/auth/secret-cipher.ts";
import { proxyAddresses, proxyPreset } from "../src/config.ts";
import { CertificateRepository } from "../src/database/certificate-repository.ts";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { registerCertificateChallengeRoute, registerWebCertificateRoutes } from "../src/routes/mail-apps.ts";
import { clientAddress } from "../src/services/client-address.ts";
import { WebCertificates, type WebCertificateManager } from "../src/services/web-certificates.ts";
import { WebListener } from "../src/services/web-listener.ts";

function presented(port: number, servername: string): Promise<{ name: string; serial: string }> {
	return new Promise((resolve, reject) => {
		const socket = tlsConnect({ host: "127.0.0.1", port, servername, rejectUnauthorized: false }, () => {
			const certificate = socket.getPeerCertificate();
			socket.destroy();
			resolve({ name: String(certificate.subject.CN), serial: certificate.serialNumber });
		});
		socket.on("error", reject);
	});
}

class FakeManager implements WebCertificateManager {
	static readonly made: FakeManager[] = [];
	status: CertificateStatus;
	started = false;
	stopped = false;
	retried = 0;
	token: string | null = null;

	constructor(readonly hostname: string) {
		this.status = { hostname, state: "working", notAfter: null, error: null, nextAttemptAt: null };
		FakeManager.made.push(this);
	}

	async start(): Promise<void> {
		this.started = true;
	}

	stop(): void {
		this.stopped = true;
	}

	retry(): void {
		this.retried += 1;
	}

	challengeResponse(token: string): string | null {
		return token === this.token ? `${token}.answer` : null;
	}
}

describe("built-in HTTPS", () => {
	let database: SQL;
	let certificates: CertificateRepository;
	let directory: string;
	const stops: Array<() => unknown> = [];

	beforeEach(async () => {
		database = await createDatabase(":memory:");
		await initializeDatabase(database);
		certificates = new CertificateRepository(database, new SecretCipher(crypto.getRandomValues(new Uint8Array(32))));
		directory = await mkdtemp(join(tmpdir(), "rabbitmail-web-https-"));
		FakeManager.made.length = 0;
	});

	afterEach(async () => {
		for (const stop of stops.splice(0).reverse()) {
			await stop();
		}

		await database.close({ timeout: 0 });
		await rm(directory, { recursive: true, force: true });
	});

	async function certificate(hostname: string): Promise<{ cert: string; key: string }> {
		const key = join(directory, "key.pem");
		const cert = join(directory, "cert.pem");
		const process = Bun.spawn(
			[
				"openssl",
				"req",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:P-256",
				"-nodes",
				"-days",
				"90",
				"-subj",
				`/CN=${hostname}`,
				"-addext",
				`subjectAltName=DNS:${hostname}`,
				"-keyout",
				key,
				"-out",
				cert,
			],
			{ stdout: "ignore", stderr: "ignore" },
		);
		expect(await process.exited).toBe(0);
		return { cert: await Bun.file(cert).text(), key: await Bun.file(key).text() };
	}

	function application(): Web {
		const app = new Web();
		app.use(clientAddress({ trustedProxies: ["127.0.0.1"], https: { trustedProxies: [] } }));
		app.get("/address", (context) => new Response(getClientIp(context) ?? "unknown"));
		registerCertificateChallengeRoute(app, undefined, {
			challengeResponse: (token: string) => (token === "known" ? "known.answer" : null),
		} as unknown as WebCertificates);
		return app;
	}

	async function listener(redirect = false): Promise<WebListener> {
		const app = application();
		const web = new WebListener({
			host: "127.0.0.1",
			port: 0,
			publicPort: 443,
			redirectPort: redirect ? 0 : null,
			http2: true,
			primary: "mail.example.com",
			fetch: (request, server) => app.handleBun(request, server),
			certificates,
			pollMs: 60_000,
		});
		stops.push(() => web.stop());
		await web.start();
		return web;
	}

	test("opens only once a certificate is stored and picks the certificate by name", async () => {
		const web = await listener();
		expect(web.port).toBeNull();

		await certificates.webStore("autoconfig.example.org").saveCertificate(await certificate("autoconfig.example.org"));
		await certificates.webStore("mail.example.com").saveCertificate(await certificate("mail.example.com"));
		await web.refresh();
		const port = web.port!;
		expect(port).toBeGreaterThan(0);
		expect(web.hostnames).toEqual(["mail.example.com", "autoconfig.example.org"]);
		expect((await presented(port, "mail.example.com")).name).toBe("mail.example.com");
		expect((await presented(port, "autoconfig.example.org")).name).toBe("autoconfig.example.org");
		expect((await presented(port, "unknown.example.net")).name).toBe("mail.example.com");
	});

	test("swaps certificates on the same port without a restart", async () => {
		await certificates.webStore("mail.example.com").saveCertificate(await certificate("mail.example.com"));
		const web = await listener();
		const port = web.port!;
		const before = await presented(port, "mail.example.com");

		await Bun.sleep(5);
		await certificates.webStore("mail.example.com").saveCertificate(await certificate("mail.example.com"));
		await certificates.webStore("mta-sts.example.org").saveCertificate(await certificate("mta-sts.example.org"));
		await web.refresh();
		expect(web.port).toBe(port);
		const after = await presented(port, "mail.example.com");
		expect(after.serial).not.toBe(before.serial);
		expect((await presented(port, "mta-sts.example.org")).name).toBe("mta-sts.example.org");

		await certificates.removeWeb("mta-sts.example.org");
		await web.refresh();
		expect((await presented(port, "mta-sts.example.org")).name).toBe("mail.example.com");
	});

	test("adds HSTS and ignores forwarded addresses on HTTPS, but trusts the proxy on plain HTTP", async () => {
		await certificates.webStore("mail.example.com").saveCertificate(await certificate("mail.example.com"));
		const web = await listener();
		const app = application();
		const plain = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => app.handleBun(request, server) });
		stops.push(() => plain.stop(true));
		const forwarded = { "X-Forwarded-For": "203.0.113.9" };

		const secure = await fetch(`https://127.0.0.1:${web.port}/address`, { headers: forwarded, tls: { rejectUnauthorized: false } } as RequestInit);
		expect(await secure.text()).toBe("127.0.0.1");
		expect(secure.headers.get("strict-transport-security")).toBe("max-age=31536000");

		const proxied = await fetch(`http://127.0.0.1:${plain.port}/address`, { headers: forwarded });
		expect(await proxied.text()).toBe("203.0.113.9");
		expect(proxied.headers.get("strict-transport-security")).toBeNull();
	});

	async function seen(config: Parameters<typeof clientAddress>[0], headers: Record<string, string>): Promise<{ secure: string; plain: string }> {
		const app = new Web();
		app.use(clientAddress(config));
		app.get("/address", (context) => new Response(getClientIp(context) ?? "unknown"));
		const web = new WebListener({
			host: "127.0.0.1",
			port: 0,
			publicPort: 443,
			redirectPort: null,
			http2: false,
			primary: "mail.example.com",
			fetch: (request, server) => app.handleBun(request, server),
			certificates,
		});
		const plain = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, server) => app.handleBun(request, server) });
		stops.push(() => web.stop());
		stops.push(() => plain.stop(true));
		await web.start();
		const secure = await fetch(`https://127.0.0.1:${web.port}/address`, { headers, tls: { rejectUnauthorized: false } } as RequestInit);
		return { secure: await secure.text(), plain: await (await fetch(`http://127.0.0.1:${plain.port}/address`, { headers })).text() };
	}

	test("believes a proxy only from the listed addresses and reads the header of its kind", async () => {
		await certificates.webStore("mail.example.com").saveCertificate(await certificate("mail.example.com"));
		const here = ["127.0.0.1"];
		const forwarded = { "X-Forwarded-For": "203.0.113.9" };
		const burrowgate = { "X-BurrowGate-Client-IP": "203.0.113.7", "X-Forwarded-For": "203.0.113.9" };
		const cloudflare = { "CF-Connecting-IP": "203.0.113.5" };

		expect(await seen({ trustedProxies: here, https: { trustedProxies: [] } }, forwarded)).toEqual({ secure: "127.0.0.1", plain: "203.0.113.9" });
		expect(await seen({ trustedProxies: here, https: { trustedProxies: here } }, forwarded)).toEqual({ secure: "203.0.113.9", plain: "203.0.113.9" });
		expect(await seen({ trustedProxies: ["192.0.2.1"], https: { trustedProxies: ["192.0.2.1"] } }, forwarded)).toEqual({
			secure: "127.0.0.1",
			plain: "127.0.0.1",
		});

		expect(await seen({ proxyPreset: "burrowgate", trustedProxies: here, https: { trustedProxies: [] } }, burrowgate)).toEqual({
			secure: "127.0.0.1",
			plain: "203.0.113.7",
		});
		expect(await seen({ proxyPreset: "burrowgate", trustedProxies: [], https: { trustedProxies: ["127.0.0.0/8"] } }, burrowgate)).toEqual({
			secure: "203.0.113.7",
			plain: "127.0.0.1",
		});

		for (const preset of ["aws", "azure", "vercel", "nginx", "burrowgate"] as const) {
			expect(await seen({ proxyPreset: preset, trustedProxies: [], https: { trustedProxies: [] } }, { ...forwarded, "X-Real-IP": "203.0.113.9" })).toEqual({
				secure: "127.0.0.1",
				plain: "127.0.0.1",
			});
		}

		expect(await seen({ proxyPreset: "cloudflare", trustedProxies: [], https: { trustedProxies: [] } }, cloudflare)).toEqual({
			secure: "127.0.0.1",
			plain: "127.0.0.1",
		});
		expect(await seen({ proxyPreset: "cloudflare", trustedProxies: here, https: { trustedProxies: here } }, cloudflare)).toEqual({
			secure: "203.0.113.5",
			plain: "203.0.113.5",
		});
	});

	test("reads the kind of proxy and the addresses in front of HTTPS", () => {
		expect(proxyPreset("PROXY_PRESET", undefined)).toBeNull();
		expect(proxyPreset("PROXY_PRESET", " ")).toBeNull();
		expect(proxyPreset("PROXY_PRESET", "Cloudflare")).toBe("cloudflare");

		for (const preset of ["cloudflare", "gcp", "aws", "azure", "vercel", "nginx", "burrowgate"]) {
			expect(proxyPreset("PROXY_PRESET", preset)).toBe(preset as never);
		}

		expect(() => proxyPreset("PROXY_PRESET", "cloudflair")).toThrow("PROXY_PRESET must be one of cloudflare, gcp, aws, azure, vercel, nginx, burrowgate");
		expect(() => proxyPreset("PROXY_PRESET", "development")).toThrow("must be one of");
		expect(proxyAddresses("TRUSTED_PROXIES", undefined)).toEqual([]);
		expect(proxyAddresses("TRUSTED_PROXIES", "10.0.0.5, 2001:DB8::/32")).toEqual(["10.0.0.5", "2001:db8::/32"]);
		expect(() => proxyAddresses("TRUSTED_PROXIES", "caddy")).toThrow("is not an address or a network");
		expect(() => proxyAddresses("TRUSTED_PROXIES", "10.0.0.5/40")).toThrow("is not an address or a network");
	});

	test("redirects plain HTTP to HTTPS and answers certificate checks there", async () => {
		const web = await listener(true);
		const base = `http://127.0.0.1:${web.redirectPort}`;
		const moved = await fetch(`${base}/admin/?tab=1`, { headers: { Host: "mail.example.com" }, redirect: "manual" });
		expect(moved.status).toBe(308);
		expect(moved.headers.get("location")).toBe("https://mail.example.com/admin/?tab=1");

		const known = await fetch(`${base}/.well-known/acme-challenge/known`, { redirect: "manual" });
		expect(known.status).toBe(200);
		expect(await known.text()).toBe("known.answer");
		expect((await fetch(`${base}/.well-known/acme-challenge/other`, { redirect: "manual" })).status).toBe(404);
	});

	function service(domains: () => string[], published: Set<string>, changed: () => void = () => undefined): WebCertificates {
		const web = new WebCertificates({
			hostnames: ["mail.example.com", "MAIL.example.com"],
			domains: async () => domains(),
			store: certificates,
			directoryUrl: "http://127.0.0.1:1/directory",
			changed,
			resolves: async (hostname) => published.has(hostname),
			manager: (hostname) => new FakeManager(hostname),
			reconcileMs: 60_000,
			gapMs: 0,
		});
		stops.push(() => web.stop());
		return web;
	}

	test("asks for the server name and for the published names of every verified domain", async () => {
		const published = new Set(["mta-sts.example.org", "autoconfig.example.org"]);
		const web = service(() => ["Example.org"], published);
		await web.start();
		expect(FakeManager.made.map((manager) => manager.hostname).sort()).toEqual(["autoconfig.example.org", "mail.example.com", "mta-sts.example.org"]);
		expect(FakeManager.made.every((manager) => manager.started)).toBe(true);
		expect(web.status().map((entry) => `${entry.hostname} ${entry.state}`)).toEqual([
			"mail.example.com working",
			"autoconfig.example.org working",
			"mta-sts.example.org working",
			"openpgpkey.example.org waiting",
		]);
		expect(web.status().at(-1)?.error).toBe("openpgpkey.example.org has no DNS record yet");

		published.add("openpgpkey.example.org");
		await web.retry();
		expect(web.status().map((entry) => entry.state)).toEqual(["working", "working", "working", "working"]);
	});

	test("drops the certificates of a domain that is gone and tells the listener", async () => {
		let domains = ["example.org"];
		let changes = 0;
		const published = new Set(["mta-sts.example.org"]);
		await certificates.webStore("mta-sts.example.org").saveCertificate(await certificate("mta-sts.example.org"));
		await certificates.webStore("mta-sts.left.example").saveCertificate(await certificate("mta-sts.left.example"));
		const web = service(
			() => domains,
			published,
			() => {
				changes += 1;
			},
		);
		await web.start();
		expect(await certificates.webHostnames()).toEqual(["mta-sts.example.org"]);
		expect(changes).toBe(1);

		domains = [];
		await web.reconcile();
		expect(FakeManager.made.find((manager) => manager.hostname === "mta-sts.example.org")?.stopped).toBe(true);
		expect(await certificates.webHostnames()).toEqual([]);
		expect(web.status().map((entry) => entry.hostname)).toEqual(["mail.example.com"]);
	});

	test("answers certificate checks, retries failures and reports its state to the console", async () => {
		const web = service(() => [], new Set());
		await web.start();
		const manager = FakeManager.made[0]!;
		manager.token = "abc";
		expect(web.challengeResponse("abc")).toBe("abc.answer");
		expect(web.challengeResponse("other")).toBeNull();

		manager.status = {
			hostname: "mail.example.com",
			state: "failed",
			notAfter: null,
			error: "No answer on port 80",
			nextAttemptAt: "2027-01-01T00:00:00.000Z",
		};
		const allow = async () => ({}) as never;
		const on = new Web();
		registerWebCertificateRoutes(on, { authorize: allow, authorizeMutation: allow, webCertificates: web });
		const listed = (await (await on.handle(new Request("http://localhost/api/v1/admin/web-certificates"))).json()) as {
			webCertificates: { enabled: boolean; certificates: Array<{ hostname: string; state: string; error: string | null }> };
		};
		expect(listed.webCertificates.enabled).toBe(true);
		expect(listed.webCertificates.certificates).toEqual([
			{ hostname: "mail.example.com", state: "failed", notAfter: null, error: "No answer on port 80", nextAttemptAt: "2027-01-01T00:00:00.000Z" },
		] as never);
		expect((await on.handle(new Request("http://localhost/api/v1/admin/web-certificates/retry", { method: "POST" }))).status).toBe(202);
		expect(manager.retried).toBe(1);

		const off = new Web();
		registerWebCertificateRoutes(off, { authorize: allow, authorizeMutation: allow, webCertificates: undefined });
		const none = (await (await off.handle(new Request("http://localhost/api/v1/admin/web-certificates"))).json()) as {
			webCertificates: { enabled: boolean; certificates: unknown[] };
		};
		expect(none.webCertificates).toEqual({ enabled: false, certificates: [] });
		expect((await off.handle(new Request("http://localhost/api/v1/admin/web-certificates/retry", { method: "POST" }))).status).toBe(409);
	});
});
