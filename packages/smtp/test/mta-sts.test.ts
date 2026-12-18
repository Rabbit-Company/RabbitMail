import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchMtaStsPolicy, mxMatchesPolicy, MtaStsResolver, parseMtaStsPolicy, parseMtaStsRecord } from "../src/mta-sts.ts";

const opensslAvailable = Bun.which("openssl") !== null;
const policyText = "version: STSv1\r\nmode: enforce\r\nmx: mail.example.org\r\nmx: *.backup.example.org\r\nmax_age: 604800\r\n";

describe("MTA-STS parsing", () => {
	test("reads the policy id from exactly one STSv1 record", () => {
		expect(parseMtaStsRecord([["v=STSv1; id=20261209"]])).toBe("20261209");
		expect(parseMtaStsRecord([["v=STSv1;", " id=abc123"]])).toBe("abc123");
		expect(parseMtaStsRecord([["v=spf1 -all"], ["v=STSv1; id=a1"]])).toBe("a1");
		expect(parseMtaStsRecord([["v=STSv1; id=a1"], ["v=STSv1; id=b2"]])).toBeNull();
		expect(parseMtaStsRecord([["v=STSv1; id=not-valid!"]])).toBeNull();
		expect(parseMtaStsRecord([])).toBeNull();
	});

	test("parses a policy and rejects malformed ones", () => {
		expect(parseMtaStsPolicy(policyText)).toEqual({ mode: "enforce", mx: ["mail.example.org", "*.backup.example.org"], maxAge: 604800 });
		expect(parseMtaStsPolicy("version: STSv1\nmode: none\nmax_age: 0\n")).toEqual({ mode: "none", mx: [], maxAge: 0 });
		expect(() => parseMtaStsPolicy("version: STSv2\nmode: enforce\nmx: a.example\nmax_age: 1")).toThrow("version");
		expect(() => parseMtaStsPolicy("version: STSv1\nmode: strict\nmx: a.example\nmax_age: 1")).toThrow("mode");
		expect(() => parseMtaStsPolicy("version: STSv1\nmode: enforce\nmax_age: 1")).toThrow("mx");
		expect(() => parseMtaStsPolicy("version: STSv1\nmode: enforce\nmx: a.example\nmax_age: -5")).toThrow("max_age");
		expect(() => parseMtaStsPolicy("version: STSv1\nmode: enforce\nmx: a.example\nmax_age: 99999999999")).toThrow("max_age");
		expect(() => parseMtaStsPolicy("<html>not a policy</html>")).toThrow();
	});

	test("matches MX hosts exactly or by one wildcard label", () => {
		const patterns = ["mail.example.org", "*.backup.example.org"];
		expect(mxMatchesPolicy("mail.example.org", patterns)).toBe(true);
		expect(mxMatchesPolicy("MAIL.example.org.", patterns)).toBe(true);
		expect(mxMatchesPolicy("mx1.backup.example.org", patterns)).toBe(true);
		expect(mxMatchesPolicy("a.b.backup.example.org", patterns)).toBe(false);
		expect(mxMatchesPolicy("backup.example.org", patterns)).toBe(false);
		expect(mxMatchesPolicy("evil.example.net", patterns)).toBe(false);
	});
});

describe("MTA-STS resolver", () => {
	function resolver(state: { id: string | null; policy: string; fetches: number; dnsFails?: boolean; fetchFails?: boolean; now: number }) {
		return new MtaStsResolver({
			now: () => state.now,
			lookupRecord: async () => {
				if (state.dnsFails) {
					throw new Error("SERVFAIL");
				}

				return state.id;
			},
			fetchPolicy: async () => {
				state.fetches += 1;

				if (state.fetchFails) {
					throw new Error("connection refused");
				}

				return state.policy;
			},
		});
	}

	test("fetches once per id and keeps the cached policy when DNS or HTTPS fail", async () => {
		const state = { id: "one" as string | null, policy: policyText, fetches: 0, now: 1_000_000, dnsFails: false, fetchFails: false };
		const sts = resolver(state);

		expect((await sts.policyFor("Example.org"))?.mode).toBe("enforce");
		expect((await sts.policyFor("example.org"))?.id).toBe("one");
		expect(state.fetches).toBe(1);

		state.dnsFails = true;
		expect((await sts.policyFor("example.org"))?.mode).toBe("enforce");

		state.dnsFails = false;
		state.id = null;
		expect((await sts.policyFor("example.org"))?.mode).toBe("enforce");

		state.id = "two";
		state.fetchFails = true;
		expect((await sts.policyFor("example.org"))?.id).toBe("one");

		state.fetchFails = false;
		state.policy = "version: STSv1\nmode: testing\nmx: mail.example.org\nmax_age: 60\n";
		expect(await sts.policyFor("example.org")).toMatchObject({ id: "two", mode: "testing" });
		expect(state.fetches).toBe(3);

		state.now += 61_000;
		state.id = null;
		expect(await sts.policyFor("example.org")).toBeNull();
	});

	test("returns nothing for a domain without a record", async () => {
		const state = { id: null, policy: policyText, fetches: 0, now: 0 };
		expect(await resolver(state).policyFor("example.net")).toBeNull();
		expect(state.fetches).toBe(0);
	});
});

describe.skipIf(!opensslAvailable)("MTA-STS policy fetch", () => {
	let directory: string;
	let cert: string;
	let server: ReturnType<typeof Bun.serve>;
	let response = () => new Response(policyText, { headers: { "Content-Type": "text/plain" } });

	beforeAll(async () => {
		directory = await mkdtemp(join(tmpdir(), "rabbitmail-mta-sts-"));
		const created = Bun.spawnSync([
			"openssl",
			"req",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:prime256v1",
			"-nodes",
			"-days",
			"2",
			"-subj",
			"/CN=mta-sts.example.org",
			"-addext",
			"subjectAltName=DNS:mta-sts.example.org",
			"-keyout",
			join(directory, "key.pem"),
			"-out",
			join(directory, "cert.pem"),
		]);
		expect(created.exitCode).toBe(0);
		cert = await Bun.file(join(directory, "cert.pem")).text();
		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			tls: { cert, key: await Bun.file(join(directory, "key.pem")).text() },
			fetch: (request) => (new URL(request.url).pathname === "/.well-known/mta-sts.txt" ? response() : new Response("missing", { status: 404 })),
		});
	});

	afterAll(async () => {
		server.stop(true);
		await rm(directory, { force: true, recursive: true });
	});

	const fetchFrom = (domain = "example.org", ca = [cert]) =>
		fetchMtaStsPolicy(domain, { allowPrivateHosts: true, timeoutMs: 5000, ca, address: "127.0.0.1", port: server.port });

	test("reads the policy over verified HTTPS", async () => {
		expect(parseMtaStsPolicy(await fetchFrom()).mx).toEqual(["mail.example.org", "*.backup.example.org"]);
	});

	test("refuses certificates that are not trusted or name another host", async () => {
		await expect(fetchFrom("example.org", [])).rejects.toThrow();
		await expect(fetchFrom("example.net")).rejects.toThrow();
	});

	test("refuses redirects, other content types and oversized policies", async () => {
		response = () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } });
		await expect(fetchFrom()).rejects.toThrow("answered 302");

		response = () => new Response(policyText, { headers: { "Content-Type": "text/html" } });
		await expect(fetchFrom()).rejects.toThrow("text/plain");

		response = () => new Response("x".repeat(70 * 1024), { headers: { "Content-Type": "text/plain" } });
		await expect(fetchFrom()).rejects.toThrow("too large");

		response = () => new Response(policyText, { headers: { "Content-Type": "text/plain" } });
	});

	test("never connects to private addresses unless allowed", async () => {
		await expect(fetchMtaStsPolicy("localhost", { allowPrivateHosts: false, timeoutMs: 1000 })).rejects.toThrow("Private");
	});
});
