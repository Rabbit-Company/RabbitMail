import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { X509Certificate, createPublicKey } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AcmeClient,
	AcmeError,
	certificateInfo,
	certificateKeyPair,
	createCsr,
	generateAccountKey,
	jwkThumbprint,
	needsRenewal,
	type Http01Challenge,
} from "../src/index.ts";
import { integer, objectIdentifier, sequence } from "../src/der.ts";

const opensslAvailable = Bun.which("openssl") !== null;
const pebbleDirectory = Bun.env.RABBITMAIL_PEBBLE_DIR;

describe("encoding", () => {
	test("encodes DER integers, identifiers and long lengths", () => {
		expect([...integer(Uint8Array.of(0, 0, 0x7f))]).toEqual([0x02, 0x01, 0x7f]);
		expect([...integer(Uint8Array.of(0x80))]).toEqual([0x02, 0x02, 0x00, 0x80]);
		expect([...objectIdentifier("1.2.840.10045.4.3.2")]).toEqual([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]);
		const long = sequence(new Uint8Array(300));
		expect([...long.subarray(0, 4)]).toEqual([0x30, 0x82, 0x01, 0x2c]);
	});

	test("computes a stable key thumbprint and refuses other key types", async () => {
		const key = await generateAccountKey();
		expect(await jwkThumbprint(key)).toBe(await jwkThumbprint({ ...key, d: "ignored" }));
		expect(await jwkThumbprint(key)).toMatch(/^[A-Za-z0-9_-]{43}$/u);
		await expect(jwkThumbprint({ kty: "RSA", n: "x", e: "AQAB" })).rejects.toThrow("P-256");
	});

	test.skipIf(!opensslAvailable)("builds a certificate request that OpenSSL verifies", async () => {
		const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
		const csr = await createCsr(["mx1.example.net", "mx.example.net"], keys);
		const process = Bun.spawn(["openssl", "req", "-inform", "DER", "-noout", "-verify", "-text"], {
			stdin: csr,
			stdout: "pipe",
			stderr: "pipe",
		});
		const output = `${await new Response(process.stdout).text()}${await new Response(process.stderr).text()}`;
		expect(await process.exited).toBe(0);
		expect(output).toContain("verify OK");
		expect(output).toMatch(/CN ?= ?mx1\.example\.net/u);
		expect(output).toContain("DNS:mx1.example.net, DNS:mx.example.net");
		const spki = new Uint8Array(await crypto.subtle.exportKey("spki", keys.publicKey));
		expect(createPublicKey({ key: Buffer.from(spki), format: "der", type: "spki" }).asymmetricKeyType).toBe("ec");
	});

	test.skipIf(!opensslAvailable)("renews with the existing SMTP key in a valid certificate request", async () => {
		const privateKey = await Bun.file(join(import.meta.dir, "../../../apps/server/test/fixtures/smtp-test-key.pem")).text();
		const keys = await certificateKeyPair(privateKey);
		const csr = await createCsr(["mx1.example.net"], keys);
		const process = Bun.spawn(["openssl", "req", "-inform", "DER", "-pubkey", "-noout", "-verify"], {
			stdin: csr,
			stdout: "pipe",
			stderr: "pipe",
		});
		const output = await new Response(process.stdout).text();
		const error = await new Response(process.stderr).text();
		expect(await process.exited).toBe(0);
		expect(`${output}${error}`).toContain("verify OK");
		expect(createPublicKey(output).export({ type: "spki", format: "der" })).toEqual(createPublicKey(privateKey).export({ type: "spki", format: "der" }));
	});

	test("renews certificates a month before they expire or when names change", () => {
		const info = {
			domains: ["mx1.example.net"],
			notBefore: new Date("2026-01-01T00:00:00Z"),
			notAfter: new Date("2026-04-01T00:00:00Z"),
		};

		expect(needsRenewal(info, ["mx1.example.net"], new Date("2026-02-01T00:00:00Z"))).toBe(false);
		expect(needsRenewal(info, ["mx1.example.net"], new Date("2026-03-15T00:00:00Z"))).toBe(true);
		expect(needsRenewal(info, ["MX1.example.net"], new Date("2026-02-01T00:00:00Z"))).toBe(false);
		expect(needsRenewal(info, ["mx2.example.net"], new Date("2026-02-01T00:00:00Z"))).toBe(true);

		const shortLived = { ...info, notAfter: new Date("2026-01-07T00:00:00Z") };
		expect(needsRenewal(shortLived, ["mx1.example.net"], new Date("2026-01-03T00:00:00Z"))).toBe(false);
		expect(needsRenewal(shortLived, ["mx1.example.net"], new Date("2026-01-05T12:00:00Z"))).toBe(true);
	});
});

describe.skipIf(!pebbleDirectory)("issuing against Pebble", () => {
	const processes: Bun.Subprocess[] = [];
	const challenges = new Map<string, string>();
	let challengeServer: Bun.Server<undefined>;
	let directory: string;
	let ca: string;

	async function waitFor(url: string, init: RequestInit = {}): Promise<void> {
		for (let attempt = 0; attempt < 100; attempt += 1) {
			try {
				await fetch(url, init);
				return;
			} catch {
				await Bun.sleep(100);
			}
		}

		throw new Error(`${url} did not start`);
	}

	beforeAll(async () => {
		const root = pebbleDirectory as string;
		ca = await Bun.file(join(root, "test/certs/pebble.minica.pem")).text();
		directory = await mkdtemp(join(tmpdir(), "acme-"));
		processes.push(
			Bun.spawn(
				[
					join(root, "x/pebble-challtestsrv-linux-amd64/linux/amd64/pebble-challtestsrv"),
					"-defaultIPv4",
					"127.0.0.1",
					"-defaultIPv6",
					"",
					"-dnsserver",
					"127.0.0.1:18053",
					"-http01",
					"",
					"-https01",
					"",
					"-tlsalpn01",
					"",
					"-doh",
					"",
					"-management",
					"127.0.0.1:18055",
				],
				{ stdout: "ignore", stderr: "ignore" },
			),
		);
		processes.push(
			Bun.spawn([join(root, "x/pebble-linux-amd64/linux/amd64/pebble"), "-config", "test/config/pebble-config.json", "-dnsserver", "127.0.0.1:18053"], {
				cwd: root,
				env: { ...Bun.env, PEBBLE_VA_NOSLEEP: "1", PEBBLE_WFE_NONCEREJECT: "15" },
				stdout: "ignore",
				stderr: "ignore",
			}),
		);
		challengeServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 5002,
			fetch(request) {
				const token = new URL(request.url).pathname.split("/").at(-1) ?? "";
				const value = challenges.get(token);
				return value ? new Response(value) : new Response("Not found", { status: 404 });
			},
		});
		await waitFor("https://127.0.0.1:14000/dir", { tls: { ca } } as RequestInit);
	}, 30_000);

	afterAll(async () => {
		challengeServer?.stop(true);

		for (const child of processes) {
			child.kill();
		}

		await rm(directory, { recursive: true, force: true });
	});

	const client = () =>
		new AcmeClient({
			directoryUrl: "https://127.0.0.1:14000/dir",
			fetch: (input, init) => fetch(input, { ...init, tls: { ca } } as RequestInit),
		});

	test("creates an account and issues a certificate over HTTP validation", async () => {
		const acme = client();
		const account = await acme.createAccount(await generateAccountKey(), ["admin@example.net"]);
		expect(account.url).toStartWith("https://127.0.0.1:14000/");
		const seen: Http01Challenge[] = [];

		const issued = await acme.issueCertificate({
			domains: ["mx1.example.net", "mx.example.net"],
			setChallenge: (challenge) => {
				seen.push(challenge);
				challenges.set(challenge.token, challenge.keyAuthorization);
			},
			clearChallenge: (challenge) => {
				challenges.delete(challenge.token);
			},
			pollIntervalMs: 100,
		});

		expect(seen.map((challenge) => challenge.domain).sort()).toEqual(["mx.example.net", "mx1.example.net"]);
		expect(challenges.size).toBe(0);
		const info = certificateInfo(issued.certificate);
		expect(info.domains.sort()).toEqual(["mx.example.net", "mx1.example.net"]);
		expect(needsRenewal(info, ["mx1.example.net"])).toBe(false);
		expect(new X509Certificate(issued.certificate).checkPrivateKey((await import("node:crypto")).createPrivateKey(issued.privateKey))).toBe(true);

		const again = client();
		await again.useAccount(account);
		const second = await again.issueCertificate({
			domains: ["mx1.example.net"],
			setChallenge: (challenge) => {
				challenges.set(challenge.token, challenge.keyAuthorization);
			},
			pollIntervalMs: 100,
		});
		expect(certificateInfo(second.certificate).domains).toEqual(["mx1.example.net"]);
	}, 60_000);

	test("reports a failed validation clearly", async () => {
		const acme = client();
		await acme.createAccount(await generateAccountKey());

		const failure = await acme
			.issueCertificate({
				domains: ["mx9.example.net"],
				setChallenge: () => undefined,
				pollIntervalMs: 100,
			})
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(AcmeError);
		expect((failure as AcmeError).message).toStartWith("Validation of mx9.example.net failed");
	}, 60_000);
});
