import { describe, expect, test } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { join } from "node:path";
import type { DaneLookup } from "@rabbitmail/smtp";
import { smtpTlsaDigest } from "@rabbitmail/smtp";
import { createDatabase, initializeDatabase } from "../src/database/database.ts";
import { DaneHostRepository } from "../src/database/dane-host-repository.ts";
import { DaneSetup } from "../src/services/dane-setup.ts";

const hostname = "mx.example.org";

describe("optional inbound DANE setup", () => {
	test("persists opt-in and checks DNSSEC MX and the live SMTP key", async () => {
		const database = await createDatabase(":memory:");
		try {
			await initializeDatabase(database);
			const hosts = new DaneHostRepository(database);
			const pem = await Bun.file(join(import.meta.dir, "fixtures", "smtp-test-cert.pem")).text();
			const digest = smtpTlsaDigest(pem);
			const expected = createHash("sha256")
				.update(new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" }))
				.digest("hex");
			expect(digest).toBe(expected);
			let mxSecure = true;
			let published = digest;
			let emptyTlsaAuthenticated: boolean | null = null;
			const resolver: DaneLookup = {
				async exchanges() {
					return { secure: mxSecure, exchanges: [hostname] };
				},
				async state() {
					if (emptyTlsaAuthenticated !== null) return { kind: "none", authenticated: emptyTlsaAuthenticated };
					return { kind: "required", records: [{ usage: 3, selector: 1, matchingType: 1, data: Buffer.from(published, "hex") }] };
				},
			};
			const setup = new DaneSetup(hosts, () => digest, resolver);
			expect((await setup.view("example.org", [hostname], false))[0]).toMatchObject({
				enabled: false,
				status: "off",
				record: { host: "_25._tcp.mx.example.org", value: `3 1 1 ${digest}` },
			});
			await hosts.set(hostname, true);
			expect((await setup.view("example.org", [hostname], false))[0]?.status).toBe("ready");
			published = "00".repeat(32);
			expect((await setup.view("example.org", [hostname], false))[0]?.status).toBe("tlsa-mismatch");
			emptyTlsaAuthenticated = true;
			expect((await setup.view("example.org", [hostname], false))[0]?.status).toBe("tlsa-missing");
			emptyTlsaAuthenticated = false;
			expect((await setup.view("example.org", [hostname], false))[0]?.status).toBe("tlsa-insecure");
			mxSecure = false;
			expect((await setup.view("example.org", [hostname], false))[0]?.status).toBe("mx-insecure");
			await hosts.set(hostname, false);
			expect((await setup.view("example.org", [hostname], false))[0]?.status).toBe("off");
		} finally {
			await database.close();
		}
	});
});
