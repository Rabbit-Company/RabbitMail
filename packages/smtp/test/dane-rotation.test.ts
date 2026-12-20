import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	CloudflareTlsaPublisher,
	DaneRotation,
	Rfc2136TlsaPublisher,
	smtpTlsaDigest,
	type DaneLookup,
	type PublishedTlsa,
	type TlsaPublisher,
} from "../src/index.ts";

const fixture = (name: string) => Bun.file(join(import.meta.dir, "../../../apps/server/test/fixtures", name)).text();
const host = "mx.example.org";

describe("automatic DANE rollover", () => {
	test("publishes both keys, waits two TTLs, then removes the retired key", async () => {
		const current = { cert: await fixture("smtp-test-cert.pem"), key: await fixture("smtp-test-key.pem") };
		const next = { cert: await fixture("dane-leaf-cert.pem"), key: await fixture("dane-leaf-key.pem") };
		const oldDigest = smtpTlsaDigest(current.cert);
		const newDigest = smtpTlsaDigest(next.cert);
		const records = new Map<string, number>([[oldDigest, 900]]);
		const events: string[] = [];
		const publisher: TlsaPublisher = {
			async list() {
				return [...records].map(([digest, ttl]): PublishedTlsa => ({ digest, ttl }));
			},
			async add(_hostname, digest) {
				events.push(`add:${digest}`);
				records.set(digest, 300);
			},
			async remove(_hostname, digest) {
				events.push(`remove:${digest}`);
				records.delete(digest);
			},
		};
		const resolver: DaneLookup = {
			async exchanges() {
				return { secure: true, exchanges: [host] };
			},
			async state() {
				return {
					kind: "required",
					records: [...records.keys()].map((digest) => ({ usage: 3, selector: 1, matchingType: 1, data: Buffer.from(digest, "hex") })),
				};
			},
		};
		const rotation = new DaneRotation({
			hostname: host,
			publisher,
			resolver,
			minimumTtlSeconds: 900,
			sleep: async (ms) => {
				events.push(`wait:${ms}`);
			},
		});
		await rotation.beforeActivate(current, next);
		expect(events).toEqual([`add:${oldDigest}`, `add:${newDigest}`, "wait:1800000"]);
		expect([...records.keys()]).toContain(oldDigest);
		await rotation.afterActivate(current, next);
		expect(events.at(-1)).toBe(`remove:${oldDigest}`);
		expect([...records.keys()]).toEqual([newDigest]);
	});

	test("does not switch when the new record is not DNSSEC authenticated", async () => {
		const next = { cert: await fixture("smtp-test-cert.pem"), key: await fixture("smtp-test-key.pem") };
		const publisher: TlsaPublisher = {
			async list() {
				return [];
			},
			async add() {},
			async remove() {},
		};
		const resolver: DaneLookup = {
			async exchanges() {
				return { secure: false, exchanges: [host] };
			},
			async state() {
				return { kind: "none" };
			},
		};
		const rotation = new DaneRotation({ hostname: host, publisher, resolver, lookupDeadlineMs: 0 });
		await expect(rotation.beforeActivate(null, next)).rejects.toThrow("DNSSEC");
	});

	test("does not rotate when the MX name has another TLSA format", async () => {
		const next = { cert: await fixture("smtp-test-cert.pem"), key: await fixture("smtp-test-key.pem") };
		const digest = smtpTlsaDigest(next.cert);
		const publisher: TlsaPublisher = {
			async list() {
				return [];
			},
			async add() {},
			async remove() {},
		};
		const resolver: DaneLookup = {
			async exchanges() {
				return { secure: true, exchanges: [host] };
			},
			async state() {
				return {
					kind: "required",
					records: [
						{ usage: 3, selector: 1, matchingType: 1, data: Buffer.from(digest, "hex") },
						{ usage: 2, selector: 1, matchingType: 1, data: Buffer.from(digest, "hex") },
					],
				};
			},
		};
		const rotation = new DaneRotation({ hostname: host, publisher, resolver, lookupDeadlineMs: 0 });
		await expect(rotation.beforeActivate(null, next)).rejects.toThrow("only 3 1 1 TLSA records");
	});
});

describe("TLSA DNS publishers", () => {
	test("Cloudflare adds and removes only the requested TLSA key", async () => {
		const zone = "a".repeat(32);
		const oldDigest = "b".repeat(64);
		const newDigest = "c".repeat(64);
		const records: Array<{
			id: string;
			name: string;
			ttl: number;
			content?: string;
			data?: { usage: number; selector: number; matching_type: number; certificate: string };
		}> = [{ id: "old", name: `_25._tcp.${host}`, ttl: 300, content: `3 1 1 ${oldDigest}` }];
		const calls: string[] = [];
		const fetcher: typeof fetch = async (input, init) => {
			const url = new URL(String(input));
			calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
			expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer secret");
			if (init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { type: string; data: { certificate: string } };
				expect(body.type).toBe("TLSA");
				records.push({ id: "new", name: `_25._tcp.${host}`, ttl: 300, data: { usage: 3, selector: 1, matching_type: 1, certificate: body.data.certificate } });
			} else if (init?.method === "DELETE") {
				records.splice(
					records.findIndex((record) => record.id === "old"),
					1,
				);
			}
			return Response.json({ success: true, result: records, result_info: { total_pages: 1 } });
		};
		const publisher = new CloudflareTlsaPublisher(zone, "secret", "https://api.example.test", fetcher);
		await publisher.add(host, newDigest);
		expect((await publisher.list(host)).map((record) => record.digest)).toEqual([oldDigest, newDigest]);
		await publisher.remove(host, oldDigest);
		expect((await publisher.list(host)).map((record) => record.digest)).toEqual([newDigest]);
		expect(calls).toContain(`POST /zones/${zone}/dns_records`);
		expect(calls).toContain(`DELETE /zones/${zone}/dns_records/old`);
	});

	test("RFC 2136 uses signed dynamic updates for the requested host", async () => {
		const digest = "d".repeat(64);
		const commands: string[] = [];
		const live = new Set<string>();
		const publisher = new Rfc2136TlsaPublisher({
			server: "192.0.2.53:53",
			zone: "example.org",
			keyFile: "/run/secrets/dane-tsig",
			lookup: async () => [...live].map((item) => ({ digest: item, ttl: 300 })),
			run: async (input, keyFile) => {
				expect(keyFile).toBe("/run/secrets/dane-tsig");
				commands.push(input);
				if (input.includes("update add")) live.add(digest);
				if (input.includes("update delete")) live.delete(digest);
			},
		});
		await publisher.add(host, digest);
		expect(commands[0]).toContain(`update add _25._tcp.${host}. 300 IN TLSA 3 1 1 ${digest}`);
		expect(commands[0]).toContain("server 192.0.2.53 53");
		await publisher.remove(host, digest);
		expect(commands[1]).toContain(`update delete _25._tcp.${host}. TLSA 3 1 1 ${digest}`);
		await expect(publisher.add("mx.other.org", digest)).rejects.toThrow("outside");
	});
});
